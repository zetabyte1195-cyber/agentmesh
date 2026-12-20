// The code editor (Monaco, the editor of VS Code), loaded only when the Files page opens.
//
// Monaco's own entry also loads the TypeScript, CSS, HTML and JSON language services, which need large
// workers of their own; this one takes the editor, its usual editing features and syntax colouring for
// every language it knows, and leaves those services out. The list below is generated from Monaco's entry
// (monaco-editor 0.58.0); see the "monaco-esm" alias in vite.config.ts.
//
// The cockpit's CSP only lets in <style> elements that carry the page's nonce (the daemon puts a fresh one
// in a meta tag on each load). Monaco makes its theme as <style> elements, so they are given that nonce.
import type * as Monaco from 'monaco-editor';

type MonacoApi = typeof Monaco;
let loading: Promise<MonacoApi> | null = null;

function giveStylesTheNonce(): void {
  const nonce = document.querySelector<HTMLMetaElement>('meta[name="agentmesh-style-nonce"]')?.content ?? '';
  if (!nonce) return;
  const create = Document.prototype.createElement;
  Document.prototype.createElement = function (this: Document, tag: string, options?: ElementCreationOptions) {
    const el = create.call(this, tag, options);
    if (tag.toLowerCase() === 'style') (el as HTMLStyleElement).nonce = nonce;
    return el;
  } as typeof Document.prototype.createElement;
}

export function loadMonaco(): Promise<MonacoApi> {
  loading ??= (async () => {
    giveStylesTheNonce();
    const [api, worker] = await Promise.all([import('monaco-esm/editor/editor.api.js'), import('monaco-esm/editor/editor.worker.js?worker'), import('./monaco-features')]);
    (self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = { getWorker: () => new (worker.default as new () => Worker)() };
    return api as unknown as MonacoApi;
  })().catch((err: unknown) => {
    loading = null; // a failed download (a chunk that did not load) is tried again next time
    throw err;
  });
  return loading;
}

/** What the Files page needs from an editor (Monaco here; a plain text box in tests). */
export interface CodeEditor {
  getValue(): string;
  setValue(text: string): void;
  setLanguage(language: string): void;
  setReadOnly(readOnly: boolean): void;
  setDark(dark: boolean): void;
  onChange(fn: () => void): void;
  /** Ctrl+S / Cmd+S inside the editor. */
  onSave(fn: () => void): void;
  focus(): void;
  dispose(): void;
}

let themesDefined = false;

export async function createMonacoEditor(host: HTMLElement): Promise<CodeEditor> {
  const monaco = await loadMonaco();
  if (!themesDefined) {
    // The cockpit's look: cyanotype in the dark, drafting paper in the light.
    monaco.editor.defineTheme('agentmesh-dark', { base: 'vs-dark', inherit: true, rules: [], colors: { 'editor.background': '#0d1b2a', 'editorGutter.background': '#0d1b2a', 'editor.lineHighlightBackground': '#132638', 'editorLineNumber.foreground': '#5f768a', 'editor.selectionBackground': '#31506b' } });
    monaco.editor.defineTheme('agentmesh-light', { base: 'vs', inherit: true, rules: [], colors: { 'editor.background': '#ffffff', 'editor.lineHighlightBackground': '#f3f6f9', 'editorLineNumber.foreground': '#8da2b5' } });
    themesDefined = true;
  }
  const model = monaco.editor.createModel('', 'plaintext');
  const editor = monaco.editor.create(host, {
    model,
    automaticLayout: true,
    minimap: { enabled: true },
    fontSize: 13,
    fontFamily: 'ui-monospace, "Cascadia Mono", Consolas, monospace',
    scrollBeyondLastLine: false,
    renderWhitespace: 'selection',
    tabSize: 2,
    theme: 'agentmesh-dark',
  });
  return {
    getValue: () => model.getValue(),
    setValue: (text) => model.setValue(text),
    setLanguage: (language) => monaco.editor.setModelLanguage(model, language),
    setReadOnly: (readOnly) => editor.updateOptions({ readOnly }),
    setDark: (dark) => monaco.editor.setTheme(dark ? 'agentmesh-dark' : 'agentmesh-light'),
    onChange: (fn) => void model.onDidChangeContent(() => fn()),
    onSave: (fn) => editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, fn),
    focus: () => editor.focus(),
    dispose: () => {
      editor.dispose();
      model.dispose();
    },
  };
}
