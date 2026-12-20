import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initProject } from '../init/index.js';
import { callDaemon, projectRoot } from '../start/runtime.js';
import { startDaemon, type RunningDaemon } from '../start/start.js';
import { cleanRelative, FileError, hashOf, languageOf, listDir, MAX_EDIT_BYTES, readText, writeText } from './files.js';

let root: string;
let outside: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'am-files-'));
  outside = mkdtempSync(join(tmpdir(), 'am-outside-'));
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, '.agentmesh'));
  writeFileSync(join(root, '.git', 'config'), 'secret git config');
  writeFileSync(join(root, '.agentmesh', 'mesh.db'), 'db');
  writeFileSync(join(root, 'README.md'), '# Hello\n');
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'src', 'img.bin'), Buffer.from([1, 2, 0, 3]));
  writeFileSync(join(outside, 'private.txt'), 'outside the project');
  // A junction (no admin rights needed on Windows) that leads out of the project.
  symlinkSync(outside, join(root, 'escape'), 'junction');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const status = (fn: () => unknown): number => {
  try {
    fn();
  } catch (err) {
    if (err instanceof FileError) return err.status;
    throw err;
  }
  return 200;
};

describe('paths', () => {
  it('accepts plain relative paths with either slash', () => {
    expect(cleanRelative('src/deep/x.ts')).toEqual(['src', 'deep', 'x.ts']);
    expect(cleanRelative('src\\deep\\x.ts')).toEqual(['src', 'deep', 'x.ts']);
    expect(cleanRelative('')).toEqual([]);
    expect(cleanRelative('./src//a.ts')).toEqual(['src', 'a.ts']);
  });

  it('refuses anything that could leave the folder or mean something else', () => {
    const bad = ['../x', 'src/../../x', '/etc/passwd', '\\\\server\\share', 'C:\\Windows\\x', 'C:x', 'a.txt:stream', 'a\0b', 'CON', 'src/nul.txt', 'com1', 'name.', 'name ', 'a<b', 'x'.repeat(1100)];
    for (const p of bad) expect(status(() => cleanRelative(p)), p).toBeGreaterThanOrEqual(400);
  });

  it('never goes into .git or .agentmesh, in any spelling', () => {
    for (const p of ['.git', '.git/config', '.GIT/config', 'sub/.git/HEAD', '.agentmesh/mesh.db', '.AgentMesh']) expect(status(() => cleanRelative(p)), p).toBe(403);
  });
});

describe('listing and reading', () => {
  it('lists a folder, folders first, without .git and .agentmesh, and marks links', () => {
    const top = listDir(root, '');
    expect(top.entries.map((e) => `${e.kind}:${e.name}`)).toEqual(['dir:src', 'link:escape', 'file:README.md']);
    expect(listDir(root, 'src').entries.map((e) => e.name)).toEqual(['deep', 'a.ts', 'img.bin']);
  });

  it('will not follow a link out of the project, to list or to read', () => {
    expect(status(() => listDir(root, 'escape'))).toBe(403);
    expect(status(() => readText(root, 'escape/private.txt'))).toBe(403);
  });

  it('reads text with its hash and language; binary and very large files are not shown', () => {
    const f = readText(root, 'src/a.ts');
    expect(f).toMatchObject({ path: 'src/a.ts', content: 'export const a = 1;\n', binary: false, tooLarge: false, language: 'typescript' });
    expect(f.hash).toBe(hashOf(Buffer.from('export const a = 1;\n')));
    expect(readText(root, 'src/img.bin')).toMatchObject({ binary: true, content: null });
    writeFileSync(join(root, 'big.txt'), 'x'.repeat(MAX_EDIT_BYTES + 1));
    expect(readText(root, 'big.txt')).toMatchObject({ tooLarge: true, content: null });
    expect(status(() => readText(root, 'nope.txt'))).toBe(404);
    expect(status(() => readText(root, 'src'))).toBe(400);
  });

  it('knows common languages', () => {
    expect(['x.py', 'Dockerfile', '.env.local', 'a.svelte', 'b.unknown'].map(languageOf)).toEqual(['python', 'dockerfile', 'ini', 'html', 'plaintext']);
  });
});

describe('saving', () => {
  it('saves when the file is as it was opened, and refuses when it changed since', () => {
    const opened = readText(root, 'src/a.ts');
    const saved = writeText(root, 'src/a.ts', 'export const a = 2;\n', opened.hash);
    expect(saved).toMatchObject({ path: 'src/a.ts', created: false });
    expect(readFileSync(join(root, 'src', 'a.ts'), 'utf8')).toBe('export const a = 2;\n');
    // Saving again with the old hash: someone else's change (here, our own) must not be overwritten.
    expect(status(() => writeText(root, 'src/a.ts', 'stale', opened.hash))).toBe(409);
    expect(readFileSync(join(root, 'src', 'a.ts'), 'utf8')).toBe('export const a = 2;\n');
    expect(readdirSync(join(root, 'src')).filter((n) => n.includes('agentmesh-save'))).toEqual([]);
  });

  it('creates a new file (and its folders) only when asked for a new one', () => {
    expect(writeText(root, 'new/dir/file.md', 'hi', null)).toMatchObject({ created: true });
    expect(readFileSync(join(root, 'new', 'dir', 'file.md'), 'utf8')).toBe('hi');
    expect(status(() => writeText(root, 'README.md', 'x', null))).toBe(409); // exists: not a new file
    expect(status(() => writeText(root, 'gone.md', 'x', 'a'.repeat(64)))).toBe(409); // was deleted since
  });

  it('never writes through a link, into .git or .agentmesh, or out of the project', () => {
    expect(status(() => writeText(root, 'escape/private.txt', 'pwned', hashOf(Buffer.from('outside the project'))))).toBe(403);
    expect(status(() => writeText(root, 'escape/new.txt', 'pwned', null))).toBe(403);
    // A link inside the project into .git (a saved hook would run) or .agentmesh: never written through.
    mkdirSync(join(root, '.git', 'hooks'));
    symlinkSync(join(root, '.git', 'hooks'), join(root, 'src', 'hooks'), 'junction');
    symlinkSync(join(root, '.agentmesh'), join(root, 'state'), 'junction');
    expect(status(() => writeText(root, 'src/hooks/pre-commit', 'echo pwned', null))).toBe(403);
    expect(status(() => writeText(root, 'state/mesh.db', 'x', hashOf(Buffer.from('db'))))).toBe(403);
    expect(existsSync(join(root, '.git', 'hooks', 'pre-commit'))).toBe(false);
    expect(readFileSync(join(root, '.agentmesh', 'mesh.db'), 'utf8')).toBe('db');
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
    expect(readFileSync(join(outside, 'private.txt'), 'utf8')).toBe('outside the project');
    expect(status(() => writeText(root, '.git/config', 'x', null))).toBe(403);
    expect(status(() => writeText(root, '../x.txt', 'x', null))).toBe(400);
    expect(status(() => writeText(root, 'big.txt', 'x'.repeat(MAX_EDIT_BYTES + 1), null))).toBe(413);
  });
});

