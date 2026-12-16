# Development

```sh
npm test
npm audit --omit=dev
```

Tests cover path restrictions, FTP and SFTP transport behavior, upload previews, and legacy and current MCP stdio handshakes. The integration suite starts temporary loopback servers and checks downloads, verified replacements on servers that allow and refuse a rename over an existing file, and server identity validation through the stdio MCP tools. Run it with Python 3.14 and Node.js on your PATH:

```sh
python -m pip install -r integration/requirements.txt
python integration/run.py
```

The integration suite's servers are Python fixtures. To check permission bits, rename replies, symlinks, and unusual names against vsftpd, ProFTPD, or Pure-FTPd, each together with OpenSSH, build an image with the server's Debian package and run it with the repository mounted. This needs Docker and an installed `node_modules`:

```sh
docker build --build-arg FTPD=vsftpd -t real-server integration/real
docker run --rm -v "$PWD:/repo:ro" real-server bash /repo/integration/real/start.sh
```

Use `FTPD=proftpd-core` for ProFTPD. For `FTPD=pure-ftpd`, add `--cap-add=SYS_NICE --cap-add=DAC_READ_SEARCH` to `docker run`, or the server exits at startup. Each run checks plain FTP, FTP over TLS with a certificate made for the run, and SFTP. The `Test` workflow runs all three.

To test an npm tarball locally, run `npm pack` and pass the printed filename to `python integration/run.py --package <filename>`. The integration suite installs the tarball in a temporary directory and starts the installed `ftp-workspace-mcp` command.

To release, bump the version in `package.json`, `package-lock.json`, and `server.json` (`version` and `packages[0].version`) through a pull request, then publish a GitHub release tagged `v<version>` on the merge commit. The `Publish` workflow checks the tag, runs the tests, and verifies transfers through the installed CLI. It publishes the verified tarball through npm trusted publishing.

Test against your own server before relying on a production upload. Contributions are welcome under the MIT license.
