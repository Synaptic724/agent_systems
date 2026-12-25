const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("agentCommandDesktop", {
  isDesktop: true,
  openMessageHub: () => ipcRenderer.invoke("desktop:open-messagehub"),
  setNativeTheme: (mode) => ipcRenderer.invoke("desktop:set-theme", mode),
  setZoomFactor: (factor) => ipcRenderer.invoke("desktop:set-zoom", factor),
  getZoomFactor: () => ipcRenderer.invoke("desktop:get-zoom"),
  onZoomChanged: (cb) => {
    const listener = (_ev, factor) => cb(factor);
    ipcRenderer.on("desktop:zoom-changed", listener);
    return () => ipcRenderer.removeListener("desktop:zoom-changed", listener);
  },
  toggleDevTools: () => ipcRenderer.invoke("desktop:toggle-devtools"),
  restartBackend: () => ipcRenderer.invoke("desktop:restart-backend"),
  quit: () => ipcRenderer.invoke("desktop:quit"),
});
