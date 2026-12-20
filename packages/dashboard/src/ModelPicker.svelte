<script lang="ts" module>
  type Choices = { models: { id: string; label: string }[]; note: string };
  // One list per tool for the whole page: for Antigravity, asking starts the tool, so it is asked once and only when someone goes to choose.
  const lists = new Map<string, Promise<Choices>>();
  /** For tests: forget the lists asked so far. */
  export function forgetModelLists(): void {
    lists.clear();
  }
</script>

<script lang="ts">
  // The model an agent runs on, shown on its card, with a way to change it there. A change applies from the agent's next run; a run
  // going now is not touched. The same setting as in Setup ("What each agent runs on"), which also takes a full model name.
  import { post } from './api';
  import type { AgentSetting } from './types';

  let { setting, onChanged }: { setting: AgentSetting; onChanged: () => void } = $props();

  const OTHER = '__other__'; // never a model name: those start with a letter or digit
  let open = $state(false);
  let choices = $state<Choices | null>(null);
  let loading = $state(false);
  let picked = $state('');
  let typed = $state('');
  let busy = $state(false);
  let error = $state('');
  let said = $state('');

  const current = $derived(setting.model ?? '');
  const chosen = $derived(picked === OTHER ? typed.trim() : picked);
  const listed = $derived(choices?.models ?? []);

  async function start(): Promise<void> {
    open = true;
    error = '';
    said = '';
    picked = current;
    typed = '';
    if (choices) return;
    loading = true;
    let ask = lists.get(setting.platform);
    if (!ask) {
      ask = post<Choices>('/api/models', { platform: setting.platform });
      lists.set(setting.platform, ask);
      ask.catch(() => lists.delete(setting.platform));
    }
    try {
      choices = await ask;
    } catch (e) {
      // Not kept: the next Change asks again.
      error = `Could not read the list of models: ${(e as Error).message}. You can still type one under "Other".`;
    } finally {
      loading = false;
    }
  }

  async function save(): Promise<void> {
    busy = true;
    error = '';
    try {
      await post('/api/agents/settings', { agentId: setting.id, model: chosen === '' ? null : chosen });
      open = false;
      said = 'Saved. It applies from its next run.';
      onChanged();
    } catch (e) {
      error = (e as Error).message;
    } finally {
      busy = false;
    }
  }

  const small = 'rounded-md border border-stone-300 px-2 py-0.5 text-xs hover:bg-stone-100 disabled:opacity-50 dark:border-stone-700 dark:hover:bg-stone-800';
</script>

{#if setting.canChooseModel}
  <div class="mt-2 text-xs">
    {#if !open}
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-stone-500">Model</span>
        <span class="font-mono text-stone-800 dark:text-stone-100">{current || "the tool's own default"}</span>
        <button class={small} onclick={() => void start()} aria-label={`Change ${setting.id}'s model`}>Change</button>
        {#if said}<span class="text-green-700 dark:text-green-400" role="status">{said}</span>{/if}
      </div>
    {:else}
      <div class="rounded-md border border-stone-200 p-2 dark:border-stone-700">
        <label class="block font-medium" for={`pick-${setting.id}`}>Model for {setting.id}</label>
        <select id={`pick-${setting.id}`} class="mt-1 w-full rounded-md border border-stone-300 bg-white px-2 py-1 text-sm dark:border-stone-700 dark:bg-stone-950" disabled={loading} bind:value={picked}>
          <option value="">The tool's own default</option>
          {#each listed as m (m.id)}<option value={m.id}>{m.label} ({m.id})</option>{/each}
          {#if current && !listed.some((m) => m.id === current)}<option value={current}>{current}</option>{/if}
          <option value={OTHER}>Other (type a name)…</option>
        </select>
        {#if loading}<p class="mt-1 text-stone-500">Reading the models this tool offers…</p>{/if}
        {#if picked === OTHER}
          <input class="mt-1 w-full rounded-md border border-stone-300 bg-white px-2 py-1 font-mono text-sm dark:border-stone-700 dark:bg-stone-950" placeholder="for example claude-sonnet-5-5" aria-label="Model name" spellcheck="false" autocomplete="off" bind:value={typed} />
        {/if}
        {#if choices?.note}<p class="mt-1 text-stone-500">{choices.note}</p>{/if}
        <div class="mt-2 flex gap-2">
          <button class="rounded-md bg-marigold-400 px-2.5 py-1 text-xs font-semibold text-stone-950 hover:bg-marigold-300 disabled:opacity-50" disabled={busy || loading || chosen === current || (picked === OTHER && !typed.trim())} onclick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
          <button class={small} onclick={() => (open = false)}>Cancel</button>
        </div>
      </div>
    {/if}
    {#if error}<p role="alert" class="mt-1 text-red-600 dark:text-red-400">{error}</p>{/if}
  </div>
{/if}
