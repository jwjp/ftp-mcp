# Security policy

## Supported versions

Fixes are released in the newest version of `@jwjp/ftp-mcp` only. Update before reporting a problem.

## Reporting a vulnerability

Report it privately through [GitHub's security advisories](https://github.com/jwjp/ftp-mcp/security/advisories/new), not in a public issue. Describe the version, the protocol and server software, and the steps that show the problem. Leave out real passwords, keys, and host names.

## Scope

Examples of what counts as a vulnerability:

- A tool reads or writes outside `LOCAL_ROOT` or `REMOTE_ROOT`, or reaches an excluded path.
- A connection is made to a server whose host key or certificate does not match.
- A password, passphrase, or private key appears in a tool result or in the log.
- A remote file is replaced or deleted although it changed since the preview.

[How it works](docs/how-it-works.md) describes limits that are known and cannot be closed from the client, such as another writer changing a file between the last check and the rename.
