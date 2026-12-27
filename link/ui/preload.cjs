const { contextBridge, ipcRenderer } = require('electron')
const ask = (channel) => (...args) => ipcRenderer.invoke(`link:${channel}`, ...args)
contextBridge.exposeInMainWorld('link', {
  onState: (run) => ipcRenderer.on('state', (_event, state) => run(state)),
  view: ask('view'), windows: ask('windows'), connect: ask('connect'), leave: ask('leave'), tick: ask('tick'), untick: ask('untick'), stop: ask('stop'), resume: ask('resume'), stopKey: ask('stop-key'), front: ask('front'), apps: ask('apps'), displays: ask('displays'), display: ask('display'), paste: ask('paste'), control: ask('control'), update: ask('update'), keys: ask('keys'),
})
