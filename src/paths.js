import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_EXCLUDES = ['.git', '.env', '.mcp.json', 'node_modules', 'vendor'];

export class UserError extends Error {}

export function relativePath(value, { allowRoot = false } = {}) {
  if (allowRoot && (value === '' || value === '.')) return '';
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\') || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new UserError('Use a relative POSIX path without control characters.');
  }
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.trim() !== part)) {
    throw new UserError('Path contains an empty, dot, parent, or padded component.');
  }
  return value;
}

export function excluded(value, extra = []) {
  const lower = value.toLowerCase();
  const parts = lower.split('/');
  if (parts.some(part => part === '.env' || part.startsWith('.env.'))) return true;
  return [...DEFAULT_EXCLUDES, ...extra].some(item => {
    const rule = item.toLowerCase();
    return rule.includes('/') ? lower === rule || lower.startsWith(`${rule}/`) : parts.includes(rule);
  });
}

export function safePath(value, extra = [], options = {}) {
  const relative = relativePath(value, options);
  if (relative && excluded(relative, extra)) throw new UserError('This path is excluded by the workspace policy.');
  return relative;
}

export async function localPath(root, relative) {
  const base = await fs.realpath(root);
  const parts = relative.split('/');
  let current = base;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat?.isSymbolicLink()) throw new UserError('Local symlink paths are not allowed.');
  }
  if (!current.startsWith(base + path.sep)) throw new UserError('Path escapes the local root.');
  return current;
}
