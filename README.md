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

The MCP examples below use the GitHub checkout. After a global npm install, set the MCP command to `ftp-workspace-mcp` and omit the script path and `node` argument.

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
| `REMOTE_EXCLUDE` | Optional comma-separated additional names or relative paths, such as `uploads,logs,cache` |
| `REMOTE_MAX_FILE_BYTES` | Optional per-file limit; default 10 MiB, maximum 100 MiB |
| `REMOTE_IDLE_TIMEOUT_MS` | Optional; how long an unused remote connection stays open for reuse, in milliseconds (default 30000; `0` connects for every tool call) |
| `REMOTE_ALLOW_DELETE` | Optional; `true` adds the single-file delete tools and allows explicit removal of an upload temporary file (default `false`) |

SFTP is SSH File Transfer Protocol, not FTP over TLS. For SFTP, the server's host key must be one you already trust. If you have connected to the server with `ssh` before, its key is in your `~/.ssh/known_hosts` and nothing needs to be set. Otherwise get the SSH host key fingerprint from your hosting provider or another trusted channel and set `SFTP_HOST_KEY_SHA256`, which then is the only key trusted. With neither, the connection is refused and the error shows the fingerprint the server presented, to compare with the trusted one. The server rejects a mismatched host key. Host certificates (`@cert-authority`) and the system-wide `ssh_known_hosts` are not read. FTP sends credentials in plaintext; use SFTP or FTPS if available. The server prints a warning to stderr when it starts with plain FTP. FTPS certificate verification remains enabled.

With `SFTP_AGENT=auto`, the MCP client must pass `SSH_AUTH_SOCK` on to the server, which not every client does; setting `SFTP_AGENT` to the socket path avoids that. The agent is used only to log in and is never forwarded. A server that accepts a password only through a keyboard-interactive prompt gets `REMOTE_PASSWORD` as the answer. One-time codes are not supported.

To test the settings without an MCP client, run the server with `--check` in a terminal that has the variables set:

```sh
ftp-workspace-mcp --check
```

It connects, lists the remote root, prints what it found, and changes nothing. On failure it prints what to fix, or the server's own error, and exits with status 1.

Versions before 0.12 also read `FTP_*` names. They are no longer read, and `REMOTE_PROTOCOL` no longer defaults to `ftps`. The server refuses to start while one of the old names is set, so that an exclusion or a size limit is not dropped unnoticed. Rename `FTP_PASS` to `REMOTE_PASSWORD`, `FTP_REMOTE_ROOT` to `REMOTE_ROOT`, `FTP_LOCAL_ROOT` to `LOCAL_ROOT`, and `FTP_HOST`, `FTP_USER`, `FTP_PORT`, `FTP_EXCLUDE`, and `FTP_MAX_FILE_BYTES` to the same name with `REMOTE_`. Replace `FTP_SECURE` with `REMOTE_PROTOCOL`: `true` or unset becomes `ftps`, `false` becomes `ftp`, and `implicit` becomes `ftps-implicit`.

