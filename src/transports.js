import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Client as FtpClient, FileType } from 'basic-ftp';
import SftpClient from 'ssh2-sftp-client';
import { DEFAULT_FTP_TIMEOUT_MS, DEFAULT_SFTP_TIMEOUT_MS } from './config.js';
import { hostKeyAlgorithms } from './known-hosts.js';
import { UserError } from './paths.js';

// How long a reused idle connection may take to answer a keepalive check
// before it is closed and replaced.
export const PING_TIMEOUT_MS = 5_000;

// An SFTP upload asks for a file anyone may read and write, as other clients
// do, and the server's umask takes away what its administrator does not
// allow. The mode the server then reports is the one a new file ends up with.
// Until the rename the staged file is private, so other accounts on the
// server cannot read a replacement for a private file while it is uploaded
// and verified.
export const SFTP_CREATE_MODE = 0o666;
export const SFTP_STAGE_MODE = 0o600;

// A transfer that waits for each reply before its next request moves one
// piece per round trip, which is slow on a distant server however fast the
// line is. Keep several requests under way instead. Every SFTP server has to
// accept 32 KiB in one request, and OpenSSH's own sftp keeps 64 of them
// outstanding, so this asks less of a server than that does.
export const SFTP_PIECE_BYTES = 32 * 1024;
export const SFTP_REQUESTS = 32;

// Node.js TLS verification failures, such as DEPTH_ZERO_SELF_SIGNED_CERT,
// CERT_HAS_EXPIRED, or ERR_TLS_CERT_ALTNAME_INVALID.
const TLS_TRUST_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)/u;

// Connection failures the user can fix get a message that says how. Other
// errors keep their generic handling, which shows only a code.
function ftpAccessError(error) {
  if (error?.code === 530) return new UserError('FTP login failed (530). Check REMOTE_USER and REMOTE_PASSWORD.', { cause: error });
  if (typeof error?.code === 'string' && TLS_TRUST_ERROR.test(error.code)) {
    return new UserError(`The FTPS server's certificate could not be verified (${error.code}). If it is signed by a private CA, point NODE_EXTRA_CA_CERTS at that CA, or run Node.js with --use-system-ca. Certificate checks cannot be turned off.`, { cause: error });
  }
  return error;
}

// `presented` is the fingerprint of the key the server showed, if it got
// that far.
function sftpAccessError(error, config, presented) {
  const message = String(error?.message ?? '');
  if (message.includes('Host denied')) {
    const intercepted = 'a mismatch can mean the connection is being intercepted.';
    if (config.sftpHostKeySha256) {
      return new UserError(`The SFTP server's host key does not match SFTP_HOST_KEY_SHA256. Confirm the fingerprint through your hosting provider before changing it; ${intercepted}`, { cause: error });
    }
    if (config.sftpKnownHostKeys?.length) {
      return new UserError(`The SFTP server's host key does not match the one recorded for ${config.host} in ~/.ssh/known_hosts. Confirm the server's fingerprint through your hosting provider before trusting it; ${intercepted}`, { cause: error });
    }
    const shown = presented ? ` The server presented SHA256:${presented}.` : '';
    return new UserError(`No trusted host key for ${config.host}: SFTP_HOST_KEY_SHA256 is not set, and ~/.ssh/known_hosts has no key for this server.${shown} Confirm the fingerprint through your hosting provider, then set SFTP_HOST_KEY_SHA256 to it, or connect once with ssh to record it.`, { cause: error });
  }
  if (error?.level === 'client-authentication' || message.includes('authentication methods failed')) {
    return new UserError(`SFTP login failed. Check REMOTE_USER and REMOTE_PASSWORD, or SFTP_PRIVATE_KEY_FILE and SFTP_PASSPHRASE.${config.sftpAgent ? ' For SFTP_AGENT, check with ssh-add -l that the agent holds a key the server accepts.' : ''}`, { cause: error });
  }
  return error;
}

