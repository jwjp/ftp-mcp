import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// The host key algorithms ssh2 can be told to ask for, by the key type a
// known_hosts line names. An RSA key serves all three RSA signature types.
const HOST_KEY_ALGORITHMS = {
  'ssh-ed25519': ['ssh-ed25519'],
  'ecdsa-sha2-nistp256': ['ecdsa-sha2-nistp256'],
  'ecdsa-sha2-nistp384': ['ecdsa-sha2-nistp384'],
  'ecdsa-sha2-nistp521': ['ecdsa-sha2-nistp521'],
  'ssh-rsa': ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']
};

function pattern(glob) {
  const source = glob.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*').replace(/\?/gu, '.');
  return new RegExp(`^${source}$`, 'iu');
}

// Whether the first field of a known_hosts line covers `name`. The field is
// a hashed name ("|1|salt|hash") or a comma-separated list of patterns, where
// one that starts with "!" excludes the name from the whole line.
function covers(hosts, name) {
  if (hosts.startsWith('|1|')) {
    const [, , salt, hash] = hosts.split('|');
    if (!salt || !hash) return false;
    return createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64') === hash;
  }
  const patterns = hosts.split(',');
  if (patterns.some(item => item.startsWith('!') && pattern(item.slice(1)).test(name))) return false;
  return patterns.some(item => !item.startsWith('!') && pattern(item).test(name));
}

// The keys a known_hosts file trusts for one server, as OpenSSH's ssh would
// read it: each with its type and its SHA-256 fingerprint without padding.
// A key marked @revoked is never returned. A @cert-authority line is skipped,
// because host certificates are not checked here.
export function knownHostKeys(text, host, port = 22) {
  // ssh looks a name up, and hashes it, in lower case.
  const lower = host.toLowerCase();
  const name = port === 22 ? lower : `[${lower}]:${port}`;
  const keys = [];
  const revoked = new Set();
  for (const raw of text.split(/\r?\n/u)) {
    const fields = raw.trim().split(/\s+/u);
    if (!fields[0] || fields[0].startsWith('#')) continue;
    const marker = fields[0].startsWith('@') ? fields.shift() : null;
    const [hosts, type, blob] = fields;
    if (!blob || (marker && marker !== '@revoked') || !covers(hosts, name)) continue;
    const sha256 = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/u, '');
    if (marker) revoked.add(sha256);
    else keys.push({ type, sha256 });
  }
  return keys.filter(key => !revoked.has(key.sha256));
}

// The user's own known_hosts, which records the servers they already chose
// to trust with ssh. A missing or unreadable file trusts nothing.
export function readKnownHostKeys(home, host, port) {
  let text;
  try { text = fs.readFileSync(path.join(home, '.ssh', 'known_hosts'), 'utf8'); }
  catch { return []; }
  return knownHostKeys(text, host, port);
}

// The algorithms to offer so the server presents a key of a type the file
// has, or undefined to leave ssh2's own order.
export function hostKeyAlgorithms(keys) {
  const algorithms = [...new Set(keys.flatMap(key => HOST_KEY_ALGORITHMS[key.type] ?? []))];
  return algorithms.length ? algorithms : undefined;
}
