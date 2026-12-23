import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readKnownHostKeys } from './known-hosts.js';
import { relativePath, UserError, withinRoot } from './paths.js';

export const DEFAULT_FTP_TIMEOUT_MS = 30_000;
export const DEFAULT_SFTP_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const FORMER_NAMES = /^FTP_(HOST|USER|PASS|REMOTE_ROOT|LOCAL_ROOT|SECURE|PORT|EXCLUDE|MAX_FILE_BYTES)$/u;

// The socket or pipe of the SSH agent that SFTP_AGENT names. "auto" is the one
// ssh itself uses: SSH_AUTH_SOCK, or on Windows the OpenSSH agent service.
function sshAgent(value, socket, platform = process.platform) {
  if (value === undefined) return null;
  if (value.trim().toLowerCase() !== 'auto') return value.trim();
  if (socket) return socket;
  if (platform === 'win32') return '\\\\.\\pipe\\openssh-ssh-agent';
  throw new UserError('SFTP_AGENT is auto, but SSH_AUTH_SOCK is not set for this server. Pass SSH_AUTH_SOCK on in the MCP client, or set SFTP_AGENT to the path of the agent socket.');
}

function milliseconds(env, name, fallback, least) {
  const value = Number(env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < least || value > 2_147_483_647) {
    throw new UserError(`${name} must be an integer between ${least} and 2147483647.`);
  }
  return value;
}

// The names and paths REMOTE_EXCLUDE adds. An entry that could never match
// is refused: the user would believe that the files it means are excluded.
function exclusions(value = '') {
  return value.split(',').map(item => item.trim()).filter(Boolean).map(item => {
    const rule = item.replace(/\/+$/u, '');
    try {
      if (rule.includes('**')) throw new UserError('** is not supported; * matches within one name.');
      return relativePath(rule);
    } catch (error) {
      throw new UserError(`REMOTE_EXCLUDE entry "${item}" is not valid. Use names or paths relative to the root, such as uploads, var/cache, or *.log. ${error.message}`);
    }
  });
}

