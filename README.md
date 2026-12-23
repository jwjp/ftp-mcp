# FTP Workspace MCP

A local stdio MCP server for AI coding work on projects reachable through **FTP or SFTP**. Explicit and implicit FTPS are also supported. It works with any project language or framework and exposes file-level tools for listing, comparing, reading, downloading, guarded uploads, and explicit recovery of interrupted uploads. The single-file delete tools appear only when `REMOTE_ALLOW_DELETE=true`.

The server has no recursive sync, directory deletion, or shell execution tool. Deleting single files is off by default. In version 0.2, the tool names changed from `ftp_*` to `remote_*` to reflect SFTP support.

## Requirements

- Node.js 22.12 or newer
- FTP, SFTP, or FTPS access to the project
- An MCP client that can start a local stdio server

## Install

Install the public `@jwjp/ftp-mcp` package globally. Its executable is `ftp-workspace-mcp`, which avoids a command name collision with the existing unscoped `ftp-mcp` package:

```sh
npm install -g @jwjp/ftp-mcp
```

The package is also listed in the [official MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.jwjp/ftp-mcp) as `io.github.jwjp/ftp-mcp`. Clients that install from the registry read the configuration variables from that entry.

Recent npm versions may report that install scripts for `ssh2` and `cpu-features` were blocked. Those scripts only build optional native speedups; SFTP works without them, so you can leave them blocked.

Or run it from a GitHub checkout:

```sh
git clone https://github.com/jwjp/ftp-mcp.git
cd ftp-mcp
npm ci
```

The MCP examples below use the globally installed command. From a checkout, or if a client on Windows cannot start the command, use `node` as the command and the absolute path of `src/server.js` as its first argument.

## Configuration

Set the following variables in the environment that launches the MCP server. Keep passwords, private keys, and passphrases out of the project, chat, Git, `CLAUDE.md`, and shared MCP configuration. This server does not load `.env` files. An empty or whitespace-only value counts as unset, so an unresolved `${NAME}` reference falls back to the default instead of overriding it.

| Variable | Meaning |
| --- | --- |
| `REMOTE_PROTOCOL` | `ftp`, `sftp`, `ftps`, or `ftps-implicit` |
| `REMOTE_HOST` | Remote server hostname, without a URL scheme |
| `REMOTE_USER` | Remote username |
| `REMOTE_PASSWORD` | FTP/FTPS password, or SFTP password if not using a private key |
| `REMOTE_ROOT` | Absolute remote project directory, for example `/site` |
| `LOCAL_ROOT` | Existing absolute local project directory |
| `REMOTE_PORT` | Optional; defaults to 21 for FTP/explicit FTPS, 22 for SFTP, 990 for implicit FTPS |
| `SFTP_HOST_KEY_SHA256` | Optional for SFTP; trusted SSH host key fingerprint in `SHA256:...` format. Without it, the keys recorded for the server in your `~/.ssh/known_hosts` are trusted |
| `SFTP_PRIVATE_KEY_FILE` | Optional SFTP private key file path outside `LOCAL_ROOT`; use instead of a password |
| `SFTP_PASSPHRASE` | Optional passphrase for an encrypted SFTP private key |
| `SFTP_AGENT` | Optional SFTP login with a key held by an SSH agent, so that no key or passphrase is configured here. `auto` uses `SSH_AUTH_SOCK`, or the OpenSSH agent service on Windows; otherwise the path of the agent's socket or pipe, or `pageant` |
| `SFTP_TIMEOUT_MS` | Optional SFTP timeout in milliseconds (default 30000) for connecting, for each remote request, and for a download or upload that makes no progress |
| `FTP_TIMEOUT_MS` | Optional; the same for FTP and FTPS, in milliseconds (default 30000) |
| `REMOTE_EXCLUDE` | Optional comma-separated additional names or relative paths, such as `uploads,var/cache,*.log`. `*` and `?` match within one name |
| `REMOTE_MAX_FILE_BYTES` | Optional per-file limit; default 10 MiB, maximum 100 MiB |
| `REMOTE_IDLE_TIMEOUT_MS` | Optional; how long an unused remote connection stays open for reuse, in milliseconds (default 30000; `0` connects for every tool call) |
| `REMOTE_ALLOW_DELETE` | Optional; `true` adds the single-file delete tools and allows explicit removal of an upload temporary file (default `false`) |

