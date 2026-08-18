'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('systemShareDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  getSettings: () => ipcRenderer.invoke('desktop:get-settings'),
  setLaunchAtLogin: (enabled) => ipcRenderer.invoke('desktop:set-launch-at-login', Boolean(enabled)),
  notify: (title, body) => ipcRenderer.invoke('desktop:notify', { title: String(title), body: String(body) }),
  hideToTray: () => ipcRenderer.send('desktop:hide'),
}));
