// The start window. Talks to the app only through window.agentmesh (see src/preload.cts).
// Everything shown comes from the file system, so it is set with textContent, never as HTML.
'use strict';

const api = window.agentmesh;
const $ = (id) => document.getElementById(id);

const STATES = {
  ready: { label: 'Stopped', cls: '' },
  running: { label: 'Running', cls: 'running' },
  'not-set-up': { label: 'Not set up', cls: 'warn' },
  'not-git': { label: 'Not a repository', cls: 'warn' },
  missing: { label: 'Missing', cls: 'warn' },
};

let busy = false;

function show(id, on) {
  $(id).hidden = !on;
}

function setBusy(text) {
  busy = !!text;
  show('busy', busy);
  $('busy-text').textContent = text || '';
  for (const b of document.querySelectorAll('button')) b.disabled = busy;
}

function showError(title, text) {
  $('error-title').textContent = title;
  $('error-text').textContent = text || '';
  show('error', true);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

async function refresh() {
  const list = await api.list();
  const ul = $('recent-list');
  ul.replaceChildren();
  show('recent-empty', list.length === 0);
  for (const p of list) {
    const li = el('li', 'project');
    const open = el('button', 'open');
    open.type = 'button';
    open.title = `Open ${p.name}`;
    open.append(el('span', 'name', p.name), el('span', 'path', p.root));
    open.addEventListener('click', () => openFolder(p.root, p.name));
    const side = el('div', 'side');
    const st = p.state === 'ready' && p.running ? STATES.running : STATES[p.state] || STATES.ready;
    side.append(el('span', `pill ${st.cls}`, p.open ? 'Open' : st.label));
    const forget = el('button', 'quiet', 'Remove');
    forget.type = 'button';
    forget.title = `Remove ${p.name} from this list (nothing is deleted)`;
    forget.addEventListener('click', async () => {
      await api.forget(p.root);
      await refresh();
    });
    side.append(forget);
    li.append(open, side);
    ul.append(li);
  }
}

function offerSetup(info) {
  const notGit = info.state === 'not-git';
  $('check-title').textContent = notGit ? `${info.name} is not a git repository` : `${info.name} is not set up for AgentMesh yet`;
  $('check-path').textContent = info.root;
  $('check-text').textContent = notGit
    ? 'If this folder is empty, AgentMesh starts a new git repository in it and sets it up. If it already has files, make it a git repository first (git init), then open it again.'
    : 'Setting it up detects the agent tools on this computer (Claude Code, Antigravity and others), adds AgentMesh’s files to the project and commits them, so every agent starts from the same files.';
  $('check-setup').onclick = () => setup(info);
  show('check', true);
}

async function openFolder(root, name) {
  if (busy) return;
  show('error', false);
  show('check', false);
  setBusy(`Starting AgentMesh for ${name || root}…`);
  try {
    const r = await api.open(root);
    if (r.ok) return;
    if (r.info && (r.info.state === 'not-set-up' || r.info.state === 'not-git')) offerSetup(r.info);
    else showError(`Could not open ${name || root}`, r.message);
  } catch (err) {
    showError('Could not open the project', String(err));
  } finally {
    setBusy('');
    await refresh();
  }
}

async function setup(info) {
  if (busy) return;
  show('check', false);
  show('error', false);
  setBusy(`Setting up ${info.name}…`);
  try {
    const r = await api.setup(info.root);
    if (!r.ok) showError(`Could not set up ${info.name}`, r.message);
  } catch (err) {
    showError('Could not set up the project', String(err));
  } finally {
    setBusy('');
    await refresh();
  }
}

async function choose() {
  if (busy) return;
  const info = await api.choose();
  if (!info) return;
  if (info.state === 'ready') return openFolder(info.root, info.name);
  if (info.state === 'missing') return showError('Folder not found', info.root);
  offerSetup(info);
}

$('open').addEventListener('click', choose);
$('refresh').addEventListener('click', refresh);
$('check-cancel').addEventListener('click', () => show('check', false));
$('error-close').addEventListener('click', () => show('error', false));
api.onOpenRequest(choose);
window.addEventListener('focus', () => {
  if (!busy) refresh();
});
api.onNotice((message) => showError('AgentMesh', message));
api.about().then((a) => {
  if (a) $('version').textContent = `Version ${a.version}`;
});
refresh();