The built-in exclusion list blocks these names anywhere in the path: version control (`.git`, `.hg`), `.env` and `.env.*`, `vendor`, `node_modules`, credential files (`.ssh`, `.netrc`, `.git-credentials`, `.htpasswd`, `.npmrc`, `.pypirc`, `.pgpass`, `.aws`, and SSH private keys under their default names, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ecdsa_sk`, `id_ed25519`, and `id_ed25519_sk`), package manager and shell environment files that can name a program to run (`.yarnrc`, `.yarnrc.yml`, `.pnpmfile.cjs`, `.pnpmfile.mjs`, `.envrc`), and agent, editor, or MCP configuration (`.mcp.json`, `.claude`, `.codex`, `.cursor`, `.gemini`, `.vscode`, `.aider.conf.yml`, `.amazonq`, `.clinerules`, `.continue`, `.idea`, `.junie`, `.kiro`, `.opencode`, `opencode.json`, `opencode.jsonc`, `.qwen`, `.roo`, `.trae`, `.windsurf`, `.zed`, and `.github/hooks`). Configuration is excluded because a downloaded file could make a local agent or editor run commands, for example through an MCP server definition, an agent hook, a plugin, a task that runs when the folder opens, or a Mercurial hook. Several of these tools ask before they trust a folder, but a folder you work in is usually trusted already. Credential files are excluded so an upload cannot publish a token. Other key and certificate files, such as `*.pem`, are not excluded, because many are public certificates: add private ones to `REMOTE_EXCLUDE` by name. There is no setting to allow a built-in exclusion. Version 0.13 added everything from `.aider.conf.yml` on, so a project that keeps one of these on the server, such as a JetBrains `.idea` folder, no longer sees it through the tools. Version 0.14 added `.yarnrc`, `.yarnrc.yml`, `.pnpmfile.cjs`, `.pnpmfile.mjs`, `.envrc`, `.aws`, and the SSH key names in the same way. Yarn runs the program that `yarnPath` or `yarn-path` names, pnpm loads the hooks in its pnpmfile, and direnv runs `.envrc` once you have allowed it, which you may have done in a project you already work in. Extra entries match a name segment or an exact relative path and its descendants, case-insensitively. Review exclusions for each project. Install dependencies or build generated files locally when appropriate.

### VS Code with GitHub Copilot

Use **Chat: Open Customizations → MCP Servers → Add Server → Command (stdio) → Global → Copilot Global**, or edit your personal `~/.copilot/mcp-config.json`. Current VS Code Copilot uses `mcpServers` in this personal file; `.vscode/mcp.json` is the older editor-managed format. See the [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

Example personal configuration for SFTP (replace the paths and set the referenced user environment variables):

```json
{
  "mcpServers": {
    "remote-workspace": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/ftp-mcp/src/server.js"],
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
claude mcp add --scope local --transport stdio remote-workspace -- node /absolute/path/to/ftp-mcp/src/server.js
claude mcp get remote-workspace
```

On Windows, use a path such as `C:/path/to/ftp-mcp/src/server.js`. Local scope keeps the definition private to that project. Do not pass passwords through `--env` in a shell command, because shell history and MCP configuration may retain them. Restart Claude Code after changing user environment variables. Run `/mcp` to check the connection. See the [Claude Code MCP documentation](https://code.claude.com/docs/en/mcp).

For a team-shared setup, Claude Code also reads `.mcp.json` in the project root. Use environment-variable references such as `${REMOTE_PASSWORD}` and never commit a literal password. This server excludes `.mcp.json` from transfers by default.

### Codex

The Codex desktop app, CLI, and IDE extension share MCP settings. Add the server through **Settings → MCP servers → Add server → STDIO**, or add this entry to your personal `~/.codex/config.toml` (on Windows, `%USERPROFILE%\.codex\config.toml`):

```toml
[mcp_servers.remote_workspace]
command = "node"
args = ["C:/absolute/path/to/ftp-mcp/src/server.js"]
env_vars = ["REMOTE_PROTOCOL", "REMOTE_HOST", "REMOTE_USER", "REMOTE_PASSWORD", "REMOTE_ROOT", "LOCAL_ROOT", "REMOTE_PORT", "SFTP_HOST_KEY_SHA256", "SFTP_PRIVATE_KEY_FILE", "SFTP_PASSPHRASE", "SFTP_AGENT", "SFTP_TIMEOUT_MS", "REMOTE_EXCLUDE", "REMOTE_MAX_FILE_BYTES", "REMOTE_IDLE_TIMEOUT_MS", "REMOTE_ALLOW_DELETE"]
```

Replace the script path and set the required variables locally before starting Codex. `env_vars` forwards named values without storing them in TOML. Restart Codex after changing configuration. `codex mcp list` or `/mcp` shows the server. The same entry may instead go in a trusted project's `.codex/config.toml`. See the [Codex MCP guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

## File workflow

1. `remote_list({"path":""})`, then list only relevant subdirectories. Each page returns up to 200 allowed entries sorted by name, with case-sensitive ordering. When `truncated` is `true`, pass `nextCursor` as `cursor` with the same `path` to get the next page. Each page reads the current directory, so files added or renamed at or before the cursor may be missed.
2. `remote_download({"path":"src/example.php"})`. If a local copy differs, the tool returns its SHA-256; compare it before replacing it with `expectedLocalSha256`. Replacing it discards the local changes, and the server's instructions tell the agent to tell you first. This is guidance, not a lock: an MCP client that asks before each tool call is what makes the agent wait for you. When the server lists another size than the local file has, the tool takes them as differing without reading the remote file; otherwise it reads the file and compares the contents.

   To see the remote version without replacing the local file, for example when both were changed, call `remote_read({"path":"src/example.php"})`. It returns the file's text exactly, with its line endings and any byte order mark, and its `sha256` and `bytes`, and writes nothing locally. It reads only UTF-8 text up to 64 KiB, or `REMOTE_MAX_FILE_BYTES` if that is smaller, so the text fits in one tool result; a larger or binary file is refused, and `remote_download` handles it. The text goes into the conversation, so read only files you would also open locally.
3. Edit and test locally.
4. `remote_preview_upload({"path":"src/example.php"})`. Review the path and both hashes. It returns an `uploadToken` when content differs. `createDirectories` lists remote parent directories that do not exist yet; the upload creates them.
5. `remote_upload({"path":"src/example.php","uploadToken":"..."})` within ten minutes. A changed local or remote file invalidates the preview, and so does a listed directory that someone else created in the meantime. The result lists any `createdDirectories`.

For several files, `remote_preview_upload_batch({"paths":["src/a.php","src/b.php"]})` previews up to 20 named files and returns one `uploadToken` for those that differ, and `remote_upload_batch({"uploadToken":"..."})` uploads them one after another. Each file is checked and verified exactly as a single upload is. The batch stops at the first file that fails: the error names the files uploaded before it, the reason, and the files not attempted, and carries the same as structured content (`status` is `stopped`, with `files`, `failed`, and `notAttempted`). The files already uploaded stay uploaded, so a batch is not all-or-nothing. Files are always named one by one; there is no directory sync.

Each tool declares an output schema and returns its result as `structuredContent`, with the same JSON in a text block for clients that read only text. `remote_read` puts the file's text in a second text block of its own, unescaped, after the JSON of its other fields. A listed `size` is `null` when the server's listing gives none.

The tools leave out symlinks, excluded entries, and names they do not accept, such as `a:b.txt`. So that such a file is not taken for missing, `remote_list` gives their number as `hidden`, and `remote_compare` as `localHidden` and `remoteHidden`. The number is for the whole directory, not the page, and the field is absent when there are none. A recursive compare counts the directories each call examines for the first time, so adding up the calls gives the total. The files that `remote_list` names as `leftovers` are not in `hidden`.

### Comparing a directory

Call `remote_compare({"path":"src"})`. It compares one local directory with its remote counterpart, one level deep, and gives each entry a status:

- `localOnly` or `remoteOnly`
- `typeDiffers`: a file on one side, a directory on the other
- `both`: a directory on both sides
- `sizeDiffers`, or `sizeUnknown` when the listing gives no size
- `sameSize`

With `"hash":true`, up to 20 same-size files per page are read on both sides and marked `same` or `differs`. When that budget runs out, the page ends in front of the next unread file: `truncated` and `hashLimited` are `true`, and `nextCursor` continues there. A same-size file larger than `REMOTE_MAX_FILE_BYTES` is never read and is marked `overLimit`, which says its contents were not compared. Pages and `cursor` work as in `remote_list`. It changes nothing.

With `"recursive":true`, it also descends into directories that exist on both sides and returns only the entries that differ, each named by its path below the start, such as `lib/deep/new.php`. A directory on one side only is reported itself, without its contents. Files of the same size are taken as unchanged unless `"hash":true` is also set; without it, `sameSizeSkipped` counts the same-size files left out, so an empty result says how much of it rests on sizes alone. With it, a same-size file too large to read is reported as `overLimit`. One call lists at most 50 directories, returns at most 200 entries, and with `"hash":true` reads at most 20 same-size files. When it reaches one of these limits, `truncated` is `true` and `nextCursor` is the path it stopped in front of: pass it as `cursor` with the same `path`, `hash`, and `recursive` to continue from there. A call that found no difference before its limit still returns a cursor, so repeat until `truncated` is `false`. The 50 include one listing for each part of `path`, to find the start, and the directories on the way to a cursor, which a resumed call lists again. Only when `path` and the cursor together are about 50 levels deep does a call list more: that way and one directory at its end. Each call reads the directories as they are then, so a change made between two calls in a part already compared is not reported.

### Deleting a remote file

With `REMOTE_ALLOW_DELETE=true`, the server also offers:

1. `remote_preview_delete({"path":"src/old.php"})` hashes the remote file and returns a `deleteToken`. It deletes nothing.
2. `remote_delete({"path":"src/old.php","deleteToken":"..."})` within ten minutes. The file is read again, and it is deleted only if its SHA-256 still matches the preview. The listing must then no longer show it.

Only regular files within `REMOTE_MAX_FILE_BYTES` can be deleted. Directories, symlinks, and excluded paths cannot. Tokens are single-use, and the local copy is never touched. The server's instructions tell the agent to delete only when the user asked for it, but an agent can still call the tools on its own. Turn deletion on only for projects where a lost remote file can be restored, and leave it off otherwise. Another writer can change the file between the final check and the deletion.

### Recovering an interrupted upload

`remote_list` reports `.mcp-backup-*.tmp` and `.mcp-upload-*.tmp` files as `leftovers`. Confirm that no other process is uploading before handling either kind. Recovery always names one file explicitly; there is no scan or automatic deletion.

- To restore a backup when its original target is **missing**, call `remote_preview_recovery({"action":"restore","leftoverPath":"src/.mcp-backup-<uuid>.tmp","targetPath":"src/site.php"})`. The backup name does not contain the target name: use the failed upload's error message or your own deployment record to identify it. The preview hashes the backup, confirms that the target is absent and in the same directory, and returns a `recoveryToken`. Show both paths to the user. `remote_recover` with the same action, paths, and token rechecks them, renames the backup, and verifies its contents at the target.
- To remove a partial `.mcp-upload-*.tmp` after confirming that no process is uploading it, set `REMOTE_ALLOW_DELETE=true`, call `remote_preview_recovery({"action":"remove","leftoverPath":"src/.mcp-upload-<uuid>.tmp"})`, then call `remote_recover` with the same action, path, and token. It rechecks the hash before removing that one file. Backups cannot be removed with this action because they may be the only copy of the previous version.

A preview token is valid once for ten minutes. A target that already exists is never overwritten by recovery; inspect it and the backup with another FTP client before deciding which version to keep. A different writer can still create the target or change the leftover between the final check and the rename or removal. If the result cannot be confirmed after a connection loss, inspect both paths before retrying. Recovery reads only regular files within `REMOTE_MAX_FILE_BYTES`.

## How an upload works

Upload tokens are single-use and held only in the MCP process. Restarting it requires a fresh preview.

Uploads first create the directories the preview listed, one at a time, outermost first. If the upload then fails before the file is renamed into place, the server removes those directories again, innermost first. It removes only empty directories, so files another writer added are kept, and it reports any directory it could not remove. Uploads then check the remote listing against the preview, so a file that appeared, disappeared, or changed size stops the upload before any bytes are sent. They then write a temporary remote file, verify it by SHA-256, compare the remote target with the preview by SHA-256 again, and rename the temporary file into place. After the rename, the listing must show a file of the uploaded size.

A timeout or lost rename reply is an uncertain outcome: inspect the remote target and any reported temporary or backup file before retrying. An interruption can leave a temporary or backup file. Use a separate deployment or backup process when interruption cannot be tolerated.

### Replacing an existing file

For FTP/FTPS replacement, the server is first asked to rename the temporary file over the existing target, which keeps the target name present throughout on servers that allow it. If the server refuses with a permanent error such as `550`, the old file is moved to a backup name and the temporary file takes its place, which leaves a brief interval when the target name is absent. If that final rename fails, the server checks whether the target is absent before attempting to restore the backup. If it cannot confirm the result, it reports the target and backup paths for inspection. The server keeps the backup until it verifies the final file and reports the backup location if verification or cleanup fails. For SFTP replacement, the server must support the `posix-rename@openssh.com` extension.

### Connections and other writers

Each MCP process keeps one remote connection and runs one tool call on it at a time. A connection unused for `REMOTE_IDLE_TIMEOUT_MS` is closed, and an idle connection is checked (FTP `NOOP`, or an SFTP directory query) before reuse, so one the server has dropped is replaced. A check that gets no answer within 5 seconds, as happens when a firewall drops an idle connection silently, also leads to a new connection. A tool call that fails during a remote request closes its connection, and the next call reconnects. A call that is refused between requests, as when the remote file does not exist or the local copy differs, keeps it.

Each MCP process runs one upload or download at a time. Other MCP processes, editors, and remote writers can still change files between the final comparison and rename. FTP and SFTP provide no portable conditional rename based on a content hash; the comparison detects a change present when it runs but cannot prevent an independent writer from being overwritten just before the rename or from changing the file afterwards. Use a deployment window or a server-side lock honored by every writer when lost concurrent edits are unacceptable.

### Cancelled calls

When the MCP client cancels a call, because you stopped it or the client's time limit passed, the server stops at the next safe point. A call still waiting for its turn never starts. An upload stops sending, removes its temporary file, and leaves the target as it was; a batch starts no further file; and a download or deletion stops before it changes anything. Over FTP, the reads that verify an uploaded file are finished first. A rename or deletion already sent is completed.

The same happens to a call in progress when the session ends, because the client closed the server's input or sent `SIGTERM`, `SIGINT`, or `SIGHUP`. A client may end the process for good a few seconds later, and on Windows a signal ends it at once. Temporary files left behind that way are reported as `leftovers`. The client gets no answer to a cancelled call, so after cancelling an upload, preview the files again: those already uploaded show `changed: false`. How far the call came is written to stderr.

### Permissions

A replacement keeps the permission bits of the file it replaces: the server copies them to the temporary file before the rename. SFTP reads and sets them directly. FTP reads them from a Unix-style listing and sets them with `SITE CHMOD`; a server that lists no permissions, such as most Windows servers, is left alone. If the server refuses the change, the upload still completes and its result carries a warning with the previous mode, except when that would expose a private file, as described below. A new file gets the mode the server gives it, as it would from any other client: `0644` under the common umask of `022`. Over SFTP the temporary file is made private (`0600`) as soon as it is created, so other accounts on the server cannot read it while it is uploaded and verified, and the server's mode is restored right before the rename. If the server refuses or ignores that change, a replacement is stopped before any content is sent when the temporary file would let other accounts read or write what the existing file does not; the existing file stays as it is. A new file, or a replacement of a file that is as open already, is uploaded with the server's own mode. Over FTP the permissions can be changed only after the transfer, so other accounts may be able to read the new version of a private file while it is being sent. It is made as private as the existing file right after that, before it is verified, and if the server does not allow that, the temporary file is removed and the existing file stays as it is. Ownership is not preserved.

#### Letting another account modify uploaded files

A file uploaded over SFTP gets the mode the server's umask allows, usually `0644`, so only the uploading account can change it. If another account, such as the web server's, must modify uploaded files, put both accounts in one group and have the server create group-writable files. This example is for OpenSSH and an account used only for SFTP, here `deploy`, with a web server running as `www-data`:

```sh
sudo groupadd webshared
sudo usermod -aG webshared deploy
sudo usermod -aG webshared www-data
sudo mkdir /var/www/site/shared
sudo chown deploy:webshared /var/www/site/shared
sudo chmod 2775 /var/www/site/shared
```

Then, at the end of `/etc/ssh/sshd_config`:

```
Match User deploy
    ForceCommand internal-sftp -u 0002
```

Check the file with `sudo sshd -t` and have the SSH service load it. Files uploaded into that directory are then `0664` with group `webshared`, and so are files in the directories an upload creates below it.

- `ForceCommand` takes away the `deploy` account's shell access. If the account also needs a shell, or `sshd_config` already has `Match` blocks, ask the server's administrator first.
- Group membership applies to new sessions. Reconnect over SFTP, restart the web server, and check that its processes have the new group.
- Other accounts on the server cannot modify these files but can still read them. To prevent that as well, use `2770` and `-u 0007`.
- The `2` in `2775` makes new files and directories inherit the group. Files and directories that already exist keep their group and mode, so change those separately and only where needed.

## Boundaries

- Paths stay beneath fixed local and remote roots. Parent traversal, absolute paths, control characters, excluded entries, and discovered symlinks are rejected. Colons and trailing dots are rejected everywhere, and reserved device names such as `NUL` or `con.php` on Windows, so Windows aliases (`.env::$DATA`, `.mcp.json.`) cannot reach an excluded file. Existing local paths are also checked under their resolved name, which catches 8.3 short names such as `NODE_M~1`.
- Each read and upload is limited by `REMOTE_MAX_FILE_BYTES`. Reads stop when the limit is exceeded, even if the server reports an incorrect size. File data is hashed and transferred in chunks. The server rejects a transfer that ends before the file size reported by the directory listing.
- An SFTP connection or request that exceeds `SFTP_TIMEOUT_MS`, or a transfer that moves no data for that long, closes its connection. A large file that keeps transferring is not cut off. If a rename times out, inspect the remote target before retrying because the server may have completed the rename.
- A server may reject names this server accepts. ProFTPD as packaged by Debian, for example, refuses any command whose path has `*` in a directory name (`DenyFilter \*.*/`), so such an upload fails with `ECONNRESET` and changes nothing.
- Remote symlink detection depends on the server listing and cannot prevent a server-side path change between validation and transfer.
- Ordinary file tools exclude their reserved temporary and backup names. `remote_list` names them as `leftovers`, and the recovery tools can restore a backup into a missing target or remove one upload temporary file after explicit preview. A backup whose target still exists needs manual inspection. Configure access to these files separately if the remote directory is served over HTTP.
- On Unix-like systems, new downloads are created with owner-only permissions, and replacing an existing file preserves its read, write, and execute permission bits.
- Unexpected transport errors return only an error code to the MCP client, such as `550` or `ECONNREFUSED`. The full message goes to stderr, the client's server log, with the configured password and passphrase redacted.
- No remote credentials or project files are stored in this repository. Previews stream file contents to compute hashes. Downloads stream to a temporary file beside the local target before renaming it. Uploads stream to a temporary file beside the remote target and may briefly create a backup on FTP replacement. Cleanup is attempted after failure, but a connection loss can prevent it.

## Development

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
