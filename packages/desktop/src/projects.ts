// Folders, projects and the recent list. No Electron here, so all of it can be tested with plain Node.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { findOnPath } from './records.js';

export type FolderState = 'missing' | 'not-git' | 'not-set-up' | 'ready';

export interface FolderInfo {
  state: FolderState;
  /** The folder as chosen (missing, not-git) or the git top level (not-set-up, ready). */
  root: string;
  name: string;
  /** The cockpit port in the project's configuration, when it is set up. */
  port?: number;
}

/** git, found once by absolute path; run from a neutral folder with -C, so nothing in the folder being looked at is ever run. */
let gitPath: string | null | undefined;
const gitTopLevel = (dir: string): Promise<string | null> =>
  new Promise((done) => {
    gitPath ??= findOnPath('git');
    if (!gitPath) return done(null);
    execFile(gitPath, ['-C', dir, 'rev-parse', '--show-toplevel'], { cwd: tmpdir(), windowsHide: true, timeout: 15_000 }, (err, stdout) => done(err ? null : stdout.trim() || null));
  });

export function configPort(root: string): number | undefined {
  try {
    const cfg = JSON.parse(readFileSync(join(root, '.agentmesh', 'config.json'), 'utf8')) as { daemon?: { port?: unknown } };
    const p = cfg.daemon?.port;
    return Number.isInteger(p) && (p as number) > 0 && (p as number) < 65536 ? (p as number) : undefined;
  } catch {
    return undefined;
  }
}

/** What this folder is to AgentMesh. A folder inside a repository means that repository, as `agentmesh` itself does. */
export async function inspectFolder(folder: string): Promise<FolderInfo> {
  const abs = resolve(folder);
  let isDir: boolean;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return { state: 'missing', root: abs, name: basename(abs) };
  const top = await gitTopLevel(abs);
  if (!top) return { state: 'not-git', root: abs, name: basename(abs) };
  const root = resolve(top);
  const name = basename(root);
  if (!existsSync(join(root, '.agentmesh', 'config.json'))) return { state: 'not-set-up', root, name };
  const port = configPort(root);
  return { state: 'ready', root, name, ...(port ? { port } : {}) };
}

export interface RecentProject {
  root: string;
  name: string;
  openedAt: string;
}

export const RECENT_LIMIT = 15;
const samePath = (a: string, b: string) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

/** The recent projects list, kept as a small JSON file in the app's own data folder. */
export class RecentProjects {
  constructor(private readonly file: string) {}

  list(): RecentProject[] {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (!Array.isArray(data)) return [];
      return data
        .filter((e): e is RecentProject => !!e && typeof e.root === 'string' && typeof e.name === 'string' && typeof e.openedAt === 'string')
        .slice(0, RECENT_LIMIT);
    } catch {
      return [];
    }
  }

  touch(root: string, name: string, now = new Date()): void {
    const rest = this.list().filter((e) => !samePath(e.root, root));
    this.save([{ root: resolve(root), name, openedAt: now.toISOString() }, ...rest].slice(0, RECENT_LIMIT));
  }

  remove(root: string): void {
    this.save(this.list().filter((e) => !samePath(e.root, root)));
  }

  private save(list: RecentProject[]): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(list, null, 2));
  }
}

export const FIRST_PORT = 8934;

const canListen = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const s = createServer();
    s.once('error', () => done(false));
    s.listen(port, '127.0.0.1', () => s.close(() => done(true)));
  });

/** A port for a new project's cockpit: free right now and not claimed by any other project we know of. */
export async function choosePort(taken: Iterable<number>, start = FIRST_PORT, tries = 200): Promise<number> {
  const skip = new Set(taken);
  for (let p = start; p < start + tries && p < 65536; p++) {
    if (skip.has(p)) continue;
    if (await canListen(p)) return p;
  }
  throw new Error(`No free port between ${start} and ${start + tries - 1}.`);
}
