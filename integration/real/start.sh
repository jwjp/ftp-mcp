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
elif command -v pure-ftpd >/dev/null; then
  /usr/sbin/pure-ftpd -S 127.0.0.1,2121 -l unix -E &
  wait_for 2121
  verify ftp 2121 overwrite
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
  fi
  kill "$server"
  wait "$server" || true
done
