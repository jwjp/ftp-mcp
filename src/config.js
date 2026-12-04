import fs from 'node:fs';
import path from 'node:path';
import { relativePath, UserError } from './paths.js';

export function loadConfig(env = process.env) {
  const required = ['FTP_HOST', 'FTP_USER', 'FTP_PASS', 'FTP_REMOTE_ROOT', 'FTP_LOCAL_ROOT'];
  for (const key of required) if (!env[key]) throw new UserError(`Missing ${key}.`);
  if (/[\x00-\x1f\x7f]/u.test(env.FTP_HOST) || /[\x00-\x1f\x7f]/u.test(env.FTP_USER)) throw new UserError('Invalid FTP host or user.');
  const secure = env.FTP_SECURE ?? 'true';
  if (!['true', 'false', 'implicit'].includes(secure)) throw new UserError('FTP_SECURE must be true, false, or implicit.');
  const port = Number(env.FTP_PORT || (secure === 'implicit' ? 990 : 21));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError('FTP_PORT must be 1–65535.');
  const root = env.FTP_REMOTE_ROOT;
  if (!root.startsWith('/') || root.includes('\\') || /[\x00-\x1f\x7f]/u.test(root)) throw new UserError('FTP_REMOTE_ROOT must be an absolute POSIX path.');
  for (const part of root.split('/').filter(Boolean)) relativePath(part);
  const localRoot = path.resolve(env.FTP_LOCAL_ROOT);
  if (!fs.statSync(localRoot, { throwIfNoEntry: false })?.isDirectory()) throw new UserError('FTP_LOCAL_ROOT must exist and be a directory.');
  const extra = (env.FTP_EXCLUDE || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const item of extra) relativePath(item);
  const maxBytes = Number(env.FTP_MAX_FILE_BYTES || 10 * 1024 * 1024);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 100 * 1024 * 1024) throw new UserError('FTP_MAX_FILE_BYTES must be between 1 and 104857600.');
  return { host: env.FTP_HOST, user: env.FTP_USER, password: env.FTP_PASS, port, secure: secure === 'implicit' ? 'implicit' : secure === 'true', remoteRoot: root, localRoot, extra, maxBytes };
}
