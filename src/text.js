import { createTwoFilesPatch } from 'diff';

// The most file text a tool result carries. It goes into the conversation:
// Claude Code warns above 10,000 tokens and stops at 25,000 by default, and
// 64 KiB of code or of Korean text stays below that.
export const READ_LIMIT_BYTES = 64 * 1024;
// Neither side of a diff may be larger than this. The result is limited to
// READ_LIMIT_BYTES, but a small change in a larger file still fits in that.
export const DIFF_INPUT_BYTES = 1024 * 1024;
// Lines added and removed before a diff is given up. The time it takes grows
// with their square, and other calls wait meanwhile.
const DIFF_EDITS = 2_000;

// The exact text of UTF-8 data, byte order mark and line endings included, or
// null if it is something else.
export function decodeText(data) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); }
  catch { return null; }
  return text.includes('\0') ? null : text;
}

// What replacing `remote` with `local` changes, as a unified diff, or null and
// the reason why there is none to show.
export function uploadDiff(relative, remote, local) {
  const omitted = diffOmitted => ({ diff: null, diffOmitted });
  if (remote.length > DIFF_INPUT_BYTES || local.length > DIFF_INPUT_BYTES) return omitted('tooLarge');
  const [before, after] = [decodeText(remote), decodeText(local)];
  if (before === null || after === null) return omitted('notText');
  // Such a diff would repeat the whole file twice and look the same in both.
  if (before.replaceAll('\r\n', '\n') === after.replaceAll('\r\n', '\n')) return omitted('lineEndingsOnly');
  const patch = createTwoFilesPatch(`remote/${relative}`, `local/${relative}`, before, after, undefined, undefined, { context: 3, maxEditLength: DIFF_EDITS });
  if (patch === undefined) return omitted('tooLarge');
  // The library starts with a line of "=" that is not part of the format.
  const diff = patch.replace(/^=+\n/u, '');
  return Buffer.byteLength(diff) > READ_LIMIT_BYTES ? omitted('tooLarge') : { diff };
}
