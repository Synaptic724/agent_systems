const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("agentCommandDesktop", {
  isDesktop: true,
  openMessageHub: () => ipcRenderer.invoke("desktop:open-messagehub"),
  setNativeTheme: (mode) => ipcRenderer.invoke("desktop:set-theme", mode),
  toggleDevTools: () => ipcRenderer.invoke("desktop:toggle-devtools"),
  quit: () => ipcRenderer.invoke("desktop:quit"),
});
