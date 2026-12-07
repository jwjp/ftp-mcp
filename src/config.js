import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readKnownHostKeys } from './known-hosts.js';
import { relativePath, UserError, withinRoot } from './paths.js';

export const DEFAULT_SFTP_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

// `home` is where the user's .ssh/known_hosts is looked up.
export function loadConfig(env = process.env, { home = os.homedir() } = {}) {
  // MCP clients often substitute an unset variable reference such as
  // "${MY_REMOTE_HOST}" with an empty string, and a hand-edited value may be
  // only spaces. Treat blank values as unset so they fall back to legacy names
  // and defaults instead of overriding them. Other values keep their spaces,
  // which a password may contain.
  env = Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value !== 'string' || value.trim() !== ''));
  const get = (name, legacy) => env[name] ?? env[legacy];
  const legacyProtocol = env.FTP_SECURE === 'false' ? 'ftp' : env.FTP_SECURE === 'implicit' ? 'ftps-implicit' : 'ftps';
  const protocol = env.REMOTE_PROTOCOL ?? legacyProtocol;
  if (!['ftp', 'ftps', 'ftps-implicit', 'sftp'].includes(protocol)) {
    throw new UserError('REMOTE_PROTOCOL must be ftp, ftps, ftps-implicit, or sftp.');
  }
  const warnings = [];
  // Older configurations relied on FTPS as the default. Keep that behavior,
  // but say so: an SFTP or plain FTP server would otherwise fail confusingly.
  if (env.REMOTE_PROTOCOL === undefined && env.FTP_SECURE === undefined) {
    warnings.push('REMOTE_PROTOCOL is not set; using explicit FTPS (ftps). Set REMOTE_PROTOCOL to ftp, ftps, ftps-implicit, or sftp.');
  }
  if (protocol === 'ftp') {
    warnings.push('plain FTP sends the password and files unencrypted. Use sftp or ftps if the server supports it.');
  }
  const host = get('REMOTE_HOST', 'FTP_HOST');
  const user = get('REMOTE_USER', 'FTP_USER');
  const password = get('REMOTE_PASSWORD', 'FTP_PASS');
  const root = get('REMOTE_ROOT', 'FTP_REMOTE_ROOT');
  const local = get('LOCAL_ROOT', 'FTP_LOCAL_ROOT');
  for (const [name, value] of [['REMOTE_HOST', host], ['REMOTE_USER', user], ['REMOTE_ROOT', root], ['LOCAL_ROOT', local]]) {
    if (!value) throw new UserError(`Missing ${name}.`);
  }
  if (/[\x00-\x1f\x7f]/u.test(host) || /[\x00-\x1f\x7f]/u.test(user)) throw new UserError('Invalid remote host or user.');
  if (/[\s/@]/u.test(host)) throw new UserError('REMOTE_HOST must be a hostname or IP address, without a scheme, user, or path.');
  if (!root.startsWith('/') || root.includes('\\') || /[\x00-\x1f\x7f]/u.test(root)) throw new UserError('REMOTE_ROOT must be an absolute POSIX path.');
  for (const part of root.split('/').filter(Boolean)) relativePath(part);
  if (!fs.statSync(local, { throwIfNoEntry: false })?.isDirectory()) throw new UserError('LOCAL_ROOT must exist and be a directory.');
  const localRoot = fs.realpathSync.native(local);

  const defaultPort = protocol === 'sftp' ? 22 : protocol === 'ftps-implicit' ? 990 : 21;
  const port = Number(get('REMOTE_PORT', 'FTP_PORT') || defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError('REMOTE_PORT must be 1–65535.');
  const extra = (get('REMOTE_EXCLUDE', 'FTP_EXCLUDE') || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const item of extra) relativePath(item);
  const maxBytes = Number(get('REMOTE_MAX_FILE_BYTES', 'FTP_MAX_FILE_BYTES') || 10 * 1024 * 1024);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 100 * 1024 * 1024) throw new UserError('REMOTE_MAX_FILE_BYTES must be between 1 and 104857600.');
  const idleTimeoutMs = Number(env.REMOTE_IDLE_TIMEOUT_MS || DEFAULT_IDLE_TIMEOUT_MS);
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 0 || idleTimeoutMs > 2_147_483_647) {
    throw new UserError('REMOTE_IDLE_TIMEOUT_MS must be an integer between 0 and 2147483647.');
  }

  const allowDelete = { true: true, false: false, undefined: false }[env.REMOTE_ALLOW_DELETE?.trim().toLowerCase()];
  if (allowDelete === undefined) throw new UserError('REMOTE_ALLOW_DELETE must be true or false.');

  let sftpPrivateKeyFile = null;
  let sftpHostKeySha256 = null;
  let sftpKnownHostKeys = [];
  let sftpTimeoutMs = DEFAULT_SFTP_TIMEOUT_MS;
  if (protocol === 'sftp') {
    sftpTimeoutMs = Number(env.SFTP_TIMEOUT_MS || DEFAULT_SFTP_TIMEOUT_MS);
    if (!Number.isSafeInteger(sftpTimeoutMs) || sftpTimeoutMs < 1 || sftpTimeoutMs > 2_147_483_647) {
      throw new UserError('SFTP_TIMEOUT_MS must be an integer between 1 and 2147483647.');
    }
    if (env.SFTP_PRIVATE_KEY_FILE) {
      sftpPrivateKeyFile = path.resolve(env.SFTP_PRIVATE_KEY_FILE);
      if (!fs.statSync(sftpPrivateKeyFile, { throwIfNoEntry: false })?.isFile()) throw new UserError('SFTP_PRIVATE_KEY_FILE must be an existing file.');
      sftpPrivateKeyFile = fs.realpathSync.native(sftpPrivateKeyFile);
      if (withinRoot(localRoot, sftpPrivateKeyFile)) throw new UserError('Keep SFTP_PRIVATE_KEY_FILE outside LOCAL_ROOT.');
    }
    if (!password && !sftpPrivateKeyFile) throw new UserError('Set REMOTE_PASSWORD or SFTP_PRIVATE_KEY_FILE for SFTP.');
    const fingerprint = env.SFTP_HOST_KEY_SHA256?.replace(/^SHA256:/u, '').replace(/=$/u, '');
    if (fingerprint === undefined) {
      // Without a pinned fingerprint, trust what the user already trusted
      // with ssh. If that is nothing, the connection is refused with the
      // fingerprint the server presented, so the user can check and pin it.
      sftpKnownHostKeys = readKnownHostKeys(home, host, port);
    } else if (!/^[A-Za-z0-9+/]{43}$/u.test(fingerprint)) {
      throw new UserError('SFTP_HOST_KEY_SHA256 must be an SSH host key SHA-256 fingerprint, as in SHA256:....');
    } else {
      sftpHostKeySha256 = fingerprint;
    }
  } else if (!password) {
    throw new UserError('Missing REMOTE_PASSWORD.');
  } else if (/[\r\n\x00]/u.test(password)) {
    throw new UserError('REMOTE_PASSWORD contains a character unsupported by FTP.');
  }

  return {
    protocol, host, user, password, port,
    secure: protocol === 'ftps' ? true : protocol === 'ftps-implicit' ? 'implicit' : false,
    remoteRoot: root, localRoot, extra, maxBytes, idleTimeoutMs, allowDelete,
    sftpPrivateKeyFile, sftpPassphrase: env.SFTP_PASSPHRASE,
    sftpHostKeySha256, sftpKnownHostKeys, sftpTimeoutMs, warnings
  };
}
