import { posix } from 'node:path';

/**
 * Pure helpers of the OPD image export: how a page of the clinic's `page` collection becomes a path inside the ZIP, and
 * which file on the clinic server it is. Nothing here touches the network.
 *
 * What the clinic keeps: MongoDB `page` has one document per HN with `page[]` (doctype, visit date `vd_first`, page
 * number, `rev[]` revisions each with the file `url`); the file sits under `<root>/mris_images/page/<url>`. DreaseV2
 * itself shows the LAST revision of a page, so that is the one exported. MySQL `doctype` names the doctype codes.
 */

/** Most HNs the image export accepts in one request (the course export takes 100: images are asked for in bulk more often). */
export const MAX_OPD_HN = 500;

/** Pages whose doctype is this (any case) were moved to the clinic's trash and are not exported. */
const TRASH_DOCTYPE = 'trash';

/** A page of an HN, reduced to what the export needs. */
export interface OpdPage {
  doctype: string;
  /** Visit date `yyyy-mm-dd` of the page (empty when the clinic has none). */
  visit: string;
  /** Page number as stored ("001"). */
  page: string;
  /** File of the last revision, relative to `mris_images/page/` as stored. */
  url: string;
  /** When the last revision was saved. */
  savedAt: Date | null;
}

export interface DoctypeRow {
  code: string;
  name: string;
}

const THAI = /[\u0E00-\u0E7F]/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * One safe path segment: no separators or characters Windows refuses, no control or zero-width characters (the clinic's
 * names contain U+200B), no trailing dot or space, not a reserved device name, at most `max` characters, never empty.
 */
export function safeSegment(text: string, max = 80): string {
  let t = text
    .normalize('NFC')
    // Control characters are exactly what is being removed here.
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/[. ]+$/, '');
  if (t.length > max) t = t.slice(0, max).replace(/[. ]+$/, '');
  if (WINDOWS_RESERVED.test(t)) t = `_${t}`;
  if (t === '' || t === '.' || t === '..') t = '_';
  return t;
}

/**
 * Folder name of every doctype code. The name is used as the clinic wrote it when it is English (no Thai letters);
 * a name with Thai letters (or none) is replaced by the code, so every folder is plain ASCII-friendly text and opens
 * everywhere. Codes that share a name (the clinic has copies of one doctype under several codes) share one folder.
 * Case is ignored when deciding that two names are the same, as Windows does.
 */
export function buildFolderMap(rows: DoctypeRow[]): Map<string, string> {
  const byCode = new Map<string, string>();
  const spelling = new Map<string, string>();
  for (const row of rows) {
    const code = String(row.code ?? '').trim();
    if (code === '' || byCode.has(code)) continue;
    const name = String(row.name ?? '');
    const folder = name.trim() === '' || THAI.test(name) ? safeSegment(code) : safeSegment(name);
    const key = folder.toLowerCase();
    if (!spelling.has(key)) spelling.set(key, folder);
    byCode.set(code, spelling.get(key) as string);
  }
  return byCode;
}

/** Folder of a doctype code: from the map, or the code itself when the clinic's doctype table does not know it. */
export function folderOf(code: string, map: Map<string, string>): string {
  return map.get(code) ?? safeSegment(code.trim() === '' ? 'unknown' : code);
}

export const isTrash = (doctype: string): boolean => doctype.trim().toLowerCase() === TRASH_DOCTYPE;

/** `yyyy-mm-dd` of an instant in Thai time (UTC+7). */
export function thaiDay(at: Date): string {
  return new Date(at.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
}

/** File name part of a page: its visit date and page number; the date of the revision when the clinic has no visit date. */
export function pageStem(page: OpdPage): string {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(page.visit) ? page.visit : page.savedAt ? thaiDay(page.savedAt) : 'undated';
  const number = safeSegment(page.page === '' ? '0' : page.page, 20);
  return `${date}_${number}`;
}

/** Lower-case file extension of the stored path (letters and digits, at most 5), or `jpg` when it has none. */
export function extensionOf(url: string): string {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(url);
  return m ? (m[1] as string).toLowerCase() : 'jpg';
}

export interface PlacedPage {
  /** Path inside the ZIP: `<HN>/<doctype folder>/<date>_<page>.<ext>`. */
  zipPath: string;
  folder: string;
  page: OpdPage;
}

/**
 * Places the pages of one HN in the archive. Order is by folder, date and page number so the archive is the same each
 * time. Two pages that would get the same path (copies of a doctype merged into one folder, or the same page number
 * twice on a day) get `-2`, `-3`... so nothing overwrites anything when the archive is unpacked.
 */
export function placePages(hn: string, pages: OpdPage[], folders: Map<string, string>): PlacedPage[] {
  const hnDir = safeSegment(hn, 40);
  const prepared = pages.map((page, index) => ({ page, index, folder: folderOf(page.doctype, folders), stem: pageStem(page) }));
  prepared.sort(
    (a, b) =>
      a.folder.toLowerCase().localeCompare(b.folder.toLowerCase()) ||
      a.stem.localeCompare(b.stem) ||
      a.index - b.index,
  );
  const used = new Set<string>();
  return prepared.map(({ page, folder, stem }) => {
    const ext = extensionOf(page.url);
    let name = `${stem}.${ext}`;
    for (let n = 2; used.has(`${folder}/${name}`.toLowerCase()); n++) name = `${stem}-${n}.${ext}`;
    used.add(`${folder}/${name}`.toLowerCase());
    return { zipPath: `${hnDir}/${folder}/${name}`, folder, page };
  });
}

/**
 * The file on the clinic server for a stored page path, or null when the path cannot be trusted. The path comes from
 * the clinic's database and is used on a server where the login can read most things, so it must stay inside
 * `<root>/mris_images/page/` (or `<root>/mris_images/` for the older form that carries `mris_images/` itself): no `..`,
 * no backslash, no NUL, no URL, no absolute path.
 */
export function remotePathOf(root: string, url: string): string | null {
  // The NUL character is one of the things being refused.
  // oxlint-disable-next-line no-control-regex
  if (url === '' || url.length > 400 || /[\u0000\\]/.test(url) || /(^|\/)\.\.(\/|$)/.test(url) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(url) || url.startsWith('//')) {
    return null;
  }
  const mris = url.indexOf('mris_images/');
  // A path that starts with "/" is accepted only in the older form that names mris_images itself; a bare absolute
  // path such as "/etc/passwd" is refused rather than quietly re-read as a relative one.
  if (mris < 0 && url.startsWith('/')) return null;
  const base = posix.join(root, 'mris_images');
  const full = mris >= 0 ? posix.join(root, url.slice(mris)) : posix.join(base, 'page', url);
  const allowed = mris >= 0 ? `${base}/` : `${base}/page/`;
  return full.startsWith(allowed) && full.length > allowed.length ? full : null;
}

/** Valid `yyyy-mm-dd` calendar day. */
export function isDay(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return y >= 2000 && y <= 2100 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** Bytes as "1.5 GB" for the summary file. */
export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}
