# One real FTP server and OpenSSH, to check behavior that the Python fixtures
# in integration/run.py only model. The Debian FTP server packages conflict
# with each other, so each image holds one: pass its package name as FTPD.
# ProFTPD's TLS module is a package of its own.
FROM node:24-bookworm-slim
ARG FTPD
RUN apt-get update \
 && if [ "$FTPD" = proftpd-core ]; then tls=proftpd-mod-crypto; fi \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$FTPD" $tls openssh-server openssl \
 && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --shell /bin/bash fixture \
 && echo 'fixture:fixture-password' | chpasswd \
 && mkdir -p /run/sshd /var/run/vsftpd/empty
