import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { FileType } from 'basic-ftp';
import { DEFAULT_IDLE_TIMEOUT_MS } from './config.js';
import { failureMessage, isRemoteTransferFile, localPath, relativePath, safePath, UserError } from './paths.js';
import { createTransport } from './transports.js';

const CHUNK_BYTES = 64 * 1024;
const LOCAL_HASH_CHUNK_BYTES = 1024 * 1024;
export const LIST_LIMIT = 200;
// Same-size file pairs hashed per remote_compare page when hash is true.
export const COMPARE_HASH_LIMIT = 20;
// Directories one recursive remote_compare lists on the remote side per call:
// the way to the start, the start, and the way back to a cursor included.
// Each costs a LIST. A deep start path or cursor may exceed the limit while
// revisiting its ancestors and examining one new directory to move forward.
export const COMPARE_TREE_DIRECTORIES = 50;
// Files one remote_preview_upload_batch may name. Each is read in full on
// both sides, so the limit bounds how long one call can take.
export const UPLOAD_BATCH_LIMIT = 20;
// The most remote_read returns. A tool result goes into the conversation:
// Claude Code warns above 10,000 tokens and stops at 25,000 by default, and
// 64 KiB of code or of Korean text stays below that.
export const READ_LIMIT_BYTES = 64 * 1024;
// Local files whose sizes a compare asks for at the same time.
const LOCAL_STAT_GROUP = 64;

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

// A client that gave up on a call, or whose user stopped it, gets no answer
// to it and may go on to try again. Stop then, but only before a change takes
// effect: cutting such a request off would leave its result unknown. A
// transfer is stopped in a way that keeps the connection that cleans up.
function stopIfCancelled(signal) {
  if (signal?.aborted) throw new UserError('Cancelled by the client.');
}

