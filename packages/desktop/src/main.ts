// AgentMesh desktop: a start window (open a folder, recent projects, set a project up) and one window per
// project showing that project's cockpit. See docs/design/desktop-app.md.
import { createHash } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, type IpcMainInvokeEvent, type Session, session, type WebContents, shell } from 'electron';
import { ensureDaemon, loginLink, resolveRuntime, setupProject, stopDaemon } from './daemon.js';
import { isCockpitUrl, isSafeExternal } from './guard.js';
import { type FolderInfo, choosePort, configPort, inspectFolder, RecentProjects } from './projects.js';
import { allDaemonRecords, isAlive, readDaemonRecord } from './records.js';

const here = dirname(fileURLToPath(import.meta.url));
const START_PAGE = join(here, '..', 'static', 'start.html');
const START_URL = pathToFileURL(START_PAGE).href;
const ICON = join(here, '..', 'static', 'icon.png');

const runtime = resolveRuntime({ packaged: app.isPackaged, appPath: app.getAppPath(), resourcesPath: process.resourcesPath, execPath: process.execPath });
const SMOKE_DIR = process.env.AGENTMESH_DESKTOP_SMOKE;
// A smoke run keeps its own app data, so it never touches the real recent-projects list.
if (SMOKE_DIR) app.setPath('userData', join(SMOKE_DIR, 'user-data'));

interface ProjectWindow {
  win: BrowserWindow;
  root: string;
  name: string;
  port: number;
  /** Set once the Human chose what happens to AgentMesh, so the next close goes through. */
  closing: boolean;
  /** The close question is showing: a second close waits for it. */
  asking?: boolean;
  /** When the window last signed in again by itself (after its daemon restarted). */
  reSignedAt?: number;
}

/** Projects being opened now, so that two requests for one project make one window. */
const opening = new Map<string, Promise<void>>();

let startWin: BrowserWindow | null = null;
const projects = new Map<string, ProjectWindow>();
let recent: RecentProjects;

const keyOf = (root: string) => (process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root));
const projectOf = (contents: WebContents) => [...projects.values()].find((p) => !p.win.isDestroyed() && p.win.webContents === contents);

// ---- safety: what each window may show -------------------------------------------------------------

function guardContents(contents: WebContents): void {
  const allowed = (url: string): boolean => {
    if (startWin && !startWin.isDestroyed() && contents === startWin.webContents) return url === START_URL;
    const p = projectOf(contents);
    return !!p && isCockpitUrl(url, p.port);
  };
  const check = (event: { preventDefault(): void }, url: string) => {
    if (allowed(url)) return;
    event.preventDefault();
    if (isSafeExternal(url)) void shell.openExternal(url);
  };
  contents.on('will-navigate', (event, url) => check(event, url));
  contents.on('will-redirect', (event, url) => check(event, url));
  contents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternal(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  // No <webview>, ever.
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

/** The cockpit may show desktop notifications and copy to the clipboard; nothing else is granted. */
function limitPermissions(s: Session): void {
  const ok = new Set(['notifications', 'clipboard-sanitized-write']);
  s.setPermissionRequestHandler((_wc, permission, done) => done(ok.has(permission)));
  s.setPermissionCheckHandler((_wc, permission) => ok.has(permission));
}

// ---- windows --------------------------------------------------------------------------------------

function showStart(): BrowserWindow {
  if (startWin && !startWin.isDestroyed()) {
    startWin.show();
    startWin.focus();
    return startWin;
  }
  const win = new BrowserWindow({
    width: 980,
    height: 660,
    minWidth: 720,
    minHeight: 480,
    title: 'AgentMesh',
    icon: ICON,
    backgroundColor: '#0d1b2a',
    show: false,
    webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  startWin = win;
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (startWin === win) startWin = null;
  });
  void win.loadFile(START_PAGE);
  return win;
}

function openProject(root: string, name: string): Promise<void> {
  const key = keyOf(root);
  const already = opening.get(key);
  if (already) return already.then(() => focusProject(key));
  const p = openProjectNow(root, name).finally(() => opening.delete(key));
  opening.set(key, p);
  return p;
}

function focusProject(key: string): void {
  const p = projects.get(key);
  if (!p || p.win.isDestroyed()) return;
  if (p.win.isMinimized()) p.win.restore();
  p.win.focus();
}

async function openProjectNow(root: string, name: string): Promise<void> {
  const existing = projects.get(keyOf(root));
  if (existing && !existing.win.isDestroyed()) {
    if (existing.win.isMinimized()) existing.win.restore();
    existing.win.focus();
    return;
  }
  const { record } = await ensureDaemon(root, runtime);
  const link = await loginLink(record);
  const partition = `project-${createHash('sha256').update(keyOf(root)).digest('hex').slice(0, 16)}`;
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 800,
    minHeight: 560,
    title: `${name} · AgentMesh`,
    icon: ICON,
    backgroundColor: '#0d1b2a',
    show: false,
    // Each project gets its own in-memory session: two cockpits on different ports would otherwise share one
    // session cookie (cookies ignore the port), and nothing is kept on disk after the window closes.
    webPreferences: { partition, contextIsolation: true, sandbox: true, nodeIntegration: false, ...(SMOKE_DIR ? { backgroundThrottling: false } : {}) },
  });
  limitPermissions(win.webContents.session);
  const entry: ProjectWindow = { win, root, name, port: record.port, closing: false };
  projects.set(keyOf(root), entry);
  recent.touch(root, name);

  win.on('page-title-updated', (event) => {
    event.preventDefault();
    win.setTitle(`${name} · AgentMesh`);
  });
  win.once('ready-to-show', () => win.show());
  win.on('close', (event) => {
    if (entry.closing || SMOKE_DIR) return;
    event.preventDefault();
    if (!entry.asking) void askOnClose(entry);
  });
  // The daemon restarted (its supervisor brought it back, or it was stopped and started): its sessions ended with it, so
  // the cockpit is told "not signed in". Sign in again with a fresh one-time link, at most once in 30 seconds.
  win.webContents.session.webRequest.onCompleted({ urls: ['http://127.0.0.1:*/api/*'] }, (details) => {
    if (details.statusCode === 401 && !entry.closing && Date.now() - (entry.reSignedAt ?? 0) > 30_000) void signInAgain(entry);
  });
  win.on('closed', () => {
    projects.delete(keyOf(root));
    if (projects.size === 0 && !quitting) showStart();
  });
  try {
    await win.loadURL(link);
  } catch (err) {
    // Never leave a hidden window behind: the next attempt would only focus it.
    entry.closing = true;
    projects.delete(keyOf(root));
    if (!win.isDestroyed()) win.destroy();
    throw err;
  }
  if (startWin && !startWin.isDestroyed()) startWin.hide();
}

