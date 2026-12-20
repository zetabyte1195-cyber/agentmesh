// Files for the cockpit's file browser and editor: list a folder, read a file, save a file. Human-only routes.
//
// Where: the project's own folder (the main branch's working folder; the Human may edit it), or a task's
// workspace (read-only: an agent owns it). Every path comes in relative to one of those roots and must stay
// inside it after links are resolved; .git and .agentmesh are never shown or touched.
//
// Saving: the file must not have changed since it was opened (its hash), so an agent's work that landed
// meanwhile is never overwritten silently. A save is an ordinary uncommitted change; the merge queue never
// overwrites uncommitted work (it pauses instead), and the Human commits when ready.
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const MAX_EDIT_BYTES = 2 << 20; // 2 MiB: larger files are shown as too large to open here
export const MAX_LIST_ENTRIES = 5000;
const SNIFF_BYTES = 8192;

export class FileError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'FileError';
  }
}

const HIDDEN_DIRS = new Set(['.git', '.agentmesh']);
// Names Windows gives a meaning of their own, whatever the extension.
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * A path relative to a root, checked: forward or back slashes, no absolute path, no "..", no drive or stream
 * (":"), no NUL, no Windows-reserved names or names ending in a dot or a space, and never into .git or .agentmesh.
 * Returns the cleaned segments ('' for the root itself).
 */
