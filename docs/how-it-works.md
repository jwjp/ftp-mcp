# How it works

## How an upload works

Upload tokens are single-use and held only in the MCP process. Restarting it requires a fresh preview.

Uploads first create the directories the preview listed, one at a time, outermost first. If the upload then fails before the file is renamed into place, the server removes those directories again, innermost first. It removes only empty directories, so files another writer added are kept, and it reports any directory it could not remove. Uploads then check the remote listing against the preview, so a file that appeared, disappeared, or changed size stops the upload before any bytes are sent. They then write a temporary remote file, verify it by SHA-256, compare the remote target with the preview by SHA-256 again, and rename the temporary file into place. After the rename, the listing must show a file of the uploaded size.

A timeout or lost rename reply is an uncertain outcome: inspect the remote target and any reported temporary or backup file before retrying. An interruption can leave a temporary or backup file. Use a separate deployment or backup process when interruption cannot be tolerated.

### Changes made on the server since the download

The checks above notice a change made after the preview. For one made before it, the server remembers the SHA-256 of each file when its two copies were last the same: after a download, an upload, or a preview or compare by content that found them equal. If the remote file has another hash at the next preview, `remoteChangedSinceSync` is `true`: someone changed it, and the local copy may lack that change. Reading the file with `remote_read` does not reset this, since looking at a change does not merge it, so it stays `true` until the merged file is uploaded. To notice a further change meanwhile, compare the preview's `remoteSha256` with the `sha256` that `remote_read` returned for the version you merged. The upload itself is not refused.

The hashes are held only in the MCP process. After a restart, or for a file this session has not seen in sync, the value is `null`. It is `false` for a file that does not exist on the server.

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
- A deletion, or the creation of a directory, whose reply is lost is reported as unconfirmed, because the server may have carried it out.
- An SFTP connection or request that exceeds `SFTP_TIMEOUT_MS`, or a transfer that moves no data for that long, closes its connection. A large file that keeps transferring is not cut off. If a rename times out, inspect the remote target before retrying because the server may have completed the rename.
- A server may reject names this server accepts. ProFTPD as packaged by Debian, for example, refuses any command whose path has `*` in a directory name (`DenyFilter \*.*/`), so such an upload fails with `ECONNRESET` and changes nothing.
- Remote symlink detection depends on the server listing and cannot prevent a server-side path change between validation and transfer.
- Ordinary file tools exclude their reserved temporary and backup names. `remote_list` names them as `leftovers`, and the recovery tools can restore a backup into a missing target or remove one upload temporary file after explicit preview. A backup whose target still exists needs manual inspection. Configure access to these files separately if the remote directory is served over HTTP.
- On Unix-like systems, new downloads are created with owner-only permissions, and replacing an existing file preserves its read, write, and execute permission bits.
- Unexpected transport errors return only an error code to the MCP client, such as `550` or `ECONNREFUSED`. The full message goes to stderr, the client's server log, with the configured password and passphrase redacted.
- No remote credentials or project files are stored in this repository. Previews stream file contents to compute hashes. Downloads stream to a temporary file beside the local target before renaming it. Uploads stream to a temporary file beside the remote target and may briefly create a backup on FTP replacement. Cleanup is attempted after failure, but a connection loss can prevent it.
