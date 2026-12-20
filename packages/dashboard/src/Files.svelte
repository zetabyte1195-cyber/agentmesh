<script lang="ts">
  // Files: browse the project and each task's workspace, and edit the project's files in a code editor.
  // A task's workspace is read-only (an agent works there). Saving never overwrites a file that changed since it
  // was opened (an agent's work may have landed): the page says so and lets the Human choose.
  import { onDestroy, onMount, tick } from 'svelte';
  import { ApiError, get, post } from './api';
  import { setLeaveGuard } from './leave';
  import type { CodeEditor } from './monaco';

  interface Root { id: string; label: string; editable: boolean; status?: string }
  interface Entry { name: string; kind: 'dir' | 'file' | 'link'; size?: number }
  interface Listing { path: string; entries: Entry[]; truncated: boolean; editable: boolean }
  interface OpenFile { path: string; size: number; hash: string; binary: boolean; tooLarge: boolean; content: string | null; language: string; editable: boolean }
  type SaveResult = { ok: true; path: string; hash: string; created: boolean } | { ok: false; conflict: true; message: string; currentHash: string | null };

  let {
    makeEditor = async (host: HTMLElement) => (await import('./monaco')).createMonacoEditor(host),
    dark = () => document.documentElement.dataset.theme === 'dark',
  }: { makeEditor?: (host: HTMLElement) => Promise<CodeEditor>; dark?: () => boolean } = $props();

  let roots = $state<Root[]>([]);
  let root = $state('project');
  let folders = $state<Record<string, Listing>>({});
  let expanded = $state<Record<string, boolean>>({ '': true });
  let file = $state<OpenFile | null>(null);
  let dirty = $state(false);
  let conflict = $state<{ message: string; currentHash: string | null } | null>(null);
  let message = $state('');
  let error = $state('');
  let busy = $state(false);
  let editorError = $state('');
  let host = $state<HTMLElement | null>(null);
  let editor: CodeEditor | null = null;
  let editorReady = $state(false);
  let settingText = false;
  let opening = 0; // the latest file asked for: an earlier, slower answer is dropped
  let naming = $state(false);
  let newName = $state('');
  let themeWatch: MutationObserver | null = null;

  const q = (params: Record<string, string>) => new URLSearchParams(params).toString();
  const currentRoot = $derived(roots.find((r) => r.id === root));
  const editable = $derived(Boolean(file?.editable && currentRoot?.editable));

  async function loadFolder(path: string) {
    const asked = root;
    try {
      const listing = await get<Listing>(`/api/files/list?${q({ root: asked, path })}`);
      if (root === asked) folders[path] = listing; // a slow answer about the folder shown before is dropped
    } catch (e) {
      if (root === asked) error = (e as Error).message;
    }
  }

  async function chooseRoot(id: string, select: HTMLSelectElement) {
    if (id === root) return;
    if (!leaveFile()) {
      select.value = root; // stay: the list shows what is still on screen
      return;
    }
    opening++; // a file still being read from the folder shown before is dropped
    root = id;
    folders = {};
    expanded = { '': true };
    closeFile();
    naming = false;
    newName = '';
    error = '';
    message = '';
    await loadFolder('');
  }

  async function toggle(path: string) {
    expanded[path] = !expanded[path];
    if (expanded[path] && !folders[path]) await loadFolder(path);
  }

  /** May the open file be left? Asks first when it has unsaved changes. */
  function leaveFile(): boolean {
    return !dirty || window.confirm(`${file?.path} has changes that are not saved. Leave it and lose them?`);
  }

  async function openFile(path: string) {
    if (file?.path === path) return;
    if (!leaveFile()) return;
    error = '';
    message = '';
    conflict = null;
    const mine = ++opening;
    try {
      const read = await get<OpenFile>(`/api/files/read?${q({ root, path })}`);
      if (mine !== opening) return;
      file = read;
      dirty = false;
      await tick(); // the editor's box is shown only once there is a text file in it
      await showInEditor();
    } catch (e) {
      if (mine === opening) error = (e as Error).message;
    }
  }

  async function showInEditor() {
    if (!file || file.content === null || !host) return;
    if (!editor) {
      try {
        editor = await makeEditor(host);
        editor.onChange(() => {
          if (!settingText) dirty = true;
        });
        editor.onSave(() => void save());
        editor.setDark(dark());
        editorReady = true;
      } catch (e) {
        editorError = `The code editor could not be loaded: ${(e as Error).message}`;
        return;
      }
    }
    settingText = true;
    editor.setValue(file.content);
    settingText = false;
    editor.setLanguage(file.language);
    editor.setReadOnly(!editable);
    editor.focus();
  }

  async function save(overwrite = false) {
    if (!file || !editor || !editable || busy) return;
    busy = true;
    error = '';
    message = '';
    try {
      const baseHash = overwrite && conflict ? conflict.currentHash : file.hash;
      const sent = editor.getValue();
      const r = await post<SaveResult>('/api/files/write', { root, path: file.path, content: sent, baseHash });
      if (r.ok) {
        file = { ...file, hash: r.hash, content: sent };
        // What was typed while saving is not on disk yet.
        dirty = editor.getValue() !== sent;
        conflict = null;
        message = `Saved ${r.path}. It is an uncommitted change in the project until you commit it.`;
      } else {
        conflict = { message: r.message, currentHash: r.currentHash };
      }
    } catch (e) {
      error = e instanceof ApiError ? e.message : (e as Error).message;
    } finally {
      busy = false;
    }
  }

  async function reloadFromDisk() {
    if (!file) return;
    const path = file.path;
    dirty = false;
    file = null;
    conflict = null;
    await openFile(path);
  }

  /** Close the open file, dropping unsaved changes (after a conflict where the file was deleted). */
  function closeFile() {
    dirty = false;
    conflict = null;
    file = null;
  }

  async function newFile() {
    const name = newName.trim();
    if (!name) return;
    if (!leaveFile()) return;
    naming = false;
    newName = '';
    error = '';
    try {
      const r = await post<SaveResult>('/api/files/write', { root: 'project', path: name.trim(), content: '', baseHash: null });
      if (!r.ok) {
        error = r.message.includes('deleted') ? r.message : `${name} already exists.`;
        return;
      }
      folders = {};
      expanded = { ...expanded, '': true };
      await loadFolder('');
      for (const p of Object.keys(expanded)) if (p && expanded[p]) await loadFolder(p);
      dirty = false;
      file = null;
      await openFile(r.path);
    } catch (e) {
      error = (e as Error).message;
    }
  }

  const beforeUnload = (e: BeforeUnloadEvent) => {
    if (dirty) e.preventDefault();
  };

  onMount(async () => {
    window.addEventListener('beforeunload', beforeUnload);
    setLeaveGuard(leaveFile);
    themeWatch = new MutationObserver(() => editor?.setDark(dark()));
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    try {
      roots = (await get<{ roots: Root[] }>('/api/files/roots')).roots;
    } catch (e) {
      error = (e as Error).message;
    }
    await loadFolder('');
  });
  onDestroy(() => {
    setLeaveGuard(null);
    window.removeEventListener('beforeunload', beforeUnload);
    themeWatch?.disconnect();
    editor?.dispose();
  });

  const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
  const size = (n?: number) => (n === undefined ? '' : n < 1024 ? `${n} B` : n < 1 << 20 ? `${Math.round(n / 1024)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);
  const btn = 'rounded-md border border-stone-300 px-3 py-1.5 text-sm hover:bg-stone-100 disabled:opacity-50 dark:border-stone-700 dark:hover:bg-stone-800';
</script>

{#snippet tree(dir: string, depth: number)}
  {@const listing = folders[dir]}
  {#if !listing}
    <li class="px-2 py-1 text-xs text-stone-500" style:padding-left="{depth * 14 + 8}px">Reading…</li>
  {:else}
    {#each listing.entries as e (e.name)}
      {@const path = join(dir, e.name)}
      <li>
        {#if e.kind === 'dir'}
          <button class="flex w-full items-center gap-1.5 rounded px-2 py-0.5 text-left text-sm hover:bg-stone-100 dark:hover:bg-stone-800" style:padding-left="{depth * 14 + 8}px" aria-expanded={Boolean(expanded[path])} onclick={() => void toggle(path)}>
            <span class="w-3 text-xs text-stone-500" aria-hidden="true">{expanded[path] ? '▾' : '▸'}</span>{e.name}
          </button>
          {#if expanded[path]}<ul>{@render tree(path, depth + 1)}</ul>{/if}
        {:else if e.kind === 'link'}
          <span class="flex items-center gap-1.5 px-2 py-0.5 text-sm text-stone-500" style:padding-left="{depth * 14 + 22}px" title="A link: not opened here">{e.name} ↗</span>
        {:else}
          <button class={['flex w-full items-center justify-between gap-2 rounded px-2 py-0.5 text-left text-sm hover:bg-stone-100 dark:hover:bg-stone-800', file?.path === path && 'bg-stone-100 font-semibold dark:bg-stone-800']} style:padding-left="{depth * 14 + 22}px" onclick={() => void openFile(path)}>
            <span class="truncate">{e.name}</span><span class="shrink-0 text-xs text-stone-500">{size(e.size)}</span>
          </button>
        {/if}
      </li>
    {/each}
    {#if listing.truncated}<li class="px-2 text-xs text-stone-500">Only the first {listing.entries.length} are shown.</li>{/if}
    {#if listing.entries.length === 0}<li class="px-2 py-0.5 text-xs text-stone-500" style:padding-left="{depth * 14 + 22}px">Empty</li>{/if}
  {/if}
{/snippet}

<section aria-label="Files" class="flex flex-col">
  <div class="flex flex-wrap items-end justify-between gap-3">
    <div>
      <h1 class="font-display text-2xl font-semibold">Files</h1>
      <p class="mt-1 max-w-3xl text-sm text-stone-600 dark:text-stone-300">The project's files, and what each agent has in its own workspace. You can edit the project's files here; an agent's workspace is shown as it is, read-only.</p>
    </div>
    <div class="flex items-center gap-2">
      <label class="text-sm" for="files-root">Show</label>
      <select id="files-root" class="max-w-80 rounded-md border border-stone-300 bg-white px-2 py-1.5 text-sm dark:border-stone-700 dark:bg-stone-900" value={root} onchange={(e) => void chooseRoot(e.currentTarget.value, e.currentTarget)}>
        {#each roots as r (r.id)}<option value={r.id}>{r.label}{r.editable ? '' : ' (read-only)'}</option>{/each}
      </select>
      {#if currentRoot?.editable && !naming}<button class={btn} onclick={() => (naming = true)}>New file</button>{/if}
    </div>
  </div>

  {#if naming && currentRoot?.editable}
    <form class="mt-3 flex flex-wrap items-center gap-2" onsubmit={(e) => { e.preventDefault(); void newFile(); }}>
      <label class="text-sm" for="files-new">New file</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input id="files-new" class="min-w-72 flex-1 rounded-md border border-stone-300 bg-white px-2 py-1.5 font-mono text-sm dark:border-stone-700 dark:bg-stone-900" placeholder="a path inside the project, for example src/notes.md" spellcheck="false" autocomplete="off" autofocus bind:value={newName} />
      <button class={btn} type="submit" disabled={!newName.trim()}>Create</button>
      <button class={btn} type="button" onclick={() => { naming = false; newName = ''; }}>Cancel</button>
    </form>
  {/if}
  {#if error}<p class="mt-3 rounded-lg border border-red-500 bg-red-50 p-2 text-sm dark:bg-red-950" role="alert">{error}</p>{/if}

  <div class="mt-4 grid min-h-[32rem] grid-cols-1 gap-3 lg:h-[calc(100vh-13rem)] lg:grid-cols-[18rem_1fr]">
    <nav aria-label="Files in {currentRoot?.label ?? 'the project'}" class="overflow-auto rounded-xl border border-stone-200 bg-white py-2 dark:border-stone-800 dark:bg-stone-900">
      <ul>{@render tree('', 0)}</ul>
    </nav>

    <div class="flex min-h-0 flex-col overflow-hidden rounded-xl border border-stone-200 bg-white dark:border-stone-800 dark:bg-stone-900">
      <div class="flex flex-wrap items-center gap-2 border-b border-stone-200 px-3 py-2 text-sm dark:border-stone-800">
        {#if file}
          <strong class="font-mono text-sm">{file.path}</strong>
          {#if dirty}<span class="rounded-full border border-amber-500 px-2 text-xs text-amber-700 dark:text-amber-400">Not saved</span>{/if}
          {#if !editable && file.content !== null}<span class="rounded-full border border-stone-400 px-2 text-xs text-stone-600 dark:text-stone-300">Read-only</span>{/if}
          <span class="text-xs text-stone-500">{file.language}</span>
          {#if editable}
            <div class="ml-auto flex gap-2">
              <button class={btn} disabled={!dirty || busy} onclick={() => void reloadFromDisk()}>Undo all changes</button>
              <button class="rounded-md bg-marigold-400 px-3 py-1.5 text-sm font-semibold text-stone-950 hover:bg-marigold-300 disabled:opacity-50" disabled={!dirty || busy} onclick={() => void save()} title="Ctrl+S">{busy ? 'Saving…' : 'Save'}</button>
            </div>
          {/if}
        {:else}
          <span class="text-stone-500">Choose a file on the left.</span>
        {/if}
      </div>

      {#if conflict}
        <div class="border-b border-amber-500 bg-amber-50 p-3 text-sm dark:bg-amber-950" role="alert">
          <p>{conflict.message}</p>
          <div class="mt-2 flex flex-wrap gap-2">
            {#if conflict.currentHash}
              <button class={btn} onclick={() => void reloadFromDisk()}>Show the file as it is now (my changes are dropped)</button>
              <button class={btn} onclick={() => void save(true)}>Save mine over it anyway</button>
            {:else}
              <button class={btn} onclick={() => void save(true)}>Save mine (the file is made again)</button>
              <button class={btn} onclick={closeFile}>Close it (my changes are dropped)</button>
            {/if}
          </div>
        </div>
      {/if}
      {#if message}<p class="border-b border-stone-200 px-3 py-2 text-sm text-green-700 dark:border-stone-800 dark:text-green-400" role="status">{message}</p>{/if}
      {#if editorError}<p class="p-3 text-sm text-red-700 dark:text-red-400" role="alert">{editorError}</p>{/if}

      {#if file && file.content === null}
        <p class="p-4 text-sm text-stone-500">{file.binary ? 'This is not a text file, so it is not shown here.' : `This file is ${size(file.size)}, too large to open here. Open it in your editor.`}</p>
      {/if}
      <div bind:this={host} class={['min-h-0 flex-1', (!file || file.content === null) && 'hidden']} data-editor-ready={editorReady}></div>
    </div>
  </div>
</section>
