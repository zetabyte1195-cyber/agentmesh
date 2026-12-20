<script lang="ts" module>
  export type ToolId = 'CLAUDE_CODE' | 'ANTIGRAVITY' | 'GEMINI_CLI';
  export type Scope = 'user' | 'project' | 'local' | 'plugin' | 'builtin';
  export interface InventorySource { path: string; what: string; found: boolean; problem?: string }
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
    envNames: string[];
    headerNames: string[];
    enabled: boolean | null;
    note?: string;
    alsoIn?: string[];
  }
  export interface SkillInfo { tool: ToolId; name: string; description: string; scope: Scope; plugin?: string; sources: string[] }
  export interface PluginInfo { tool: ToolId; id: string; name: string; description?: string; version?: string; marketplace?: string; enabled: boolean | null; source: string; skills: number; mcpServers: number; note?: string }
  export interface Inventory { generatedAt: string; tools: { id: ToolId; label: string; sources: InventorySource[] }[]; mcpServers: McpServerInfo[]; skills: SkillInfo[]; plugins: PluginInfo[] }
</script>

<script lang="ts">
  // Tools: what each agent tool can use, read from the tool's own settings files by the daemon. Read-only (change
  // these in the tool itself); secrets were already hidden by the daemon before anything reached this page.
  import { onMount } from 'svelte';
  import { get } from './api';

  let { load = () => get<Inventory>('/api/inventory') }: { load?: () => Promise<Inventory> } = $props();

  let inv = $state<Inventory | null>(null);
  let error = $state('');
  let busy = $state(false);
  let tool = $state<ToolId>('CLAUDE_CODE');
  let section = $state<'mcp' | 'plugins' | 'skills'>('mcp');
  let query = $state('');
  let skillLimit = $state(150);

  async function refresh() {
    busy = true;
    error = '';
    try {
      inv = await load();
      if (!inv.tools.some((t) => t.id === tool)) tool = inv.tools[0]?.id ?? 'CLAUDE_CODE';
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }
  onMount(() => void refresh());

  const q = $derived(query.trim().toLowerCase());
  const hit = (...parts: (string | undefined)[]) => !q || parts.some((p) => p?.toLowerCase().includes(q));
  const mcp = $derived((inv?.mcpServers ?? []).filter((m) => m.tool === tool && hit(m.name, m.command, m.url, m.plugin, ...(m.args ?? []))));
  const plugins = $derived((inv?.plugins ?? []).filter((p) => p.tool === tool && hit(p.name, p.id, p.description)));
  const skills = $derived((inv?.skills ?? []).filter((s) => s.tool === tool && hit(s.name, s.description, s.plugin)));
  const count = (id: ToolId) => ({
    mcp: (inv?.mcpServers ?? []).filter((m) => m.tool === id).length,
    plugins: (inv?.plugins ?? []).filter((p) => p.tool === id).length,
    skills: (inv?.skills ?? []).filter((s) => s.tool === id).length,
  });
  const current = $derived(inv?.tools.find((t) => t.id === tool));

  const SCOPE: Record<Scope, string> = { user: 'You, every project', project: 'This project, shared', local: 'This project, only you', plugin: 'From a plugin', builtin: 'Built in' };
  const status = (on: boolean | null, askFirst = false) =>
    on === true
      ? { label: 'On', tone: 'border-green-600 text-green-700 dark:text-green-400' }
      : on === false
        ? { label: 'Off', tone: 'border-stone-400 text-stone-600 dark:text-stone-300' }
        : { label: askFirst ? 'Asks first' : 'Not recorded', tone: 'border-amber-500 text-amber-700 dark:text-amber-400' };
  const badge = 'rounded-full border px-2 py-0.5 text-xs font-medium';
  const chip = (on: boolean) => ['rounded-full border px-3 py-1 text-sm', on ? 'border-stone-900 bg-stone-900 text-white dark:border-stone-100 dark:bg-stone-100 dark:text-stone-900' : 'border-stone-300 hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-800'];
  const card = 'rounded-xl border border-stone-200 bg-white p-3 dark:border-stone-800 dark:bg-stone-900';
  const when = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
</script>

<section aria-label="Tools">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h1 class="font-display text-2xl font-semibold">Tools</h1>
      <p class="mt-1 max-w-3xl text-sm text-stone-600 dark:text-stone-300">What each agent tool can use: its MCP servers, plugins and skills, read from the tool's own settings. This page only reads them; change them in the tool itself. Keys and tokens are hidden.</p>
    </div>
    <div class="flex items-center gap-3">
      {#if inv}<span class="text-xs text-stone-500">Read at {when(inv.generatedAt)}</span>{/if}
      <button class="rounded-md border border-stone-300 px-3 py-1.5 text-sm hover:bg-stone-100 disabled:opacity-50 dark:border-stone-700 dark:hover:bg-stone-800" disabled={busy} onclick={() => void refresh()}>{busy ? 'Reading…' : 'Read again'}</button>
    </div>
  </div>

  {#if error}
    <p class="mt-4 rounded-lg border border-red-500 bg-red-50 p-3 text-sm dark:bg-red-950" role="alert">Could not read the tools: {error}</p>
  {:else if !inv}
    <p class="mt-6 text-sm text-stone-500" role="status">Reading the tools' settings…</p>
  {:else}
    <div class="mt-5 flex flex-wrap gap-2 border-b border-stone-200 pb-3 dark:border-stone-800" role="tablist" aria-label="Agent tool">
      {#each inv.tools as t (t.id)}
        {@const c = count(t.id)}
        <button role="tab" aria-selected={tool === t.id} class={['rounded-md px-3 py-1.5 text-sm', tool === t.id ? 'bg-stone-100 font-semibold dark:bg-stone-800' : 'text-stone-600 hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-stone-800']} onclick={() => { tool = t.id; skillLimit = 150; }}>
          {t.label} <span class="text-xs text-stone-500">{c.mcp} MCP · {c.plugins} plugins · {c.skills} skills</span>
        </button>
      {/each}
    </div>

    <div class="mt-4 flex flex-wrap items-center gap-2">
      <div class="flex gap-2" role="group" aria-label="Show">
        <button class={chip(section === 'mcp')} aria-pressed={section === 'mcp'} onclick={() => (section = 'mcp')}>MCP servers ({mcp.length})</button>
        <button class={chip(section === 'plugins')} aria-pressed={section === 'plugins'} onclick={() => (section = 'plugins')}>Plugins ({plugins.length})</button>
        <button class={chip(section === 'skills')} aria-pressed={section === 'skills'} onclick={() => (section = 'skills')}>Skills ({skills.length})</button>
      </div>
      <label class="ml-auto flex items-center gap-2 text-sm">
        <span class="sr-only">Search</span>
        <input type="search" placeholder="Search by name or description" bind:value={query} class="w-72 max-w-full rounded-md border border-stone-300 bg-white px-3 py-1.5 text-sm dark:border-stone-700 dark:bg-stone-900" />
      </label>
    </div>

    {#if section === 'mcp'}
      {#if mcp.length === 0}
        <p class="mt-4 text-sm text-stone-500">{q ? 'No MCP server matches.' : 'No MCP servers are set up in this tool.'}</p>
      {:else}
        <ul class="mt-3 grid gap-2">
          {#each mcp as m (`${m.scope}|${m.plugin ?? ''}|${m.name}|${m.source}`)}
            {@const st = status(m.enabled, m.scope === 'project')}
            <li class={card}>
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <strong class="font-display text-base">{m.name}</strong>
                <span class={[badge, st.tone]}>{st.label}</span>
                <span class="text-xs text-stone-500">{m.scope === 'plugin' && m.plugin ? `From the ${m.plugin} plugin` : SCOPE[m.scope]}</span>
                <span class="ml-auto font-mono text-xs uppercase text-stone-500">{m.transport === 'stdio' ? 'local program' : m.transport}</span>
              </div>
              {#if m.command || m.url}
                <p class="mt-2 overflow-x-auto whitespace-nowrap rounded-md bg-stone-50 px-2 py-1 font-mono text-xs dark:bg-stone-950">{m.url ?? [m.command, ...(m.args ?? [])].join(' ')}</p>
              {/if}
              <div class="mt-1 flex flex-wrap gap-x-4 text-xs text-stone-500">
                {#if m.envNames.length}<span>Settings: {m.envNames.join(', ')}</span>{/if}
                {#if m.headerNames.length}<span>Headers: {m.headerNames.join(', ')}</span>{/if}
                <span class="font-mono">{m.source}</span>
                {#if m.alsoIn?.length}<span>Also in {m.alsoIn.join(', ')}</span>{/if}
              </div>
              {#if m.note}<p class="mt-1 text-xs text-amber-700 dark:text-amber-400">{m.note}</p>{/if}
            </li>
          {/each}
        </ul>
      {/if}
    {:else if section === 'plugins'}
      {#if plugins.length === 0}
        <p class="mt-4 text-sm text-stone-500">{q ? 'No plugin matches.' : 'No plugins found for this tool.'}</p>
      {:else}
        <ul class="mt-3 grid gap-2 md:grid-cols-2">
          {#each plugins as p (p.id)}
            {@const st = status(p.enabled)}
            <li class={card}>
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <strong class="font-display text-base">{p.name}</strong>
                <span class={[badge, st.tone]}>{st.label}</span>
                {#if p.version}<span class="text-xs text-stone-500">v{p.version}</span>{/if}
                {#if p.marketplace}<span class="text-xs text-stone-500">from {p.marketplace}</span>{/if}
              </div>
              {#if p.description}<p class="mt-1 text-sm text-stone-600 dark:text-stone-300">{p.description}</p>{/if}
              <p class="mt-1 text-xs text-stone-500">{p.skills} skills · {p.mcpServers} MCP servers · <span class="font-mono">{p.source}</span></p>
              {#if p.note}<p class="mt-1 text-xs text-amber-700 dark:text-amber-400">{p.note}</p>{/if}
            </li>
          {/each}
        </ul>
      {/if}
    {:else}
      {#if skills.length === 0}
        <p class="mt-4 text-sm text-stone-500">{q ? 'No skill matches.' : 'No skills found for this tool.'}</p>
      {:else}
        <ul class="mt-3 grid gap-2 md:grid-cols-2">
          {#each skills.slice(0, skillLimit) as s (`${s.scope}|${s.plugin ?? ''}|${s.name}`)}
            <li class={card}>
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <strong class="font-mono text-sm">{s.name}</strong>
                <span class="text-xs text-stone-500">{s.scope === 'plugin' && s.plugin ? `From the ${s.plugin} plugin` : SCOPE[s.scope]}</span>
              </div>
              {#if s.description}<p class="mt-1 line-clamp-3 text-sm text-stone-600 dark:text-stone-300">{s.description}</p>{/if}
              <p class="mt-1 truncate font-mono text-xs text-stone-500" title={s.sources.join('\n')}>{s.sources[0]}{s.sources.length > 1 ? ` (and ${s.sources.length - 1} more)` : ''}</p>
            </li>
          {/each}
        </ul>
        {#if skills.length > skillLimit}
          <button class="mt-3 rounded-md border border-stone-300 px-3 py-1.5 text-sm hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-800" onclick={() => (skillLimit += 300)}>Show more ({skills.length - skillLimit} left)</button>
        {/if}
      {/if}
    {/if}

    {#if current}
      <details class="mt-8 text-sm">
        <summary class="cursor-pointer text-stone-600 dark:text-stone-300">Where {current.label} keeps these ({current.sources.filter((s) => s.found).length} of {current.sources.length} places found{current.sources.some((s) => s.problem) ? ', with problems' : ''})</summary>
        <ul class="mt-2 grid gap-1">
          {#each current.sources as s (s.path)}
            <li class="flex flex-wrap gap-x-3 text-xs">
              <span class={s.problem ? 'text-red-700 dark:text-red-400' : s.found ? 'text-green-700 dark:text-green-400' : 'text-stone-500'}>{s.problem ? 'Problem' : s.found ? 'Found' : 'Not there'}</span>
              <span>{s.what}</span>
              <span class="font-mono text-stone-500">{s.path}</span>
              {#if s.problem}<span class="text-red-700 dark:text-red-400">{s.problem}</span>{/if}
            </li>
          {/each}
        </ul>
      </details>
    {/if}
  {/if}
</section>
