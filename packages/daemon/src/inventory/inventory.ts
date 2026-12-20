// The tools inventory: which MCP servers, skills and plugins each agent tool has, read from the tools' own
// configuration files (read-only; AgentMesh never writes them). Secrets are hidden here, in the daemon, so they
// never reach the browser: env and header values are not read out at all, arguments and URLs are redacted.
//
// Where each tool keeps them was read from real installations (2026-12); the formats are the tools' own and
// can change with their updates, so every reader tolerates missing or unexpected files and reports them.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { redactArgs, redactCommand, redactUrl } from './redact.js';

export type ToolId = 'CLAUDE_CODE' | 'ANTIGRAVITY' | 'GEMINI_CLI';
export type Scope = 'user' | 'project' | 'local' | 'plugin' | 'builtin';

export interface InventorySource {
  path: string;
  what: string;
  found: boolean;
  problem?: string;
}

export interface McpServerInfo {
  tool: ToolId;
  name: string;
  scope: Scope;
  plugin?: string;
  source: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  /** Names only: values are never read out. */
  envNames: string[];
  headerNames: string[];
  /** true on, false off, null: the tool decides (e.g. asks first) or it is not recorded. */
  enabled: boolean | null;
  note?: string;
  /** The same server, written the same way, in another of the tool's files. */
  alsoIn?: string[];
}

export interface SkillInfo {
  tool: ToolId;
  name: string;
  description: string;
  scope: Scope;
  plugin?: string;
  /** Every place this skill was found (the same skill can be in several folders). */
  sources: string[];
}

export interface PluginInfo {
  tool: ToolId;
  id: string;
  name: string;
  description?: string;
  version?: string;
  marketplace?: string;
  enabled: boolean | null;
  source: string;
  skills: number;
  mcpServers: number;
  note?: string;
}

export interface ToolInventory {
  id: ToolId;
  label: string;
  sources: InventorySource[];
}

export interface Inventory {
  generatedAt: string;
  tools: ToolInventory[];
  mcpServers: McpServerInfo[];
  skills: SkillInfo[];
  plugins: PluginInfo[];
}

export interface InventoryOptions {
  /** The project's folder: its own .mcp.json, .agents/, .claude/ are read too. */
  root: string;
  home?: string;
}

const MAX_CONFIG_BYTES = 16 << 20;
const SKILL_HEAD_BYTES = 8192;
const MAX_SKILLS_PER_FOLDER = 5000;
const MAX_DESCRIPTION = 400;

// ---- small readers ---------------------------------------------------------------------------------

/** JSON as the tools write it: some of their files carry comments or trailing commas. */
export function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Remove comments and trailing commas outside strings, then try again.
    let out = '';
    let inString = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (inString) {
        out += c;
        if (c === '\\') out += text[++i] ?? '';
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        inString = true;
        out += c;
      } else if (c === '/' && text[i + 1] === '/') {
        while (i < text.length && text[i] !== '\n') i++;
        out += '\n';
      } else if (c === '/' && text[i + 1] === '*') {
        i += 2;
        while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
        i++;
      } else out += c;
    }
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
/** A JSON file of a plugin or extension, read only up to the same size as a config file; null when missing, too large or not JSON. */
function readJsonCapped(path: string): unknown {
  try {
    if (!existsSync(path) || statSync(path).size > MAX_CONFIG_BYTES) return null;
    return parseJsonLoose(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** The entries of a folder, or none when it cannot be read (a file where a folder was expected, no permission). */
function namesIn(dir: string): string[] {
  try {
    return statSync(dir).isDirectory() ? readdirSync(dir) : [];
  } catch {
    return [];
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

class Reader {
  readonly sources: InventorySource[] = [];
  constructor(private readonly home: string) {}

  display(p: string): string {
    const h = resolve(this.home);
    const abs = resolve(p);
    // Inside the home folder only at a folder boundary: a folder named like the home folder plus more is not inside it.
    const [a, b] = process.platform === 'win32' ? [abs.toLowerCase(), h.toLowerCase()] : [abs, h];
    const same = a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
    return same ? `~${abs.slice(h.length)}` : abs;
  }

  /** A JSON config file; recorded as a source either way. */
  json(path: string, what: string): Json | null {
    if (!existsSync(path)) {
      this.sources.push({ path: this.display(path), what, found: false });
      return null;
    }
    try {
      if (statSync(path).size > MAX_CONFIG_BYTES) throw new Error('too large to read');
      const data = parseJsonLoose(readFileSync(path, 'utf8'));
      if (!isObj(data)) throw new Error('not a JSON object');
      this.sources.push({ path: this.display(path), what, found: true });
      return data;
    } catch (err) {
      this.sources.push({ path: this.display(path), what, found: true, problem: `Could not read it: ${(err as Error).message.slice(0, 200)}` });
      return null;
    }
  }

  folder(path: string, what: string): string[] {
    let names: string[] = [];
    try {
      names = readdirSync(path, { withFileTypes: true })
        .filter((d) => d.isDirectory() || d.isSymbolicLink())
        .map((d) => d.name)
        .filter((n) => !n.startsWith('.'))
        .sort();
      this.sources.push({ path: this.display(path), what, found: true });
    } catch {
      this.sources.push({ path: this.display(path), what, found: false });
    }
    return names.slice(0, MAX_SKILLS_PER_FOLDER);
  }
}

/** The start of a file, read without blocking the daemon (thousands of skills are read per inventory). */
async function head(path: string, bytes: number): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(path, 'r');
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

/** At most this many skill files open at once. */
const PARALLEL_READS = 32;
async function inBatches<T, R>(items: readonly T[], fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_READS, items.length) }, worker));
  return out;
}

/** name and description from a SKILL.md's front matter (simple YAML: key: value, quoted, or a folded block). */
export function skillFrontMatter(text: string): { name?: string; description?: string } {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const lines = m[1]!.split(/\r?\n/);
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1]!;
    let value = kv[2]!.trim();
    if (/^[>|][-+]?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) block.push(lines[++i]!.trim());
      value = block.join(' ');
    } else if (/^(['"]).*\1$/.test(value)) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'");
    }
    out[key] = value;
  }
  return { ...(out.name ? { name: out.name } : {}), ...(out.description ? { description: out.description } : {}) };
}

