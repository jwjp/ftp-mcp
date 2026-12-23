import fs from 'node:fs/promises';
import path from 'node:path';
import { FileType } from 'basic-ftp';
import { byName, hiddenName, LIST_LIMIT, visible } from './listing.js';
import { localPath, safePath, stopIfCancelled, UserError } from './paths.js';

// Same-size file pairs hashed per remote_compare page when hash is true.
export const COMPARE_HASH_LIMIT = 20;
// Directories one recursive remote_compare lists on the remote side per call:
// the way to the start, the start, and the way back to a cursor included.
// Each costs a LIST. A deep start path or cursor may exceed the limit while
// revisiting its ancestors and examining one new directory to move forward.
export const COMPARE_TREE_DIRECTORIES = 50;
// Local files whose sizes a compare asks for at the same time.
const LOCAL_STAT_GROUP = 64;

// Allowed entries of one local directory by name, and how many others it
// has (hidden). The entries are null if the directory does not exist.
// Reading the names is quick; the sizes are what takes time in a large
// directory. `sized` false leaves them out, for fillSizes to fill in
// for the names a caller goes on to use.
async function localEntries({ localRoot, extra }, relative, sized = true) {
  const directory = relative ? await localPath(localRoot, relative, extra) : await fs.realpath(localRoot);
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
    if (hiddenName(relative, dirent.name, extra)) continue;
    entries.set(dirent.name, { type: dirent.isFile() ? 'file' : 'directory', size: null, directory });
  }
  if (sized) await fillSizes(entries, entries.keys());
  return { entries, hidden: dirents.length - entries.size };
}

// Fill in the sizes of the named local files. A directory entry has no
// size, so each file is asked for its own. A group at a time is several
// times faster than one by one, and does not hold a request per file in
// memory, as asking for all at once would.
async function fillSizes(entries, names) {
  const files = [...names].map(name => [name, entries.get(name)]).filter(([, entry]) => entry?.type === 'file');
  for (let start = 0; start < files.length; start += LOCAL_STAT_GROUP) {
    await Promise.all(files.slice(start, start + LOCAL_STAT_GROUP).map(async ([name, entry]) => {
      entry.size = (await fs.lstat(path.join(entry.directory, name))).size;
    }));
  }
}

// The entries of one remote directory that the tools may see, by name, and
// how many others it has (hidden).
async function remoteEntries(client, relative, extra) {
  const entries = new Map();
  const listing = await client.list(relative || '.');
  const shown = visible(relative, listing, extra);
  for (const item of shown) {
    // A directory's listed size (often 4096) says nothing about its contents.
    const directory = item.type === FileType.Directory;
    entries.set(item.name, { type: directory ? 'directory' : 'file', size: !directory && Number.isFinite(item.size) ? item.size : null });
  }
  return { entries, hidden: listing.length - shown.length };
}

// How one name differs between a local and a remote directory, judged by
// type and size alone. Either side may lack the name.
function status(name, mine, theirs) {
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
export async function compareDirectories(workspace, { relative, cursor, hash, recursive, signal }) {
  const { config } = workspace;
  relative = safePath(relative, config.extra, { allowRoot: true });
  // One level deep, a page shows 200 names of a directory that may hold
  // many more, and every page reads the directory again. Only the names
  // on the page then need their sizes.
  const { entries: local, hidden: localStart } = await localEntries(config, relative, recursive);
  return workspace.withClient(async client => {
    const found = relative ? await workspace.entry(client, relative) : { type: FileType.Directory };
    if (found && found.type !== FileType.Directory) throw new UserError('Remote path is not a directory.');
    const { entries: remote, hidden: remoteStart } = found ? await remoteEntries(client, relative, config.extra) : { entries: null, hidden: 0 };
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
      if (entry.localBytes > config.maxBytes) {
        entry.status = 'overLimit';
        return true;
      }
      if (hashed >= COMPARE_HASH_LIMIT) {
        hashLimited = true;
        return false;
      }
      stopIfCancelled(signal);
      hashed++;
      const [localFile, remoteFile] = [await workspace.localFile(child), await workspace.readRemote(client, child, signal)];
      entry.status = localFile.sha256 === remoteFile?.sha256 ? 'same' : 'differs';
      if (entry.status === 'same') workspace.noteSynced(child, localFile.sha256);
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
          const entry = status(name, mine?.get(name), theirs?.get(name));
          if (entry.status === 'both') {
            if (!below) {
              if (directories >= COMPARE_TREE_DIRECTORIES && fresh) return stop(shown);
              fresh = true;
            }
            stopIfCancelled(signal);
            directories++;
            const mineBelow = await localEntries(config, child);
            const theirsBelow = await remoteEntries(client, child, config.extra);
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
      if (local) await fillSizes(local, page);
      for (const name of page) {
        const entry = status(name, local?.get(name), remote?.get(name));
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
