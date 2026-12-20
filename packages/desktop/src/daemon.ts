// Running AgentMesh for a project, the same way a person does in a terminal: `agentmesh init`,
// `agentmesh start --background`, `agentmesh stop`. The daemon stays a separate process (its supervisor
// restarts it after a crash, and it keeps working when a window closes).
import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join, resolve } from 'node:path';
import { isCockpitUrl } from './guard.js';
import { type DaemonRecord, findOnPath, helloProof, isAlive, readDaemonRecord, runtimeDir } from './records.js';

/** How to run the agentmesh CLI. */
export interface Runtime {
  command: string;
  /** Put before the CLI's own arguments (the CLI's entry file). */
  prefix: string[];
  env: NodeJS.ProcessEnv;
  /** For messages: where this CLI comes from. */
  describe: string;
}

export interface RuntimeWhere {
  packaged: boolean;
  /** app.getAppPath(): packages/desktop when run from the repository. */
  appPath: string;
  /** process.resourcesPath of the installed app. */
  resourcesPath: string;
  /** process.execPath: the app's own executable. */
  execPath: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * From the repository, the CLI next door runs on the system's Node. The installed app brings its own Node
 * (resources/agentmesh/node.exe) and the packaged CLI, so nothing else has to be installed. A real Node and not
 * Electron-as-Node: every program the daemon starts (git, the agent tools) would otherwise inherit
 * ELECTRON_RUN_AS_NODE, and the database engine is built for plain Node.
 */
export function resolveRuntime(w: RuntimeWhere): Runtime {
  const env = { ...(w.env ?? process.env) };
  delete env.ELECTRON_RUN_AS_NODE;
  if (w.packaged) {
    const home = join(w.resourcesPath, 'agentmesh');
    const cli = join(home, 'bin', 'agentmesh.mjs');
    return { command: join(home, process.platform === 'win32' ? 'node.exe' : 'node'), prefix: [cli], env, describe: `the bundled AgentMesh (${cli})` };
  }
  const cli = resolve(w.appPath, '..', 'cli', 'dist', 'index.js');
  // By absolute path: a bare name would be looked up at run time, with the project as the working folder.
  const node = findOnPath('node', env) ?? 'node-not-found-on-PATH';
  return { command: node, prefix: [cli], env, describe: `the repository's AgentMesh (${cli}) on the system Node` };
}

export interface CliResult {
  code: number;
  output: string;
}

export function runCli(rt: Runtime, args: string[], cwd: string, timeoutMs = 120_000): Promise<CliResult> {
  return new Promise((done) => {
    execFile(rt.command, [...rt.prefix, ...args], { cwd, env: rt.env, windowsHide: true, timeout: timeoutMs, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      const output = `${stdout}${stderr ? `\n${stderr}` : ''}`.trim();
      if (!err) return done({ code: 0, output });
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
      if (e.code === 'ENOENT') return done({ code: 1, output: `Could not run ${rt.describe}: ${rt.command} was not found. Running from the repository needs Node.js 22 or newer on the PATH.` });
      if (e.killed) return done({ code: 1, output: `agentmesh ${args[0]} did not finish within ${Math.round(timeoutMs / 1000)} seconds.\n${output}`.trim() });
      done({ code: typeof e.code === 'number' ? e.code : 1, output: output || e.message });
    });
  });
}

export interface Attached {
  record: DaemonRecord;
  /** True when this call started it; false when it was already running. */
  started: boolean;
}

/**
 * Does the program on the record's port hold the record's token? Asked without sending the token: the daemon
 * answers a fresh challenge with an HMAC keyed by it (GET /api/hello). A stale record, whose port another
 * program now uses, fails here, and the token is never sent to it.
 */
export async function verifyDaemon(rec: DaemonRecord, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const nonce = randomBytes(16).toString('hex');
  try {
    const res = await fetchImpl(`http://127.0.0.1:${rec.port}/api/hello?nonce=${nonce}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return false;
    const data = (await res.json()) as { proof?: unknown };
    if (typeof data.proof !== 'string' || !/^[0-9a-f]{64}$/.test(data.proof)) return false;
    return timingSafeEqual(Buffer.from(data.proof, 'hex'), Buffer.from(helloProof(rec.token, nonce), 'hex'));
  } catch {
    return false;
  }
}

/** The project's running AgentMesh, started if needed. Its identity is checked before its token is ever used. */
export async function ensureDaemon(root: string, rt: Runtime, dir = runtimeDir(), fetchImpl: typeof fetch = fetch): Promise<Attached> {
  const running = readDaemonRecord(root, dir);
  if (running && isAlive(running.pid)) {
    if (await verifyDaemon(running, fetchImpl)) return { record: running, started: false };
    throw new Error(`Something is running on port ${running.port} that AgentMesh can't confirm is this project's (an older AgentMesh, or another program). Stop it (agentmesh stop in the project folder, or close that program) and open the project again.`);
  }
  const r = await runCli(rt, ['start', '--background', '--no-open'], root, 90_000);
  const rec = readDaemonRecord(root, dir);
  if (r.code !== 0 || !rec || !isAlive(rec.pid)) throw new Error(r.output || 'AgentMesh did not start, and said nothing about why.');
  if (!(await verifyDaemon(rec, fetchImpl))) throw new Error(`AgentMesh started, but the program answering on port ${rec.port} could not confirm it is this project's.`);
  return { record: rec, started: true };
}

/** A one-time link that signs the window in to the cockpit. */
export async function loginLink(rec: DaemonRecord, fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await fetchImpl(`http://127.0.0.1:${rec.port}/api/login-link`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rec.token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await res.json().catch(() => ({}))) as { url?: unknown; error?: unknown };
  if (!res.ok || typeof data.url !== 'string') throw new Error(`AgentMesh did not give a sign-in link (${res.status}${typeof data.error === 'string' ? `: ${data.error}` : ''}).`);
  if (!isCockpitUrl(data.url, rec.port)) throw new Error('AgentMesh gave a sign-in link for another address; it was not opened.');
  return data.url;
}

export async function stopDaemon(root: string, rt: Runtime): Promise<CliResult> {
  return runCli(rt, ['stop'], root, 45_000);
}

/** `agentmesh init --yes --port N`: detects the agent tools on this machine, writes and commits AgentMesh's files. */
export async function setupProject(folder: string, port: number, rt: Runtime): Promise<CliResult> {
  return runCli(rt, ['init', '--yes', '--port', String(port)], folder, 180_000);
}
