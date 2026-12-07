"""Exercise the MCP CLI against ephemeral FTP and SSH servers on loopback."""

import argparse
import base64
import errno
import hashlib
import logging
import os
import shutil
import socket
import struct
import subprocess
import tempfile
from contextlib import ExitStack, contextmanager
from datetime import datetime, timedelta, timezone
from io import BytesIO
from ipaddress import IPv4Address
from pathlib import Path
from threading import Event, Thread

import paramiko as ssh
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from paramiko.sftp import CMD_INIT, CMD_VERSION
from pyftpdlib.authorizers import DummyAuthorizer
from pyftpdlib.filesystems import AbstractedFS
from pyftpdlib.handlers import FTPHandler, TLS_FTPHandler
from pyftpdlib.servers import FTPServer

HOST = "127.0.0.1"
DRIVER = Path(__file__).with_name("transfer.mjs").resolve()


def tls_credentials(directory):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, HOST)])
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(IPv4Address(HOST))]), critical=False)
        .sign(key, hashes.SHA256())
    )
    cert_file, key_file = directory / "cert.pem", directory / "tls-key.pem"
    cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_file.write_bytes(key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ))
    return cert_file, key_file


class ImplicitTLSHandler(TLS_FTPHandler):
    def on_connect(self):
        self.secure_connection(self.ssl_context)


class OverwritingFS(AbstractedFS):
    # Model FTP servers whose RNTO replaces the destination in one filesystem
    # operation. The default pyftpdlib filesystem uses os.rename, which refuses
    # an existing destination on Windows.
    def rename(self, src, dst):
        os.replace(src, dst)


class NoOverwriteFS(AbstractedFS):
    def rename(self, src, dst):
        if os.path.exists(dst):
            raise FileExistsError(errno.EEXIST, "destination exists", dst)
        os.rename(src, dst)


@contextmanager
def serve_ftp(protocol, remote, direct_overwrite=True):
    authorizer = DummyAuthorizer()
    authorizer.add_user("fixture", "fixture-password", str(remote), perm="elradfmwM")
    handlers = {"ftp": FTPHandler, "ftps": TLS_FTPHandler, "ftps-implicit": ImplicitTLSHandler}

    class Handler(handlers[protocol]):
        pass

    Handler.authorizer = authorizer
    Handler.abstracted_fs = OverwritingFS if direct_overwrite else NoOverwriteFS
    cert = ""
    if protocol != "ftp":
        cert, key = tls_credentials(remote.parent)
        Handler.certfile, Handler.keyfile = str(cert), str(key)
        Handler.tls_control_required = Handler.tls_data_required = True
    server = FTPServer((HOST, 0), Handler)
    thread = Thread(target=server.serve_forever, kwargs={"timeout": 0.1, "handle_exit": False}, daemon=True)
    thread.start()
    try:
        yield server.socket.getsockname()[1], "", "", str(cert)
    finally:
        server.close_all()
        thread.join(2)


class KeyAuthentication(ssh.ServerInterface):
    def __init__(self, client_key):
        self.client_key = client_key

    def get_allowed_auths(self, username):
        return "publickey"

    def check_auth_publickey(self, username, key):
        return ssh.AUTH_SUCCESSFUL if username == "fixture" and key == self.client_key else ssh.AUTH_FAILED

    def check_channel_request(self, kind, channel):
        return ssh.OPEN_SUCCEEDED if kind == "session" else ssh.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED


class SftpServer(ssh.SFTPServer):
    def _send_server_version(self):
        # Paramiko implements this extension but does not announce it by default.
        packet, data = self._read_packet()
        if packet != CMD_INIT:
            raise ValueError("Expected SFTP INIT")
        message = ssh.Message()
        message.add_int(3)
        message.add("posix-rename@openssh.com", "1")
        self._send_packet(CMD_VERSION, message)
        return struct.unpack(">I", data[:4])[0]


class StalledReadHandle(ssh.SFTPHandle):
    def read(self, offset, length):
        if offset:
            Event().wait(5)
        return super().read(offset, length)


class SftpFiles(ssh.SFTPServerInterface):
    def __init__(self, server, root):
        super().__init__(server)
        self.root = root

    def file(self, name):
        result = (self.root / name.lstrip("/")).resolve()
        if not result.is_relative_to(self.root):
            raise PermissionError("Path outside fixture")
        return result

    def lstat(self, name):
        return ssh.SFTPAttributes.from_stat(self.file(name).lstat())

    stat = lstat

    def list_folder(self, name):
        return [ssh.SFTPAttributes.from_stat(item.lstat(), item.name) for item in self.file(name).iterdir()]

    def open(self, name, flags, attr):
        if name == "/inventory/item-0.txt":
            handle = StalledReadHandle(flags)
            handle.readfile = BytesIO(self.file(name).read_bytes())
            return handle
        handle = ssh.SFTPHandle(flags)
        # Like most servers, give new files a default the upload must correct.
        descriptor = os.open(self.file(name), flags | getattr(os, "O_BINARY", 0), 0o644)
        handle.readfile = handle.writefile = os.fdopen(descriptor, "wb" if flags & os.O_WRONLY else "rb")
        return handle

    def rename(self, old, new):
        # SFTP v3 rename refuses an existing target.
        if self.file(new).exists():
            return ssh.SFTP_FAILURE
        os.rename(self.file(old), self.file(new))
        return ssh.SFTP_OK

    def posix_rename(self, old, new):
        os.replace(self.file(old), self.file(new))
        return ssh.SFTP_OK

    def remove(self, name):
        self.file(name).unlink()
        return ssh.SFTP_OK

    def chattr(self, name, attr):
        if attr._flags & attr.FLAG_PERMISSIONS:
            os.chmod(self.file(name), attr.st_mode & 0o7777)
        return ssh.SFTP_OK

    def mkdir(self, name, attr):
        try:
            self.file(name).mkdir()
        except OSError as error:
            return ssh.SFTPServer.convert_errno(error.errno)
        return ssh.SFTP_OK

    def rmdir(self, name):
        try:
            self.file(name).rmdir()
        except OSError as error:
            return ssh.SFTPServer.convert_errno(error.errno)
        return ssh.SFTP_OK