// The login methods to try, in order, as ssh2 asks for the next one with the
// methods the server still accepts. Some servers take a password only as the
// answer to a keyboard-interactive prompt. That is tried only if the server
// does not offer the plain method: otherwise it has just refused the same
// password, and a second attempt could lock the account.
export function authMethods({ password, sftpPrivateKeyFile, sftpAgent }) {
  const methods = ['none'];
  if (password) methods.push('password');
  if (sftpPrivateKeyFile) methods.push('publickey');
  if (sftpAgent) methods.push('agent');
  if (password) methods.push('keyboard-interactive');
  let offered = null;
  return accepted => {
    offered ??= accepted;
    const method = methods.shift();
    if (method !== 'keyboard-interactive') return method ?? false;
    return offered?.includes(method) && !offered.includes('password') ? method : false;
  };
}

// Answers a prompt with the password once, if it asks for one hidden value.
// Anything else, such as a one-time code, is not known here and stays empty.
export function passwordPrompt(password) {
  let answered = false;
  return (_name, _instructions, _language, prompts, finish) => {
    const asked = !answered && prompts.length === 1 && !prompts[0].echo;
    if (asked) answered = true;
    finish(prompts.map(() => asked ? password : ''));
  };
}

// What an MLST reply says about one path, in the shape of a listing entry,
// or null when it does not settle the question. Only a plain file or
// directory is taken from it: a link, a type spelled some other way, or a
// file without its size or permission bits is left to the listing, which
// the rest of the workspace already relies on for those.
export function mlstEntry(message, name) {
  // RFC 3659: the entry line starts with a space, then facts, each ending
  // in ";", then a space and the path. A fact's value cannot hold ";", so
  // the first "; " ends the facts, whatever the path contains.
  const line = String(message ?? '').split(/\r?\n/u).find(item => item.startsWith(' '));
  const end = line?.indexOf('; ') ?? -1;
  if (end < 0) return null;
  const facts = new Map();
  for (const fact of line.slice(1, end).split(';')) {
    const split = fact.indexOf('=');
    const key = fact.slice(0, split).toLowerCase();
    if (split > 0 && !facts.has(key)) facts.set(key, fact.slice(split + 1));
  }
  const type = facts.get('type')?.toLowerCase();
  const mode = facts.get('unix.mode');
  if (!/^[0-7]{3,4}$/u.test(mode ?? '')) return null;
  const bits = parseInt(mode, 8);
  const permissions = { user: (bits >> 6) & 7, group: (bits >> 3) & 7, world: bits & 7 };
  const modify = facts.get('modify')?.match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/u);
  const modifiedAt = modify ? new Date(Date.UTC(modify[1], modify[2] - 1, modify[3], modify[4], modify[5], modify[6])) : undefined;
  if (type === 'dir' || type === 'cdir') return { name, type: FileType.Directory, size: NaN, modifiedAt, permissions };
  if (type !== 'file' || !/^\d+$/u.test(facts.get('size') ?? '')) return null;
  return { name, type: FileType.File, size: Number(facts.get('size')), modifiedAt, permissions };
}

export class FtpTransport {
  // False once the server said it does not know MLST.
  #mlst = true;