export function cleanRelative(raw: string): string[] {
  if (typeof raw !== 'string' || raw.length > 1024) throw new FileError(400, 'That path is not valid.');
  if (raw.includes('\0') || raw.includes(':') || isAbsolute(raw) || /^[\\/]/.test(raw)) throw new FileError(400, 'Give a path inside the folder, not an absolute one.');
  const parts = raw.split(/[\\/]+/).filter((p) => p !== '' && p !== '.');
  for (const p of parts) {
    if (p === '..') throw new FileError(400, 'A path may not go up out of the folder.');
    if (/[. ]$/.test(p) || WIN_RESERVED.test(p) || /[<>"|?*]/.test(p) || [...p].some((c) => c.charCodeAt(0) < 32)) throw new FileError(400, `"${p.slice(0, 60)}" is not a name a file can have here.`);
    if (HIDDEN_DIRS.has(p.toLowerCase())) throw new FileError(403, `${p} is AgentMesh's or git's own folder and is not shown here.`);
  }
  return parts;
}

const inside = (root: string, p: string) => {
  const rel = relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/** The real (links resolved) path of rel inside root; it must exist and stay inside. */
function existingInside(root: string, parts: string[]): { real: string; realRoot: string } {
  const realRoot = realpathSync(root);
  let real: string;
  try {
    real = realpathSync(join(realRoot, ...parts));
  } catch {
    throw new FileError(404, 'There is no such file or folder.');
  }
  if (!inside(realRoot, real)) throw new FileError(403, 'That is a link to somewhere outside this folder, so it is not opened.');
  // A link can also lead into .git from elsewhere.
  if (relative(realRoot, real).split(sep).some((s) => HIDDEN_DIRS.has(s.toLowerCase()))) throw new FileError(403, "That leads into git's or AgentMesh's own folder.");
  return { real, realRoot };
}

export interface DirEntry {
  name: string;
  kind: 'dir' | 'file' | 'link';
  size?: number;
}

export function listDir(root: string, rel: string): { path: string; entries: DirEntry[]; truncated: boolean } {
  const parts = cleanRelative(rel);
  const { real } = existingInside(root, parts);
  if (!statSync(real).isDirectory()) throw new FileError(400, 'That is a file, not a folder.');
  const entries: DirEntry[] = [];
  const names = readdirSync(real);
  for (const name of names) {
    if (HIDDEN_DIRS.has(name.toLowerCase())) continue;
    try {
      const st = lstatSync(join(real, name));
      if (st.isSymbolicLink()) entries.push({ name, kind: 'link' });
      else if (st.isDirectory()) entries.push({ name, kind: 'dir' });
      else if (st.isFile()) entries.push({ name, kind: 'file', size: st.size });
    } catch {
      // gone or unreadable: leave it out
    }
    if (entries.length >= MAX_LIST_ENTRIES) break;
  }
  entries.sort((a, b) => (a.kind === 'dir') === (b.kind === 'dir') ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) : a.kind === 'dir' ? -1 : 1);
  return { path: parts.join('/'), entries, truncated: names.length > entries.length && entries.length >= MAX_LIST_ENTRIES };
}

export const hashOf = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

export interface FileContent {
  path: string;
  size: number;
  hash: string;
  /** Not text: not shown. */
  binary: boolean;
  /** Larger than MAX_EDIT_BYTES: not shown. */
  tooLarge: boolean;
  content: string | null;
  language: string;
}

export function readText(root: string, rel: string): FileContent {
  const parts = cleanRelative(rel);
  if (!parts.length) throw new FileError(400, 'Choose a file.');
  const { real } = existingInside(root, parts);
  const st = statSync(real);
  if (!st.isFile()) throw new FileError(400, 'That is a folder, not a file.');
  const path = parts.join('/');
  const language = languageOf(path);
  if (st.size > MAX_EDIT_BYTES) return { path, size: st.size, hash: '', binary: false, tooLarge: true, content: null, language };
  const buf = readFileSync(real);
  const binary = buf.subarray(0, SNIFF_BYTES).includes(0);
  return { path, size: st.size, hash: hashOf(buf), binary, tooLarge: false, content: binary ? null : buf.toString('utf8'), language };
}

/**
 * Save a text file. baseHash is the hash the file had when it was opened (null for a new file): if the file
 * is different now, nothing is written and the caller is told (409), with the current hash.
 */
export function writeText(root: string, rel: string, content: string, baseHash: string | null): { path: string; hash: string; created: boolean } {
  const parts = cleanRelative(rel);
  if (!parts.length) throw new FileError(400, 'Choose a file.');
  const bytes = Buffer.from(content, 'utf8');
  if (bytes.length > MAX_EDIT_BYTES) throw new FileError(413, 'That is too large to save from here.');
  const realRoot = realpathSync(root);
  // The folder it goes in must exist (or be made) inside the root, following no link out.
  const parentParts = parts.slice(0, -1);
  let parentReal: string;
  try {
    parentReal = realpathSync(join(realRoot, ...parentParts));
  } catch {
    // Make the missing folders, one at a time, each checked.
    let at = realRoot;
    for (const p of parentParts) {
      const next = join(at, p);
      try {
        const st = lstatSync(next);
        if (st.isSymbolicLink() || !st.isDirectory()) throw new FileError(403, `${p} is not a plain folder.`);
      } catch (err) {
        if (err instanceof FileError) throw err;
        mkdirSync(next);
      }
      at = next;
    }
    parentReal = realpathSync(at);
  }
  if (!inside(realRoot, parentReal)) throw new FileError(403, 'That folder is a link to somewhere outside the project, so nothing is saved there.');
  // As when reading: a link inside the project may still lead into .git (where a saved hook would run) or .agentmesh.
  if (relative(realRoot, parentReal).split(sep).some((s) => HIDDEN_DIRS.has(s.toLowerCase()))) throw new FileError(403, "That folder leads into git's or AgentMesh's own folder, so nothing is saved there.");
  // Written in the folder that was checked, never again through the path as given.
  const target = join(parentReal, parts.at(-1)!);
  let existing: Buffer | null;
  let mode: number | null = null;
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) throw new FileError(403, 'That file is a link; it is not saved through.');
    if (!st.isFile()) throw new FileError(400, 'That is a folder, not a file.');
    existing = readFileSync(target);
    mode = st.mode & 0o7777;
  } catch (err) {
    if (err instanceof FileError) throw err;
    existing = null;
  }
  const currentHash = existing ? hashOf(existing) : null;
  if (currentHash !== baseHash) {
    throw Object.assign(new FileError(409, existing ? 'This file changed since you opened it (an agent\'s work may have landed). Your text was not saved.' : 'This file was deleted since you opened it. Your text was not saved.'), { currentHash });
  }
  // Write next to it, then rename over it, so a reader never sees half a file.
  const tmp = join(parentReal, `.agentmesh-save-${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, bytes, { flag: 'wx' });
    if (mode !== null && process.platform !== 'win32') chmodSync(tmp, mode); // keep an executable script executable
    renameSync(tmp, join(parentReal, parts[parts.length - 1]!));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw new FileError(500, `Could not save: ${(err as Error).message}`);
  }
  return { path: parts.join('/'), hash: hashOf(bytes), created: existing === null };
}

const LANGUAGES: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.json': 'json', '.jsonc': 'json', '.md': 'markdown', '.markdown': 'markdown',
  '.css': 'css', '.scss': 'scss', '.less': 'less', '.html': 'html', '.htm': 'html', '.svelte': 'html', '.vue': 'html',
  '.py': 'python', '.rb': 'ruby', '.go': 'go', '.rs': 'rust', '.java': 'java', '.kt': 'kotlin', '.kts': 'kotlin',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp', '.cs': 'csharp', '.php': 'php', '.swift': 'swift',
  '.dart': 'dart', '.sql': 'sql', '.sh': 'shell', '.bash': 'shell', '.ps1': 'powershell', '.psm1': 'powershell',
  '.yml': 'yaml', '.yaml': 'yaml', '.xml': 'xml', '.svg': 'xml', '.toml': 'ini', '.ini': 'ini', '.env': 'ini',
  '.dockerfile': 'dockerfile', '.graphql': 'graphql', '.lua': 'lua', '.r': 'r', '.scala': 'scala',
};

export function languageOf(path: string): string {
  const base = path.split('/').pop()!.toLowerCase();
  if (base === 'dockerfile') return 'dockerfile';
  if (base.startsWith('.env')) return 'ini';
  return LANGUAGES[extname(base)] ?? 'plaintext';
}

/** For a task's workspace: the root the file routes use, from the task (never from the request). */
export function ensureDir(p: string): string {
  const abs = resolve(p);
  if (!statSync(abs).isDirectory()) throw new FileError(409, 'That workspace is not a folder.');
  return abs;
}

