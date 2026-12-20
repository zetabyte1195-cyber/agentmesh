// The start window's only way to reach the app: a few named calls. ipcRenderer itself is never exposed.
// (A sandboxed preload must be CommonJS, hence .cts.)
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS is required here (see above)
import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

contextBridge.exposeInMainWorld('agentmesh', {
  list: () => ipcRenderer.invoke('start:list'),
  choose: () => ipcRenderer.invoke('start:choose'),
  open: (root: string) => ipcRenderer.invoke('start:open', String(root)),
  setup: (root: string) => ipcRenderer.invoke('start:setup', String(root)),
  forget: (root: string) => ipcRenderer.invoke('start:forget', String(root)),
  about: () => ipcRenderer.invoke('start:about'),
  onNotice: (fn: (message: string) => void) => {
    ipcRenderer.on('start:notice', (_e, message: unknown) => fn(String(message)));
  },
  onOpenRequest: (fn: () => void) => {
    ipcRenderer.on('start:open-dialog', () => fn());
  },
});
