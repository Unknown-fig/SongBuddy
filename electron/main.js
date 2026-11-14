const { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, nativeImage, Notification } = require('electron');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

let mainWindow = null;
let tray = null;
let pythonProcess = null;
let currentTrack = null;
let isPlaying = false;
const BACKEND_PORT = process.env.PORT || 8000;
const SERVER_URL = `http://127.0.0.1:${BACKEND_PORT}`;

// Check if Python backend is already running
function checkServerHealth() {
  return new Promise((resolve) => {
    const req = http.get(`${SERVER_URL}/api/health`, (res) => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => {
      req.destroy();
      resolve(false);
    });
  });
}

// Spawn local Python server if needed
async function ensureBackendRunning() {
  const isHealthy = await checkServerHealth();
  if (isHealthy) {
    console.log('[SongBuddy Desktop] Backend server already running at', SERVER_URL);
    return;
  }

  console.log('[SongBuddy Desktop] Launching local Python backend...');
  const serverScript = path.join(__dirname, '..', 'server.py');
  
  // Use python or python3
  const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
  pythonProcess = spawn(pythonCmd, [serverScript], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(BACKEND_PORT) }
  });

  pythonProcess.stdout.on('data', (data) => {
    console.log(`[Python Backend]: ${data}`.trim());
  });

  pythonProcess.stderr.on('data', (data) => {
    console.warn(`[Python Backend Error]: ${data}`.trim());
  });

  pythonProcess.on('exit', (code) => {
    console.log(`[SongBuddy Desktop] Python backend process exited with code ${code}`);
  });

  // Wait for health check to pass (up to 15 seconds)
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await checkServerHealth()) {
      console.log('[SongBuddy Desktop] Python backend confirmed healthy!');
      return;
    }
  }
  console.warn('[SongBuddy Desktop] Python backend startup timed out; proceeding anyway.');
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 840,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#0f1015',
    icon: path.join(__dirname, '..', 'public', 'assets', 'icons', 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false, // Ensures continuous audio streaming when minimized
      webSecurity: true
    }
  });

  // Load the web app directly from the server or local static file
  mainWindow.loadURL(`${SERVER_URL}/`);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Setup Windows taskbar thumbnail controls
  updateTaskbarControls();
}

function updateTaskbarControls() {
  if (!mainWindow || process.platform !== 'win32') return;

  try {
    mainWindow.setThumbarButtons([
      {
        tooltip: 'Previous Track',
        icon: nativeImage.createFromPath(path.join(__dirname, '..', 'public', 'assets', 'icons', 'icon-192.png')).resize({ width: 16, height: 16 }),
        click: () => {
          if (mainWindow) mainWindow.webContents.send('media-control', 'prev');
        }
      },
      {
        tooltip: isPlaying ? 'Pause' : 'Play',
        icon: nativeImage.createFromPath(path.join(__dirname, '..', 'public', 'assets', 'icons', 'icon-192.png')).resize({ width: 16, height: 16 }),
        click: () => {
          if (mainWindow) mainWindow.webContents.send('media-control', 'playpause');
        }
      },
      {
        tooltip: 'Next Track',
        icon: nativeImage.createFromPath(path.join(__dirname, '..', 'public', 'assets', 'icons', 'icon-192.png')).resize({ width: 16, height: 16 }),
        click: () => {
          if (mainWindow) mainWindow.webContents.send('media-control', 'next');
        }
      }
    ]);
  } catch (err) {
    // Thumbar button update error non-fatal
  }
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, '..', 'public', 'assets', 'icons', 'icon-192.png');
    const trayIcon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
    tray = new Tray(trayIcon);

    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Show SongBuddy',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Play / Pause',
        click: () => {
          if (mainWindow) mainWindow.webContents.send('media-control', 'playpause');
        }
      },
      {
        label: 'Next Track',
        click: () => {
          if (mainWindow) mainWindow.webContents.send('media-control', 'next');
        }
      },
      {
        label: 'Previous Track',
        click: () => {
          if (mainWindow) mainWindow.webContents.send('media-control', 'prev');
        }
      },
      { type: 'separator' },
      {
        label: 'Quit SongBuddy',
        click: () => {
          app.isQuitting = true;
          app.quit();
        }
      }
    ]);

    tray.setToolTip('SongBuddy Studio');
    tray.setContextMenu(contextMenu);

    tray.on('double-click', () => {
      if (mainWindow) {
        if (mainWindow.isVisible()) mainWindow.hide();
        else {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    });
  } catch (e) {
    console.warn('[SongBuddy Tray] Tray could not be created:', e);
  }
}

function registerGlobalMediaShortcuts() {
  globalShortcut.register('MediaPlayPause', () => {
    if (mainWindow) mainWindow.webContents.send('media-control', 'playpause');
  });
  globalShortcut.register('MediaNextTrack', () => {
    if (mainWindow) mainWindow.webContents.send('media-control', 'next');
  });
  globalShortcut.register('MediaPreviousTrack', () => {
    if (mainWindow) mainWindow.webContents.send('media-control', 'prev');
  });
  globalShortcut.register('MediaStop', () => {
    if (mainWindow) mainWindow.webContents.send('media-control', 'stop');
  });
}

// IPC Handlers
ipcMain.on('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on('window-maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});

ipcMain.on('window-close', () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.handle('window-is-maximized', () => {
  return mainWindow ? mainWindow.isMaximized() : false;
});

ipcMain.handle('get-server-url', () => {
  return SERVER_URL;
});

ipcMain.on('playback-state-changed', (_event, state) => {
  if (!state) return;
  isPlaying = !!state.isPlaying;
  currentTrack = state.currentTrack;

  updateTaskbarControls();

  if (tray) {
    const title = currentTrack ? `${currentTrack.title} — ${currentTrack.artist}` : 'SongBuddy';
    tray.setToolTip(title.substring(0, 127));
  }
});

ipcMain.on('show-notification', (_event, { title, body, icon }) => {
  if (Notification.isSupported()) {
    new Notification({
      title: title || 'SongBuddy',
      body: body || '',
      icon: icon || path.join(__dirname, '..', 'public', 'assets', 'icons', 'icon-512.png'),
      silent: true
    }).show();
  }
});

app.whenReady().then(async () => {
  await ensureBackendRunning();
  createWindow();
  createTray();
  registerGlobalMediaShortcuts();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (pythonProcess) {
    console.log('[SongBuddy Desktop] Terminating Python backend...');
    pythonProcess.kill();
    pythonProcess = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