describe('the cockpit routes', () => {
  let repo: string;
  let rt: string;
  let daemon: RunningDaemon | null = null;
  afterEach(async () => {
    await daemon?.stop();
    daemon = null;
    rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    rmSync(rt, { recursive: true, force: true, maxRetries: 3 });
  });

  it('browse and edit the project; read a task workspace but never write it; Human only', async () => {
    repo = mkdtempSync(join(tmpdir(), 'am-files-repo-'));
    rt = mkdtempSync(join(tmpdir(), 'am-files-rt-'));
    const g = (...a: string[]) => execFileSync('git', a, { cwd: repo });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 't');
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    g('add', '.');
    g('commit', '-q', '-m', 'base');
    await initProject({ repoRoot: repo });
    daemon = await startDaemon({ repoRoot: repo, port: 0, autoDispatch: false, log: () => {}, record: true, runtimeDir: rt });
    const pr = await projectRoot(repo);
    const call = <T>(m: 'GET' | 'POST', p: string, b?: unknown) => callDaemon<T>(pr, m, p, b, rt);

    const list = await call<{ entries: { name: string }[]; editable: boolean }>('GET', '/api/files/list?root=project&path=');
    expect(list.editable).toBe(true);
    expect(list.entries.map((e) => e.name)).toContain('README.md');
    expect(list.entries.map((e) => e.name)).not.toContain('.git');
    const file = await call<{ hash: string; content: string }>('GET', '/api/files/read?root=project&path=README.md');
    expect(file.content).toBe('hello\n');
    expect(await call('POST', '/api/files/write', { root: 'project', path: 'README.md', content: 'edited\n', baseHash: file.hash })).toMatchObject({ ok: true });
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('edited\n');
    expect(await call('POST', '/api/files/write', { root: 'project', path: 'README.md', content: 'again\n', baseHash: file.hash })).toMatchObject({ ok: false, conflict: true });
    await expect(call('POST', '/api/files/write', { root: 'project', path: 'README.md', content: 'x', baseHash: 'not-a-hash' })).rejects.toThrow(/baseHash/);
    await expect(call('GET', '/api/files/read?root=project&path=..%2Fx')).rejects.toThrow(/up out of the folder/);
    const timeline = daemon.db.prepare("SELECT text FROM events WHERE agent_id = 'human'").all() as { text: string }[];
    expect(timeline.map((e) => e.text)).toContain('edited README.md in the project');

    // A large file is saved through the route as well (other routes keep the small limit), even when every character is escaped in JSON.
    const big = '"\\'.repeat(Math.floor((MAX_EDIT_BYTES - 16) / 2)); // ~2 MiB of characters JSON doubles
    const now = await call<{ hash: string }>('GET', '/api/files/read?root=project&path=README.md');
    expect(await call('POST', '/api/files/write', { root: 'project', path: 'README.md', content: big, baseHash: now.hash })).toMatchObject({ ok: true });
    expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe(big);
    await expect(call('POST', '/api/agents/settings', { agentId: 'claude-1', model: 'x'.repeat(70 * 1024) })).rejects.toThrow(/too large/);

    // A task's workspace: shown, never written.
    const wt = join(repo, '.agentmesh', 'worktrees', 'wt-T1');
    g('worktree', 'add', '-q', '-b', 'mesh/t1', wt);
    daemon.db.prepare("INSERT INTO tasks (id, phase_id, title, acceptance_criteria, status, worktree_path) VALUES ('T1', 'p', 'Task one', 'ac', 'IN_PROGRESS', ?)").run(wt);
    const roots = await call<{ roots: { id: string; editable: boolean }[] }>('GET', '/api/files/roots');
    expect(roots.roots).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'project', editable: true }), expect.objectContaining({ id: 'task:T1', editable: false })]));
    expect(await call('GET', '/api/files/list?root=task%3AT1&path=')).toMatchObject({ editable: false });
    await expect(call('POST', '/api/files/write', { root: 'task:T1', path: 'README.md', content: 'x', baseHash: null })).rejects.toThrow(/belongs to the agent/);
    await expect(call('GET', '/api/files/list?root=task%3A..%2Fx&path=')).rejects.toThrow(/root must be/);

    expect((await fetch(`http://127.0.0.1:${daemon.port}/api/files/list?root=project&path=`)).status).toBe(401);
  });
});
