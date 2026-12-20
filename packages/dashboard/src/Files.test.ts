import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Files from './Files.svelte';
import { mayLeave } from './leave';
import type { CodeEditor } from './monaco';

// A stand-in for the code editor: a textarea, so the page's logic is tested without loading Monaco.
function fakeEditor() {
  const made: { editor?: CodeEditor & { area: HTMLTextAreaElement; readOnly: boolean; language: string; save: () => void } } = {};
  const makeEditor = vi.fn(async (host: HTMLElement) => {
    const area = document.createElement('textarea');
    area.setAttribute('aria-label', 'Editor');
    host.append(area);
    let change = () => {};
    let save = () => {};
    const ed = {
      area,
      readOnly: false,
      language: '',
      save: () => save(),
      getValue: () => area.value,
      setValue: (v: string) => {
        area.value = v;
        change();
      },
      setLanguage: (l: string) => (ed.language = l),
      setReadOnly: (r: boolean) => (ed.readOnly = r),
      setDark: () => {},
      onChange: (f: () => void) => {
        change = f;
        area.addEventListener('input', f);
      },
      onSave: (f: () => void) => (save = f),
      focus: () => {},
      dispose: () => area.remove(),
    };
    made.editor = ed;
    return ed;
  });
  return { makeEditor, made };
}

type Handler = (url: URL, body: Record<string, unknown> | undefined) => unknown;
let routes: Record<string, Handler>;
let calls: { path: string; body: Record<string, unknown> | undefined }[];