async function signInAgain(p: ProjectWindow): Promise<void> {
  p.reSignedAt = Date.now();
  try {
    const { record } = await ensureDaemon(p.root, runtime);
    p.port = record.port;
    const link = await loginLink(record);
    if (!p.win.isDestroyed()) await p.win.loadURL(link);
  } catch {
    // The page keeps saying it is not signed in; closing and opening the project again tries again.
  }
}

async function askOnClose(p: ProjectWindow): Promise<void> {
  p.asking = true;
  try {
    await askOnCloseNow(p);
  } finally {
    p.asking = false;
  }
}

async function askOnCloseNow(p: ProjectWindow): Promise<void> {
  const { response } = await dialog.showMessageBox(p.win, {
    type: 'question',
    title: 'Close project',
    message: `Keep AgentMesh running for ${p.name}?`,
    detail: 'If it keeps running, agents carry on with their work and you can come back to it at any time. Stopping it also stops any agent that is working; nothing is lost.',
    buttons: ['Keep running', 'Stop AgentMesh', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  if (response === 2) {
    quitting = false;
    return;
  }
  if (response === 1) {
    const r = await stopDaemon(p.root, runtime);
    if (r.code !== 0) await dialog.showMessageBox(p.win, { type: 'warning', title: 'AgentMesh', message: 'AgentMesh could not be stopped.', detail: r.output });
  }
  p.closing = true;
  p.win.close();
}

// ---- the start window's requests ------------------------------------------------------------------

/** Only the start page may call these. */
function fromStart(event: IpcMainInvokeEvent): boolean {
  return !!startWin && !startWin.isDestroyed() && event.sender === startWin.webContents && event.senderFrame?.url === START_URL;
}

const asPath = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length < 1024 && !v.includes('\0') ? v : null);

interface OpenResult {
  ok: boolean;
  message?: string;
  info?: FolderInfo;
}

async function openFolder(folder: string): Promise<OpenResult> {
  const info = await inspectFolder(folder);
  if (info.state === 'missing') return { ok: false, info, message: 'This folder no longer exists.' };
  if (info.state !== 'ready') return { ok: false, info };
  try {
    await openProject(info.root, info.name);
    return { ok: true, info };
  } catch (err) {
    return { ok: false, info, message: (err as Error).message };
  }
}

/** Set a folder up for AgentMesh on a port no other project uses, then open it. */
async function setupFolder(folder: string): Promise<OpenResult & { setupOutput?: string }> {
  const taken = [...allDaemonRecords().map((r) => r.port), ...recent.list().map((r) => configPort(r.root)).filter((p): p is number => !!p)];
  let port: number;
  try {
    port = await choosePort(taken);
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
  const r = await setupProject(folder, port, runtime);
  if (r.code !== 0) return { ok: false, message: r.output };
  return { ...(await openFolder(folder)), setupOutput: r.output };
}

function registerIpc(): void {
  ipcMain.handle('start:list', async (event) => {
    if (!fromStart(event)) return [];
    return Promise.all(
      recent.list().map(async (r) => {
        const info = await inspectFolder(r.root);
        const rec = info.state === 'ready' ? readDaemonRecord(info.root) : null;
        return { ...r, state: info.state, running: !!rec && isAlive(rec.pid), port: info.port ?? null, open: projects.has(keyOf(r.root)) };
      }),
    );
  });
  ipcMain.handle('start:choose', async (event) => {
    if (!fromStart(event) || !startWin) return null;
    const r = await dialog.showOpenDialog(startWin, { title: 'Open a project folder', properties: ['openDirectory', 'createDirectory'] });
    const folder = r.canceled ? undefined : r.filePaths[0];
    return folder ? inspectFolder(folder) : null;
  });
  ipcMain.handle('start:open', async (event, raw: unknown) => {
    const folder = asPath(raw);
    if (!fromStart(event) || !folder) return { ok: false, message: 'Not allowed.' };
    return openFolder(folder);
  });
  ipcMain.handle('start:setup', async (event, raw: unknown) => {
    const folder = asPath(raw);
    if (!fromStart(event) || !folder) return { ok: false, message: 'Not allowed.' };
    return setupFolder(folder);
  });
  ipcMain.handle('start:forget', (event, raw: unknown) => {
    const folder = asPath(raw);
    if (fromStart(event) && folder) recent.remove(folder);
    return true;
  });
  ipcMain.handle('start:about', (event) => (fromStart(event) ? { version: app.getVersion(), runtime: runtime.describe } : null));
}

// ---- menu -----------------------------------------------------------------------------------------

function buildMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []),
      { label: 'File', submenu: [{
            label: 'Open project…',
            accelerator: 'CmdOrCtrl+O',
            click: () => {
              const win = showStart();
              const ask = () => win.webContents.send('start:open-dialog');
              if (win.webContents.isLoading()) win.webContents.once('did-finish-load', ask);
              else ask();
            },
          }, { type: 'separator' }, { role: 'quit' }] },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }],
      },
      { role: 'windowMenu' },
    ]),
  );
}

