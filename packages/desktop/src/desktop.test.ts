import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { daemonFile as daemonsOwnFile, helloProof as daemonsOwnProof } from '../../daemon/src/start/runtime.js';
import { ensureDaemon, loginLink, resolveRuntime, runCli, verifyDaemon } from './daemon.js';
import { isCockpitUrl, isSafeExternal } from './guard.js';
import { choosePort, inspectFolder, RECENT_LIMIT, RecentProjects } from './projects.js';
import { allDaemonRecords, daemonFile, findOnPath, helloProof, isAlive, readDaemonRecord } from './records.js';

let tmp: string;
/** A daemon that answers the hello challenge with the given token. */
const honest = (token: string): typeof fetch =>
  (async (url: string | URL | Request) => {
    const nonce = new URL(String(url)).searchParams.get('nonce') ?? '';
    return new Response(JSON.stringify({ agentmesh: true, proof: helloProof(token, nonce) }), { status: 200 });
  }) as typeof fetch;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'am-desktop-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true });

describe('daemon records', () => {
  it('uses exactly the file the daemon writes, for any spelling of the same folder', () => {
    for (const root of ['E:\\Projects\\Some Project', 'e:/projects/some project', '/home/me/proj', 'C:\\a\\b\\..\\c']) {
      expect(daemonFile(root, tmp)).toBe(daemonsOwnFile(root, tmp));
    }
  });

  it('reads a record, and ignores broken or incomplete ones', () => {
    const root = join(tmp, 'proj');
    mkdirSync(join(tmp, 'd'));
    writeFileSync(daemonFile(root, join(tmp, 'd')), JSON.stringify({ root, port: 9000, pid: 42, token: 't', startedAt: 'x' }));
    expect(readDaemonRecord(root, join(tmp, 'd'))).toMatchObject({ port: 9000, pid: 42, token: 't' });
    writeFileSync(join(tmp, 'd', 'broken.json'), '{not json');
    writeFileSync(join(tmp, 'd', 'partial.json'), JSON.stringify({ root, port: 'x' }));
    expect(allDaemonRecords(join(tmp, 'd')).map((r) => r.port)).toEqual([9000]);
    expect(readDaemonRecord(join(tmp, 'other'), join(tmp, 'd'))).toBeNull();
    expect(allDaemonRecords(join(tmp, 'nothing-here'))).toEqual([]);
  });
});

describe('what a window may show', () => {
  it('a project window shows only its own cockpit', () => {
    expect(isCockpitUrl('http://127.0.0.1:8934/', 8934)).toBe(true);
    expect(isCockpitUrl('http://127.0.0.1:8934/login?token=abc', 8934)).toBe(true);
    expect(isCockpitUrl('http://127.0.0.1:8935/', 8934)).toBe(false);
    expect(isCockpitUrl('http://localhost:8934/', 8934)).toBe(false);
    expect(isCockpitUrl('https://127.0.0.1:8934/', 8934)).toBe(false);
    expect(isCockpitUrl('http://user:pw@127.0.0.1:8934/', 8934)).toBe(false);
    expect(isCockpitUrl('http://127.0.0.1.evil.example:8934/', 8934)).toBe(false);
    expect(isCockpitUrl('file:///C:/Windows/', 8934)).toBe(false);
    expect(isCockpitUrl('not a url', 8934)).toBe(false);
  });

  it('only https links go to the default browser', () => {
    expect(isSafeExternal('https://github.com/x')).toBe(true);
    for (const bad of ['http://example.com', 'file:///C:/x.exe', 'javascript:alert(1)', 'ms-settings:', 'smb://host/share', 'https://u:p@example.com', '']) expect(isSafeExternal(bad)).toBe(false);
  });
});

describe('folders', () => {
  it('tells a missing folder, a plain folder, a repository and a set-up project apart', async () => {
    expect((await inspectFolder(join(tmp, 'nope'))).state).toBe('missing');
    const plain = join(tmp, 'plain');
    mkdirSync(plain);
    expect(await inspectFolder(plain)).toMatchObject({ state: 'not-git', name: 'plain' });

    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
    git(repo, 'init', '-q');
    const inner = await inspectFolder(join(repo, 'src', 'deep'));
    expect(inner.state).toBe('not-set-up');
    expect(resolve(inner.root).toLowerCase()).toBe(resolve(repo).toLowerCase()); // a folder inside a repository means the repository
    expect(inner.name).toBe('repo');

    mkdirSync(join(repo, '.agentmesh'));
    writeFileSync(join(repo, '.agentmesh', 'config.json'), JSON.stringify({ daemon: { port: 8950 } }));
    expect(await inspectFolder(repo)).toMatchObject({ state: 'ready', port: 8950 });
    writeFileSync(join(repo, '.agentmesh', 'config.json'), JSON.stringify({ daemon: { port: 'x' } }));
    expect((await inspectFolder(repo)).port).toBeUndefined();
  });
});