// `home` is where the user's .ssh/known_hosts is looked up.
export function loadConfig(env = process.env, { home = os.homedir() } = {}) {
  // MCP clients often substitute an unset variable reference such as
  // "${MY_REMOTE_HOST}" with an empty string, and a hand-edited value may be
  // only spaces. Treat blank values as unset so they fall back to defaults
  // instead of overriding them. Other values keep their spaces, which a
  // password may contain.
  env = Object.fromEntries(Object.entries(env).filter(([, value]) => typeof value !== 'string' || value.trim() !== ''));
  // Versions before 0.12 read these names. Ignoring one in silence could
  // drop an exclusion or a size limit the user still counts on.
  const former = Object.keys(env).filter(name => FORMER_NAMES.test(name));
  if (former.length) throw new UserError(`${former.join(', ')} ${former.length === 1 ? 'is' : 'are'} no longer read. Use the REMOTE_* names from the README.`);
  const { REMOTE_PROTOCOL: protocol, REMOTE_HOST: host, REMOTE_USER: user, REMOTE_PASSWORD: password, REMOTE_ROOT: root, LOCAL_ROOT: local } = env;
  for (const name of ['REMOTE_PROTOCOL', 'REMOTE_HOST', 'REMOTE_USER', 'REMOTE_ROOT', 'LOCAL_ROOT']) {
    if (!env[name]) throw new UserError(`Missing ${name}.`);
  }
  if (!['ftp', 'ftps', 'ftps-implicit', 'sftp'].includes(protocol)) {
    throw new UserError('REMOTE_PROTOCOL must be ftp, ftps, ftps-implicit, or sftp.');
  }
  const warnings = [];
  if (protocol === 'ftp') {
    warnings.push('plain FTP sends the password and files unencrypted. Use sftp or ftps if the server supports it.');
  }
  if (/[\x00-\x1f\x7f]/u.test(host) || /[\x00-\x1f\x7f]/u.test(user)) throw new UserError('Invalid remote host or user.');
  if (/[\s/@]/u.test(host)) throw new UserError('REMOTE_HOST must be a hostname or IP address, without a scheme, user, or path.');
  if (!root.startsWith('/') || root.includes('\\') || /[\x00-\x1f\x7f]/u.test(root)) throw new UserError('REMOTE_ROOT must be an absolute POSIX path.');
  for (const part of root.split('/').filter(Boolean)) relativePath(part);
  if (!fs.statSync(local, { throwIfNoEntry: false })?.isDirectory()) throw new UserError('LOCAL_ROOT must exist and be a directory.');
  const localRoot = fs.realpathSync.native(local);

  const defaultPort = protocol === 'sftp' ? 22 : protocol === 'ftps-implicit' ? 990 : 21;
  const port = Number(env.REMOTE_PORT || defaultPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError('REMOTE_PORT must be 1–65535.');
  const extra = exclusions(env.REMOTE_EXCLUDE);
  const maxBytes = Number(env.REMOTE_MAX_FILE_BYTES || 10 * 1024 * 1024);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 100 * 1024 * 1024) throw new UserError('REMOTE_MAX_FILE_BYTES must be between 1 and 104857600.');
  const idleTimeoutMs = milliseconds(env, 'REMOTE_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0);

  const allowDelete = { true: true, false: false, undefined: false }[env.REMOTE_ALLOW_DELETE?.trim().toLowerCase()];
  if (allowDelete === undefined) throw new UserError('REMOTE_ALLOW_DELETE must be true or false.');

  let sftpPrivateKeyFile = null;
  let sftpAgent = null;
  let sftpHostKeySha256 = null;
  let sftpKnownHostKeys = [];
  let sftpTimeoutMs = DEFAULT_SFTP_TIMEOUT_MS;
  let ftpTimeoutMs = DEFAULT_FTP_TIMEOUT_MS;
  if (protocol === 'sftp') {
    sftpTimeoutMs = milliseconds(env, 'SFTP_TIMEOUT_MS', DEFAULT_SFTP_TIMEOUT_MS, 1);
    if (env.SFTP_PRIVATE_KEY_FILE) {
      sftpPrivateKeyFile = path.resolve(env.SFTP_PRIVATE_KEY_FILE);
      if (!fs.statSync(sftpPrivateKeyFile, { throwIfNoEntry: false })?.isFile()) throw new UserError('SFTP_PRIVATE_KEY_FILE must be an existing file.');
      sftpPrivateKeyFile = fs.realpathSync.native(sftpPrivateKeyFile);
      if (withinRoot(localRoot, sftpPrivateKeyFile)) throw new UserError('Keep SFTP_PRIVATE_KEY_FILE outside LOCAL_ROOT.');
    }
    sftpAgent = sshAgent(env.SFTP_AGENT, env.SSH_AUTH_SOCK);
    if (!password && !sftpPrivateKeyFile && !sftpAgent) throw new UserError('Set REMOTE_PASSWORD, SFTP_PRIVATE_KEY_FILE, or SFTP_AGENT for SFTP.');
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
  } else {
    ftpTimeoutMs = milliseconds(env, 'FTP_TIMEOUT_MS', DEFAULT_FTP_TIMEOUT_MS, 1);
    if (!password) throw new UserError('Missing REMOTE_PASSWORD.');
    if (/[\r\n\x00]/u.test(password)) throw new UserError('REMOTE_PASSWORD contains a character unsupported by FTP.');
  }

  return {
    protocol, host, user, password, port,
    secure: protocol === 'ftps' ? true : protocol === 'ftps-implicit' ? 'implicit' : false,
    remoteRoot: root, localRoot, extra, maxBytes, idleTimeoutMs, allowDelete,
    sftpPrivateKeyFile, sftpPassphrase: env.SFTP_PASSPHRASE, sftpAgent,
    sftpHostKeySha256, sftpKnownHostKeys, sftpTimeoutMs, ftpTimeoutMs, warnings
  };
}
