// AI 脚本页面（sandbox.js）的预加载：只给两样东西，其他一概没有
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__wa', {
  call: (name, args) => ipcRenderer.invoke('wa:call', name, args),
  log: (text) => ipcRenderer.send('wa:log', text),
});