For SFTP, the server's host key must be one you already trust: either it is in your `~/.ssh/known_hosts`, or you set `SFTP_HOST_KEY_SHA256`. With neither, the connection is refused and the error shows the fingerprint to compare with your hosting provider's. FTP sends credentials in plaintext; use SFTP or FTPS if available.

Secrets, dependency folders, version control, and agent or editor configuration, such as `.env`, `.ssh`, `node_modules`, `.git`, and `.mcp.json`, are never transferred. [Configuration](docs/configuration.md) has the full list, the host key and SSH agent details, and the changes from versions before 0.12.

To test the settings without an MCP client, run the server with `--check` in a terminal that has the variables set:

```sh
ftp-workspace-mcp --check
```

It connects, lists the remote root, prints what it found, and changes nothing. On failure it prints what to fix, or the server's own error, and exits with status 1.

## Client setup

### VS Code with GitHub Copilot

Use **Chat: Open Customizations → MCP Servers → Add Server → Command (stdio) → Global → Copilot Global**, or edit your personal `~/.copilot/mcp-config.json`. Current VS Code Copilot uses `mcpServers` in this personal file; `.vscode/mcp.json` is the older editor-managed format. See the [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

Example personal configuration for SFTP (replace the paths and set the referenced user environment variables):

```json
{
  "mcpServers": {
    "remote-workspace": {
      "type": "stdio",
      "command": "ftp-workspace-mcp",
      "args": [],
      "env": {
        "REMOTE_PROTOCOL": "sftp",
        "REMOTE_HOST": "${MY_REMOTE_HOST}",
        "REMOTE_USER": "${MY_REMOTE_USER}",
        "REMOTE_PASSWORD": "${MY_REMOTE_PASSWORD}",
        "REMOTE_ROOT": "/site",
        "LOCAL_ROOT": "/absolute/path/to/my-project",
        "SFTP_HOST_KEY_SHA256": "${MY_SFTP_HOST_KEY_SHA256}"
      },
      "tools": ["*"]
    }
  }
}
```

The `${NAME}` syntax is resolved by the Copilot harness. For key authentication, replace `REMOTE_PASSWORD` with `SFTP_PRIVATE_KEY_FILE` (and `SFTP_PASSPHRASE` if needed). For FTP, set `REMOTE_PROTOCOL` to `ftp`, omit `SFTP_HOST_KEY_SHA256`, and provide `REMOTE_PASSWORD`. On Windows, use absolute paths with JSON-escaped backslashes or forward slashes.

### Claude Code

Claude Code can launch this same stdio server. Set the environment variables from the table above in the environment that starts Claude Code. From the **local project directory you want to edit**, register the server at local scope:

```sh
claude mcp add --scope local --transport stdio remote-workspace -- ftp-workspace-mcp
claude mcp get remote-workspace
```

On Windows, use a path such as `C:/path/to/ftp-mcp/src/server.js`. Local scope keeps the definition private to that project. Do not pass passwords through `--env` in a shell command, because shell history and MCP configuration may retain them. Restart Claude Code after changing user environment variables. Run `/mcp` to check the connection. See the [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp).

For a team-shared setup, Claude Code also reads `.mcp.json` in the project root. Use environment-variable references such as `${REMOTE_PASSWORD}` and never commit a literal password. This server excludes `.mcp.json` from transfers by default.

### Codex

The Codex desktop app, CLI, and IDE extension share MCP settings. Add the server through **Settings → MCP servers → Add server → STDIO**, or add this entry to your personal `~/.codex/config.toml` (on Windows, `%USERPROFILE%\.codex\config.toml`):

```toml
[mcp_servers.remote_workspace]
command = "ftp-workspace-mcp"
env_vars = ["REMOTE_PROTOCOL", "REMOTE_HOST", "REMOTE_USER", "REMOTE_PASSWORD", "REMOTE_ROOT", "LOCAL_ROOT", "REMOTE_PORT", "SFTP_HOST_KEY_SHA256", "SFTP_PRIVATE_KEY_FILE", "SFTP_PASSPHRASE", "SFTP_AGENT", "SFTP_TIMEOUT_MS", "FTP_TIMEOUT_MS", "REMOTE_EXCLUDE", "REMOTE_MAX_FILE_BYTES", "REMOTE_IDLE_TIMEOUT_MS", "REMOTE_ALLOW_DELETE"]
```

Replace the script path and set the required variables locally before starting Codex. `env_vars` forwards named values without storing them in TOML. Restart Codex after changing configuration. `codex mcp list` or `/mcp` shows the server. The same entry may instead go in a trusted project's `.codex/config.toml`. See the [Codex MCP guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

## File workflow

1. `remote_list({"path":""})`, then list only relevant subdirectories. Each page returns up to 200 allowed entries sorted by name, with case-sensitive ordering. When `truncated` is `true`, pass `nextCursor` as `cursor` with the same `path` to get the next page. Each page reads the current directory, so files added or renamed at or before the cursor may be missed.
2. `remote_download({"path":"src/example.php"})`. If a local copy differs, the tool returns its SHA-256; compare it before replacing it with `expectedLocalSha256`. Replacing it discards the local changes, and the server's instructions tell the agent to tell you first. This is guidance, not a lock: an MCP client that asks before each tool call is what makes the agent wait for you. When the server lists another size than the local file has, the tool takes them as differing without reading the remote file; otherwise it reads the file and compares the contents.

   For several files, `remote_download_batch({"paths":["src/a.php","src/b.php"]})` downloads up to 20 named files. It never replaces a local file that differs: it keeps that file, reports it as `localDiffers`, and goes on. Any other failure stops the batch.

   To see the remote version without replacing the local file, for example when both were changed, call `remote_read({"path":"src/example.php"})`. It returns the file's text exactly, with its line endings and any byte order mark, and its `sha256` and `bytes`, and writes nothing locally. It reads only UTF-8 text up to 64 KiB, or `REMOTE_MAX_FILE_BYTES` if that is smaller, so the text fits in one tool result; a larger or binary file is refused, and `remote_download` handles it. The text goes into the conversation, so read only files you would also open locally.
3. Edit and test locally.
4. `remote_preview_upload({"path":"src/example.php"})`. Review the path and both hashes, or add `"diff":true` to see what the upload changes in a text file. It returns an `uploadToken` when content differs. `remoteChangedSinceSync` is `true` when someone changed the file on the server after your last download or upload in this session: uploading would discard that change, so merge it first. It is `null` when the session cannot tell, for example after a restart. `createDirectories` lists remote parent directories that do not exist yet; the upload creates them.
5. `remote_upload({"path":"src/example.php","uploadToken":"..."})` within ten minutes. A changed local or remote file invalidates the preview, and so does a listed directory that someone else created in the meantime. The result lists any `createdDirectories`.

For several files, `remote_preview_upload_batch({"paths":["src/a.php","src/b.php"]})` previews up to 20 named files and returns one `uploadToken` for those that differ, and `remote_upload_batch({"uploadToken":"..."})` uploads them one after another. Each file is checked and verified exactly as a single upload is. The batch stops at the first file that fails: the error names the files uploaded before it, the reason, and the files not attempted, and carries the same as structured content (`status` is `stopped`, with `files`, `failed`, and `notAttempted`). The files already uploaded stay uploaded, so a batch is not all-or-nothing. Files are always named one by one; there is no directory sync.

### Other tools

- `remote_compare` shows how a local directory differs from its remote counterpart, one level deep or recursively, by size or by content.
- `remote_preview_delete` and `remote_delete` delete one file. They exist only with `REMOTE_ALLOW_DELETE=true`.
- `remote_preview_recovery` and `remote_recover` restore a backup or remove a temporary file that an interrupted upload left behind.

[Tools](docs/tools.md) describes them, their limits, and their results.

## Good to know

- An upload is written to a temporary file, verified by SHA-256, and renamed into place. If the local or remote file changed since the preview, it stops.
- Another program can still change a remote file between the last check and the rename. Use a deployment window when that matters.
- A timeout or lost connection during a rename leaves the result unknown. Inspect the files the error names before retrying.
- A replacement keeps the permission bits of the file it replaces, but not its owner.

[How it works](docs/how-it-works.md) explains replacements, connections, cancelled calls, permissions, and the limits of these checks.

## Development

Run `npm test`. [Development](docs/development.md) covers the integration suites and releases. Report a vulnerability as [SECURITY.md](SECURITY.md) says. Contributions are welcome under the MIT license.
