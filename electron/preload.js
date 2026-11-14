const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  platform: process.platform,

  // Window Controls
  minimize: () => ipcRenderer.send('window-minimize'),
  maximize: () => ipcRenderer.send('window-maximize'),
  close: () => ipcRenderer.send('window-close'),
  isMaximized: () => ipcRenderer.invoke('window-is-maximized'),

  // Playback state reporting (for Taskbar Thumbnail buttons & Tray)
  sendPlaybackState: (trackInfo) => ipcRenderer.send('playback-state-changed', trackInfo),

  // Native notification
  showNotification: (data) => ipcRenderer.send('show-notification', data),

  // Media shortcuts & taskbar listener
  onMediaControl: (callback) => {
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('media-control', handler);
    return () => ipcRenderer.removeListener('media-control', handler);
  },

  // Backend connection URL
  getServerUrl: () => ipcRenderer.invoke('get-server-url')
});
