import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { FileType } from 'basic-ftp';
import { compareDirectories } from './compare.js';
import { DEFAULT_IDLE_TIMEOUT_MS } from './config.js';
import { byName, LIST_LIMIT, visible } from './listing.js';
import { failureMessage, isRemoteTransferFile, localPath, relativePath, safePath, stopIfCancelled, UserError } from './paths.js';
import { decodeText, DIFF_INPUT_BYTES, READ_LIMIT_BYTES, uploadDiff } from './text.js';
import { createTransport } from './transports.js';

const CHUNK_BYTES = 64 * 1024;
const LOCAL_HASH_CHUNK_BYTES = 1024 * 1024;
// Files one batch may name. Each is read in full, for an upload on both
// sides, so the limit bounds how long one call can take.
export const BATCH_LIMIT = 20;
// Files whose last version in sync this session remembers.
const SYNCED_LIMIT = 10_000;

// Closing a connection cannot undo a completed transfer. Do not turn a
// successful upload into a failure that prompts an unsafe retry.
async function closeQuietly(client) {
  try { await client.close(); }
  catch { /* The operation result is more useful than a close error. */ }
}

// FileHandle.write() may write fewer bytes than asked; finish the chunk.
async function writeAll(handle, chunk) {
  for (let offset = 0; offset < chunk.length;) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
    offset += bytesWritten;
  }
}

// A preview's token works once, within ten minutes, for the path it was
// issued for; a batch has no path of its own. A store keeps the 100 newest.
function issue(store, record) {
  const token = randomUUID();
  if (store.size >= 100) store.delete(store.keys().next().value);
  store.set(token, { ...record, expires: Date.now() + 10 * 60_000 });
  return token;
}

function redeem(store, token, relative, previewTool) {
  const record = store.get(token);
  if (!record || record.relative !== relative || record.expires < Date.now()) {
    throw new UserError(`Run ${previewTool} again; its token is missing or expired.`);
  }
  store.delete(token);
  return record;
}

// Only the reserved file at the end of an otherwise allowed remote path may
// bypass the normal exclusion rule. This never opens an excluded directory.
function recoveryPath(value, extra) {
  const relative = relativePath(value);
  const name = path.posix.basename(relative);
  if (!isRemoteTransferFile(name)) throw new UserError('Name one .mcp-upload-*.tmp or .mcp-backup-*.tmp file.');
  const parent = path.posix.dirname(relative);
  safePath(parent === '.' ? '' : parent, extra, { allowRoot: true });
  return { relative, kind: name.toLowerCase().startsWith('.mcp-backup-') ? 'backup' : 'upload' };
}

// The checked paths of one recovery. Its preview and the recovery itself
// apply the same rules. targetPath is null for a removal.
function recoveryRequest(action, leftoverPath, targetPath, { extra, allowDelete }) {
  const { relative, kind } = recoveryPath(leftoverPath, extra);
  if (action === 'restore') {
    if (kind !== 'backup') throw new UserError('Only a backup file can be restored.');
    const target = safePath(targetPath, extra);
    if (path.posix.dirname(target) !== path.posix.dirname(relative)) {
      throw new UserError('Restore a backup only to a file in its own directory.');
    }
    return { relative, targetPath: target };
  }
  if (action !== 'remove') throw new UserError('Choose restore or remove for recovery.');
  if (!allowDelete) throw new UserError('Remote cleanup is disabled; set REMOTE_ALLOW_DELETE=true to enable it.');
  if (kind !== 'upload') throw new UserError('A backup may be the only copy of the previous file; restore it or inspect it with another client.');
  if (targetPath !== undefined) throw new UserError('Do not name a target when removing an upload temporary file.');
  return { relative, targetPath: null };
}

// A numeric code is the server's own reply, so the request it refused did
// nothing. Anything else, such as a lost connection, leaves that unknown.
const refused = error => typeof error?.code === 'number';

// The error for a request that may have been carried out all the same. What
// is known of the reason, such as a timeout, comes first.
function unconfirmed(error, message) {
  return new UserError(error instanceof UserError ? `${error.message} ${message}` : message, { cause: error });
}

// The refusal to replace a local file, which names the version it has.
function differs(localSha256) {
  return Object.assign(new UserError(`Local file differs. Its SHA-256 is ${localSha256}; replacing it discards the local changes. Tell the user, and pass this hash as expectedLocalSha256 only once they agree.`), { localSha256 });
}

// The files a batch names, checked, in the order given.
function batchPaths(paths, extra) {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > BATCH_LIMIT) {
    throw new UserError(`Name between 1 and ${BATCH_LIMIT} files.`);
  }
  const relatives = paths.map(item => safePath(item, extra));
  if (new Set(relatives).size !== relatives.length) throw new UserError('Name each file once.');
  return relatives;
}

// The error for a batch that stopped at `relative`. It says how far the batch
// came in words and, as details, in the shape of a result, so a client need
// not take paths out of a sentence. `before` are the sentences about the
// files that were finished.
function batchStopped(error, { before, files, relative, notAttempted, advice }) {
  const reason = error instanceof UserError ? error.message : failureMessage(error);
  const rest = notAttempted.length ? `Not attempted: ${notAttempted.join(', ')}.` : '';
  const message = [...before, `${relative} failed: ${reason}`, rest, advice].filter(Boolean).join(' ');
  const stopped = new UserError(message, { cause: error });
  stopped.details = { status: 'stopped', files, failed: { path: relative, reason }, notAttempted };
  return stopped;
}

