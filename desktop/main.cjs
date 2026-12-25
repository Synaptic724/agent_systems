const { app, BrowserWindow, ipcMain, Menu, nativeTheme, shell } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const BACKEND_HOST = process.env.AGENT_COMMAND_HOST || "127.0.0.1";
const BACKEND_PORT = Number(process.env.AGENT_COMMAND_PORT || 8765);
const BACKEND_URL = `http://${BACKEND_HOST}:${BACKEND_PORT}`;
const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_SCRIPT = path.join(REPO_ROOT, "scripts", "nats", "ui_server.py");

let mainWindow = null;
let hubWindow = null;
let spawnedBackend = null;

function resolveUvExe() {
  const localUv = path.join(os.homedir(), ".local", "bin", "uv.exe");
  if (process.platform === "win32" && fs.existsSync(localUv)) {
    return localUv;
  }
  return "uv";
}

function checkHealth() {
  return new Promise((resolve) => {
    const req = http.get(`${BACKEND_URL}/api/health`, { timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForBackend(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await checkHealth()) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function ensureBackendRunning() {
  if (await checkHealth()) {
    return true;
  }
  const uv = resolveUvExe();
  spawnedBackend = spawn(
    uv,
    [
      "run",
      "--python",
      "cpython-3.14.11-windows-x86_64-none",
      SERVER_SCRIPT,
      "--host",
      BACKEND_HOST,
      "--port",
      String(BACKEND_PORT),
    ],
    {
      cwd: REPO_ROOT,
      windowsHide: true,
      stdio: "ignore",
    }
  );
  spawnedBackend.on("exit", () => {
    spawnedBackend = null;
  });
  return waitForBackend(25000);
}

function stopSpawnedBackend() {
  if (!spawnedBackend || spawnedBackend.killed) return;
  const pid = spawnedBackend.pid;
  spawnedBackend = null;
  if (process.platform === "win32" && pid) {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  } else {
    try {
      process.kill(pid);
    } catch {
      // already exited
    }
  }
}

function getWindowPalette() {
  if (nativeTheme.shouldUseDarkColors) {
    return {
      bg: "#141413",
      barBg: "#181816",
      symbol: "#eceae4",
    };
  }
  return {
    bg: "#faf9f5",
    barBg: "#f3f1ea",
    symbol: "#1c1b18",
  };
}

function applyThemeToWindow(win) {
  if (!win || win.isDestroyed()) return;
  const pal = getWindowPalette();
  win.setBackgroundColor(pal.bg);
  if (process.platform === "win32" && typeof win.setTitleBarOverlay === "function") {
    try {
      win.setTitleBarOverlay({
        color: pal.barBg,
        symbolColor: pal.symbol,
        height: 36,
      });
    } catch {
      // ignore if unsupported
    }
  }
}

function applyThemeToAllWindows() {
  applyThemeToWindow(mainWindow);
  applyThemeToWindow(hubWindow);
}

function createWindow(view, bounds) {
  const isHub = view === "messagehub";
  const pal = getWindowPalette();
  const win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    minWidth: 780,
    minHeight: 540,
    title: isHub ? "MessageHub — AgentCommand" : "AgentWatch — AgentCommand",
    backgroundColor: pal.bg,
    autoHideMenuBar: true,
    ...(process.platform === "win32"
      ? {
          titleBarStyle: "hidden",
          titleBarOverlay: {
            color: pal.barBg,
            symbolColor: pal.symbol,
            height: 36,
          },
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const targetUrl = isHub ? `${BACKEND_URL}/?view=messagehub` : `${BACKEND_URL}/`;
  win.loadURL(targetUrl);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(BACKEND_URL) && url.includes("view=messagehub")) {
      openOrFocusMessageHub();
      return { action: "deny" };
    }
    if (url.startsWith("http://") || url.startsWith("https://")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  return win;
}

function openOrFocusMessageHub() {
  if (hubWindow && !hubWindow.isDestroyed()) {
    if (hubWindow.isMinimized()) hubWindow.restore();
    hubWindow.focus();
    return;
  }
  hubWindow = createWindow("messagehub", { width: 1080, height: 740 });
  hubWindow.on("closed", () => {
    hubWindow = null;
  });
}

function openMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    return;
  }
  mainWindow = createWindow("agentwatch", { width: 1320, height: 860 });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function buildAppMenu() {
  const template = [
    {
      label: "AgentCommand",
      submenu: [
        { label: "AgentWatch Window", accelerator: "CmdOrCtrl+1", click: openMainWindow },
        { label: "Open MessageHub Window", accelerator: "CmdOrCtrl+2", click: openOrFocusMessageHub },
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "Theme",
      submenu: [
        { label: "System", click: () => { nativeTheme.themeSource = "system"; } },
        { label: "Dark", click: () => { nativeTheme.themeSource = "dark"; } },
        { label: "Light", click: () => { nativeTheme.themeSource = "light"; } },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.handle("desktop:open-messagehub", () => {
  openOrFocusMessageHub();
  return { ok: true };
});

ipcMain.handle("desktop:set-theme", (_event, mode) => {
  if (mode === "system" || mode === "dark" || mode === "light") {
    nativeTheme.themeSource = mode;
    applyThemeToAllWindows();
  }
  return { ok: true, themeSource: nativeTheme.themeSource };
});

ipcMain.handle("desktop:toggle-devtools", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed()) {
    win.webContents.toggleDevTools();
  }
  return { ok: true };
});

ipcMain.handle("desktop:quit", () => {
  app.quit();
  return { ok: true };
});

nativeTheme.on("updated", () => {
  applyThemeToAllWindows();
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    openMainWindow();
  });

  app.whenReady().then(async () => {
    buildAppMenu();
    const ready = await ensureBackendRunning();
    if (!ready) {
      console.error(`Backend did not become healthy at ${BACKEND_URL}`);
    }
    openMainWindow();
  });

  app.on("window-all-closed", () => {
    stopSpawnedBackend();
    app.quit();
  });

  app.on("before-quit", () => {
    stopSpawnedBackend();
  });
}
