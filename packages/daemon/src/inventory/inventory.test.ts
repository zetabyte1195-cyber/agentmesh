import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initProject } from '../init/index.js';
import { callDaemon, projectRoot } from '../start/runtime.js';
import { startDaemon, type RunningDaemon } from '../start/start.js';
import { collectInventory, parseJsonLoose, skillFrontMatter } from './inventory.js';
import { HIDDEN, looksSecret, redactArgs, redactCommand, redactUrl } from './redact.js';

let home: string;
let root: string;
const put = (path: string, content: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
};
const skill = (dir: string, name: string, description: string) => put(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: "${description}"\n---\n\n# ${name}\n`);

// Secrets planted everywhere a tool keeps them. None may appear anywhere in the inventory.
// Made-up tokens, split after their prefix so that secret scanners do not mistake this file for a leak.
const SECRETS = [
  'sbp_' + '0123456789abcdef0123456789abcdef01234567',
  'sk-ant-api03-' + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  'ghp_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  'env-value-that-is-plain-text',
  'header-value-plain',
  'p4ssw0rd-in-url',
  'Qx7vR2mK9pL4wN8tY3zA6bC1dE5fG0hJ',
];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'am-inv-home-'));
  root = mkdtempSync(join(tmpdir(), 'am-inv-proj-'));
  const pluginDir = join(home, '.claude', 'plugins', 'cache', 'mkt', 'helper', '1.0.0');
  put(join(home, '.claude.json'), {
    mcpServers: {
      supabase: { type: 'stdio', command: 'npx', args: ['-y', '@supabase/mcp-server-supabase@latest', '--access-token', SECRETS[0], '--project-ref', 'abcd'] },
      withEnv: { command: 'tool', args: [`--api-key=${SECRETS[1]}`], env: { API_TOKEN: SECRETS[3] } },
      remote: { type: 'http', url: `https://user:${SECRETS[5]}@example.com/mcp?key=${SECRETS[6]}&mode=x`, headers: { Authorization: `Bearer ${SECRETS[4]}` } },
    },
    projects: {
      [root.replace(/\\/g, '/')]: { mcpServers: { localOne: { command: 'local-tool', args: [] } }, enabledMcpjsonServers: ['shared'], disabledMcpjsonServers: ['off'] },
      'C:/some/other/project': { mcpServers: { notMine: { command: 'x' } } },
    },
  });
  put(join(home, '.claude', 'settings.json'), { enabledPlugins: { 'helper@mkt': true, 'idle@mkt': false } });
  put(join(home, '.claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'helper@mkt': [{ scope: 'user', installPath: pluginDir, version: '1.0.0' }],
      'idle@mkt': [{ scope: 'user', installPath: join(home, 'gone'), version: '0.1.0' }],
      'unset@mkt': [{ scope: 'user', installPath: pluginDir, version: '1.0.0' }],
    },
  });
  put(join(pluginDir, '.claude-plugin', 'plugin.json'), { name: 'helper', description: 'Helps.', version: '1.0.0' });
  put(join(pluginDir, '.mcp.json'), { helperServer: { command: 'helper-mcp', args: ['--token', SECRETS[2]] } });
  skill(join(pluginDir, 'skills'), 'plugin-skill', 'From a plugin');
  skill(join(home, '.claude', 'skills'), 'user-skill', 'Mine');
  mkdirSync(join(home, '.claude', 'skills', 'empty-folder'), { recursive: true }); // no SKILL.md: not a skill
  put(join(root, '.mcp.json'), { mcpServers: { shared: { command: 'a' }, off: { command: 'b' }, unknown: { command: 'c' } } });

  // Antigravity: two folders with the same server, one of them not strict JSON.
  const ag = join(home, '.gemini', 'antigravity');
  put(join(ag, 'mcp_config.json'), { mcpServers: { db: { command: 'npx', args: ['db-mcp', '--access-token', SECRETS[0]] }, offOne: { command: 'x', disabled: true } } });
  put(join(home, '.gemini', 'antigravity-ide', 'mcp_config.json'), `{\n  // a comment\n  "mcpServers": {\n    "db": { "command": "npx", "args": ["db-mcp", "--access-token", "${SECRETS[0]}"], },\n  },\n}`);
  skill(join(ag, 'skills'), 'ag-skill', 'Antigravity skill');
  skill(join(home, '.gemini', 'antigravity-ide', 'skills'), 'ag-skill', 'Antigravity skill');
  skill(join(ag, 'builtin', 'skills'), 'builtin-skill', 'Comes with it');
  put(join(ag, 'builtin', 'plugins', 'swarm', 'plugin.json'), { name: 'swarm', displayName: 'Swarm', description: 'Many agents' });
  put(join(root, '.agents', 'mcp_config.json'), { mcpServers: { agentmesh: { serverUrl: 'http://127.0.0.1:8934/mcp', headers: { Authorization: `Bearer ${SECRETS[4]}` } } } });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('tools inventory', () => {
  it('never contains a secret, anywhere', async () => {
    const text = JSON.stringify(await collectInventory({ root, home }));
    for (const s of SECRETS) expect(text).not.toContain(s);
    expect(text).toContain(HIDDEN);
  });

  it('lists Claude Code servers by scope, with what is on', async () => {
    const inv = await collectInventory({ root, home });
    const cc = inv.mcpServers.filter((m) => m.tool === 'CLAUDE_CODE');
    const by = (name: string) => cc.find((m) => m.name === name)!;
    expect(by('supabase')).toMatchObject({ scope: 'user', transport: 'stdio', command: 'npx', args: ['-y', '@supabase/mcp-server-supabase@latest', '--access-token', HIDDEN, '--project-ref', 'abcd'], enabled: true });
    expect(by('withEnv')).toMatchObject({ args: [`--api-key=${HIDDEN}`], envNames: ['API_TOKEN'] });
    expect(by('remote')).toMatchObject({ transport: 'http', headerNames: ['Authorization'] });
    expect(by('remote').url).toBe(`https://${HIDDEN}:${HIDDEN}@example.com/mcp?key=${HIDDEN}&mode=x`);
    expect(by('localOne')).toMatchObject({ scope: 'local' });
    expect(cc.find((m) => m.name === 'notMine')).toBeUndefined();
    expect(by('shared')).toMatchObject({ scope: 'project', enabled: true });
    expect(by('off')).toMatchObject({ enabled: false });
    expect(by('unknown')).toMatchObject({ enabled: null, note: expect.stringMatching(/asks you/) });
    expect(by('helperServer')).toMatchObject({ scope: 'plugin', plugin: 'helper', args: ['--token', HIDDEN] });
  });

  it('lists plugins with their state, and skills from every folder, once each', async () => {
    const inv = await collectInventory({ root, home });
    const p = (id: string) => inv.plugins.find((x) => x.id === id)!;
    expect(p('helper@mkt')).toMatchObject({ name: 'helper', marketplace: 'mkt', enabled: true, description: 'Helps.', skills: 1, mcpServers: 1 });
    expect(p('idle@mkt')).toMatchObject({ enabled: false, note: expect.stringMatching(/missing/) });
    expect(p('unset@mkt')).toMatchObject({ enabled: null, note: expect.stringMatching(/not switched on/) });
    expect(p('swarm@builtin')).toMatchObject({ tool: 'ANTIGRAVITY', name: 'Swarm', enabled: null });

    const names = inv.skills.map((s) => `${s.tool}:${s.scope}:${s.name}`);
    expect(names).toEqual(expect.arrayContaining(['CLAUDE_CODE:user:user-skill', 'CLAUDE_CODE:plugin:plugin-skill', 'ANTIGRAVITY:user:ag-skill', 'ANTIGRAVITY:builtin:builtin-skill']));
    expect(names.some((n) => n.includes('empty-folder'))).toBe(false);
    const ag = inv.skills.filter((s) => s.name === 'ag-skill');
    expect(ag).toHaveLength(1);
    expect(ag[0]!.sources).toHaveLength(2);
  });

  it('reads Antigravity files that are not strict JSON, and merges a server written in both folders', async () => {
    const inv = await collectInventory({ root, home });
    const db = inv.mcpServers.filter((m) => m.tool === 'ANTIGRAVITY' && m.name === 'db');
    expect(db).toHaveLength(1);
    expect(db[0]!.alsoIn).toHaveLength(1);
    expect(inv.mcpServers.find((m) => m.name === 'offOne')).toMatchObject({ enabled: false });
    expect(inv.mcpServers.find((m) => m.tool === 'ANTIGRAVITY' && m.name === 'agentmesh')).toMatchObject({ scope: 'project', transport: 'http', headerNames: ['Authorization'] });
    const problems = inv.tools.flatMap((t) => t.sources.filter((s) => s.problem));
    expect(problems).toEqual([]);
  });

  it('reports a file it cannot read instead of failing', async () => {
    put(join(home, '.claude.json'), '{ this is not json at all');
    const inv = await collectInventory({ root, home });
    const src = inv.tools.find((t) => t.id === 'CLAUDE_CODE')!.sources.find((s) => s.path.endsWith('.claude.json'))!;
    expect(src).toMatchObject({ found: true, problem: expect.stringMatching(/Could not read/) });
  });

  it('works on a machine with none of the tools', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'am-inv-empty-'));
    try {
      const inv = await collectInventory({ root, home: empty });
      expect(inv.tools.map((t) => t.id)).toEqual(['CLAUDE_CODE', 'ANTIGRAVITY']);
      expect(inv.skills).toEqual([]);
      expect(inv.plugins).toEqual([]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('hiding secrets', () => {
  it('hides values after secret flags, in NAME=value, by shape, and in URLs', () => {
    expect(redactArgs(['--access-token', 'abc', '--project-ref', 'xyz'])).toEqual(['--access-token', HIDDEN, '--project-ref', 'xyz']);
    expect(redactArgs(['--password', '-v'])).toEqual(['--password', '-v']);
    expect(redactArgs(['API_KEY=whatever', 'MODE=fast', 'x=ghp_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'])).toEqual([`API_KEY=${HIDDEN}`, 'MODE=fast', `x=${HIDDEN}`]);
    expect(redactArgs(['Bearer abc.def'])).toEqual([`Bearer ${HIDDEN}`]);
    expect(redactCommand('tool --key sk-ant-api03-' + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe(`tool --key ${HIDDEN}`);
    expect(redactUrl('https://mcp.example.com/v1/Qx7vR2mK9pL4wN8tY3zA6bC1dE5fG0hJ/sse?client=x')).toBe(`https://mcp.example.com/v1/${HIDDEN}/sse?client=x`);
    expect(redactUrl('http://127.0.0.1:8934/mcp')).toBe('http://127.0.0.1:8934/mcp');
  });

  it('does not hide ordinary paths, packages and names', () => {
    for (const ok of ['@supabase/mcp-server-supabase@latest', 'E:\\Tools\\server\\index.js', 'firebase-tools@latest', 'edaxqmiksnxdqlqkdicp', '--dir', 'https://mcp.context7.com/mcp']) {
      expect(looksSecret(ok)).toBe(false);
    }
    for (const bad of SECRETS.filter((s) => /^(sbp_|sk-|ghp_|Qx7)/.test(s))) expect(looksSecret(bad)).toBe(true);
  });

  it('reads loose JSON and skill front matter', () => {
    expect(parseJsonLoose('{ "a": "x // not a comment", /* c */ "b": [1, 2,], }')).toEqual({ a: 'x // not a comment', b: [1, 2] });
    expect(skillFrontMatter('---\nname: x\ndescription: >\n  folded\n  text\n---\n')).toEqual({ name: 'x', description: 'folded text' });
    expect(skillFrontMatter("---\nname: 'it''s'\n---")).toEqual({ name: "it's" });
    expect(skillFrontMatter('no front matter')).toEqual({});
  });
});

describe('the cockpit route', () => {
  let repo: string;
  let rt: string;
  let daemon: RunningDaemon | null = null;
  afterEach(async () => {
    await daemon?.stop();
    daemon = null;
    rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
    rmSync(rt, { recursive: true, force: true, maxRetries: 3 });
  });

  it('GET /api/inventory is for the Human only', async () => {
    repo = mkdtempSync(join(tmpdir(), 'am-inv-repo-'));
    rt = mkdtempSync(join(tmpdir(), 'am-inv-rt-'));
    const g = (...a: string[]) => execFileSync('git', a, { cwd: repo });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 't');
    writeFileSync(join(repo, 'README.md'), 'x');
    g('add', '.');
    g('commit', '-q', '-m', 'base');
    await initProject({ repoRoot: repo });
    daemon = await startDaemon({ repoRoot: repo, port: 0, autoDispatch: false, log: () => {}, record: true, runtimeDir: rt });
    const inv = await callDaemon<{ tools: { id: string }[] }>(await projectRoot(repo), 'GET', '/api/inventory', undefined, rt);
    expect(inv.tools.map((t) => t.id)).toEqual(expect.arrayContaining(['CLAUDE_CODE', 'ANTIGRAVITY']));
    expect((await fetch(`http://127.0.0.1:${daemon.port}/api/inventory`)).status).toBe(401);
  });
});