beforeEach(() => {
  calls = [];
  routes = {
    '/api/files/roots': () => ({ roots: [{ id: 'project', label: 'The project', editable: true }, { id: 'task:t1', label: 'Task t1 (claude-1)', editable: false }] }),
    '/api/files/list': (u) =>
      u.searchParams.get('path') === 'src'
        ? { path: 'src', entries: [{ name: 'a.ts', kind: 'file', size: 12 }], truncated: false, editable: true }
        : { path: '', entries: [{ name: 'src', kind: 'dir' }, { name: 'README.md', kind: 'file', size: 2048 }, { name: 'logo.png', kind: 'file', size: 10 }, { name: 'out', kind: 'link' }], truncated: false, editable: u.searchParams.get('root') === 'project' },
    '/api/files/read': (u) => {
      const path = u.searchParams.get('path');
      const editable = u.searchParams.get('root') === 'project';
      if (path === 'logo.png') return { path, size: 10, hash: 'h0', binary: true, tooLarge: false, content: null, language: 'plaintext', editable };
      return { path, size: 12, hash: 'h1', binary: false, tooLarge: false, content: `text of ${path}`, language: path?.endsWith('.ts') ? 'typescript' : 'markdown', editable };
    },
    '/api/files/write': (_u, b) => ({ ok: true, path: b?.path, hash: 'h2', created: false }),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://127.0.0.1');
      const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : undefined;
      calls.push({ path: url.pathname + url.search, body });
      const h = routes[url.pathname];
      if (!h) return new Response(JSON.stringify({ error: 'no route' }), { status: 404 });
      return new Response(JSON.stringify(h(url, body)), { status: 200 });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('Files page', () => {
  it('lists the project, opens folders and files, and says what it cannot show', async () => {
    const { makeEditor, made } = fakeEditor();
    render(Files, { makeEditor, dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: 'src' }));
    await fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of src/a.ts'));
    expect(made.editor?.language).toBe('typescript');
    expect(made.editor?.readOnly).toBe(false);
    expect(screen.getByText('README.md').nextSibling?.textContent).toBe('2 KB');
    expect(screen.getByTitle('A link: not opened here')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: /logo\.png/ }));
    expect(await screen.findByText(/not a text file/)).toBeTruthy();
  });

  it('saves with the hash the file was opened at, and says the change is not committed', async () => {
    const { makeEditor, made } = fakeEditor();
    render(Files, { makeEditor, dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of README.md'));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    await fireEvent.input(made.editor!.area, { target: { value: 'changed' } });
    expect(screen.getByText('Not saved')).toBeTruthy();
    made.editor!.save(); // Ctrl+S in the editor
    expect((await screen.findByRole('status')).textContent).toMatch(/Saved README\.md\. It is an uncommitted change/);
    expect(calls.find((c) => c.path === '/api/files/write')?.body).toEqual({ root: 'project', path: 'README.md', content: 'changed', baseHash: 'h1' });
    expect(screen.queryByText('Not saved')).toBeNull();
  });

  it('never overwrites a file that changed meanwhile unless asked, and then only that version of it', async () => {
    const { makeEditor, made } = fakeEditor();
    routes['/api/files/write'] = (_u, b) => (b?.baseHash === 'h1' ? { ok: false, conflict: true, message: 'README.md changed since you opened it.', currentHash: 'h9' } : { ok: true, path: 'README.md', hash: 'h10', created: false });
    render(Files, { makeEditor, dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of README.md'));
    await fireEvent.input(made.editor!.area, { target: { value: 'mine' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/changed since you opened it/);
    expect(screen.getByText('Not saved')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Save mine over it anyway' }));
    expect(await screen.findByRole('status')).toBeTruthy();
    const writes = calls.filter((c) => c.path === '/api/files/write').map((c) => c.body?.baseHash);
    expect(writes).toEqual(['h1', 'h9']);
  });

  it("shows a task's workspace read-only, with no way to save or create files", async () => {
    const { makeEditor, made } = fakeEditor();
    render(Files, { makeEditor, dark: () => false });
    await screen.findByRole('button', { name: /README\.md/ });
    await fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'task:t1' } });
    await waitFor(() => expect(calls.some((c) => c.path.includes('root=task%3At1'))).toBe(true));
    expect(screen.queryByRole('button', { name: 'New file' })).toBeNull();
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of README.md'));
    expect(made.editor?.readOnly).toBe(true);
    expect(screen.getByText('Read-only')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('asks before leaving unsaved changes, and stays if the Human says no', async () => {
    const { makeEditor, made } = fakeEditor();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(Files, { makeEditor, dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of README.md'));
    await fireEvent.input(made.editor!.area, { target: { value: 'draft' } });
    await fireEvent.click(screen.getByRole('button', { name: /logo\.png/ }));
    expect(confirm).toHaveBeenCalledOnce();
    expect(made.editor?.area.value).toBe('draft');
    expect(screen.getByText('README.md', { selector: 'strong' })).toBeTruthy();
    confirm.mockRestore();
  });

  it('switching what is shown asks first; staying keeps the list on the folder still shown, leaving forgets the old file', async () => {
    const { makeEditor, made } = fakeEditor();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(Files, { makeEditor, dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of README.md'));
    await fireEvent.input(made.editor!.area, { target: { value: 'draft' } });
    await fireEvent.click(screen.getByRole('button', { name: 'New file' }));
    const show = screen.getByLabelText('Show') as HTMLSelectElement;
    await fireEvent.change(show, { target: { value: 'task:t1' } });
    expect(confirm).toHaveBeenCalledOnce();
    expect(show.value).toBe('project'); // stayed: the list says so
    expect(made.editor?.area.value).toBe('draft');
    confirm.mockReturnValue(true);
    await fireEvent.change(show, { target: { value: 'task:t1' } });
    expect(confirm).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(calls.some((c) => c.path.includes('root=task%3At1'))).toBe(true));
    expect(screen.queryByLabelText('New file')).toBeNull(); // no form on a read-only workspace
    // The dropped changes are forgotten: opening a file and going back asks nothing more.
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of README.md'));
    await fireEvent.change(show, { target: { value: 'project' } });
    expect(confirm).toHaveBeenCalledTimes(2);
    confirm.mockRestore();
  });

  it('says so when the editor cannot load', async () => {
    render(Files, { makeEditor: vi.fn().mockRejectedValue(new Error('chunk missing')), dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/code editor could not be loaded: chunk missing/);
  });

  it('makes a new file from a name typed on the page (no browser prompt, which the desktop app does not have)', async () => {
    const { makeEditor, made } = fakeEditor();
    const prompt = vi.spyOn(window, 'prompt');
    routes['/api/files/write'] = (_u, b) => ({ ok: true, path: b?.path, hash: 'h3', created: true });
    render(Files, { makeEditor, dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: 'New file' }));
    await fireEvent.input(screen.getByLabelText('New file'), { target: { value: ' docs/notes.md ' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of docs/notes.md'));
    expect(calls.find((c) => c.path === '/api/files/write')?.body).toEqual({ root: 'project', path: 'docs/notes.md', content: '', baseHash: null });
    expect(prompt).not.toHaveBeenCalled();
    prompt.mockRestore();
  });

  it('keeps what was typed during a save marked as not saved', async () => {
    const { makeEditor, made } = fakeEditor();
    let finish = () => {};
    routes['/api/files/write'] = (_u, b) => ({ ok: true, path: b?.path, hash: 'h2', created: false });
    const realFetch = globalThis.fetch as unknown as (i: string, init?: RequestInit) => Promise<Response>;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (String(input).startsWith('/api/files/write')) await new Promise<void>((r) => (finish = r));
      return realFetch(input, init);
    }));
    render(Files, { makeEditor, dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of README.md'));
    await fireEvent.input(made.editor!.area, { target: { value: 'first' } });
    made.editor!.save();
    await fireEvent.input(made.editor!.area, { target: { value: 'first and more' } });
    finish();
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(calls.find((c) => c.path === '/api/files/write')?.body?.content).toBe('first');
    expect(screen.getByText('Not saved')).toBeTruthy();
  });

  it('after the file was deleted meanwhile, offers to make it again or to close it', async () => {
    const { makeEditor, made } = fakeEditor();
    routes['/api/files/write'] = (_u, b) => (b?.baseHash === null ? { ok: true, path: 'README.md', hash: 'h5', created: true } : { ok: false, conflict: true, message: 'This file was deleted since you opened it.', currentHash: null });
    render(Files, { makeEditor, dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of README.md'));
    await fireEvent.input(made.editor!.area, { target: { value: 'keep me' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/deleted/);
    expect(screen.getByRole('button', { name: /Close it/ })).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: /Save mine \(the file is made again\)/ }));
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(calls.filter((c) => c.path === '/api/files/write').map((c) => c.body?.baseHash)).toEqual(['h1', null]);
  });

  it('shows the file clicked last, even when an earlier one answers later', async () => {
    const { makeEditor, made } = fakeEditor();
    const realFetch = globalThis.fetch as unknown as (i: string, init?: RequestInit) => Promise<Response>;
    let slow = () => {};
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (String(input).includes('path=README.md')) await new Promise<void>((r) => (slow = r));
      return realFetch(input, init);
    }));
    render(Files, { makeEditor, dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: 'src' }));
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await fireEvent.click(await screen.findByRole('button', { name: /a\.ts/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of src/a.ts'));
    slow();
    await new Promise((r) => setTimeout(r, 20));
    expect(made.editor?.area.value).toBe('text of src/a.ts');
  });

  it('asks before the cockpit goes to another page with unsaved changes', async () => {
    const { makeEditor, made } = fakeEditor();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { unmount } = render(Files, { makeEditor, dark: () => false });
    expect(mayLeave()).toBe(true);
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    await waitFor(() => expect(made.editor?.area.value).toBe('text of README.md'));
    await fireEvent.input(made.editor!.area, { target: { value: 'draft' } });
    expect(mayLeave()).toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
    unmount();
    expect(mayLeave()).toBe(true);
    confirm.mockRestore();
  });
});