async function readSkill(dir: string): Promise<{ name?: string; description?: string } | null> {
  const text = await head(join(dir, 'SKILL.md'), SKILL_HEAD_BYTES);
  return text === null ? null : skillFrontMatter(text);
}

const samePath = (a: string, b: string) => {
  const n = (p: string) => resolve(p.replace(/\//g, '\\')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : resolve(a) === resolve(b);
};

// ---- MCP entries -----------------------------------------------------------------------------------

function mcpFrom(tool: ToolId, name: string, raw: unknown, base: { scope: Scope; source: string; plugin?: string; enabled?: boolean | null; note?: string }): McpServerInfo | null {
  if (!isObj(raw)) return null;
  const url = str(raw.url) ?? str(raw.serverUrl) ?? str(raw.httpUrl);
  const type = str(raw.type);
  const transport: McpServerInfo['transport'] = type === 'sse' ? 'sse' : url || type === 'http' || type === 'streamable-http' ? 'http' : 'stdio';
  const disabled = raw.disabled === true || raw.enabled === false;
  const command = str(raw.command);
  return {
    tool,
    name,
    scope: base.scope,
    ...(base.plugin ? { plugin: base.plugin } : {}),
    source: base.source,
    transport,
    ...(command ? { command: redactCommand(command) } : {}),
    ...(Array.isArray(raw.args) ? { args: redactArgs(raw.args) } : {}),
    ...(url ? { url: redactUrl(url) } : {}),
    envNames: isObj(raw.env) ? Object.keys(raw.env).sort() : [],
    headerNames: isObj(raw.headers) ? Object.keys(raw.headers).sort() : [],
    enabled: disabled ? false : base.enabled === undefined ? true : base.enabled,
    ...(base.note ? { note: base.note } : {}),
  };
}

function mcpMap(v: unknown): Json {
  if (!isObj(v)) return {};
  return isObj(v.mcpServers) ? v.mcpServers : v;
}

// ---- skills (deduplicated by tool + scope + name) ------------------------------------------------

interface PendingSkill {
  tool: ToolId;
  scope: Scope;
  dir: string;
  folderName: string;
  display: string;
  plugin?: string;
  /** The plugin's full id (name@marketplace), for counting: two plugins can share a name. */
  pluginId?: string;
}

/** Skill folders are queued while the configuration is read, then read together, without blocking. */
class Skills {
  private readonly byKey = new Map<string, SkillInfo>();
  private readonly pending: PendingSkill[] = [];
  /** Skills found per plugin (tool + plugin name), once read. */
  readonly perPlugin = new Map<string, number>();

  queue(p: PendingSkill): void {
    this.pending.push(p);
  }

  async readAll(): Promise<void> {
    const found = await inBatches(this.pending, (p) => readSkill(p.dir));
    this.pending.forEach((p, i) => {
      const fm = found[i];
      if (!fm) return; // a folder without SKILL.md is not a skill
      this.add(p.tool, p.scope, fm, p.folderName, p.display, p.plugin);
      if (p.pluginId) this.perPlugin.set(`${p.tool}:${p.pluginId}`, (this.perPlugin.get(`${p.tool}:${p.pluginId}`) ?? 0) + 1);
    });
    this.pending.length = 0;
  }

  private add(tool: ToolId, scope: Scope, fm: { name?: string; description?: string }, folderName: string, display: string, plugin?: string): void {
    const name = (fm.name ?? folderName).slice(0, 120);
    const key = `${tool}\u0000${scope}\u0000${plugin ?? ''}\u0000${name.toLowerCase()}`;
    const existing = this.byKey.get(key);
    if (existing) {
      if (!existing.sources.includes(display)) existing.sources.push(display);
      return;
    }
    const description = (fm.description ?? '').replace(/\s+/g, ' ').trim();
    this.byKey.set(key, {
      tool,
      name,
      description: description.length > MAX_DESCRIPTION ? `${description.slice(0, MAX_DESCRIPTION - 1)}…` : description,
      scope,
      ...(plugin ? { plugin } : {}),
      sources: [display],
    });
  }

  list(): SkillInfo[] {
    return [...this.byKey.values()].sort((a, b) => a.tool.localeCompare(b.tool) || a.name.localeCompare(b.name));
  }
}

function addSkillFolder(r: Reader, skills: Skills, tool: ToolId, scope: Scope, folder: string, what: string, plugin?: string): void {
  for (const name of r.folder(folder, what)) {
    const dir = join(folder, name);
    skills.queue({ tool, scope, dir, folderName: name, display: r.display(dir), ...(plugin ? { plugin } : {}) });
  }
}

// ---- Claude Code -----------------------------------------------------------------------------------

function claudeCode(o: Required<InventoryOptions>, mcp: McpServerInfo[], skills: Skills, plugins: PluginInfo[]): ToolInventory {
  const r = new Reader(o.home);
  const claudeJsonPath = join(o.home, '.claude.json');
  const claudeJson = r.json(claudeJsonPath, 'MCP servers for you and for each project') ?? {};
  const claudeDir = join(o.home, '.claude');

  // Settings: user, then project, then the project's local file (later ones win), as Claude Code applies them.
  const settings = [r.json(join(claudeDir, 'settings.json'), 'Your settings (plugins on/off)'), r.json(join(o.root, '.claude', 'settings.json'), "The project's settings"), r.json(join(o.root, '.claude', 'settings.local.json'), "The project's local settings")];
  const enabledPlugins: Record<string, boolean> = {};
  let enableAllProject = false;
  for (const s of settings) {
    if (!s) continue;
    if (isObj(s.enabledPlugins)) for (const [k, v] of Object.entries(s.enabledPlugins)) if (typeof v === 'boolean') enabledPlugins[k] = v;
    if (typeof s.enableAllProjectMcpServers === 'boolean') enableAllProject = s.enableAllProjectMcpServers;
  }

  const userSource = r.display(claudeJsonPath);
  for (const [name, raw] of Object.entries(mcpMap(claudeJson.mcpServers))) {
    const e = mcpFrom('CLAUDE_CODE', name, raw, { scope: 'user', source: userSource });
    if (e) mcp.push(e);
  }

  const projects = isObj(claudeJson.projects) ? claudeJson.projects : {};
  const projectKey = Object.keys(projects).find((k) => samePath(k, o.root));
  const projectEntry = projectKey && isObj(projects[projectKey]) ? projects[projectKey] : {};
  for (const [name, raw] of Object.entries(mcpMap(projectEntry.mcpServers))) {
    const e = mcpFrom('CLAUDE_CODE', name, raw, { scope: 'local', source: `${userSource} (this project)` });
    if (e) mcp.push(e);
  }

  const mcpJsonPath = join(o.root, '.mcp.json');
  const projectMcp = r.json(mcpJsonPath, "The project's shared MCP servers");
  const enabledList = Array.isArray(projectEntry.enabledMcpjsonServers) ? projectEntry.enabledMcpjsonServers.map(String) : [];
  const disabledList = Array.isArray(projectEntry.disabledMcpjsonServers) ? projectEntry.disabledMcpjsonServers.map(String) : [];
  for (const [name, raw] of Object.entries(mcpMap(projectMcp))) {
    const decided = disabledList.includes(name) ? false : enabledList.includes(name) || enableAllProject ? true : null;
    const e = mcpFrom('CLAUDE_CODE', name, raw, {
      scope: 'project',
      source: r.display(mcpJsonPath),
      enabled: decided,
      ...(decided === null ? { note: 'Claude Code asks you before it uses a server from the project.' } : {}),
    });
    if (e) mcp.push(e);
  }

  addSkillFolder(r, skills, 'CLAUDE_CODE', 'user', join(claudeDir, 'skills'), 'Your skills');
  addSkillFolder(r, skills, 'CLAUDE_CODE', 'project', join(o.root, '.claude', 'skills'), "The project's skills");

  const installed = r.json(join(claudeDir, 'plugins', 'installed_plugins.json'), 'Installed plugins');
  const pluginMap = installed && isObj(installed.plugins) ? installed.plugins : {};
  for (const [id, entries] of Object.entries(pluginMap)) {
    const list = Array.isArray(entries) ? entries : [entries];
    const entry = list.find((e) => isObj(e) && (!e.projectPath || samePath(String(e.projectPath), o.root))) as Json | undefined;
    if (!entry) continue;
    const installPath = str(entry.installPath);
    const [name, marketplace] = id.includes('@') ? [id.slice(0, id.lastIndexOf('@')), id.slice(id.lastIndexOf('@') + 1)] : [id, undefined];
    const enabled = id in enabledPlugins ? enabledPlugins[id]! : null;
    let description: string | undefined;
    let version = str(entry.version);
    let nMcp = 0;
    if (installPath && existsSync(installPath)) {
      const manifestPath = join(installPath, '.claude-plugin', 'plugin.json');
      const manifest = readJsonCapped(manifestPath);
      if (isObj(manifest)) {
        description = str(manifest.description);
        version = str(manifest.version) ?? version;
      }
      const servers: Json = { ...(isObj(manifest) && isObj(manifest.mcpServers) ? manifest.mcpServers : {}) };
      const pluginMcpPath = join(installPath, '.mcp.json');
      Object.assign(servers, mcpMap(readJsonCapped(pluginMcpPath)));
      for (const [sName, raw] of Object.entries(servers)) {
        const e = mcpFrom('CLAUDE_CODE', sName, raw, { scope: 'plugin', plugin: name, source: r.display(installPath), enabled: enabled === false ? false : enabled });
        if (e) {
          mcp.push(e);
          nMcp++;
        }
      }
      const skillDir = join(installPath, 'skills');
      {
        for (const sName of namesIn(skillDir).filter((n) => !n.startsWith('.')).slice(0, MAX_SKILLS_PER_FOLDER)) {
          const dir = join(skillDir, sName);
          skills.queue({ tool: 'CLAUDE_CODE', scope: 'plugin', dir, folderName: sName, display: r.display(dir), plugin: name, pluginId: id });
        }
      }
    }
    plugins.push({
      tool: 'CLAUDE_CODE',
      id,
      name,
      ...(description ? { description: description.slice(0, MAX_DESCRIPTION) } : {}),
      ...(version ? { version } : {}),
      ...(marketplace ? { marketplace } : {}),
      enabled,
      source: installPath ? r.display(installPath) : r.display(join(claudeDir, 'plugins')),
      skills: 0, // counted once the skills are read
      mcpServers: nMcp,
      ...(installPath && !existsSync(installPath)
        ? { note: 'Its folder is missing: reinstall it in Claude Code.' }
        : enabled === null
          ? { note: 'Installed, but not switched on in any settings file.' }
          : {}),
    });
  }

  return { id: 'CLAUDE_CODE', label: 'Claude Code', sources: r.sources };
}

// ---- Antigravity -----------------------------------------------------------------------------------

/** Antigravity keeps its settings in ~/.gemini/antigravity, and (some installations) also ~/.gemini/antigravity-ide. */
const ANTIGRAVITY_FOLDERS = ['antigravity', 'antigravity-ide'];

function antigravity(o: Required<InventoryOptions>, mcp: McpServerInfo[], skills: Skills, plugins: PluginInfo[]): ToolInventory {
  const r = new Reader(o.home);
  for (const folder of ANTIGRAVITY_FOLDERS) {
    const base = join(o.home, '.gemini', folder);
    if (!existsSync(base)) continue;
    const cfgPath = join(base, 'mcp_config.json');
    const cfg = r.json(cfgPath, 'Your MCP servers');
    for (const [name, raw] of Object.entries(mcpMap(cfg))) {
      const e = mcpFrom('ANTIGRAVITY', name, raw, { scope: 'user', source: r.display(cfgPath) });
      if (e) mcp.push(e);
    }
    addSkillFolder(r, skills, 'ANTIGRAVITY', 'user', join(base, 'skills'), 'Your skills');
    addSkillFolder(r, skills, 'ANTIGRAVITY', 'builtin', join(base, 'builtin', 'skills'), 'Built-in skills');
    const pluginsDir = join(base, 'builtin', 'plugins');
    for (const p of r.folder(pluginsDir, 'Built-in plugins')) {
      const manifestPath = join(pluginsDir, p, 'plugin.json');
      const manifest = readJsonCapped(manifestPath);
      const m = isObj(manifest) ? manifest : {};
      const id = `${p}@builtin`;
      if (plugins.some((x) => x.tool === 'ANTIGRAVITY' && x.id === id)) continue;
      const description = str(m.description);
      plugins.push({
        tool: 'ANTIGRAVITY',
        id,
        name: str(m.displayName) ?? str(m.name) ?? p,
        ...(description ? { description: description.slice(0, MAX_DESCRIPTION) } : {}),
        enabled: null,
        source: r.display(join(pluginsDir, p)),
        skills: 0,
        mcpServers: 0,
        note: 'Comes with Antigravity. Whether it is switched on is not recorded in a file AgentMesh can read.',
      });
    }
  }
  // ~/.gemini/config: where Antigravity keeps the MCP servers, skills and plugins you add yourself.
  const cfgBase = join(o.home, '.gemini', 'config');
  if (existsSync(cfgBase)) {
    const cfgPath = join(cfgBase, 'mcp_config.json');
    for (const [name, raw] of Object.entries(mcpMap(r.json(cfgPath, 'Your MCP servers')))) {
      const e = mcpFrom('ANTIGRAVITY', name, raw, { scope: 'user', source: r.display(cfgPath) });
      if (e) mcp.push(e);
    }
    addSkillFolder(r, skills, 'ANTIGRAVITY', 'user', join(cfgBase, 'skills'), 'Your skills');
    const state = r.json(join(cfgBase, 'config.json'), 'Your plugins (on or off)');
    const states = isObj(state) && isObj(state.plugins) ? state.plugins : {};
    const pluginsDir = join(cfgBase, 'plugins');
    for (const p of r.folder(pluginsDir, 'Your plugins')) {
      const m = readJsonCapped(join(pluginsDir, p, 'plugin.json'));
      const man = isObj(m) ? m : {};
      const st = isObj(states[p]) ? (states[p] as Json) : {};
      const description = str(man.description);
      const version = str(man.version);
      const skillDir = join(pluginsDir, p, 'skills');
      const enabled = typeof st.enabled === 'boolean' ? st.enabled : null;
      let nMcp = 0;
      for (const [sName, raw] of Object.entries(mcpMap(readJsonCapped(join(pluginsDir, p, 'mcp_config.json'))))) {
        const e = mcpFrom('ANTIGRAVITY', sName, raw, { scope: 'plugin', plugin: p, source: r.display(join(pluginsDir, p)), enabled: enabled === false ? false : enabled });
        if (e) {
          mcp.push(e);
          nMcp++;
        }
      }
      const skillNames = namesIn(skillDir).filter((n) => !n.startsWith('.')).slice(0, MAX_SKILLS_PER_FOLDER);
      for (const sName of skillNames) {
        const dir = join(skillDir, sName);
        skills.queue({ tool: 'ANTIGRAVITY', scope: 'plugin', dir, folderName: sName, display: r.display(dir), plugin: p, pluginId: `${p}@installed` });
      }
      plugins.push({
        tool: 'ANTIGRAVITY',
        id: `${p}@installed`,
        name: str(man.displayName) ?? str(man.name) ?? p,
        ...(description ? { description: description.slice(0, MAX_DESCRIPTION) } : {}),
        ...(version ? { version } : {}),
        enabled,
        source: r.display(join(pluginsDir, p)),
        skills: 0, // counted once the skills are read
        mcpServers: nMcp,
        ...(enabled !== null ? {} : { note: "Antigravity's settings do not say whether it is switched on." }),
      });
    }
  }
  const projectCfgPath = join(o.root, '.agents', 'mcp_config.json');
  const projectCfg = r.json(projectCfgPath, "The project's MCP servers");
  for (const [name, raw] of Object.entries(mcpMap(projectCfg))) {
    const e = mcpFrom('ANTIGRAVITY', name, raw, { scope: 'project', source: r.display(projectCfgPath) });
    if (e) mcp.push(e);
  }
  if (existsSync(join(o.root, '.agents', 'skills'))) addSkillFolder(r, skills, 'ANTIGRAVITY', 'project', join(o.root, '.agents', 'skills'), "The project's skills");
  return { id: 'ANTIGRAVITY', label: 'Antigravity', sources: r.sources };
}

// ---- Gemini CLI (shown when it is set up) ------------------------------------------------------------

function geminiCli(o: Required<InventoryOptions>, mcp: McpServerInfo[], plugins: PluginInfo[]): ToolInventory | null {
  const userPath = join(o.home, '.gemini', 'settings.json');
  const projectPath = join(o.root, '.gemini', 'settings.json');
  const extDir = join(o.home, '.gemini', 'extensions');
  if (!existsSync(userPath) && !existsSync(projectPath) && !existsSync(extDir)) return null;
  const r = new Reader(o.home);
  for (const [path, scope] of [[userPath, 'user'], [projectPath, 'project']] as const) {
    const cfg = r.json(path, scope === 'user' ? 'Your settings' : "The project's settings");
    for (const [name, raw] of Object.entries(mcpMap(cfg?.mcpServers))) {
      const e = mcpFrom('GEMINI_CLI', name, raw, { scope, source: r.display(path) });
      if (e) mcp.push(e);
    }
  }
  if (existsSync(extDir)) {
    for (const ext of r.folder(extDir, 'Extensions')) {
      const manifestPath = join(extDir, ext, 'gemini-extension.json');
      const parsed = readJsonCapped(manifestPath);
      const m: Json = isObj(parsed) ? parsed : {};
      let nMcp = 0;
      for (const [name, raw] of Object.entries(mcpMap(m.mcpServers))) {
        const e = mcpFrom('GEMINI_CLI', name, raw, { scope: 'plugin', plugin: ext, source: r.display(join(extDir, ext)) });
        if (e) {
          mcp.push(e);
          nMcp++;
        }
      }
      const description = str(m.description);
      const version = str(m.version);
      plugins.push({ tool: 'GEMINI_CLI', id: ext, name: str(m.name) ?? ext, ...(description ? { description } : {}), ...(version ? { version } : {}), enabled: null, source: r.display(join(extDir, ext)), skills: 0, mcpServers: nMcp });
    }
  }
  return { id: 'GEMINI_CLI', label: 'Gemini CLI', sources: r.sources };
}

// ---- all of it -------------------------------------------------------------------------------------

/** The same server written in two of a tool's folders is one entry that says where else it is. */
function mergeSame(list: McpServerInfo[]): McpServerInfo[] {
  const byKey = new Map<string, McpServerInfo>();
  for (const m of list) {
    const key = JSON.stringify([m.tool, m.scope, m.plugin ?? '', m.name, m.transport, m.command ?? '', m.args ?? [], m.url ?? '', m.envNames, m.headerNames, m.enabled]);
    const seen = byKey.get(key);
    if (seen) {
      if (seen.source !== m.source && !(seen.alsoIn ?? []).includes(m.source)) seen.alsoIn = [...(seen.alsoIn ?? []), m.source];
    } else byKey.set(key, { ...m });
  }
  return [...byKey.values()];
}

export async function collectInventory(options: InventoryOptions): Promise<Inventory> {
  const o: Required<InventoryOptions> = { root: resolve(options.root), home: options.home ?? homedir() };
  const found: McpServerInfo[] = [];
  const plugins: PluginInfo[] = [];
  const skills = new Skills();
  const tools = [claudeCode(o, found, skills, plugins), antigravity(o, found, skills, plugins)];
  const gemini = geminiCli(o, found, plugins);
  if (gemini) tools.push(gemini);
  await skills.readAll();
  for (const p of plugins) p.skills = skills.perPlugin.get(`${p.tool}:${p.id}`) ?? p.skills;
  return {
    generatedAt: new Date().toISOString(),
    tools,
    mcpServers: mergeSame(found).sort((a, b) => a.tool.localeCompare(b.tool) || a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name)),
    skills: skills.list(),
    plugins: plugins.sort((a, b) => a.tool.localeCompare(b.tool) || a.name.localeCompare(b.name)),
  };
}