describe('recent projects', () => {
  it('keeps the newest first, once each, at most the limit, and survives a broken file', () => {
    const file = join(tmp, 'app', 'recent.json');
    const r = new RecentProjects(file);
    expect(r.list()).toEqual([]);
    r.touch(join(tmp, 'a'), 'a', new Date('2026-01-01'));
    r.touch(join(tmp, 'b'), 'b', new Date('2026-01-02'));
    r.touch(join(tmp, 'a'), 'a', new Date('2026-01-03'));
    expect(r.list().map((e) => e.name)).toEqual(['a', 'b']);
    if (process.platform === 'win32') {
      r.touch(join(tmp, 'B').toUpperCase(), 'b', new Date('2026-01-04'));
      expect(r.list()).toHaveLength(2);
    }
    r.remove(join(tmp, 'a'));
    expect(r.list().map((e) => e.name)).toEqual(['b']);
    for (let i = 0; i < RECENT_LIMIT + 5; i++) r.touch(join(tmp, `p${i}`), `p${i}`);
    expect(r.list()).toHaveLength(RECENT_LIMIT);
    writeFileSync(file, '{"not": "a list"}');
    expect(r.list()).toEqual([]);
    writeFileSync(file, 'garbage');
    expect(r.list()).toEqual([]);
  });
});

describe('choosing a port', () => {
  let busy: Server;
  afterEach(() => new Promise<void>((done) => (busy ? busy.close(() => done()) : done())));

  it('skips ports other projects claim and ports in use', async () => {
    // Three ports in a row that this test holds itself: the two after a free one may be in use by anything else on
    // the machine (on Linux the system hands out ports from this same range), so they are reserved, then let go.
    const listen = (s: Server, p: number) => new Promise<boolean>((done) => s.once('error', () => done(false)).listen(p, '127.0.0.1', () => done(true)));
    let port = 0;
    for (let attempt = 0; attempt < 50 && !port; attempt++) {
      busy = createServer();
      await listen(busy, 0);
      const p = (busy.address() as { port: number }).port;
      const next = [createServer(), createServer()];
      const held = [await listen(next[0]!, p + 1), await listen(next[1]!, p + 2)];
      await Promise.all(next.map((s, i) => (held[i] ? new Promise((done) => s.close(done)) : null)));
      if (held.every(Boolean)) port = p;
      else await new Promise((done) => busy.close(done));
    }
    expect(port).toBeGreaterThan(0);
    expect(await choosePort([], port, 3)).toBe(port + 1);
    expect(await choosePort([port + 1], port, 3)).toBe(port + 2);
    await expect(choosePort([port + 1, port + 2], port, 3)).rejects.toThrow(/No free port/);
  });
});

