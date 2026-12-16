#!/bin/bash
# Starts the FTP server installed in this image and OpenSSH on loopback, then
# checks the workspace against them. The repository is mounted at the path
# this script runs from; see the real-servers job in .github/workflows/test.yml.
set -euo pipefail
here="$(dirname "$0")"

verify() { node "$here/verify.mjs" "$@"; }

wait_for() {
  for _ in $(seq 50); do
    if (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; then return 0; fi
    sleep 0.1
  done
  echo "Port $1 did not open." >&2
  return 1
}

# A certificate for 127.0.0.1 that the FTPS checks trust as their own CA.
mkdir -p /tmp/tls
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 \
  -keyout /tmp/tls/key.pem -out /tmp/tls/cert.pem 2>/dev/null
verify_ftps() { NODE_EXTRA_CA_CERTS=/tmp/tls/cert.pem node "$here/verify.mjs" ftps "$@"; }

if command -v vsftpd >/dev/null; then
  cat > /tmp/vsftpd.conf <<'EOF'
listen=YES
listen_ipv6=NO
listen_port=2121
background=NO
anonymous_enable=NO
local_enable=YES
write_enable=YES
local_umask=022
seccomp_sandbox=NO
pam_service_name=vsftpd
secure_chroot_dir=/var/run/vsftpd/empty
EOF
  vsftpd /tmp/vsftpd.conf &
  wait_for 2121
  verify ftp 2121 overwrite
  # A second instance that requires TLS for logins and data.
  sed 's/^listen_port=.*/listen_port=2122/' /tmp/vsftpd.conf > /tmp/vsftpd-tls.conf
  cat >> /tmp/vsftpd-tls.conf <<'EOF'
ssl_enable=YES
rsa_cert_file=/tmp/tls/cert.pem
rsa_private_key_file=/tmp/tls/key.pem
force_local_logins_ssl=YES
force_local_data_ssl=YES
EOF
  vsftpd /tmp/vsftpd-tls.conf &
  wait_for 2122
  verify_ftps 2122 overwrite
  # A third instance that refuses SITE CHMOD.
  sed 's/^listen_port=.*/listen_port=2123/' /tmp/vsftpd.conf > /tmp/vsftpd-fixed.conf
  echo chmod_enable=NO >> /tmp/vsftpd-fixed.conf
  vsftpd /tmp/vsftpd-fixed.conf &
  wait_for 2123
  verify ftp 2123 fixed
elif command -v proftpd >/dev/null; then
  sed -i 's/^Port.*/Port 2121/' /etc/proftpd/proftpd.conf
  proftpd -n &
  server=$!
  wait_for 2121
  verify ftp 2121 overwrite
  kill "$server"
  wait "$server" || true
  # With AllowOverwrite off, ProFTPD refuses a rename over an existing file.
  sed -i 's/^\(\s*AllowOverwrite\).*/\1 off/' /etc/proftpd/proftpd.conf
  proftpd -n &
  wait_for 2121
  verify ftp 2121 refuse
  kill $!
  wait $! || true
  # The server with overwriting allowed again, and TLS required on the
  # control and data connections.
  sed -i 's/^\(\s*AllowOverwrite\).*/\1 on/' /etc/proftpd/proftpd.conf
  cat >> /etc/proftpd/proftpd.conf <<'EOF'
LoadModule mod_tls.c
<IfModule mod_tls.c>
  TLSEngine on
  TLSRSACertificateFile /tmp/tls/cert.pem
  TLSRSACertificateKeyFile /tmp/tls/key.pem
  TLSRequired on
</IfModule>
EOF
  proftpd -n &
  wait_for 2121
  verify_ftps 2121 overwrite
elif command -v pure-ftpd >/dev/null; then
  /usr/sbin/pure-ftpd -S 127.0.0.1,2121 -l unix -E &
  wait_for 2121
  verify ftp 2121 overwrite
  # A second instance that refuses a session without TLS. Pure-FTPd reads
  # the key and the certificate from one fixed file.
  mkdir -p /etc/ssl/private
  cat /tmp/tls/key.pem /tmp/tls/cert.pem > /etc/ssl/private/pure-ftpd.pem
  /usr/sbin/pure-ftpd -S 127.0.0.1,2122 -l unix -E -Y 2 &
  wait_for 2122
  verify_ftps 2122 overwrite
else
  echo "No FTP server is installed in this image." >&2
  exit 1
fi

# A new file gets the mode the server's umask allows: readable by all,
# writable by the group as well, or private.
export SFTP_HOST_KEY_SHA256="$(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')"
for modes in 022:644 002:664 077:600; do
  sed -i "s|^Subsystem.*|Subsystem sftp internal-sftp -u ${modes%:*}|" /etc/ssh/sshd_config
  /usr/sbin/sshd -D -p 2222 -o PasswordAuthentication=yes -o HostKey=/etc/ssh/ssh_host_ed25519_key &
  server=$!
  wait_for 2222
  verify sftp 2222 overwrite "${modes#*:}"
  if [ "$modes" = 022:644 ]; then
    # Without a pinned fingerprint, the keys ssh records are the trusted ones.
    ssh-keyscan -p 2222 127.0.0.1 > /tmp/known_hosts 2>/dev/null
    ssh-keyscan -H -p 2222 127.0.0.1 > /tmp/known_hosts.hashed 2>/dev/null
    node "$here/host-key.mjs" 2222 "$SFTP_HOST_KEY_SHA256" /tmp/known_hosts /tmp/known_hosts.hashed
    node "$here/session-end.mjs" 2222
  fi
  kill "$server"
  wait "$server" || true
done

# A server that refuses to change permissions, also right after creation.
sed -i "s|^Subsystem.*|Subsystem sftp internal-sftp -u 022 -P setstat,fsetstat|" /etc/ssh/sshd_config
/usr/sbin/sshd -D -p 2222 -o PasswordAuthentication=yes -o HostKey=/etc/ssh/ssh_host_ed25519_key &
server=$!
wait_for 2222
verify sftp 2222 fixed
kill "$server"
wait "$server" || true

# A server that takes a password only as the answer to a prompt, and a key
# that only an SSH agent holds.
/usr/sbin/sshd -D -p 2222 -o PasswordAuthentication=no -o KbdInteractiveAuthentication=yes -o UsePAM=yes -o HostKey=/etc/ssh/ssh_host_ed25519_key &
server=$!
wait_for 2222
node "$here/login.mjs" 2222 prompt
eval "$(ssh-agent -s)" >/dev/null
node "$here/login.mjs" 2222 refused
ssh-keygen -q -t ed25519 -N '' -f /tmp/agent-key
install -d -m 700 -o fixture -g fixture /home/fixture/.ssh
install -m 600 -o fixture -g fixture /tmp/agent-key.pub /home/fixture/.ssh/authorized_keys
ssh-add -q /tmp/agent-key
rm /tmp/agent-key
node "$here/login.mjs" 2222 agent
ssh-agent -k >/dev/null
kill "$server"
wait "$server" || true
