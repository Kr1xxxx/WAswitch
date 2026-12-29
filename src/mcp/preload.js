const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mcp', {
  status: () => ipcRenderer.invoke('mcp:status'),
  setEnabled: (on) => ipcRenderer.invoke('mcp:set-enabled', on),
  connect: (id) => ipcRenderer.invoke('mcp:connect', id),
  disconnect: (id) => ipcRenderer.invoke('mcp:disconnect', id),
  allow: (id) => ipcRenderer.invoke('mcp:allow', id),
  revoke: (id) => ipcRenderer.invoke('mcp:revoke', id),
  undo: (id) => ipcRenderer.invoke('mcp:undo', id),
  copy: (key) => ipcRenderer.invoke('mcp:copy', key),
  onUpdate: (cb) => ipcRenderer.on('mcp:update', (_e, s) => cb(s)),
});
