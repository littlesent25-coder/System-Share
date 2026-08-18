'use strict';

const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  clipboard,
  desktopCapturer,
  ipcMain,
  nativeImage,
  Notification,
  session,
  shell,
} = require('electron');

const APP_ID = 'com.systemshare.desktop';
const DEFAULT_PORT = Number(process.env.PORT || 4173);
const ICON_PATH = path.join(__dirname, '..', 'build', 'icon.png');
const SMOKE_MODE = process.argv.includes('--smoke-test');

let mainWindow = null;
let tray = null;
let server = null;
let port = DEFAULT_PORT;
let pairingCode = '';
let quitting = false;
let trayHintShown = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

app.setAppUserModelId(APP_ID);
app.enableSandbox();

function availablePort(candidate) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen(candidate, '0.0.0.0', () => probe.close(() => resolve(true)));
  });
}

async function choosePort(startAt) {
  for (let candidate = startAt; candidate < startAt + 20; candidate += 1) {
    if (await availablePort(candidate)) return candidate;
  }
  throw new Error(`No available port was found between ${startAt} and ${startAt + 19}.`);
}

function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function hideWindow() {
  mainWindow?.hide();
  if (!trayHintShown && process.platform === 'win32') {
    tray.displayBalloon({
      title: 'System Share is still running',
      content: 'Folder sync and file sharing continue from the notification area.',
      iconType: 'info',
    });
    trayHintShown = true;
  }
}

function lanAddress() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries || []) {
      if (info.family === 'IPv4' && !info.internal) return `http://${info.address}:${port}`;
    }
  }
  return `http://localhost:${port}`;
}

function trayMenu() {
  const launchAtLogin = app.getLoginItemSettings().openAtLogin;
  return Menu.buildFromTemplate([
    { label: 'Open System Share', click: showWindow },
    { type: 'separator' },
    { label: `Pairing code: ${pairingCode}`, enabled: false },
    {
      label: 'Copy phone/LAN address and code',
      click: () => clipboard.writeText(`System Share\n${lanAddress()}\nPairing code: ${pairingCode}`),
    },
    { type: 'separator' },
    {
      label: 'Start with this computer',
      type: 'checkbox',
      checked: launchAtLogin,
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked });
        tray.setContextMenu(trayMenu());
      },
    },
    { type: 'separator' },
    {
      label: 'Quit System Share',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]);
}

function createTray() {
  const icon = nativeImage.createFromPath(ICON_PATH).resize({ width: 20, height: 20 });
  tray = new Tray(icon);
  tray.setToolTip('System Share');
  tray.setContextMenu(trayMenu());
  tray.on('click', () => mainWindow?.isVisible() ? hideWindow() : showWindow());
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 620,
    show: false,
    title: 'System Share',
    icon: ICON_PATH,
    backgroundColor: '#f3f5f7',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  const localOrigin = `http://localhost:${port}`;
  mainWindow.loadURL(localOrigin);
  mainWindow.once('ready-to-show', () => { if (!SMOKE_MODE) mainWindow.show(); });
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    hideWindow();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(localOrigin)) event.preventDefault();
  });
}

function configureDisplayCapture() {
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 },
      });
      callback(sources[0] ? { video: sources[0] } : {});
    } catch {
      callback({});
    }
  }, { useSystemPicker: !SMOKE_MODE });
}

function registerDesktopApi() {
  ipcMain.handle('desktop:get-settings', () => ({
    launchAtLogin: app.getLoginItemSettings().openAtLogin,
    version: app.getVersion(),
    port,
    pairingCode,
  }));
  ipcMain.handle('desktop:set-launch-at-login', (event, enabled) => {
    app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
    tray?.setContextMenu(trayMenu());
    return app.getLoginItemSettings().openAtLogin;
  });
  ipcMain.handle('desktop:notify', (event, value = {}) => {
    if (!Notification.isSupported()) return false;
    const notification = new Notification({
      title: String(value.title || 'System Share').slice(0, 100),
      body: String(value.body || '').slice(0, 300),
      icon: ICON_PATH,
    });
    notification.on('click', showWindow);
    notification.show();
    return true;
  });
  ipcMain.on('desktop:hide', hideWindow);
}

async function startDesktop() {
  port = await choosePort(DEFAULT_PORT);
  process.env.PORT = String(port);
  process.env.HOST = '0.0.0.0';
  process.env.SYSTEM_SHARE_DATA ||= path.join(app.getPath('userData'), 'data');

  const backend = require('../server');
  server = backend.server;
  pairingCode = backend.constants.PAIR_CODE;
  await backend.start(port, '0.0.0.0');

  registerDesktopApi();
  configureDisplayCapture();
  createTray();
  createWindow();
}

app.whenReady().then(startDesktop).catch((error) => {
  console.error(`Could not start System Share Desktop: ${error.stack || error.message}`);
  app.exit(1);
});

app.on('activate', showWindow);
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => {
  if (server?.listening) {
    server.closeAllConnections();
    server.close();
  }
});
