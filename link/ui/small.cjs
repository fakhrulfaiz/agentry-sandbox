const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('link', { answer: (yes) => ipcRenderer.send('answer', yes === true) })
