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

  it("reads Antigravity's own config folder: your servers, skills, and plugins with their state", async () => {
    const cfg = join(home, '.gemini', 'config');
    put(join(cfg, 'mcp_config.json'), { mcpServers: { mine: { command: 'mine-mcp', args: ['--token', SECRETS[2]] } } });
    skill(join(cfg, 'skills'), 'cfg-skill', 'From the config folder');
    put(join(cfg, 'config.json'), { plugins: { onPlugin: { enabled: true }, offPlugin: { enabled: false }, quietPlugin: {} } });
    put(join(cfg, 'plugins', 'onPlugin', 'plugin.json'), { name: 'onPlugin', displayName: 'On Plugin', version: '2.0.0', description: 'Is on' });
    put(join(cfg, 'plugins', 'onPlugin', 'mcp_config.json'), { mcpServers: { pluginServer: { command: 'p', args: ['--api-key', SECRETS[1]] } } });
    skill(join(cfg, 'plugins', 'onPlugin', 'skills'), 'p-skill-1', 'one');
    skill(join(cfg, 'plugins', 'onPlugin', 'skills'), 'p-skill-2', 'two');
    put(join(cfg, 'plugins', 'offPlugin', 'plugin.json'), { name: 'offPlugin' });
    put(join(cfg, 'plugins', 'offPlugin', 'skills'), 'a file where a folder was expected');
    put(join(cfg, 'plugins', 'quietPlugin', 'plugin.json'), 'x'.repeat(2 * 1024 * 1024)); // too large to read: the folder name stands in
    const inv = await collectInventory({ root, home });
    const text = JSON.stringify(inv);
    for (const s of SECRETS) expect(text).not.toContain(s);
    const ag = (id: string) => inv.plugins.find((p) => p.tool === 'ANTIGRAVITY' && p.id === id);
    expect(ag('onPlugin@installed')).toMatchObject({ name: 'On Plugin', version: '2.0.0', enabled: true, skills: 2, mcpServers: 1 });
    expect(ag('offPlugin@installed')).toMatchObject({ name: 'offPlugin', enabled: false, skills: 0 });
    expect(ag('quietPlugin@installed')).toMatchObject({ name: 'quietPlugin', enabled: null, note: expect.any(String) });
    expect(inv.mcpServers.find((m) => m.tool === 'ANTIGRAVITY' && m.name === 'mine')).toMatchObject({ scope: 'user' });
    expect(inv.mcpServers.find((m) => m.name === 'pluginServer')).toMatchObject({ scope: 'plugin', plugin: 'onPlugin' });
    expect(inv.skills.find((s) => s.name === 'cfg-skill')).toMatchObject({ tool: 'ANTIGRAVITY', scope: 'user' });
    expect(inv.skills.filter((s) => s.plugin === 'onPlugin').map((s) => s.name)).toEqual(['p-skill-1', 'p-skill-2']);
  });

  it('honours a project setting that switches the project servers off, after one that switched them on', async () => {
    put(join(home, '.claude', 'settings.json'), { enableAllProjectMcpServers: true, enabledPlugins: { 'helper@mkt': true } });
    put(join(root, '.claude', 'settings.local.json'), { enableAllProjectMcpServers: false });
    const inv = await collectInventory({ root, home });
    const unknown = inv.mcpServers.find((m) => m.tool === 'CLAUDE_CODE' && m.name === 'unknown')!;
    expect(unknown.enabled).not.toBe(true);
  });

  it('shows a path as inside the home folder only at a folder boundary', async () => {
    const sibling = `${home}2`;
    try {
      put(join(sibling, '.claude-plugin', 'plugin.json'), { name: 'helper' });
      put(join(home, '.claude', 'plugins', 'installed_plugins.json'), { version: 2, plugins: { 'helper@mkt': [{ scope: 'user', installPath: sibling, version: '1.0.0' }] } });
      const inv = await collectInventory({ root, home });
      const helper = inv.plugins.find((p) => p.id === 'helper@mkt')!;
      expect(helper.source).toBe(sibling);
      const src = inv.tools.find((t) => t.id === 'CLAUDE_CODE')!.sources.find((s) => s.path.endsWith('.claude.json'))!;
      expect(src.path.startsWith('~')).toBe(true);
    } finally {
      rmSync(sibling, { recursive: true, force: true });
    }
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

  it('hides secrets in header arguments, inside longer text, after a flag in a command line, and in URL fragments', () => {
    const anthropic = 'sk-ant-api03-' + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const github = 'ghp_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    // An MCP proxy given its headers as arguments.
    expect(redactArgs(['--header', `Authorization: Bearer ${anthropic}`, '-H', `X-API-Key: ${github}`, '-H', 'Content-Type: application/json'])).toEqual([
      '--header', `Authorization: ${HIDDEN}`, '-H', `X-API-Key: ${HIDDEN}`, '-H', 'Content-Type: application/json',
    ]);
    expect(redactArgs(['--header', `X-Custom: prefix-${github}`, `see:${github}`]).join(' ')).not.toContain(github.slice(4));
    expect(redactArgs(['Bearer', 'short'])).toEqual(['Bearer', HIDDEN]);
    // A command line keeps the flag context and the word after Bearer.
    expect(redactCommand('tool --api-key abc123 --verbose')).toBe(`tool --api-key ${HIDDEN} --verbose`);
    expect(redactCommand('curl -H "Authorization: Bearer tok" x')).not.toContain('tok"');
    // URLs: a stray % does not fail the page; fragments are checked like a query.
    expect(redactUrl('https://example.com/a%zz/b?q=1%')).toBe('https://example.com/a%zz/b?q=1%');
    expect(redactUrl('https://example.com/cb#access_token=abc&state=ok')).toBe(`https://example.com/cb#access_token=${HIDDEN}&state=ok`);
    expect(redactUrl(`https://example.com/mcp?client=x&k=${github}`)).toBe(`https://example.com/mcp?client=x&k=${HIDDEN}`);
    expect(redactUrl('https://mcp.context7.com/mcp?client=claude-code-plugin')).toBe('https://mcp.context7.com/mcp?client=claude-code-plugin');
  });

  it('does not hide ordinary paths, packages and names', () => {
    for (const ok of ['@supabase/mcp-server-supabase@latest', 'E:\\Tools\\server\\index.js', 'firebase-tools@latest', 'edaxqmiksnxdqlqkdicp', '--dir', 'https://mcp.context7.com/mcp']) {
      expect(looksSecret(ok)).toBe(false);
    }
    for (const bad of SECRETS.filter((s) => /^(sbp_|sk-|ghp_|Qx7)/.test(s))) expect(looksSecret(bad)).toBe(true);
  });

  it('hides a password inside a URL in an argument, a NAME=value pair and longer text', () => {
    expect(redactArgs(['-y', 'server-postgres', 'postgresql://shop:pa55word@localhost:5432/shop'])).toEqual(['-y', 'server-postgres', `postgresql://shop:${HIDDEN}@localhost:5432/shop`]);
    expect(redactArgs(['--db=mysql://root:pa55word@db/app'])).toEqual([`--db=mysql://root:${HIDDEN}@db/app`]);
    expect(redactCommand('connect redis://:pa55word@cache:6379 now')).toBe(`connect redis://:${HIDDEN}@cache:6379 now`);
    // A URL with no password, and an e-mail-like user@host, are left alone.
    expect(redactArgs(['postgresql://localhost:5432/shop', 'git@github.com:org/repo.git'])).toEqual(['postgresql://localhost:5432/shop', 'git@github.com:org/repo.git']);
  });

  it('leaves Windows paths and host:port arguments exactly as written', () => {
    const args = ['E:\\Tools\\server\\index.js', 'C:/tools/x.js', '--bind', 'localhost:8934', '127.0.0.1:8080', 'Accept:application/json'];
    expect(redactArgs(args)).toEqual(args);
    expect(redactCommand('node E:\\Tools\\server\\index.js --bind localhost:8934')).toBe('node E:\\Tools\\server\\index.js --bind localhost:8934');
    // A header value that is hidden is still hidden.
    expect(redactArgs(['-H', 'Authorization:Bearer abc'])).toEqual(['-H', `Authorization: ${HIDDEN}`]);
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
