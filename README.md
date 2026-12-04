# FTP Workspace MCP

A small local MCP server for working on projects that are reachable only through FTP or FTPS. It lets an AI assistant in VS Code list a remote directory, download one file, preview one upload, and upload that file after checking for intervening changes. The server makes no assumptions about PHP, CodeIgniter, or another framework.

This is a file transfer tool, not a Git replacement. It has no recursive sync, remote delete, or shell execution tool.

## Requirements

- Node.js 20 or newer
- FTP or FTPS access to the project
- An MCP client that can start a local stdio server

## Install

```sh
git clone https://github.com/jwjp/ftp-mcp.git
cd ftp-mcp
npm ci
```

Set the following environment variables **in the environment that launches the MCP server**. Keep credentials out of the project, chat, Git, `CLAUDE.md`, and shared MCP configuration. `.env.example` is a reference only; this server does not read `.env` files.

| Variable | Meaning |
| --- | --- |
| `FTP_HOST` | FTP server hostname |
| `FTP_USER` | FTP username |
| `FTP_PASS` | FTP password |
| `FTP_REMOTE_ROOT` | Absolute remote directory that contains the project, for example `/site` |
| `FTP_LOCAL_ROOT` | Existing absolute local project directory |
| `FTP_PORT` | Optional; default `21` for FTP/explicit FTPS, `990` for implicit FTPS |
| `FTP_SECURE` | `true` for explicit FTPS (default), `implicit` for implicit FTPS, `false` for unencrypted FTP |
| `FTP_EXCLUDE` | Optional comma-separated additional names or relative paths, such as `uploads,logs,cache` |
| `FTP_MAX_FILE_BYTES` | Optional maximum size for a single transfer or preview; default 10 MiB, maximum 100 MiB |

The built-in exclusion list blocks `.git`, `.env` and `.env.*`, `.mcp.json`, `vendor`, and `node_modules` anywhere in the path. Extra entries match a directory or filename segment, or an exact relative path and its descendants. They are case-insensitive. For example, `uploads` blocks every directory named `uploads`, while `public/uploads` blocks only that subtree. Review exclusions for each project. Dependencies and generated files can be installed or built locally when appropriate.

### VS Code with GitHub Copilot

Use **Chat: Open Customizations → MCP Servers → Add Server → Command (stdio) → Global → Copilot Global**, or edit your personal `~/.copilot/mcp-config.json`. Current VS Code Copilot uses `mcpServers` in this personal file; `.vscode/mcp.json` is the older editor-managed format. See the [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

Example personal configuration (replace both absolute paths):

```json
{
  "mcpServers": {
    "ftp-workspace": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/ftp-mcp/src/server.js"],
      "env": {
        "FTP_HOST": "${MY_FTP_HOST}",
        "FTP_USER": "${MY_FTP_USER}",
        "FTP_PASS": "${MY_FTP_PASS}",
        "FTP_REMOTE_ROOT": "/site",
        "FTP_LOCAL_ROOT": "/absolute/path/to/my-project",
        "FTP_SECURE": "true"
      },
      "tools": ["*"]
    }
  }
}
```

Define `MY_FTP_HOST`, `MY_FTP_USER`, and `MY_FTP_PASS` as user environment variables on the machine running Copilot. The `${NAME}` syntax is resolved by the Copilot harness. For other MCP clients, use that client's stdio configuration format and pass the same environment variables. On Windows, use absolute Windows paths with JSON escaped backslashes or forward slashes.

After adding the server, ask your assistant to call `ftp_list` with an empty path. This verifies the connection without changing remote files. Then download only the files needed for the task.

### Claude Code

Claude Code can launch this same stdio server. Set the FTP environment variables from the table above in the environment that starts Claude Code. Then, from the **local project directory you want to edit**, register the server at local scope:

```sh
claude mcp add --scope local --transport stdio ftp-workspace -- node /absolute/path/to/ftp-mcp/src/server.js
claude mcp get ftp-workspace
```

On Windows, use a path such as `C:/path/to/ftp-mcp/src/server.js`. Local scope stores the server definition for that project in your personal Claude Code configuration. Do not pass the FTP password through `--env` in a shell command, since it could be saved in shell history or MCP configuration. Restart Claude Code after changing user environment variables. Run `/mcp` inside Claude Code to check the connection, then ask it to call `ftp_list` with `{"path":""}`. See the [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp) for scopes and server status.

For a team-shared setup, Claude Code also reads `.mcp.json` in a project root. Use environment-variable references such as `${FTP_PASS}` in that file and never commit a literal password. This server excludes `.mcp.json` from FTP transfers by default.

### Codex

The Codex desktop app, CLI, and IDE extension share MCP settings. Add the server through **Settings → MCP servers → Add server → STDIO**, or add this entry to your personal `~/.codex/config.toml` (on Windows, `%USERPROFILE%\.codex\config.toml`):

```toml
[mcp_servers.ftp_workspace]
command = "node"
args = ["C:/absolute/path/to/ftp-mcp/src/server.js"]
env_vars = ["FTP_HOST", "FTP_USER", "FTP_PASS", "FTP_REMOTE_ROOT", "FTP_LOCAL_ROOT", "FTP_PORT", "FTP_SECURE", "FTP_EXCLUDE", "FTP_MAX_FILE_BYTES"]
```

Replace the script path and set the required FTP variables in the local environment before starting Codex. `env_vars` forwards named variables without storing their values in the TOML file. Restart Codex after changing the configuration. `codex mcp list` or `/mcp` shows the configured server. For one trusted project, the same entry can go in that project's `.codex/config.toml`. See the [Codex MCP guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

### Example assistant workflow

1. `ftp_list({"path":""})` and then list the relevant subdirectory.
2. `ftp_download({"path":"src/example.php"})` for a needed file. If a local copy differs, the tool returns its SHA-256; compare it before explicitly replacing the local copy with `expectedLocalSha256`.
3. Edit and test locally.
4. `ftp_preview_upload({"path":"src/example.php"})`. Review the path and both hashes. The tool returns an `uploadToken` when content differs.
5. `ftp_upload({"path":"src/example.php","uploadToken":"..."})` within ten minutes. A changed local or remote file invalidates the preview.

Upload tokens are single-use and held only in the MCP process. Restarting it requires a fresh preview. The upload tool verifies the remote bytes after transfer. Standard FTP does not guarantee atomic replacement, so a failed transfer can still leave a partial remote file. Make backups or use a deployment process where interruption cannot be tolerated.

## Boundaries

- Paths are relative to fixed local and remote roots. Parent traversal, absolute paths, control characters, excluded entries, and discovered symlinks are rejected.
- Each read and upload is limited by `FTP_MAX_FILE_BYTES`. A server that reports an incorrect file size may still transfer more bytes before the post-transfer size check rejects it.
- Remote symlink detection depends on the FTP server's directory listing and cannot prevent a server-side path change between validation and transfer.
- `FTP_SECURE=false` uses plaintext FTP, including plaintext credentials. Use FTPS when the server supports it. TLS certificate verification remains enabled.
- No remote credentials or project files are stored by this repository. Remote downloads and previews temporarily use the operating system's temp directory and remove those files afterward.

## Development

```sh
npm test
npm audit --omit=dev
```

Tests cover path restrictions, local overwrite checks, upload previews, and both legacy and current MCP stdio handshakes. They use a fake FTP transport, so test against your own FTP server before relying on a production upload. Contributions are welcome under the MIT license.