@contextmanager
def serve_sftp(remote):
    host_key, client_key = ssh.RSAKey.generate(2048), ssh.RSAKey.generate(2048)
    key_file = remote.parent / "client-key"
    client_key.write_private_key_file(str(key_file))
    fingerprint = base64.b64encode(hashlib.sha256(host_key.asbytes()).digest()).decode().rstrip("=")

    def handle(connection):
        with ssh.Transport(connection) as transport:
            transport.add_server_key(host_key)
            transport.set_subsystem_handler("sftp", SftpServer, SftpFiles, remote)
            try:
                transport.start_server(server=KeyAuthentication(client_key))
                transport.join(45)
            except (EOFError, OSError, ssh.SSHException):
                pass

    with socket.socket() as listener:
        listener.bind((HOST, 0))
        listener.listen()

        def accept():
            while True:
                try:
                    connection, _ = listener.accept()
                except OSError:
                    return
                Thread(target=handle, args=(connection,), daemon=True).start()

        Thread(target=accept, daemon=True).start()
        yield listener.getsockname()[1], str(key_file), fingerprint, ""


def run(protocol, cli="", replace_mode="direct"):
    with tempfile.TemporaryDirectory(prefix="ftp-mcp-integration-") as directory:
        root = Path(directory).resolve()
        remote, local = root / "remote", root / "local"
        remote.mkdir()
        local.mkdir()
        target = remote / "target.txt"
        original = bytes(range(256)) * 1024
        target.write_bytes(original)
        # A private file must stay private after it is replaced. Windows has
        # no Unix permission bits to check.
        private = os.name != "nt"
        if private:
            target.chmod(0o600)
        (remote / "obsolete.txt").write_bytes(b"remove me")
        inventory = remote / "inventory"
        inventory.mkdir()
        for index in range(201):
            (inventory / f"item-{index}.txt").touch()
        if protocol == "sftp":
            (inventory / "item-0.txt").write_bytes(b"x" * 192 * 1024)
        fixture = serve_sftp(remote) if protocol == "sftp" else serve_ftp(protocol, remote, replace_mode == "direct")
        with fixture as (port, key, fingerprint, cert):
            subprocess.run(
                ["node", str(DRIVER), protocol, str(port), str(local), key, fingerprint, cert, cli, replace_mode],
                check=True,
                timeout=45,
            )
            assert target.read_bytes() == original[:65536] + bytes(range(255, -1, -1)) * 768
            if private:
                assert target.stat().st_mode & 0o777 == 0o600, oct(target.stat().st_mode)
            assert sorted(item.name for item in remote.iterdir()) == ["inventory", "new", "target.txt"]
            assert [item.name for item in (remote / "new").iterdir()] == ["deep"]
            assert (remote / "new" / "deep" / "fresh.txt").read_bytes() == b"in a new directory"
    print(f"{protocol} ({replace_mode}): verified transfer, clean replacement, new directories, and deletion", flush=True)


def run_direct_refusal(protocol, cli=""):
    with tempfile.TemporaryDirectory(prefix="ftp-mcp-refusal-") as directory:
        root = Path(directory).resolve()
        remote, local = root / "remote", root / "local"
        remote.mkdir()
        local.mkdir()
        (remote / "target.txt").write_bytes(b"original")
        with serve_ftp(protocol, remote, direct_overwrite=False) as (port, _, _, cert):
            subprocess.run(
                ["node", str(DRIVER), protocol, str(port), str(local), "", "", cert, cli, "refuse"],
                check=True,
                timeout=45,
            )
            assert (remote / "target.txt").read_bytes() == b"original"
            assert [item.name for item in remote.iterdir()] == ["target.txt"]
    print(f"{protocol}: direct overwrite refusal preserved the original", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, help="Install and test this npm tarball in a temporary directory.")
    args = parser.parse_args()
    logging.basicConfig(level=logging.ERROR)
    with ExitStack() as stack:
        cli = ""
        if args.package:
            archive = args.package.resolve()
            if not archive.is_file():
                parser.error("--package must point to an npm tarball file")
            install = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="ftp-mcp-package-")))
            npm = shutil.which("npm")
            if not npm:
                parser.error("npm is required with --package")
            subprocess.run([npm, "install", "--no-audit", "--no-fund", str(archive)], cwd=install, check=True, timeout=120)
            executable = "ftp-workspace-mcp.cmd" if os.name == "nt" else "ftp-workspace-mcp"
            cli = str(install / "node_modules" / ".bin" / executable)
        for mode in ("ftp", "ftps", "ftps-implicit", "sftp"):
            run(mode, cli)
            if mode != "sftp":
                run(mode, cli, "backup")
                run_direct_refusal(mode, cli)


if __name__ == "__main__":
    main()