  constructor(config, client = new FtpClient(config.ftpTimeoutMs ?? DEFAULT_FTP_TIMEOUT_MS)) {
    this.config = config;
    this.client = client;
  }
  async access() {
    const { host, port, user, password, secure } = this.config;
    try {
      await this.client.access({
        host, port, user, password, secure,
        secureOptions: secure ? { rejectUnauthorized: true, ...(isIP(host) ? {} : { servername: host }) } : undefined
      });
    } catch (error) {
      throw ftpAccessError(error);
    }
  }
  async cd(root) { await this.client.cd(root); }
  async ping() {
    if (this.client.closed) throw new Error('FTP connection is closed.');
    // A connection dropped silently by a firewall or NAT would otherwise wait
    // for FTP_TIMEOUT_MS before the caller gets a new connection.
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        this.client.close();
        reject(new Error('FTP keepalive check timed out.'));
      }, PING_TIMEOUT_MS);
    });
    try { await Promise.race([this.client.send('NOOP'), expired]); }
    finally { clearTimeout(timer); }
  }
  async list(relative) { return this.client.list(relative); }
  // What a listing would say about one path. MLST asks over the control
  // connection alone, in one round trip; a LIST opens a data connection
  // and brings every other entry of the directory with it. A server without
  // MLST, a refusal, or an answer that does not settle the question leaves
  // it to the listing, as before.
  async lookup(relative) {
    const name = path.posix.basename(relative);
    if (this.#mlst) {
      try {
        const found = mlstEntry((await this.client.send(`MLST ${relative}`))?.message, name);
        if (found) return found;
      } catch (error) {
        // A reply from the server leaves the connection usable. Anything
        // else, such as a closed connection, is not the lookup's to settle.
        if (typeof error?.code !== 'number') throw error;
        // 500: unknown command. 502: not implemented.
        if (error.code === 500 || error.code === 502) this.#mlst = false;
      }
    }
    return (await this.client.list(path.posix.dirname(relative))).find(item => item.name === name) ?? null;
  }
  async downloadTo(local, relative) { await this.client.downloadTo(local, relative); }
  async uploadFrom(source, relative) { await this.client.uploadFrom(source, relative); }
  async rename(from, to, replace) {
    if (!replace) {
      await this.client.rename(from, to);
      return null;
    }
    // Renaming over the target keeps its name present throughout, on servers
    // that allow it. The two commands of a rename are sent separately, as
    // basic-ftp's rename() sends them, to tell which one the server refused.
    let refusedTarget = false;
    try {
      await this.client.send(`RNFR ${await this.client.protectWhitespace(from)}`);
      refusedTarget = true;
      await this.client.send(`RNTO ${await this.client.protectWhitespace(to)}`);
      return null;
    } catch (error) {
      // A numeric code is the server's own reply, so the rename did not
      // happen. Anything else, such as a timeout, leaves the result unknown.
      if (typeof error?.code !== 'number') {
        throw new UserError(`FTP replacement could not be confirmed; inspect ${to} before retrying.`, { cause: error });
      }
      // Only a permanent refusal of RNTO suggests that the server does not
      // rename over an existing file. A refused RNFR is about the staged
      // file, and 4xx is a temporary condition, such as a busy file or a
      // closing connection. Moving the original aside would not help either.
      if (!refusedTarget || error.code < 500) {
        throw new UserError(`The FTP server rejected the rename (${error.code}); ${to} was not replaced.`, { cause: error });
      }
    }
    // The server refused, most often because it does not rename over an
    // existing file. Moving the original aside first works there, at the cost
    // of a brief interval without the target name. Keep the original under a
    // backup name until the staged file takes its place.
    const parent = path.posix.dirname(to);
    const backup = path.posix.join(parent === '.' ? '' : parent, `.mcp-backup-${randomUUID()}.tmp`);
    try { await this.client.rename(to, backup); }
    catch (error) {
      // A lost reply can leave the original under its backup name.
      throw new UserError(`Could not confirm the FTP backup move; check ${to} and ${backup} before retrying.`, { cause: error });
    }
    try {
      await this.client.rename(from, to);
    } catch (error) {
      let targetPresent;
      try {
        const destination = path.posix.basename(to).toLowerCase();
        const entries = await this.client.list(parent);
        // The rename reply may have been lost, or another writer may have
        // created the target. Preserve both files if the target is present.
        targetPresent = entries.some(entry => entry.name.toLowerCase() === destination);
        if (!targetPresent) await this.client.rename(backup, to);
      } catch {
        throw new UserError(`Upload replacement failed; inspect ${to} and ${backup} before retrying.`, { cause: error });
      }
      if (targetPresent) {
        throw new UserError(`Upload replacement could not be confirmed; inspect ${to} and ${backup} before retrying.`, { cause: error });
      }
      throw error;
    }
    return backup;
  }
  async remove(relative) { await this.client.remove(relative); }
  // MKD and RMD act on one directory: no parents are created, and only an
  // empty directory is removed.
  async mkdir(relative) { await this.client.send(`MKD ${relative}`); }
  async rmdir(relative) { await this.client.removeEmptyDir(relative); }
  // Permission bits from a Unix-style listing entry, or null when the server
  // does not report them (as Windows FTP servers do not). The listing is the
  // only source of FTP permissions, so an entry without them means there are
  // none to keep, and asking again would get the same answer.
  modeFromListing(entry) {
    const permissions = entry?.permissions;
    if (!permissions) return null;
    return (permissions.user << 6) | (permissions.group << 3) | permissions.world;
  }
  // SITE CHMOD is a common extension, not part of the FTP standard.
  async chmod(relative, mode) { await this.client.send(`SITE CHMOD ${mode.toString(8).padStart(3, '0')} ${relative}`); }
  async close() { this.client.close(); }
}