// A connection as one operation uses it, noting in `state` whether any of its
// requests failed. An operation that stops between requests, as when the
// remote file does not exist or the local copy differs, got a complete reply
// to everything it asked, so its connection is as usable as after a success.
// One that stops because a request failed may have left a transfer half done.
function watched(connection, state) {
  return new Proxy(connection, {
    get(target, name) {
      const member = target[name];
      if (typeof member !== 'function') return member;
      return (...args) => {
        let outcome;
        try { outcome = member.apply(target, args); }
        catch (error) {
          state.failed = true;
          throw error;
        }
        if (typeof outcome?.then !== 'function') return outcome;
        return outcome.then(value => value, error => {
          state.failed = true;
          throw error;
        });
      };
    }
  });
}

export class FtpWorkspace {
  #clientQueue = Promise.resolve();
  #idle = null;
  #closed = false;
  #stopping = new AbortController();
  // Parent directories already checked during the current operation, per
  // connection. Checking each once saves a LIST per level on every lookup;
  // a server-side change between checks was never excluded anyway.
  #verified = new WeakMap();
  // The hash of each file when its two copies were last known to be the same
  // in this session: after a download, an upload, or a comparison. If the
  // server has another version by the time of an upload preview, someone else
  // changed it, and the local file may lack that change.
  #synced = new Map();

  constructor(config, clientFactory = () => createTransport(config)) {
    this.config = config;
    this.clientFactory = clientFactory;
    this.previews = new Map();
    this.deletions = new Map();
    this.recoveries = new Map();
    this.pendingWrite = Promise.resolve();
  }