// ---- smoke test: screenshots for checking the app without a person at the screen ------------------

async function capture(win: BrowserWindow, file: string): Promise<void> {
  const image = await win.webContents.capturePage();
  writeFileSync(file, image.toPNG());
}

async function smoke(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const report: Record<string, unknown> = {};
  try {
    const win = showStart();
    if (win.webContents.isLoading()) await new Promise<void>((r) => win.webContents.once('did-finish-load', () => r()));
    await new Promise((r) => setTimeout(r, 1500));
    await capture(win, join(dir, 'start.png'));
    report.start = { title: win.getTitle(), url: win.webContents.getURL() };
    const toSetUp = process.env.AGENTMESH_DESKTOP_SMOKE_SETUP;
    if (toSetUp) report.setup = await setupFolder(toSetUp);
    const target = process.env.AGENTMESH_DESKTOP_SMOKE_OPEN;
    if (target) {
      report.open = await openFolder(target);
      const p = [...projects.values()][0];
      if (p) {
        // Keep the page's warnings and errors (a CSP violation shows up here) for the report.
        const consoleLines: string[] = [];
        report.console = consoleLines;
        p.win.webContents.on('console-message', (e) => {
          const { level, message } = e as unknown as { level: string; message: string };
          if (level === 'warning' || level === 'error') consoleLines.push(`${level}: ${message.slice(0, 300)}`);
        });
        await new Promise((r) => setTimeout(r, 4000));
        await capture(p.win, join(dir, 'project.png'));
        report.project = { title: p.win.getTitle(), url: p.win.webContents.getURL().replace(/token=[^&]+/, 'token=…') };
        // AGENTMESH_DESKTOP_SMOKE_CLICK="Tools,Skills": click the buttons with these names, one after another, and take
        // a picture after each (for checking a page without a person at the screen).
        const clicks = (process.env.AGENTMESH_DESKTOP_SMOKE_CLICK ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        // Wait until the cockpit has drawn its navigation, so the first click is not lost.
        for (let waited = 0; waited < 15_000; waited += 250) {
          if (await p.win.webContents.executeJavaScript('document.querySelectorAll("nav button, aside button").length > 3')) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        // Say where each CSP violation comes from (file, line, the start of the blocked text).
        await p.win.webContents.executeJavaScript(
          `document.addEventListener('securitypolicyviolation', (e) => console.warn('CSP', e.effectiveDirective, e.sourceFile, e.lineNumber + ':' + e.columnNumber, JSON.stringify(e.sample)))`,
        );
        for (const [i, label] of clicks.entries()) {
          const found = (await p.win.webContents.executeJavaScript(
            `(() => { const want = ${JSON.stringify(label)}; const b = [...document.querySelectorAll('button,[role=tab]')].find((x) => x.textContent.trim() === want || x.textContent.trim().startsWith(want + ' ') || x.firstElementChild?.textContent.trim() === want); if (b) b.click(); return Boolean(b); })()`,
          )) as boolean;
          await new Promise((r) => setTimeout(r, 2500));
          // What the page shows, read from the page itself (a picture of a window that is covered on screen can be stale).
          const page = (await p.win.webContents.executeJavaScript(
            `(() => { const lines = [...document.querySelectorAll('.monaco-editor .view-line')]; return { heading: document.querySelector('main h1, section h1')?.textContent?.trim() ?? null, editorLines: lines.length, open: document.querySelector('section strong.font-mono')?.textContent ?? null, ready: document.querySelector('[data-editor-ready]')?.getAttribute('data-editor-ready') ?? null, monaco: document.querySelectorAll('.monaco-editor').length, viewLinesBox: document.querySelector('.view-lines')?.getBoundingClientRect().height ?? null, distinctLineTops: new Set(lines.map((l) => l.getBoundingClientRect().top)).size }; })()`,
          )) as unknown;
          p.win.webContents.invalidate();
          await new Promise((r) => setTimeout(r, 300));
          await capture(p.win, join(dir, `click-${i + 1}.png`));
          const done = (report.clicks ??= []) as unknown[];
          done.push({ label, found, page });
        }
      }
    }
    if (projects.size) {
      const again = showStart();
      again.webContents.reload();
      await new Promise<void>((r) => again.webContents.once('did-finish-load', () => r()));
      await new Promise((r) => setTimeout(r, 2500));
      // A hidden window that was reloaded cannot always be captured (Chromium "UnknownVizError"); that must not fail the run.
      await capture(again, join(dir, 'start-recent.png')).catch((err: unknown) => (report.startRecent = `not captured: ${(err as Error).message}`));
    }
  } catch (err) {
    report.error = (err as Error).stack ?? String(err);
  }
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`smoke: report written to ${join(dir, 'report.json')}`);
  for (const w of BrowserWindow.getAllWindows()) w.destroy();
  app.exit(0);
  // app.exit was seen not to end the process after a hidden window had reloaded; a smoke run must always end.
  setTimeout(() => process.exit(0), 3000).unref();
}

// ---- start ----------------------------------------------------------------------------------------

let quitting = false;

/** A folder given on the command line (`AgentMesh.exe D:\project`, or a shortcut that passes one). */
function folderArg(argv: readonly string[]): string | null {
  for (const a of argv.slice(1).reverse()) {
    if (a.startsWith('-') || a.endsWith('.exe') || a === '.') continue;
    try {
      if (statSync(a).isDirectory() && resolve(a) !== resolve(app.getAppPath())) return a;
    } catch {
      // not a path
    }
  }
  return null;
}

async function openFromArgs(argv: readonly string[]): Promise<void> {
  const folder = folderArg(argv);
  if (!folder) return;
  const r = await openFolder(folder);
  if (!r.ok && startWin) startWin.webContents.send('start:notice', r.message ?? `${folder} is not an AgentMesh project yet.`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    showStart();
    void openFromArgs(argv);
  });
  app.on('web-contents-created', (_event, contents) => guardContents(contents));
  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' || quitting) app.quit();
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) showStart();
  });
  void app.whenReady().then(() => {
    recent = new RecentProjects(join(app.getPath('userData'), 'recent-projects.json'));
    limitPermissions(session.defaultSession); // the start window's session: the same short list as a project's
    registerIpc();
    buildMenu();
    if (SMOKE_DIR) return smoke(SMOKE_DIR);
    showStart();
    return openFromArgs(process.argv);
  });
}
