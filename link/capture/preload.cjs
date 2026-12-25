const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('link', {
  on: (what, run) => ipcRenderer.on(what, (_event, ...args) => run(...args)),
  video: (id, video) => ipcRenderer.send('video', id, video),
  picture: (id, whole, at, data) => ipcRenderer.send('picture', id, whole, at, data),
  ended: (id, why) => ipcRenderer.send('ended', id, why),
})
