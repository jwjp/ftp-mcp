import fs from 'node:fs/promises';
import path from 'node:path';

// Version control, secrets, dependency trees, and agent, editor, or MCP
// configuration that a downloaded file could use to run commands on this
// machine. Mercurial's .hg/hgrc can define hooks that run commands. Yarn
// runs the program that yarnPath (.yarnrc.yml) or yarn-path (.yarnrc) names.
// pnpm loads the hooks in .pnpmfile.mjs or .pnpmfile.cjs, also when it only
// runs a script. The id_* names are the private keys ssh-keygen writes.
// direnv runs .envrc once the user allowed it, which a project already in
// use may have, and the file often holds secrets as well. Git runs the hooks
// in .husky once husky was set up in the project.
// Each of the agent and editor entries can start an MCP server, run a hook
// or task, or load a plugin from the project folder.
const DEFAULT_EXCLUDES = [
  '.git', '.hg', '.env', 'node_modules', 'vendor',
  '.ssh', '.netrc', '.git-credentials', '.htpasswd', '.npmrc', '.pypirc', '.pgpass',
  '.aws', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk',
  '.yarnrc', '.yarnrc.yml', '.pnpmfile.cjs', '.pnpmfile.mjs', '.envrc', '.husky',
  '.mcp.json', '.claude', '.codex', '.cursor', '.gemini', '.vscode',
  '.aider.conf.yml', '.amazonq', '.clinerules', '.continue', '.idea', '.junie', '.kiro', '.opencode', 'opencode.json', 'opencode.jsonc',
  '.qwen', '.roo', '.trae', '.windsurf', '.zed'
];
// Paths of more than one name, wherever they occur. GitHub Copilot runs
// the hooks in .github/hooks; the rest of .github is ordinary project files.
const DEFAULT_EXCLUDED_PATHS = ['.github/hooks'];
const TRANSFER_TEMP = /^\.mcp-(?:upload|backup|download)-[0-9a-f-]{36}\.tmp$/iu;

// Windows device names refer to devices, not files, with or without an extension.
const WINDOWS_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/iu;

export class UserError extends Error {}

// A client that gave up on a call, or whose user stopped it, gets no answer
// to it and may go on to try again. Stop then, but only before a change takes
// effect: cutting such a request off would leave its result unknown. A
// transfer is stopped in a way that keeps the connection that cleans up.
export function stopIfCancelled(signal) {
  if (signal?.aborted) throw new UserError('Cancelled by the client.');
}

// Error codes such as 550 or ECONNREFUSED help the caller without exposing
// server text, which may echo paths or account details.
export function failureMessage(error) {
  const code = typeof error?.code === 'number' || /^[A-Z][A-Z0-9_]{1,31}$/u.test(error?.code ?? '') ? ` (${error.code})` : '';
  // Only file system errors name a path. A failed write to an open file does
  // not, but a full or read-only disk has codes a connection never reports.
  if ((typeof error?.path === 'string' && error.syscall) || /^(ENOSPC|EDQUOT|EROFS)$/u.test(error?.code ?? '')) {
    return `Local file operation failed${code}. Check that the local file and folder are writable and not in use by another program, and that the disk has space.`;
  }
  return `Remote operation failed${code}. Check connectivity and server settings.`;
}

// A remote file an upload stages or keeps as a backup. Ordinary file tools
// never transfer these; a listing reports them for explicit recovery.
export function isRemoteTransferFile(name) {
  return TRANSFER_TEMP.test(name) && !name.toLowerCase().startsWith('.mcp-download-');
}

export function relativePath(value, { allowRoot = false, platform = process.platform } = {}) {
  if (allowRoot && (value === '' || value === '.')) return '';
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\') || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new UserError('Use a relative POSIX path without control characters.');
  }
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.trim() !== part)) {
    throw new UserError('Path contains an empty, dot, parent, or padded component.');
  }
  // Windows resolves "name::$DATA" (alternate data streams) and "name." or
  // "name " to "name", which would slip past the exclusion list.
  if (parts.some(part => part.includes(':') || part.endsWith('.'))) {
    throw new UserError('Path contains a colon or a trailing dot.');
  }
  if (platform === 'win32' && parts.some(part => WINDOWS_DEVICE.test(part))) {
    throw new UserError('Path contains a reserved Windows device name.');
  }
  return value;
}

// Whether a name matches a rule in which "*" stands for any characters and "?"
// for one. After a mismatch only the last "*" takes one character more, so
// the time stays short for every rule and name. A regular expression would
// try all combinations, and a server chooses the names it lists.
function matchesName(rule, name) {
  const [wanted, given] = [[...rule], [...name]];
  let r = 0;
  let star = -1;
  let resume = 0;
  for (let n = 0; n < given.length;) {
    if (wanted[r] === '*') {
      star = r++;
      resume = n;
    } else if (r < wanted.length && (wanted[r] === '?' || wanted[r] === given[n])) {
      r++;
      n++;
    } else if (star >= 0) {
      r = star + 1;
      n = ++resume;
    } else return false;
  }
  while (wanted[r] === '*') r++;
  return r === wanted.length;
}

// A file system or server may store an accented letter or a Korean syllable
// as one character or as its parts. Both spell the same name.
const comparable = text => text.normalize('NFC').toLowerCase();

export function excluded(value, extra = []) {
  const lower = comparable(value);
  const parts = lower.split('/');
  if (parts.some(part => part.startsWith('.env.') || TRANSFER_TEMP.test(part))) return true;
  if (DEFAULT_EXCLUDED_PATHS.some(rule => `/${lower}/`.includes(`/${rule}/`))) return true;
  if (DEFAULT_EXCLUDES.some(name => parts.includes(name))) return true;
  return extra.some(item => {
    const rule = comparable(item);
    if (!rule.includes('/')) return parts.some(part => matchesName(rule, part));
    // A path covers itself and everything below it.
    const names = rule.split('/');
    return names.length <= parts.length && names.every((name, i) => matchesName(name, parts[i]));
  });
}

export function safePath(value, extra = [], options = {}) {
  const relative = relativePath(value, options);
  if (relative && excluded(relative, extra)) throw new UserError('This path is excluded by the workspace policy.');
  return relative;
}

export function withinRoot(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function localPath(root, relative, extra = []) {
  relative = safePath(relative, extra);
  const base = await fs.realpath(root);
  const parts = relative.split('/');
  let current = base;
  let existing = base;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat?.isSymbolicLink()) throw new UserError('Local symlink paths are not allowed.');
    if (stat) existing = current;
  }
  // The file system may map a different spelling, such as a Windows 8.3 short
  // name (NODE_M~1), to an excluded entry. Check the name it actually uses.
  if (existing !== base) {
    const real = await fs.realpath(existing);
    if (!withinRoot(base, real)) throw new UserError('Path escapes the local root.');
    if (excluded(path.relative(base, real).split(path.sep).join('/'), extra)) {
      throw new UserError('This path is excluded by the workspace policy.');
    }
  }
  return current;
}