const byName = (a, b) => a < b ? -1 : Number(a > b);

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

  // The entries of a listing of `relative` that the tools may see. The rest
  // are symlinks, excluded entries, and names the tools do not accept.
  #visible(relative, listing) {
    return listing.filter(item => !item.name.includes('/') && item.type !== FileType.SymbolicLink && !safeExcluded(relative, item.name, this.config.extra));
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
      const visible = this.#visible(relative, listing);
      // Counted for the whole directory, like the leftovers, on every page.
      // Without it a file the tools cannot show looks like one that is gone.
      const hidden = listing.length - visible.length - leftovers.length;
      const allowed = visible.filter(item => item.name > cursor).sort((a, b) => byName(a.name, b.name));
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

  // Allowed entries of one local directory by name, and how many others it
  // has (hidden). The entries are null if the directory does not exist.
  // Reading the names is quick; the sizes are what takes time in a large
  // directory. `sized` false leaves them out, for #localSizes to fill in
  // for the names a caller goes on to use.
  async #localEntries(relative, sized = true) {
    const directory = relative ? await localPath(this.config.localRoot, relative, this.config.extra) : await fs.realpath(this.config.localRoot);
    let dirents;
    try { dirents = await fs.readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if (error.code === 'ENOENT') return { entries: null, hidden: 0 };
      if (error.code === 'ENOTDIR') throw new UserError('Local path is not a directory.');
      throw error;
    }
    // Symlinks and special files are never transferred, so they are not compared.
    const entries = new Map();
    for (const dirent of dirents) {
      if (!dirent.isFile() && !dirent.isDirectory()) continue;
      if (safeExcluded(relative, dirent.name, this.config.extra)) continue;
      entries.set(dirent.name, { type: dirent.isFile() ? 'file' : 'directory', size: null, directory });
    }
    if (sized) await this.#localSizes(entries, entries.keys());
    return { entries, hidden: dirents.length - entries.size };
  }

  // Fill in the sizes of the named local files. A directory entry has no
  // size, so each file is asked for its own. A group at a time is several
  // times faster than one by one, and does not hold a request per file in
  // memory, as asking for all at once would.
  async #localSizes(entries, names) {
    const files = [...names].map(name => [name, entries.get(name)]).filter(([, entry]) => entry?.type === 'file');
    for (let start = 0; start < files.length; start += LOCAL_STAT_GROUP) {
      await Promise.all(files.slice(start, start + LOCAL_STAT_GROUP).map(async ([name, entry]) => {
        entry.size = (await fs.lstat(path.join(entry.directory, name))).size;
      }));
    }
  }

  // The entries of one remote directory that the tools may see, by name, and
  // how many others it has (hidden).
  async #remoteEntries(client, relative) {
    const entries = new Map();
    const listing = await client.list(relative || '.');
    const visible = this.#visible(relative, listing);
    for (const item of visible) {
      // A directory's listed size (often 4096) says nothing about its contents.
      const directory = item.type === FileType.Directory;
      entries.set(item.name, { type: directory ? 'directory' : 'file', size: !directory && Number.isFinite(item.size) ? item.size : null });
    }
    return { entries, hidden: listing.length - visible.length };
  }

  // How one name differs between a local and a remote directory, judged by
  // type and size alone. Either side may lack the name.
  #status(name, mine, theirs) {
    const entry = { name, type: (mine ?? theirs).type, status: null, localBytes: mine?.size ?? null, remoteBytes: theirs?.size ?? null };
    if (!theirs) entry.status = 'localOnly';
    else if (!mine) entry.status = 'remoteOnly';
    else if (mine.type !== theirs.type) { entry.type = 'mixed'; entry.status = 'typeDiffers'; }
    else if (mine.type === 'directory') entry.status = 'both';
    else if (theirs.size === null || mine.size !== theirs.size) entry.status = theirs.size === null ? 'sizeUnknown' : 'sizeDiffers';
    else entry.status = 'sameSize';
    return entry;
  }

  // Compare one local directory with its remote counterpart. It reads
  // listings, and with hash also the contents of same-size files. One level
  // deep it reports every entry, in pages. With recursive it also descends
  // into directories that exist on both sides and reports only what differs.
  // A page's cursor is the last name it showed. A recursive call's cursor is
  // the path it stopped in front of, which the next call examines first.
  async compare(relative = '', cursor = '', hash = false, recursive = false, signal) {
    relative = safePath(relative, this.config.extra, { allowRoot: true });
    // One level deep, a page shows 200 names of a directory that may hold
    // many more, and every page reads the directory again. Only the names
    // on the page then need their sizes.
    const { entries: local, hidden: localStart } = await this.#localEntries(relative, recursive);
    return this.withClient(async client => {
      const found = relative ? await this.entry(client, relative) : { type: FileType.Directory };
      if (found && found.type !== FileType.Directory) throw new UserError('Remote path is not a directory.');
      const { entries: remote, hidden: remoteStart } = found ? await this.#remoteEntries(client, relative) : { entries: null, hidden: 0 };
      // Entries the tools cannot show, so that a side which lacks a name is
      // not taken to lack the file. One level deep they are those of the
      // directory, on every page. A recursive call adds up the directories
      // it examines for the first time, so that the calls of one compare
      // count each directory once.
      const counted = !recursive || !cursor;
      let localHidden = counted ? localStart : 0;
      let remoteHidden = counted ? remoteStart : 0;
      const sorted = (mine, theirs) => [...new Set([...(mine?.keys() ?? []), ...(theirs?.keys() ?? [])])].sort(byName);
      let hashed = 0;
      let hashLimited = false;
      // Same-size files a recursive call without hash left out of its result.
      let sameSizeSkipped = 0;
      // Read both copies of a same-size file, while the hash budget lasts.
      // False if the file was left unread because the budget is spent. A file
      // over REMOTE_MAX_FILE_BYTES is never read: it becomes overLimit, and
      // since a later call would not read it either, it costs no budget and
      // is no reason to stop.
      const settle = async (entry, child) => {
        if (!hash || entry.status !== 'sameSize') return true;
        if (entry.localBytes > this.config.maxBytes) {
          entry.status = 'overLimit';
          return true;
        }
        if (hashed >= COMPARE_HASH_LIMIT) {
          hashLimited = true;
          return false;
        }
        stopIfCancelled(signal);
        hashed++;
        const [localFile, remoteFile] = [await this.localFile(child), await this.readRemote(client, child, signal)];
        entry.status = localFile.sha256 === remoteFile?.sha256 ? 'same' : 'differs';
        return true;
      };
      const entries = [];
      let truncated = false;
      let nextCursor = null;
      if (recursive) {
        // Finding the start took one listing for each part of its path. The
        // directories that lead back to the cursor are listed again, to go on
        // with what follows the cursor in each. Both count like any other.
        // `fresh` says this call examined something an earlier one had not:
        // until then no limit stops it, so that a start or a cursor deeper
        // than the directory limit still moves forward.
        let directories = 1 + (relative ? relative.split('/').length : 0);
        let fresh = false;
        const stop = shown => {
          truncated = true;
          nextCursor = shown;
        };
        // Depth first in name order, so the result reads like a sorted tree
        // and a path says where a call stopped. `resume` is what is left of
        // the cursor below this directory: names before its first part were
        // examined by an earlier call.
        const walk = async (prefix, mine, theirs, resume) => {
          for (const name of sorted(mine, theirs)) {
            if (resume && name < resume[0]) continue;
            const below = resume && name === resume[0] && resume.length > 1 ? resume.slice(1) : null;
            resume = null;
            const shown = prefix ? `${prefix}/${name}` : name;
            const child = relative ? `${relative}/${shown}` : shown;
            const entry = this.#status(name, mine?.get(name), theirs?.get(name));
            if (entry.status === 'both') {
              if (!below) {
                if (directories >= COMPARE_TREE_DIRECTORIES && fresh) return stop(shown);
                fresh = true;
              }
              stopIfCancelled(signal);
              directories++;
              const mineBelow = await this.#localEntries(child);
              const theirsBelow = await this.#remoteEntries(client, child);
              if (!below) {
                localHidden += mineBelow.hidden;
                remoteHidden += theirsBelow.hidden;
              }
              await walk(shown, mineBelow.entries, theirsBelow.entries, below);
              if (truncated) return;
            } else {
              if (!await settle(entry, child)) return stop(shown);
              fresh = true;
              if (entry.status === 'same') continue;
              // Without hash a same-size file is taken as unchanged and only
              // counted. With hash none is left sameSize: one too large to
              // read is reported as overLimit.
              if (entry.status === 'sameSize') {
                sameSizeSkipped++;
                continue;
              }
              if (entries.length >= LIST_LIMIT) return stop(shown);
              entries.push({ ...entry, name: shown });
            }
          }
        };
        await walk('', local, remote, cursor ? cursor.split('/') : null);
      } else {
        const names = sorted(local, remote).filter(name => name > cursor);
        const page = names.slice(0, LIST_LIMIT);
        truncated = names.length > LIST_LIMIT;
        nextCursor = truncated ? page.at(-1) : null;
        if (local) await this.#localSizes(local, page);
        for (const name of page) {
          const entry = this.#status(name, local?.get(name), remote?.get(name));
          // The page ends in front of the first file the budget left unread,
          // so its cursor leads the next call to that file. A page ending
          // there would otherwise show it as sameSize with no way forward.
          if (!await settle(entry, relative ? `${relative}/${name}` : name)) {
            truncated = true;
            nextCursor = entries.at(-1).name;
            break;
          }
          entries.push(entry);
        }
      }
      return {
        path: relative,
        localExists: local !== null,
        remoteExists: remote !== null,
        entries,
        truncated,
        nextCursor,
        // An empty result then says how much of it rests on sizes alone.
        ...(recursive && !hash ? { sameSizeSkipped } : {}),
        ...(hash ? { hashLimited } : {}),
        ...(localHidden ? { localHidden } : {}),
        ...(remoteHidden ? { remoteHidden } : {})
      };
    }, signal);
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

  async localFile(relative) {
    const { file, handle, mode } = await this.#openLocal(relative);
    if (!handle) return { file, sha256: null };
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      for await (const chunk of this.#localChunks(handle, { reuseBuffer: true })) {
        hash.update(chunk);
        bytes += chunk.length;
      }
    } finally {
      await handle.close();
    }
    return { file, sha256: hash.digest('hex'), bytes, mode };
  }

  async download(relative, expectedLocalSha256, signal) {
    relative = safePath(relative, this.config.extra);
    return this.#withWrite(() => this.withClient(async client => {
      const entry = await this.#remoteEntry(client, relative);
      if (!entry) throw new UserError('Remote file does not exist.');
      const local = await this.localFile(relative);
      if (local.sha256 !== null && expectedLocalSha256 !== local.sha256) {
        // A listed size other than the local one settles that the files
        // differ, without reading the remote file. A listing that is wrong
        // costs the caller a second call and nothing else: the local file is
        // replaced only by a transfer that was read and compared in full.
        if (Number.isSafeInteger(entry.size) && entry.size !== local.bytes) {
          throw new UserError(`Local file differs. Its SHA-256 is ${local.sha256}; replacing it discards the local changes. Tell the user, and pass this hash as expectedLocalSha256 only once they agree.`);
        }
        const remote = await this.#readRemote(client, relative, entry, { signal });
        const latest = await this.localFile(relative);
        if (latest.sha256 === remote.sha256) return { path: relative, status: 'unchanged', ...remote };
        if (latest.sha256 === null) throw new UserError('Local file changed during download; retry after reviewing it.');
        throw new UserError(`Local file differs. Its SHA-256 is ${latest.sha256}; replacing it discards the local changes. Tell the user, and pass this hash as expectedLocalSha256 only once they agree.`);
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
          unchanged = { path: relative, status: 'unchanged', ...remote };
        } else {
          if (latest.sha256 !== local.sha256) {
            throw new UserError('Local file changed during download; retry after reviewing it.');
          }
          stopIfCancelled(signal);
          if (latest.mode !== undefined && process.platform !== 'win32') await fs.chmod(temp, latest.mode);
          await fs.rename(temp, local.file);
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
    }, signal), signal);
  }

  async previewUpload(relative, signal) {
    relative = safePath(relative, this.config.extra);
    const local = await this.#uploadSource(relative);
    return this.withClient(async client => {
      const { changed, record, shown } = await this.#preview(client, relative, local, signal);
      return { ...shown, uploadToken: changed ? issue(this.previews, record) : null };
    }, signal);
  }

  // The local file an upload preview is about. On a file system that ignores
  // case, INDEX.php opens index.php, and the upload would create a second
  // file under the wrong name on a server that does not.
  async #uploadSource(relative) {
    const local = await this.localFile(relative);
    if (local.sha256 === null) throw new UserError('Local file does not exist.');
    const base = await fs.realpath(this.config.localRoot);
    const actual = path.relative(base, await fs.realpath(local.file)).split(path.sep).join('/');
    if (actual !== relative && actual.toLowerCase() === relative.toLowerCase()) {
      throw new UserError(`The local file is named ${actual}; use that spelling.`);
    }
    return local;
  }

  // What an upload of one file would do, as stored for the upload (record)
  // and as returned to the caller (shown).
  async #preview(client, relative, local, signal) {
    // A file in a new remote directory has no remote version yet. The
    // directories are created only by the approved upload.
    const createDirectories = await this.#missingDirectories(client, relative);
    const remote = createDirectories.length ? null : await this.readRemote(client, relative, signal);
    const localSha256 = local.sha256;
    const remoteSha256 = remote?.sha256 ?? null;
    const remoteBytes = remote?.bytes ?? null;
    const changed = localSha256 !== remoteSha256;
    return {
      changed,
      record: { relative, localSha256, remoteSha256, remoteBytes, createDirectories },
      shown: { path: relative, changed, localSha256, remoteSha256, localBytes: local.bytes, remoteBytes, createDirectories }
    };
  }

  // Preview several named files and issue one token for those that differ.
  async previewUploadBatch(paths, signal) {
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > UPLOAD_BATCH_LIMIT) {
      throw new UserError(`Name between 1 and ${UPLOAD_BATCH_LIMIT} files.`);
    }
    const relatives = paths.map(item => safePath(item, this.config.extra));
    if (new Set(relatives).size !== relatives.length) throw new UserError('Name each file once.');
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
  // complete uploads and stay. The error says so in words and, as details,
  // in the shape of a result, so a client need not take paths out of a
  // sentence.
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
          const reason = error instanceof UserError ? error.message : failureMessage(error);
          const before = uploaded.length ? `Uploaded ${uploaded.map(item => item.path).join(', ')}. ` : '';
          const rest = batch.files.slice(index + 1).map(item => item.relative);
          const after = rest.length ? ` Not attempted: ${rest.join(', ')}.` : '';
          const stopped = new UserError(`${before}${file.relative} failed: ${reason}${after} Preview the files that were not uploaded again.`, { cause: error });
          stopped.details = { status: 'stopped', files: uploaded, failed: { path: file.relative, reason }, notAttempted: rest };
          throw stopped;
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
      const data = Buffer.concat(chunks);
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); }
      catch { text = null; }
      if (text === null || text.includes(String.fromCharCode(0))) throw new UserError('Remote file is not UTF-8 text; use remote_download.');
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
        await client.remove(relative);
        let remaining;
        try { remaining = await this.entry(client, relative); }
        catch { throw new UserError('Delete was sent, but it could not be confirmed; list the directory before retrying.'); }
        if (remaining) throw new UserError('Remote file is still present after the delete; inspect it before retrying.');
        return { path: relative, status: 'deleted', sha256: preview.sha256, bytes: preview.bytes };
      }, signal);
    }, signal);
  }

  // Recovery is explicit because a backup name does not encode its original
  // target, and an upload stage may belong to another process right now.
  // Restoring only to a missing sibling avoids replacing a newer file.
  async previewRecovery(action, leftoverPath, targetPath, signal) {
    const { relative, kind } = recoveryPath(leftoverPath, this.config.extra);
    if (action === 'restore') {
      if (kind !== 'backup') throw new UserError('Only a backup file can be restored.');
      targetPath = safePath(targetPath, this.config.extra);
      if (path.posix.dirname(targetPath) !== path.posix.dirname(relative)) {
        throw new UserError('Restore a backup only to a file in its own directory.');
      }
    } else if (action === 'remove') {
      if (!this.config.allowDelete) throw new UserError('Remote cleanup is disabled; set REMOTE_ALLOW_DELETE=true to enable it.');
      if (kind !== 'upload') throw new UserError('A backup may be the only copy of the previous file; restore it or inspect it with another client.');
      if (targetPath !== undefined) throw new UserError('Do not name a target when removing an upload temporary file.');
    } else throw new UserError('Choose restore or remove for recovery.');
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
        recoveryToken: issue(this.recoveries, { relative, action, targetPath: targetPath ?? null, ...snapshot })
      };
    }, signal);
  }

  async recover(action, leftoverPath, targetPath, token, signal) {
    const { relative, kind } = recoveryPath(leftoverPath, this.config.extra);
    if (action === 'restore') {
      if (kind !== 'backup') throw new UserError('Only a backup file can be restored.');
      targetPath = safePath(targetPath, this.config.extra);
      if (path.posix.dirname(targetPath) !== path.posix.dirname(relative)) throw new UserError('Restore a backup only to a file in its own directory.');
    } else if (action === 'remove') {
      if (!this.config.allowDelete) throw new UserError('Remote cleanup is disabled; set REMOTE_ALLOW_DELETE=true to enable it.');
      if (kind !== 'upload') throw new UserError('A backup may be the only copy of the previous file; restore it or inspect it with another client.');
      if (targetPath !== undefined) throw new UserError('Do not name a target when removing an upload temporary file.');
    } else throw new UserError('Choose restore or remove for recovery.');
    return this.#withWrite(() => {
      const preview = redeem(this.recoveries, token, relative, 'remote_preview_recovery');
      if (preview.action !== action || preview.targetPath !== (targetPath ?? null)) {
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
          // A numeric code is the server's own reply, so nothing happened.
          // Anything else, such as a lost connection, leaves that unknown.
          if (typeof error?.code === 'number') {
            throw new UserError(action === 'restore'
              ? `The server refused the restore (${error.code}); ${relative} was not renamed to ${targetPath}.`
              : `The server refused the removal (${error.code}); ${relative} was not removed.`, { cause: error });
          }
          throw new UserError(`Recovery could not be confirmed; inspect ${relative}${targetPath ? ` and ${targetPath}` : ''} before retrying.`, { cause: error });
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
          await client.mkdir(directory);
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
      if (typeof error?.code !== 'number') throw error;
      refusal = error;
    }
    const limited = await this.#remoteEntry(client, staged);
    if (limited && exposed(limited)) {
      throw new UserError(`Upload stopped before replacing ${relative}: other accounts on the server could access the new version, because the server does not let its permissions be limited to the current ones (${mode.toString(8).padStart(3, '0')}). The remote file was not changed.`, { cause: refusal });
    }
    return limited;
  }
}

function safeExcluded(parent, name, extra) {
  try {
    safePath(parent ? `${parent}/${name}` : name, extra);
    return false;
  } catch {
    return true;
  }
}
