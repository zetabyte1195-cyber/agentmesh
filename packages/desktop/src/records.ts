// Where a project's running AgentMesh says how to reach it. The daemon writes one record per project
// (packages/daemon/src/start/runtime.ts); the app reads it directly so its main process never loads the
// daemon's native SQLite module. The key must match the daemon's exactly: a test checks both agree.
import { createHash, createHmac } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export interface DaemonRecord {
  root: string;
  port: number;
  pid: number;
  token: string;
  startedAt: string;
}

export function runtimeDir(home: string = process.env.AGENTMESH_HOME ?? join(homedir(), '.agentmesh')): string {
  return join(home, 'daemons');
}

export function daemonFile(root: string, dir = runtimeDir()): string {
  const key = createHash('sha256').update(resolve(root).toLowerCase()).digest('hex').slice(0, 16);
  return join(dir, `${key}.json`);
}

function parseRecord(text: string): DaemonRecord | null {
  try {
    const r = JSON.parse(text) as Partial<DaemonRecord>;
    if (typeof r.root !== 'string' || typeof r.token !== 'string' || !Number.isInteger(r.port) || !Number.isInteger(r.pid)) return null;
    return { root: r.root, port: r.port as number, pid: r.pid as number, token: r.token, startedAt: String(r.startedAt ?? '') };
  } catch {
    return null;
  }
}

export function readDaemonRecord(root: string, dir = runtimeDir()): DaemonRecord | null {
  const file = daemonFile(root, dir);
  if (!existsSync(file)) return null;
  try {
    return parseRecord(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Every record on this machine (running or stale): used to keep a new project off a port another one uses. */
export function allDaemonRecords(dir = runtimeDir()): DaemonRecord[] {
  if (!existsSync(dir)) return [];
  const out: DaemonRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const r = parseRecord(readFileSync(join(dir, name), 'utf8'));
      if (r) out.push(r);
    } catch {
      // unreadable: ignore
    }
  }
  return out;
}

/**
 * Is this process running and ours? A process of another user (EPERM) is not the daemon this user started,
 * so its record is treated as stale.
 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Same as the daemon's helloProof (packages/daemon/src/start/runtime.ts); a test checks both agree. */
export function helloProof(token: string, nonce: string): string {
  return createHmac('sha256', token).update(`agentmesh-hello:${nonce}`).digest('hex');
}

/**
 * The absolute path of a program on PATH. Only absolute PATH entries are searched, so the result never
 * depends on the folder a command runs in (a relative entry such as "." would mean the project's folder).
 */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  // Windows names its variables in any case (PATH, Path, path); elsewhere it is PATH.
  const key = platform === 'win32' ? Object.keys(env).find((k) => k.toUpperCase() === 'PATH') : 'PATH';
  const dirs = ((key && env[key]) || '').split(delimiter).filter((d) => d && isAbsolute(d));
  const exts = platform === 'win32' ? ['.exe', '.com'] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = join(dir, `${name}${ext}`);
      try {
        if (statSync(file).isFile()) return file; // a folder named node.exe is not the program
      } catch {
        // unreadable entry: skip
      }
    }
  }
  return null;
}
