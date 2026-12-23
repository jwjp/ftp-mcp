import { FileType } from 'basic-ftp';
import { safePath } from './paths.js';

// Entries one page of a listing or a compare shows.
export const LIST_LIMIT = 200;

export const byName = (a, b) => a < b ? -1 : Number(a > b);

// Whether the tools refuse the entry `name` of the directory `parent`.
export function hiddenName(parent, name, extra) {
  try {
    safePath(parent ? `${parent}/${name}` : name, extra);
    return false;
  } catch {
    return true;
  }
}

// The entries of a remote listing of `relative` that the tools may see. The
// rest are symlinks, excluded entries, and names the tools do not accept.
export function visible(relative, listing, extra) {
  return listing.filter(item => !item.name.includes('/') && item.type !== FileType.SymbolicLink && !hiddenName(relative, item.name, extra));
}
