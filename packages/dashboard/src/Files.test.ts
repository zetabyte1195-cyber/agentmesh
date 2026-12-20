import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Files from './Files.svelte';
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

  it('says so when the editor cannot load', async () => {
    render(Files, { makeEditor: vi.fn().mockRejectedValue(new Error('chunk missing')), dark: () => false });
    await fireEvent.click(await screen.findByRole('button', { name: /README\.md/ }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/code editor could not be loaded: chunk missing/);
  });
});