  // An operation cancelled while it waits for its turn never starts.
  #withWrite(action, signal) {
    const operation = this.pendingWrite.then(() => {
      stopIfCancelled(signal);
      return action();
    });
    this.pendingWrite = operation.catch(() => {});
    return operation;
  }

  // One remote connection serves one operation at a time: an FTP control
  // connection cannot run two commands at once, and a shared SFTP session
  // would interleave a listing with an upload's verification.
  withClient(action, signal) {
    const operation = this.#clientQueue.then(() => {
      stopIfCancelled(signal);
      return this.#useClient(action);
    });
    this.#clientQueue = operation.catch(() => {});
    return operation;
  }

  async #useClient(action) {
    const connection = await this.#acquire();
    const state = { failed: false };
    const client = watched(connection, state);
    this.#verified.set(client, new Set());
    let result;
    try {
      result = await action(client);
    } catch (error) {
      // A request that failed can leave a transfer half done or a reply
      // outstanding. Never hand that connection to the next caller.
      if (state.failed) await closeQuietly(connection);
      else await this.#release(connection);
      throw error;
    }
    await this.#release(connection);
    return result;
  }

  async #acquire() {
    const idle = this.#idle;
    this.#idle = null;
    if (idle) {
      clearTimeout(idle.timer);
      // The server may have closed an idle connection. Check before reuse so
      // the caller's operation does not fail on a stale connection.
      try {
        await idle.client.ping();
        return idle.client;
      } catch {
        await closeQuietly(idle.client);
      }
    }
    const client = this.clientFactory();
    try {
      await client.access();
      await client.cd(this.config.remoteRoot);
    } catch (error) {
      await closeQuietly(client);
      throw error;
    }
    return client;
  }

  async #release(client) {
    const idleMs = this.config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (this.#closed || idleMs === 0) return closeQuietly(client);
    const timer = setTimeout(() => {
      if (this.#idle?.client !== client) return;
      this.#idle = null;
      closeQuietly(client);
    }, idleMs);
    // An idle connection must not keep the process alive on its own timer.
    timer.unref();
    this.#idle = { client, timer };
  }

  // Close the idle connection and stop keeping new ones. An operation in
  // progress finishes and then closes its connection.
  async close() {
    this.#closed = true;
    const idle = this.#idle;
    this.#idle = null;
    if (idle) {
      clearTimeout(idle.timer);
      await closeQuietly(idle.client);
    }
  }

  // Aborts when the session ends.
  get stopping() { return this.#stopping.signal; }

  // End the session. A call in progress stops at its next safe point, as a
  // cancelled one does, and removes its temporary file. Resolves once no call
  // is left, so the process can exit without cutting a replacement in half.
  async shutdown() {
    this.#stopping.abort();
    await this.close();
    await Promise.all([this.pendingWrite, this.#clientQueue]);
  }

  // What the listing of its parent says about component `i` of a path, or
  // null if it is not there. A transport that can ask about one path does
  // that instead.
  async #component(client, parts, i) {
    const found = client.lookup
      ? await client.lookup(parts.slice(0, i + 1).join('/'))
      : (await client.list(parts.slice(0, i).join('/') || '.')).find(item => item.name === parts[i]);
    if (found?.type === FileType.SymbolicLink) throw new UserError('Remote symlink paths are not allowed.');
    return found ?? null;
  }

  // How many of the directories above the last component exist, outermost
  // first. An existing one must be a real directory.
  async #existingParents(client, parts) {
    const verified = this.#verified.get(client);
    for (let i = 0; i < parts.length - 1; i++) {
      const directory = parts.slice(0, i + 1).join('/');
      if (verified?.has(directory)) continue;
      const found = await this.#component(client, parts, i);
      if (!found) return i;
      if (found.type !== FileType.Directory) throw new UserError('Remote parent is not a directory.');
      verified?.add(directory);
    }
    return parts.length - 1;
  }

  async entry(client, relative) {
    const parts = relative.split('/');
    if (await this.#existingParents(client, parts) < parts.length - 1) throw new UserError('Remote parent directory does not exist.');
    return this.#component(client, parts, parts.length - 1);
  }

  // The parent directories of a file that do not exist yet, outermost first.
  async #missingDirectories(client, relative) {
    const parts = relative.split('/');
    const existing = await this.#existingParents(client, parts);
    return parts.slice(existing, -1).map((_, i) => parts.slice(0, existing + i + 1).join('/'));
  }

  async list(relative = '', cursor = '', signal) {
    relative = safePath(relative, this.config.extra, { allowRoot: true });
    return this.withClient(async client => {
      if (relative) {
        const entry = await this.entry(client, relative);
        if (!entry || entry.type !== FileType.Directory) throw new UserError('Remote directory does not exist.');
      }
      const listing = await client.list(relative || '.');
      // An interrupted upload can leave its temporary file, or the previous
      // version of the target under a backup name. The tools exclude both, so
      // without this nobody would learn that they exist.
      const leftovers = listing.filter(item => item.type === FileType.File && isRemoteTransferFile(item.name)).map(item => item.name).sort();
      const shown = visible(relative, listing, this.config.extra);
      // Counted for the whole directory, like the leftovers, on every page.
      // Without it a file the tools cannot show looks like one that is gone.
      const hidden = listing.length - shown.length - leftovers.length;
      const allowed = shown.filter(item => item.name > cursor).sort((a, b) => byName(a.name, b.name));
      const page = allowed.slice(0, LIST_LIMIT);
      const truncated = allowed.length > LIST_LIMIT;
      return {
        // A listing a server could not parse yields NaN, which JSON writes as null.
        entries: page.map(item => ({ name: item.name, type: item.type === FileType.Directory ? 'directory' : 'file', size: Number.isFinite(item.size) ? item.size : null, modifiedAt: item.modifiedAt?.toISOString() ?? null })),
        truncated,
        nextCursor: truncated ? page.at(-1).name : null,
        ...(leftovers.length ? { leftovers } : {}),
        ...(hidden ? { hidden } : {})
      };
    }, signal);
  }

  noteSynced(relative, sha256) {
    this.#synced.delete(relative);
    if (this.#synced.size >= SYNCED_LIMIT) this.#synced.delete(this.#synced.keys().next().value);
    this.#synced.set(relative, sha256);
  }

  // Whether the server's version is not the one the local copy started from.
  // Null if this session has not seen the two in sync, so it cannot tell. A
  // file that is new to the server has nothing there to lose.
  #changedSinceSync(relative, remoteSha256) {
    const synced = this.#synced.get(relative);
    if (synced === undefined) return remoteSha256 === null ? false : null;
    return synced !== remoteSha256;
  }

  // See compare.js.
  compare(relative = '', cursor = '', hash = false, recursive = false, signal) {
    return compareDirectories(this, { relative, cursor, hash, recursive, signal });
  }

  async #remoteEntry(client, relative) {
    const entry = await this.entry(client, relative);
    if (!entry) return null;
    if (entry.type !== FileType.File) throw new UserError('Remote path is not a regular file.');
    if (entry.size > this.config.maxBytes) throw new UserError('Remote file exceeds REMOTE_MAX_FILE_BYTES.');
    return entry;
  }

  // destination: a local file handle to write to, or an array that collects
  // the chunks. tooLarge: the error for more than limit bytes. signal: stops
  // the transfer, which may cost the connection, so an upload that still has
  // a staged file to remove passes it only to a transport that keeps it.
  async #readRemote(client, relative, entry, { destination, signal, limit = this.config.maxBytes, tooLarge = 'Remote file exceeds REMOTE_MAX_FILE_BYTES.' } = {}) {
    const hash = createHash('sha256');
    let bytes = 0;
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        try { stopIfCancelled(signal); }
        catch (error) { return callback(error); }
        bytes += chunk.length;
        if (bytes > limit) return callback(new UserError(tooLarge));
        hash.update(chunk);
        if (Array.isArray(destination)) destination.push(Buffer.from(chunk));
        else if (destination) return writeAll(destination, chunk).then(() => callback(), callback);
        callback();
      }
    });
    try { await client.downloadTo(sink, relative); }
    finally { sink.destroy(); }
    if (Number.isSafeInteger(entry.size) && bytes < entry.size) {
      throw new UserError('Remote transfer ended before the listed file size; inspect it before retrying.');
    }
    return { sha256: hash.digest('hex'), bytes };
  }

  async readRemote(client, relative, signal) {
    const entry = await this.#remoteEntry(client, relative);
    return entry ? this.#readRemote(client, relative, entry, { signal }) : null;
  }

  async #openLocal(relative) {
    const file = await localPath(this.config.localRoot, relative, this.config.extra);
    const stat = await fs.stat(file).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return { file, handle: null };
    if (!stat.isFile()) throw new UserError('Local path is not a regular file.');
    if (stat.size > this.config.maxBytes) throw new UserError('Local file exceeds REMOTE_MAX_FILE_BYTES.');
    return { file, handle: await fs.open(file, 'r'), mode: stat.mode & 0o777 };
  }

  // An aborted signal ends the chunks early, as if the file were shorter. An
  // upload then completes as a transfer and leaves a working connection to
  // remove the partial file with. Its caller must check the signal.
  async *#localChunks(handle, { reuseBuffer = false, signal } = {}) {
    let remaining = this.config.maxBytes;
    const chunkBytes = reuseBuffer ? LOCAL_HASH_CHUNK_BYTES : CHUNK_BYTES;
    const scratch = reuseBuffer ? Buffer.allocUnsafe(Math.min(chunkBytes, remaining + 1)) : null;
    while (!signal?.aborted) {
      const length = Math.min(chunkBytes, remaining + 1);
      const chunk = scratch ?? Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length);
      if (bytesRead === 0) return;
      if (bytesRead > remaining) throw new UserError('Local file exceeds REMOTE_MAX_FILE_BYTES.');
      remaining -= bytesRead;
      yield chunk.subarray(0, bytesRead);
    }
  }

  // chunks: an array that collects the content, up to DIFF_INPUT_BYTES.
  async localFile(relative, chunks) {
    const { file, handle, mode } = await this.#openLocal(relative);
    if (!handle) return { file, sha256: null };
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      for await (const chunk of this.#localChunks(handle, { reuseBuffer: true })) {
        hash.update(chunk);
        bytes += chunk.length;
        if (chunks && bytes <= DIFF_INPUT_BYTES) chunks.push(Buffer.from(chunk));
      }
    } finally {
      await handle.close();
    }
    return { file, sha256: hash.digest('hex'), bytes, mode };
  }

  async download(relative, expectedLocalSha256, signal) {
    relative = safePath(relative, this.config.extra);
    return this.#withWrite(() => this.withClient(client => this.#download(client, relative, expectedLocalSha256, signal), signal), signal);
  }

  // Download several named files over one connection. A local file that
  // differs is kept and reported, never replaced: that takes a call of its
  // own, which names the version to discard. Anything else that fails stops
  // the batch, since a lost connection would fail for each file after it.
  async downloadBatch(paths, signal) {
    const relatives = batchPaths(paths, this.config.extra);
    return this.#withWrite(() => this.withClient(async client => {
      const files = [];
      for (const [index, relative] of relatives.entries()) {
        try {
          stopIfCancelled(signal);
          files.push(await this.#download(client, relative, undefined, signal));
        } catch (error) {
          if (error.localSha256) {
            files.push({ path: relative, status: 'localDiffers', localSha256: error.localSha256 });
            continue;
          }
          const kept = files.filter(file => file.status === 'localDiffers').map(file => file.path);
          const done = files.filter(file => file.status !== 'localDiffers').map(file => file.path);
          throw batchStopped(error, {
            before: [done.length && `Downloaded ${done.join(', ')}.`, kept.length && `Kept local files that differ: ${kept.join(', ')}.`],
            files, relative, notAttempted: relatives.slice(index + 1)
          });
        }
      }
      return { status: 'completed', files };
    }, signal), signal);
  }

  async #download(client, relative, expectedLocalSha256, signal) {
    const entry = await this.#remoteEntry(client, relative);
    if (!entry) throw new UserError('Remote file does not exist.');
    const local = await this.localFile(relative);
    if (local.sha256 !== null && expectedLocalSha256 !== local.sha256) {
      // A listed size other than the local one settles that the files
      // differ, without reading the remote file. A listing that is wrong
      // costs the caller a second call and nothing else: the local file is
      // replaced only by a transfer that was read and compared in full.
      if (Number.isSafeInteger(entry.size) && entry.size !== local.bytes) {
        throw differs(local.sha256);
      }
      const remote = await this.#readRemote(client, relative, entry, { signal });
      const latest = await this.localFile(relative);
      if (latest.sha256 === remote.sha256) {
        this.noteSynced(relative, remote.sha256);
        return { path: relative, status: 'unchanged', ...remote };
      }
      if (latest.sha256 === null) throw new UserError('Local file changed during download; retry after reviewing it.');
      throw differs(latest.sha256);
    }
    await fs.mkdir(path.dirname(local.file), { recursive: true });
    await localPath(this.config.localRoot, relative, this.config.extra);
    const temp = path.join(path.dirname(local.file), `.mcp-download-${randomUUID()}.tmp`);
    const handle = await fs.open(temp, 'wx', 0o600);
    let unchanged;
    try {
      let remote;
      try { remote = await this.#readRemote(client, relative, entry, { destination: handle, signal }); }
      finally { await handle.close(); }
      const latest = await this.localFile(relative);
      if (latest.sha256 === remote.sha256) {
        this.noteSynced(relative, remote.sha256);
        unchanged = { path: relative, status: 'unchanged', ...remote };
      } else {
        if (latest.sha256 !== local.sha256) {
          throw new UserError('Local file changed during download; retry after reviewing it.');
        }
        stopIfCancelled(signal);
        if (latest.mode !== undefined && process.platform !== 'win32') await fs.chmod(temp, latest.mode);
        await fs.rename(temp, local.file);
        this.noteSynced(relative, remote.sha256);
        return { path: relative, status: 'downloaded', ...remote };
      }
    } catch (error) {
      try { await fs.rm(temp, { force: true }); }
      catch { throw new UserError(`Download failed and temporary local file may remain at ${path.basename(temp)}.`); }
      throw error;
    }
    // The local file already matches. A leftover copy does not change that
    // result, so report it instead of failing the call.
    try { await fs.rm(temp, { force: true }); }
    catch { return { ...unchanged, warning: `Temporary local file may remain at ${path.basename(temp)}; remove it manually.` }; }
    return unchanged;
  }

  // diff: also show what the upload changes. It puts text of the remote file
  // into the conversation, so only a caller who asks for it gets it.
  async previewUpload(relative, signal, { diff = false } = {}) {
    relative = safePath(relative, this.config.extra);
    const contents = diff ? { local: [], remote: [] } : null;
    const local = await this.#uploadSource(relative, contents?.local);
    return this.withClient(async client => {
      const { changed, record, shown } = await this.#preview(client, relative, local, signal, contents?.remote);
      return {
        ...shown,
        ...(diff ? this.#diff(shown, contents) : {}),
        uploadToken: changed ? issue(this.previews, record) : null
      };
    }, signal);
  }

  #diff({ path: relative, changed, localBytes, remoteBytes }, { local, remote }) {
    if (!changed) return { diff: null, diffOmitted: 'unchanged' };
    if (remoteBytes === null) return { diff: null, diffOmitted: 'newFile' };
    // Contents over the limit were not collected in full.
    if (Math.max(localBytes, remoteBytes) > DIFF_INPUT_BYTES) return { diff: null, diffOmitted: 'tooLarge' };
    return uploadDiff(relative, Buffer.concat(remote), Buffer.concat(local));
  }

  // The local file an upload preview is about. On a file system that ignores
  // case, INDEX.php opens index.php, and the upload would create a second
  // file under the wrong name on a server that does not.
  async #uploadSource(relative, chunks) {
    const local = await this.localFile(relative, chunks);
    if (local.sha256 === null) throw new UserError('Local file does not exist.');
    const base = await fs.realpath(this.config.localRoot);
    const actual = path.relative(base, await fs.realpath(local.file)).split(path.sep).join('/');
    if (actual !== relative && actual.toLowerCase() === relative.toLowerCase()) {
      throw new UserError(`The local file is named ${actual}; use that spelling.`);
    }
    return local;
  }

  // What an upload of one file would do, as stored for the upload (record)
  // and as returned to the caller (shown). chunks: an array that collects the
  // remote content, unless the listing already says it is too large to show.
  async #preview(client, relative, local, signal, chunks) {
    // A file in a new remote directory has no remote version yet. The
    // directories are created only by the approved upload.
    const createDirectories = await this.#missingDirectories(client, relative);
    const entry = createDirectories.length ? null : await this.#remoteEntry(client, relative);
    const destination = entry?.size > DIFF_INPUT_BYTES ? undefined : chunks;
    const remote = entry ? await this.#readRemote(client, relative, entry, { destination, signal }) : null;
    const localSha256 = local.sha256;
    const remoteSha256 = remote?.sha256 ?? null;
    const remoteBytes = remote?.bytes ?? null;
    const changed = localSha256 !== remoteSha256;
    const remoteChangedSinceSync = changed && this.#changedSinceSync(relative, remoteSha256);
    if (!changed) this.noteSynced(relative, localSha256);
    return {
      changed,
      record: { relative, localSha256, remoteSha256, remoteBytes, createDirectories },
      shown: { path: relative, changed, remoteChangedSinceSync, localSha256, remoteSha256, localBytes: local.bytes, remoteBytes, createDirectories }
    };
  }

  // Preview several named files and issue one token for those that differ.
  async previewUploadBatch(paths, signal) {
    const relatives = batchPaths(paths, this.config.extra);
    // An error in one file would otherwise not say which file it is about.
    const named = async (relative, action) => {
      try { return await action(); }
      catch (error) {
        if (error instanceof UserError) throw new UserError(`${relative}: ${error.message}`, { cause: error });
        throw error;
      }
    };
    const locals = [];
    for (const relative of relatives) {
      locals.push(await named(relative, () => this.#uploadSource(relative)));
    }
    return this.withClient(async client => {
      const previews = [];
      for (const [index, relative] of relatives.entries()) {
        stopIfCancelled(signal);
        previews.push(await named(relative, () => this.#preview(client, relative, locals[index], signal)));
      }
      const changed = previews.filter(preview => preview.changed);
      return {
        changed: changed.length > 0,
        uploadToken: changed.length ? issue(this.previews, { files: changed.map(preview => preview.record) }) : null,
        files: previews.map(preview => preview.shown)
      };
    }, signal);
  }

  async upload(relative, token, signal) {
    relative = safePath(relative, this.config.extra);
    return this.#withWrite(() => {
      if (this.previews.get(token)?.files) throw new UserError('This token is for several files; pass it to remote_upload_batch.');
      const preview = redeem(this.previews, token, relative, 'remote_preview_upload');
      return this.#commitUpload(relative, preview, signal);
    }, signal);
  }

  // Upload the files of one batch preview in order. A file that fails stops
  // the batch, since later files may depend on it; the files before it are
  // complete uploads and stay.
  async uploadBatch(token, signal) {
    return this.#withWrite(async () => {
      if (this.previews.has(token) && !this.previews.get(token).files) throw new UserError('This token is for one file; pass it to remote_upload with its path.');
      const batch = redeem(this.previews, token, undefined, 'remote_preview_upload_batch');
      const uploaded = [];
      // Two files of a batch can share a directory that does not exist yet.
      // The first creates it, so the second no longer expects to.
      const created = new Set();
      for (const [index, file] of batch.files.entries()) {
        try {
          const result = await this.#commitUpload(file.relative, { ...file, createDirectories: file.createDirectories.filter(directory => !created.has(directory)) }, signal);
          for (const directory of result.createdDirectories ?? []) created.add(directory);
          uploaded.push(result);
        } catch (error) {
          throw batchStopped(error, {
            before: [uploaded.length && `Uploaded ${uploaded.map(item => item.path).join(', ')}.`],
            files: uploaded, relative: file.relative, notAttempted: batch.files.slice(index + 1).map(item => item.relative),
            advice: 'Preview the files that were not uploaded again.'
          });
        }
      }
      return { status: 'uploaded', files: uploaded };
    }, signal);
  }

  // The text of one remote file, read without writing anything locally:
  // the remote version to look at when the local file differs. Only UTF-8
  // text within READ_LIMIT_BYTES; the text is exact, byte order mark and
  // line endings included, so an edit made from it can be uploaded as is.
  async read(relative, signal) {
    relative = safePath(relative, this.config.extra);
    const limit = Math.min(READ_LIMIT_BYTES, this.config.maxBytes);
    const tooLarge = `Remote file is larger than ${limit} bytes, the most remote_read returns; use remote_download.`;
    return this.withClient(async client => {
      const entry = await this.#remoteEntry(client, relative);
      if (!entry) throw new UserError('Remote file does not exist.');
      if (Number.isSafeInteger(entry.size) && entry.size > limit) throw new UserError(tooLarge);
      const chunks = [];
      const remote = await this.#readRemote(client, relative, entry, { destination: chunks, signal, limit, tooLarge });
      const text = decodeText(Buffer.concat(chunks));
      if (text === null) throw new UserError('Remote file is not UTF-8 text; use remote_download.');
      return { path: relative, ...remote, text };
    }, signal);
  }

  // Deletion is off unless REMOTE_ALLOW_DELETE is set. The preview hashes the
  // remote file, and the token deletes only that version of it.
  async previewDelete(relative, signal) {
    if (!this.config.allowDelete) throw new UserError('Remote deletion is disabled; set REMOTE_ALLOW_DELETE=true to enable it.');
    relative = safePath(relative, this.config.extra);
    return this.withClient(async client => {
      const remote = await this.readRemote(client, relative, signal);
      if (!remote) throw new UserError('Remote file does not exist.');
      return { path: relative, ...remote, deleteToken: issue(this.deletions, { relative, ...remote }) };
    }, signal);
  }

  async delete(relative, token, signal) {
    if (!this.config.allowDelete) throw new UserError('Remote deletion is disabled; set REMOTE_ALLOW_DELETE=true to enable it.');
    relative = safePath(relative, this.config.extra);
    return this.#withWrite(() => {
      const preview = redeem(this.deletions, token, relative, 'remote_preview_delete');
      return this.withClient(async client => {
        // Delete only the version the preview showed. Another writer can
        // still change the file between this check and the deletion.
        const current = await this.readRemote(client, relative, signal);
        if (current?.sha256 !== preview.sha256) throw new UserError('Remote file changed since the preview.');
        stopIfCancelled(signal);
        try { await client.remove(relative); }
        catch (error) {
          if (refused(error)) throw new UserError(`The server refused the deletion (${error.code}); ${relative} was not deleted.`, { cause: error });
          throw unconfirmed(error, `Delete could not be confirmed; list the directory of ${relative} before retrying, because the file may be gone.`);
        }
        let remaining;
        try { remaining = await this.entry(client, relative); }
        catch { throw new UserError('Delete was sent, but it could not be confirmed; list the directory before retrying.'); }
        if (remaining) throw new UserError('Remote file is still present after the delete; inspect it before retrying.');
        this.#synced.delete(relative);
        return { path: relative, status: 'deleted', sha256: preview.sha256, bytes: preview.bytes };
      }, signal);
    }, signal);
  }

  // Recovery is explicit because a backup name does not encode its original
  // target, and an upload stage may belong to another process right now.
  // Restoring only to a missing sibling avoids replacing a newer file.
  async previewRecovery(action, leftoverPath, targetPath, signal) {
    const request = recoveryRequest(action, leftoverPath, targetPath, this.config);
    const { relative } = request;
    targetPath = request.targetPath;
    return this.withClient(async client => {
      if (action === 'restore' && await this.entry(client, targetPath)) {
        throw new UserError('The restore target already exists; inspect both files before deciding what to keep.');
      }
      const entry = await this.#remoteEntry(client, relative);
      if (!entry) throw new UserError('The leftover file does not exist.');
      const snapshot = await this.#readRemote(client, relative, entry, { signal });
      return {
        action, leftoverPath: relative, ...(targetPath ? { targetPath } : {}),
        ...snapshot,
        recoveryToken: issue(this.recoveries, { relative, action, targetPath, ...snapshot })
      };
    }, signal);
  }

  async recover(action, leftoverPath, targetPath, token, signal) {
    const request = recoveryRequest(action, leftoverPath, targetPath, this.config);
    const { relative } = request;
    targetPath = request.targetPath;
    return this.#withWrite(() => {
      const preview = redeem(this.recoveries, token, relative, 'remote_preview_recovery');
      if (preview.action !== action || preview.targetPath !== targetPath) {
        throw new UserError('This recovery token is for a different action or target; preview again.');
      }
      return this.withClient(async client => {
        const entry = await this.#remoteEntry(client, relative);
        if (!entry) throw new UserError('The leftover file disappeared since the preview.');
        const current = await this.#readRemote(client, relative, entry, { signal });
        if (current.sha256 !== preview.sha256 || current.bytes !== preview.bytes) {
          throw new UserError('The leftover file changed since the preview.');
        }
        if (action === 'restore' && await this.entry(client, targetPath)) {
          throw new UserError('The restore target appeared since the preview; inspect both files.');
        }
        stopIfCancelled(signal);
        try {
          if (action === 'restore') await client.rename(relative, targetPath, false);
          else await client.remove(relative);
        } catch (error) {
          if (refused(error)) {
            throw new UserError(action === 'restore'
              ? `The server refused the restore (${error.code}); ${relative} was not renamed to ${targetPath}.`
              : `The server refused the removal (${error.code}); ${relative} was not removed.`, { cause: error });
          }
          throw unconfirmed(error, `Recovery could not be confirmed; inspect ${relative}${targetPath ? ` and ${targetPath}` : ''} before retrying.`);
        }
        let remaining;
        let restored;
        try {
          remaining = await this.entry(client, relative);
          if (action === 'restore') {
            const target = await this.#remoteEntry(client, targetPath);
            restored = target ? await this.#readRemote(client, targetPath, target) : null;
          }
        } catch (error) {
          throw new UserError(`Recovery was sent but could not be verified; inspect ${relative}${targetPath ? ` and ${targetPath}` : ''}.`, { cause: error });
        }
        if (remaining || (action === 'restore' && (restored?.sha256 !== preview.sha256 || restored.bytes !== preview.bytes))) {
          throw new UserError(`Recovery did not reach its verified state; inspect ${relative}${targetPath ? ` and ${targetPath}` : ''}.`);
        }
        return {
          status: action === 'restore' ? 'restored' : 'removed', leftoverPath: relative,
          ...(targetPath ? { targetPath } : {}), sha256: preview.sha256, bytes: preview.bytes
        };
      }, signal);
    }, signal);
  }

  async #commitUpload(relative, preview, signal) {
    const local = await this.localFile(relative);
    if (local.sha256 !== preview.localSha256) throw new UserError('Local file changed since the preview.');
    return this.withClient(async client => {
      // Create only the directories the preview showed. If another writer
      // created one since, the approved change no longer applies.
      const missing = await this.#missingDirectories(client, relative);
      if (missing.length !== preview.createDirectories.length || missing.some((directory, i) => directory !== preview.createDirectories[i])) {
        throw new UserError('Remote directories changed since the preview.');
      }
      const created = [];
      try {
        for (const directory of missing) {
          try { await client.mkdir(directory); }
          catch (error) {
            if (refused(error)) throw error;
            throw unconfirmed(error, `Creating remote directory ${directory} could not be confirmed; it may exist now.`);
          }
          created.push(directory);
          this.#verified.get(client)?.add(directory);
        }
      } catch (error) {
        throw await this.#removeCreated(client, created, error);
      }
      let backup;
      let stagedFile;
      let permissionWarning;
      try {
        ({ backup, stagedFile, permissionWarning } = await this.#stageAndRename(client, relative, preview, signal));
      } catch (error) {
        // Nothing was renamed into place, so the new directories hold no file
        // of this upload. Remove them so the remote tree is as it was.
        throw await this.#removeCreated(client, created, error);
      }
      const recovery = backup ? ` The previous version remains at ${backup}.` : '';
      // The staged bytes were verified by hash, and a rename does not change
      // them. Confirm the rename put a file of that size in place; another
      // full read could not exclude a writer that changes it afterwards.
      let uploaded;
      try { uploaded = await this.entry(client, relative); }
      catch { throw new UserError(`Upload rename completed, but verification failed; inspect the remote file before retrying.${recovery}`); }
      if (uploaded?.type !== FileType.File || (Number.isSafeInteger(uploaded.size) && uploaded.size !== stagedFile.bytes)) {
        throw new UserError(`Upload verification failed; inspect the remote file before retrying.${recovery}`);
      }
      this.noteSynced(relative, stagedFile.sha256);
      const warnings = permissionWarning ? [permissionWarning] : [];
      if (backup) {
        try { await client.remove(backup); }
        catch { warnings.push(`Upload succeeded, but the previous version remains at ${backup}; remove it manually.`); }
      }
      const warning = warnings.join(' ');
      return {
        path: relative, status: 'uploaded', ...stagedFile,
        ...(created.length ? { createdDirectories: created } : {}),
        ...(warning ? { warning } : {})
      };
    }, signal);
  }

  // Remove directories this upload created, innermost first. RMD and SFTP
  // rmdir remove only an empty directory, so another writer's files are kept.
  async #removeCreated(client, created, error) {
    for (const directory of created.toReversed()) {
      this.#verified.get(client)?.delete(directory);
      try { await client.rmdir(directory); }
      catch {
        const reason = error instanceof UserError ? error.message : 'Upload failed.';
        return new UserError(`${reason} Created remote directory ${directory} may remain.`, { cause: error });
      }
    }
    return error;
  }

  // A replacement is a new file, so it would get the server's default
  // permissions. Give the staged file the target's permission bits before the
  // rename, so a private file such as a 0600 configuration stays private.
  // Without a target, the file is new: a transport that stages privately
  // names the mode the server gave it at first, and others leave the server's.
  // An FTP listing is the only place its permission bits appear, so the
  // entries read during this upload answer without another LIST, also when
  // they carry none. Other transports ask the server.
  async #setMode(client, relative, target, staged) {
    const modeOf = async ({ relative, entry }) => client.modeFromListing ? client.modeFromListing(entry) : client.mode(relative);
    const mode = target ? await modeOf(target) : client.newFileMode?.(staged.relative) ?? null;
    if (mode === null || mode === await modeOf(staged)) return null;
    try { await client.chmod(staged.relative, mode); }
    catch {
      const octal = mode.toString(8).padStart(3, '0');
      return target
        ? `Upload succeeded, but the server refused to keep the previous permissions (${octal}); check ${relative}.`
        : `Upload succeeded, but the server refused to set the new file's permissions (${octal}); check ${relative}.`;
    }
    return null;
  }

  async #stageAndRename(client, relative, preview, signal) {
    // A listing catches a remote file that appeared, disappeared, or changed
    // size before any bytes are sent. A same-size change is caught by the
    // full comparison right before the rename.
    const current = await this.#remoteEntry(client, relative);
    if ((current === null) !== (preview.remoteSha256 === null) || (current && Number.isSafeInteger(current.size) && current.size !== preview.remoteBytes)) {
      throw new UserError('Remote file changed since the preview.');
    }
    const parent = path.posix.dirname(relative);
    const staged = path.posix.join(parent === '.' ? '' : parent, `.mcp-upload-${randomUUID()}.tmp`);
    try {
      const { handle } = await this.#openLocal(relative);
      if (!handle) throw new UserError('Local file changed during upload.');
      const source = Readable.from(this.#localChunks(handle, { signal }), { objectMode: false });
      try { await client.uploadFrom(source, staged, current ? relative : null); }
      finally {
        source.destroy();
        await handle.close();
      }
      stopIfCancelled(signal);
      const reading = client.stopsReads ? { signal } : {};
      const stagedEntry = await this.#limitStaged(client, relative, current, staged, await this.#remoteEntry(client, staged));
      const stagedFile = stagedEntry ? await this.#readRemote(client, staged, stagedEntry, reading) : null;
      if (stagedFile?.sha256 !== preview.localSha256) throw new UserError('Staged upload verification failed.');
      stopIfCancelled(signal);
      const latestLocal = await this.localFile(relative);
      if (latestLocal.sha256 !== preview.localSha256) throw new UserError('Local file changed during upload.');
      const targetEntry = await this.#remoteEntry(client, relative);
      const latestRemote = targetEntry ? await this.#readRemote(client, relative, targetEntry, reading) : null;
      if ((latestRemote?.sha256 ?? null) !== preview.remoteSha256) throw new UserError('Remote file changed during upload.');
      const permissionWarning = await this.#setMode(client, relative, latestRemote ? { relative, entry: targetEntry } : null, { relative: staged, entry: stagedEntry });
      // The last point to stop at: the rename puts the new file in place.
      stopIfCancelled(signal);
      const backup = await client.rename(staged, relative, latestRemote !== null);
      return { backup, stagedFile, permissionWarning };
    } catch (error) {
      try {
        if (await this.entry(client, staged)) await client.remove(staged);
      } catch {
        const reason = error instanceof UserError ? error.message : 'Upload failed.';
        throw new UserError(`${reason} Temporary remote file may remain at ${staged}.`, { cause: error });
      }
      throw error;
    }
  }

  // An SFTP transport stages a file privately. FTP can change permissions
  // only once the file is there with its content: an empty one made private
  // first could not be written again on a server that forbids overwriting.
  // So limit a staged file that is more open than the one it replaces right
  // after the transfer, before the files are read and compared, and do not
  // put it in place if the server does not allow that. Returns its entry.
  async #limitStaged(client, relative, target, staged, entry) {
    const mode = target && client.modeFromListing ? client.modeFromListing(target) : null;
    // Whether other accounts may read or write what they could not before.
    // Permissions the server does not show count as open to all. It showed
    // those of the target, so it is not one that has none.
    const exposed = item => Boolean((client.modeFromListing(item) ?? 0o066) & ~mode & 0o066);
    if (mode === null || !entry || !exposed(entry)) return entry;
    let refusal;
    try { await client.chmod(staged, mode | 0o600); }
    catch (error) {
      // A reply is a refusal, which the check below reports.
      if (!refused(error)) throw error;
      refusal = error;
    }
    const limited = await this.#remoteEntry(client, staged);
    if (limited && exposed(limited)) {
      throw new UserError(`Upload stopped before replacing ${relative}: other accounts on the server could access the new version, because the server does not let its permissions be limited to the current ones (${mode.toString(8).padStart(3, '0')}). The remote file was not changed.`, { cause: refusal });
    }
    return limited;
  }
}
