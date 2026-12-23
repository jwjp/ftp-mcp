# Tools

The [README](../README.md#file-workflow) shows the usual order of download, edit, preview, and upload.

## Results

Each tool declares an output schema and returns its result as `structuredContent`, with the same JSON in a text block for clients that read only text. `remote_read` puts the file's text in a second text block of its own, unescaped, after the JSON of its other fields, and `remote_preview_upload` does the same with a `diff`. A listed `size` is `null` when the server's listing gives none.

The tools leave out symlinks, excluded entries, and names they do not accept, such as `a:b.txt`. So that such a file is not taken for missing, `remote_list` gives their number as `hidden`, and `remote_compare` as `localHidden` and `remoteHidden`. The number is for the whole directory, not the page, and the field is absent when there are none. A recursive compare counts the directories each call examines for the first time, so adding up the calls gives the total. The files that `remote_list` names as `leftovers` are not in `hidden`.

## Downloading several files

`remote_download_batch({"paths":["src/a.php","src/b.php"]})` downloads up to 20 named files over one connection. Each entry of `files` has the status `downloaded`, `unchanged`, or `localDiffers`. The last is a local file with other content, which was kept: `localSha256` is its hash, to pass to `remote_download` once you decided to discard it. Any other failure, such as a file that does not exist, stops the batch with `status` `stopped`, `failed`, and `notAttempted`, as for a batch upload. Files already downloaded stay.

## Showing what an upload changes

`remote_preview_upload({"path":"src/a.php","diff":true})` adds a unified `diff` from the remote version to the local one. It puts text of both files into the conversation, so it is left out unless asked for. When there is none to show, `diff` is `null` and `diffOmitted` gives the reason:

- `unchanged`, or `newFile` when the remote file does not exist
- `notText`: one of the files is not UTF-8 text
- `lineEndingsOnly`: the files differ only in CRLF and LF line endings
- `tooLarge`: a file over 1 MiB, more than 2,000 changed lines, or a diff over 64 KiB

The upload token is the same with and without a diff. A batch preview has no diffs; preview a file on its own to see one.

## Comparing a directory

Call `remote_compare({"path":"src"})`. It compares one local directory with its remote counterpart, one level deep, and gives each entry a status:

- `localOnly` or `remoteOnly`
- `typeDiffers`: a file on one side, a directory on the other
- `both`: a directory on both sides
- `sizeDiffers`, or `sizeUnknown` when the listing gives no size
- `sameSize`

With `"hash":true`, up to 20 same-size files per page are read on both sides and marked `same` or `differs`. When that budget runs out, the page ends in front of the next unread file: `truncated` and `hashLimited` are `true`, and `nextCursor` continues there. A same-size file larger than `REMOTE_MAX_FILE_BYTES` is never read and is marked `overLimit`, which says its contents were not compared. Pages and `cursor` work as in `remote_list`. It changes nothing.

With `"recursive":true`, it also descends into directories that exist on both sides and returns only the entries that differ, each named by its path below the start, such as `lib/deep/new.php`. A directory on one side only is reported itself, without its contents. Files of the same size are taken as unchanged unless `"hash":true` is also set; without it, `sameSizeSkipped` counts the same-size files left out, so an empty result says how much of it rests on sizes alone. With it, a same-size file too large to read is reported as `overLimit`. One call lists at most 50 directories, returns at most 200 entries, and with `"hash":true` reads at most 20 same-size files. When it reaches one of these limits, `truncated` is `true` and `nextCursor` is the path it stopped in front of: pass it as `cursor` with the same `path`, `hash`, and `recursive` to continue from there. A call that found no difference before its limit still returns a cursor, so repeat until `truncated` is `false`. The 50 include one listing for each part of `path`, to find the start, and the directories on the way to a cursor, which a resumed call lists again. Only when `path` and the cursor together are about 50 levels deep does a call list more: that way and one directory at its end. Each call reads the directories as they are then, so a change made between two calls in a part already compared is not reported.

## Deleting a remote file

With `REMOTE_ALLOW_DELETE=true`, the server also offers:

1. `remote_preview_delete({"path":"src/old.php"})` hashes the remote file and returns a `deleteToken`. It deletes nothing.
2. `remote_delete({"path":"src/old.php","deleteToken":"..."})` within ten minutes. The file is read again, and it is deleted only if its SHA-256 still matches the preview. The listing must then no longer show it.

Only regular files within `REMOTE_MAX_FILE_BYTES` can be deleted. Directories, symlinks, and excluded paths cannot. Tokens are single-use, and the local copy is never touched. The server's instructions tell the agent to delete only when the user asked for it, but an agent can still call the tools on its own. Turn deletion on only for projects where a lost remote file can be restored, and leave it off otherwise. Another writer can change the file between the final check and the deletion.

## Recovering an interrupted upload

`remote_list` reports `.mcp-backup-*.tmp` and `.mcp-upload-*.tmp` files as `leftovers`. Confirm that no other process is uploading before handling either kind. Recovery always names one file explicitly; there is no scan or automatic deletion.

- To restore a backup when its original target is **missing**, call `remote_preview_recovery({"action":"restore","leftoverPath":"src/.mcp-backup-<uuid>.tmp","targetPath":"src/site.php"})`. The backup name does not contain the target name: use the failed upload's error message or your own deployment record to identify it. The preview hashes the backup, confirms that the target is absent and in the same directory, and returns a `recoveryToken`. Show both paths to the user. `remote_recover` with the same action, paths, and token rechecks them, renames the backup, and verifies its contents at the target.
- To remove a partial `.mcp-upload-*.tmp` after confirming that no process is uploading it, set `REMOTE_ALLOW_DELETE=true`, call `remote_preview_recovery({"action":"remove","leftoverPath":"src/.mcp-upload-<uuid>.tmp"})`, then call `remote_recover` with the same action, path, and token. It rechecks the hash before removing that one file. Backups cannot be removed with this action because they may be the only copy of the previous version.

A preview token is valid once for ten minutes. A target that already exists is never overwritten by recovery; inspect it and the backup with another FTP client before deciding which version to keep. A different writer can still create the target or change the leftover between the final check and the rename or removal. If the result cannot be confirmed after a connection loss, inspect both paths before retrying. Recovery reads only regular files within `REMOTE_MAX_FILE_BYTES`.