export class SftpTransport {
  // A download whose destination fails leaves the connection usable.
  stopsReads = true;
  #timeoutError = null;
  // The last staged upload and the mode the server first gave its file.
  #created = null;

  constructor(config, client = new SftpClient('ftp-workspace-mcp', { error() {}, end() {}, close() {} })) {
    this.config = config;
    this.client = client;
    this.root = null;
  }

  // The timeout measures inactivity. A transfer passes `progress` a callback
  // to call for each chunk, so a large file that keeps moving is not cut off
  // while a stalled request still is.
  async #run(operation, action, limitMs = Infinity) {
    if (this.#timeoutError) throw this.#timeoutError;
    const timeoutMs = Math.min(this.config.sftpTimeoutMs ?? DEFAULT_SFTP_TIMEOUT_MS, limitMs);
    let timer;
    let settled = false;
    let expire;
    const deadline = new Promise((_, reject) => { expire = reject; });
    const progress = () => {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        this.#timeoutError = new UserError(`SFTP ${operation} timed out after ${timeoutMs} ms without progress. The connection was closed.`);
        expire(this.#timeoutError);
        // ssh2-sftp-client.end() waits for the close event. Destroy the
        // underlying SSH connection so a stalled request cannot keep it open.
        this.client.client.destroy();
      }, timeoutMs);
    };
    progress();
    try { return await Promise.race([deadline, action(progress)]); }
    finally {
      settled = true;
      clearTimeout(timer);
    }
  }

  async access() {
    const pinned = this.config.sftpHostKeySha256;
    const known = this.config.sftpKnownHostKeys ?? [];
    const trusted = pinned ? [pinned] : known.map(key => key.sha256);
    let presented;
    const config = {
      host: this.config.host, port: this.config.port, username: this.config.user,
      readyTimeout: this.config.sftpTimeoutMs ?? DEFAULT_SFTP_TIMEOUT_MS,
      hostVerifier: key => {
        presented = createHash('sha256').update(key).digest('base64').replace(/=+$/u, '');
        return trusted.includes(presented);
      }
    };
    // A server offers one host key, of the first type both sides support.
    // Ask for the types known_hosts has, or a server with several keys could
    // present one the file does not list.
    const serverHostKey = pinned ? undefined : hostKeyAlgorithms(known);
    if (serverHostKey) config.algorithms = { serverHostKey };
    if (this.config.password) config.password = this.config.password;
    if (this.config.sftpPrivateKeyFile) {
      config.privateKey = await fs.readFile(this.config.sftpPrivateKeyFile);
      if (this.config.sftpPassphrase) config.passphrase = this.config.sftpPassphrase;
    }
    config.authHandler = authMethods(this.config);
    if (config.password) {
      config.tryKeyboard = true;
      this.client.on?.('keyboard-interactive', passwordPrompt(config.password));
    }
    let agentError;
    if (this.config.sftpAgent) {
      // The agent signs the login. It is never forwarded to the server.
      config.agent = this.config.sftpAgent;
      this.client.on?.('error', error => { if (error?.level === 'agent') agentError = error; });
    }
    try { await this.#run('connection', () => this.client.connect(config)); }
    catch (error) {
      if (agentError) throw new UserError('The SSH agent named by SFTP_AGENT did not answer. Check that it is running and that this server may use it.', { cause: agentError });
      throw sftpAccessError(error, this.config, presented);
    }
    // Without its optional native build, ssh2 hands a packet to the socket
    // in several small writes. TCP then holds the later ones back until the
    // server acknowledges the first, which a server may put off for 40 ms:
    // on every request, and on every chunk of a transfer.
    this.client.client.setNoDelay(true);
  }
  async cd(root) {
    if (await this.#run('root check', () => this.client.exists(root)) !== 'd') throw new UserError('Remote root is not a directory.');
    this.root = root;
  }
  // A short limit lets a silently dropped connection be replaced quickly.
  async ping() { await this.#run('keepalive check', () => this.client.cwd(), PING_TIMEOUT_MS); }
  remote(relative) {
    if (!this.root) throw new Error('SFTP root is not set.');
    return path.posix.join(this.root, relative);
  }
  async list(relative) {
    const entries = await this.#run('listing', () => this.client.list(this.remote(relative)));
    return entries.map(item => ({
      name: item.name,
      type: item.type === 'd' ? FileType.Directory : item.type === '-' ? FileType.File : FileType.SymbolicLink,
      size: item.size,
      modifiedAt: item.modifyTime ? new Date(item.modifyTime) : undefined
    }));
  }
  // What a listing would say about one path, asked of the server directly.
  // A listing of its directory answers the same, but brings every other
  // entry with it, and a file is looked up several times per upload. Null
  // if nothing has that name. The link itself is reported, not its target.
  async lookup(relative) {
    let attributes;
    try { attributes = await this.#run('lookup', () => this.#request('lstat', this.remote(relative))); }
    catch (error) {
      // SSH_FX_NO_SUCH_FILE.
      if (error?.code === 2) return null;
      // A server may answer a missing name with a general failure. The
      // listing tells that apart from a real one, which it repeats.
      const name = path.posix.basename(relative);
      return (await this.list(path.posix.dirname(relative))).find(item => item.name === name) ?? null;
    }
    return {
      name: path.posix.basename(relative),
      type: attributes.isDirectory() ? FileType.Directory : attributes.isFile() ? FileType.File : FileType.SymbolicLink,
      size: attributes.size,
      modifiedAt: attributes.mtime ? new Date(attributes.mtime * 1000) : undefined
    };
  }
  async downloadTo(local, relative) {
    await this.#run('download', progress => pipeline(this.#readPieces(this.remote(relative), progress), local));
  }
  // The content of a remote file in order, with the pieces that follow
  // already asked for. The number of requests starts small, so a small file
  // costs few that lie past its end.
  async *#readPieces(target, progress) {
    const handle = await this.#request('open', target, 'r');
    const pending = [];
    let position = 0;
    let requests = 2;
    try {
      for (;;) {
        while (pending.length < requests) {
          const piece = this.#readPiece(handle, position, progress);
          // It may fail before its turn comes, or after another one did.
          piece.catch(() => {});
          pending.push(piece);
          position += SFTP_PIECE_BYTES;
        }
        const piece = await pending.shift();
        if (piece.length) yield piece;
        if (piece.length < SFTP_PIECE_BYTES) return;
        if (requests < SFTP_REQUESTS) requests++;
      }
    } finally {
      // Nothing depends on the reply, which would cost a round trip.
      this.#request('close', handle).catch(() => {});
    }
  }
  // One piece, shorter only at the end of the file. A server may answer with
  // less than it was asked for, and the next piece was requested without
  // knowing that, so the rest is asked for here until nothing is left.
  async #readPiece(handle, position, progress) {
    const piece = Buffer.allocUnsafe(SFTP_PIECE_BYTES);
    let filled = 0;
    while (filled < piece.length) {
      const bytes = await this.#request('read', handle, piece, filled, piece.length - filled, position + filled);
      progress();
      if (!bytes) break;
      filled += bytes;
    }
    return piece.subarray(0, filled);
  }
  async #writePieces(source, handle, progress) {
    const pending = [];
    let position = 0;
    for await (const chunk of source) {
      progress();
      for (let offset = 0; offset < chunk.length; offset += SFTP_PIECE_BYTES) {
        const length = Math.min(SFTP_PIECE_BYTES, chunk.length - offset);
        const written = this.#request('write', handle, chunk, offset, length, position).then(progress);
        written.catch(() => {});
        pending.push(written);
        position += length;
        if (pending.length >= SFTP_REQUESTS) await pending.shift();
      }
    }
    for (const written of pending) await written;
  }
  #request(method, ...args) {
    return new Promise((resolve, reject) => {
      this.client.sftp[method](...args, (error, value) => error ? reject(error) : resolve(value));
    });
  }
  // The mode the server gave a file just created, which is then made
  // private. A server without the requests for an open file is asked by
  // path. Null if the server does not report the mode or refuses the change,
  // as one without Unix permissions does: the file then keeps the server's
  // mode, and #refuseExposure decides whether it may replace another file.
  async #makePrivate(handle, target) {
    try {
      const { mode } = await this.#request('fstat', handle).catch(() => this.#request('stat', target));
      if (!Number.isInteger(mode)) return null;
      await this.#request('fchmod', handle, SFTP_STAGE_MODE).catch(() => this.#request('chmod', target, SFTP_STAGE_MODE));
      return mode & 0o777;
    } catch { return null; }
  }
  // Stop before any content is sent if other accounts could read or write
  // the staged file but not the file it replaces. The mode is read back,
  // since a server may accept the change and ignore it. A staged file whose
  // mode is unknown counts as open to all. If the server reports no mode for
  // the replaced file, there are no permissions to protect.
  async #refuseExposure(handle, target, replaces) {
    const open = ({ mode }) => Number.isInteger(mode) ? mode & 0o066 : null;
    const staged = open(await this.#request('fstat', handle).catch(() => this.#request('stat', target)).catch(() => ({}))) ?? 0o066;
    if (!staged) return;
    const { mode } = await this.#request('stat', this.remote(replaces));
    if (!Number.isInteger(mode) || !(staged & ~mode)) return;
    const octal = (mode & 0o777).toString(8).padStart(3, '0');
    throw new UserError(`Upload stopped before sending any content: other accounts on the server could access the new version of ${replaces}, because the server does not let its permissions be limited to the current ones (${octal}). The remote file was not changed.`);
  }
  // The mode for a new file uploaded as `relative`, or null to leave it.
  newFileMode(relative) { return this.#created?.relative === relative ? this.#created.mode : null; }
  // `replaces` is the existing file the upload is to take the place of.
  async uploadFrom(source, relative, replaces = null) {
    const target = this.remote(relative);
    await this.#run('upload', async progress => {
      // ssh2's own write stream would set the mode to exactly what it asked
      // for, past the umask, so the file is opened here. The name is
      // new, and an exclusive open refuses one that exists.
      const handle = await this.#request('open', target, 'wx', SFTP_CREATE_MODE);
      this.#created = { relative, mode: await this.#makePrivate(handle, target) };
      try {
        if (replaces !== null) await this.#refuseExposure(handle, target, replaces);
        await this.#writePieces(source, handle, progress);
      } catch (error) {
        // The caller removes the file.
        await this.#request('close', handle).catch(() => {});
        throw error;
      }
      // A server may report a failed write, as on a full disk, only here.
      await this.#request('close', handle);
    });
  }
  async rename(from, to, replace) {
    const source = this.remote(from);
    const target = this.remote(to);
    try {
      await this.#run('rename', () => replace ? this.client.posixRename(source, target) : this.client.rename(source, target));
    } catch (error) {
      if (error === this.#timeoutError) {
        throw new UserError(`${error.message} Inspect ${to} before retrying because the rename may have completed.`, { cause: error });
      }
      if (replace && (error?.code === 8 || error?.message === 'Server does not support this extended request')) {
        throw new UserError('SFTP server lacks posix-rename@openssh.com support required to replace an existing file.');
      }
      // A protocol status code is a definite server refusal. A connection
      // error may instead mean the server completed the rename but its reply
      // never reached us, so the caller must inspect the target before retrying.
      if (typeof error?.code !== 'number') {
        throw new UserError(`SFTP rename could not be confirmed; inspect ${to} before retrying because it may have completed.`, { cause: error });
      }
      throw error;
    }
    return null;
  }
  async remove(relative) { await this.#run('cleanup', () => this.client.delete(this.remote(relative), true)); }
  // ssh2-sftp-client's mkdir() succeeds when the directory already exists.
  // Call the SFTP request directly so a directory another writer created is
  // reported, not adopted and later removed as this upload's own.
  async mkdir(relative) {
    const target = this.remote(relative);
    await this.#run('directory creation', () => new Promise((resolve, reject) => {
      this.client.sftp.mkdir(target, error => error ? reject(error) : resolve());
    }));
  }
  async rmdir(relative) { await this.#run('directory cleanup', () => this.client.rmdir(this.remote(relative), false)); }
  async mode(relative) {
    const { mode } = await this.#run('permission check', () => this.client.stat(this.remote(relative)));
    return Number.isInteger(mode) ? mode & 0o777 : null;
  }
  async chmod(relative, mode) { await this.#run('permission change', () => this.client.chmod(this.remote(relative), mode)); }
  async close() {
    if (!this.#timeoutError) await this.#run('disconnect', () => this.client.end());
  }
}

export function createTransport(config) {
  return config.protocol === 'sftp' ? new SftpTransport(config) : new FtpTransport(config);
}