describe('running AgentMesh', () => {
  it('from the repository runs the CLI next door on the system Node; installed, on the app itself', () => {
    const nodeDir = dirname(process.execPath);
    const dev = resolveRuntime({ packaged: false, appPath: join('X', 'packages', 'desktop'), resourcesPath: 'R', execPath: 'E', env: { ELECTRON_RUN_AS_NODE: '1', PATH: nodeDir } });
    expect(resolve(dev.command).toLowerCase()).toBe(resolve(process.execPath).toLowerCase()); // an absolute path, never a bare name
    expect(dev.prefix).toEqual([resolve('X', 'packages', 'cli', 'dist', 'index.js')]);
    expect(dev.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(dev.env.PATH).toBe(nodeDir);
    expect(resolveRuntime({ packaged: false, appPath: 'A', resourcesPath: 'R', execPath: 'E', env: { PATH: 'relative-only' } }).command).toBe('node-not-found-on-PATH');
    const inst = resolveRuntime({ packaged: true, appPath: 'A', resourcesPath: 'R', execPath: 'E', env: {} });
    // The installed app runs its own bundled Node, never itself as Node (the daemon's programs would inherit that).
    expect(inst.command).toBe(join('R', 'agentmesh', process.platform === 'win32' ? 'node.exe' : 'node'));
    expect(inst.prefix).toEqual([join('R', 'agentmesh', 'bin', 'agentmesh.mjs')]);
    expect(inst.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it('says plainly when Node cannot be found', async () => {
    const r = await runCli({ command: 'definitely-not-a-node-binary', prefix: [], env: process.env, describe: 'x' }, ['start'], tmp);
    expect(r.code).toBe(1);
    expect(r.output).toMatch(/Node\.js 22/);
  });

  it('reports a failing command with its output', async () => {
    const r = await runCli({ command: process.execPath, prefix: ['-e', 'console.log("out"); console.error("err"); process.exit(4)'], env: process.env, describe: 'x' }, [], tmp);
    expect(r).toEqual({ code: 4, output: 'out\n\nerr' });
  });

  it('attaches to an AgentMesh that is already running instead of starting another', async () => {
    const root = join(tmp, 'proj');
    const dir = join(tmp, 'daemons');
    mkdirSync(dir);
    writeFileSync(daemonFile(root, dir), JSON.stringify({ root, port: 9100, pid: process.pid, token: 't', startedAt: 'now' }));
    const never = { command: 'definitely-not-run', prefix: [], env: process.env, describe: 'x' };
    expect(await ensureDaemon(root, never, dir, honest('t'))).toMatchObject({ started: false, record: { port: 9100 } });
  });

  it('never sends the token to a program that cannot prove it holds it', async () => {
    const root = join(tmp, 'proj');
    const dir = join(tmp, 'daemons');
    mkdirSync(dir);
    writeFileSync(daemonFile(root, dir), JSON.stringify({ root, port: 9100, pid: process.pid, token: 't', startedAt: 'now' }));
    const calls: { url: string; auth: string | null }[] = [];
    const impostor = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ agentmesh: true, proof: 'ab'.repeat(32) }), { status: 200 });
    }) as typeof fetch;
    const never = { command: 'definitely-not-run', prefix: [], env: process.env, describe: 'x' };
    await expect(ensureDaemon(root, never, dir, impostor)).rejects.toThrow(/can't confirm/);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:9100\/api\/hello\?nonce=[0-9a-f]{32}$/);
    expect(calls[0]!.auth).toBeNull();
    expect(JSON.stringify(calls)).not.toContain('"t"');
  });

  it('checks the proof: right token passes, wrong token, odd answers and no answer fail', async () => {
    const rec = { root: 'r', port: 9100, pid: 1, token: 'secret', startedAt: '' };
    expect(await verifyDaemon(rec, honest('secret'))).toBe(true);
    expect(await verifyDaemon(rec, honest('other'))).toBe(false);
    const reply = (status: number, body: string) => (async () => new Response(body, { status })) as unknown as typeof fetch;
    expect(await verifyDaemon(rec, reply(404, '{}'))).toBe(false);
    expect(await verifyDaemon(rec, reply(200, 'not json'))).toBe(false);
    expect(await verifyDaemon(rec, reply(200, JSON.stringify({ proof: 'zz' })))).toBe(false);
    expect(await verifyDaemon(rec, (async () => { throw new Error('refused'); }) as unknown as typeof fetch)).toBe(false);
  });

  it('computes the same proof as the daemon', () => {
    expect(helloProof('tok', 'ab'.repeat(16))).toBe(daemonsOwnProof('tok', 'ab'.repeat(16)));
  });

  it('finds programs only in absolute PATH folders, and a process it cannot signal is not ours', () => {
    const nodeDir = dirname(process.execPath);
    expect(findOnPath('node', { PATH: ['.', 'relative', nodeDir].join(delimiter) })?.toLowerCase()).toBe(join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node').toLowerCase());
    expect(findOnPath('node', { PATH: ['.', 'relative'].join(delimiter) })).toBeNull();
    // Windows: the variable may be spelled in any case.
    if (process.platform === 'win32') expect(findOnPath('node', { path: nodeDir }, 'win32')?.toLowerCase()).toBe(join(nodeDir, 'node.exe').toLowerCase());
    // A folder named like the program is skipped.
    const fake = mkdtempSync(join(tmpdir(), 'am-path-'));
    try {
      mkdirSync(join(fake, process.platform === 'win32' ? 'node.exe' : 'node'));
      expect(findOnPath('node', { PATH: [fake, nodeDir].join(delimiter) })?.toLowerCase()).toBe(join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node').toLowerCase());
    } finally {
      rmSync(fake, { recursive: true, force: true });
    }
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(2 ** 22 + 12345)).toBe(false);
  });

  it('a sign-in link must be for this cockpit', async () => {
    const rec = { root: 'r', port: 9100, pid: 1, token: 'secret', startedAt: '' };
    let seen: { url: string; auth: string | null } | undefined;
    const reply = (status: number, body: unknown): typeof fetch =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        seen = { url: String(url), auth: new Headers(init?.headers).get('authorization') };
        return new Response(JSON.stringify(body), { status });
      }) as typeof fetch;
    expect(await loginLink(rec, reply(200, { url: 'http://127.0.0.1:9100/login?t=1' }))).toBe('http://127.0.0.1:9100/login?t=1');
    expect(seen).toEqual({ url: 'http://127.0.0.1:9100/api/login-link', auth: 'Bearer secret' });
    await expect(loginLink(rec, reply(200, { url: 'https://evil.example/' }))).rejects.toThrow(/another address/);
    await expect(loginLink(rec, reply(401, { error: 'no' }))).rejects.toThrow(/401: no/);
  });
});
