'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const packagedExecutable = process.argv[2] ? path.resolve(process.argv[2]) : '';
const desktopExecutable = packagedExecutable || electron;
const testRoot = path.join(os.tmpdir(), `system-share-cast-smoke-${process.pid}-${Date.now()}`);
const desktopData = path.join(testRoot, 'desktop');
const mobileData = path.join(testRoot, 'mobile');

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function choosePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function lanAddress() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries || []) if (info.family === 'IPv4' && !info.internal) return info.address;
  }
  throw new Error('No LAN IPv4 address is available.');
}

function edgeExecutable() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  const executable = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!executable) throw new Error('Microsoft Edge is required for the cast smoke test.');
  return executable;
}

async function waitFor(predicate, message, attempts = 160, interval = 125) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await predicate();
    if (value) return value;
    await delay(interval);
  }
  throw new Error(message);
}

async function findPage(debugPort, predicate, child, getLogs) {
  return waitFor(async () => {
    try {
      const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((response) => response.json());
      return targets.find((target) => target.type === 'page' && predicate(target.url));
    } catch {
      if (child.exitCode !== null) throw new Error(`Browser exited with code ${child.exitCode}.\n${getLogs()}`);
      return null;
    }
  }, `Browser page did not become available.\n${getLogs()}`, 160, 250);
}

async function connectPage(page) {
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 1;
  const pending = new Map();
  const exceptions = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
    if (!message.id || !pending.has(message.id)) return;
    const callbacks = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) callbacks.reject(new Error(message.error.message));
    else callbacks.resolve(message.result);
  });
  const command = (method, params = {}) => new Promise((resolve, reject) => {
    const commandId = id++;
    pending.set(commandId, { resolve, reject });
    socket.send(JSON.stringify({ id: commandId, method, params }));
  });
  const evaluate = async (expression, options = {}) => {
    const response = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, ...options });
    return response.result.value;
  };
  await command('Runtime.enable');
  return { socket, command, evaluate, exceptions };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(5000)]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function run() {
  if (!fs.existsSync(desktopExecutable)) throw new Error(`Desktop executable not found: ${desktopExecutable}`);
  await Promise.all([desktopData, mobileData].map((directory) => fsp.mkdir(directory, { recursive: true })));
  const desktopDebugPort = await choosePort();
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  const desktop = spawn(desktopExecutable, [
    `--remote-debugging-port=${desktopDebugPort}`,
    `--user-data-dir=${desktopData}`,
    ...(packagedExecutable ? [] : [root]),
    '--smoke-test',
  ], { cwd: root, env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let desktopLogs = '';
  desktop.stdout.on('data', (chunk) => { desktopLogs += chunk.toString(); });
  desktop.stderr.on('data', (chunk) => { desktopLogs += chunk.toString(); });
  let mobile = null;

  try {
    const desktopPage = await findPage(desktopDebugPort, (url) => url.startsWith('http://localhost:'), desktop, () => desktopLogs);
    const desktopClient = await connectPage(desktopPage);
    await waitFor(() => desktopClient.evaluate(`document.readyState === 'complete' && document.querySelector('#connectDialog')?.open`), 'Desktop join dialog did not open.');
    await desktopClient.evaluate(`document.querySelector('#deviceName').value='Cast laptop'; document.querySelector('#connectForm').requestSubmit();`);
    await waitFor(() => desktopClient.evaluate(`!document.querySelector('#connectDialog').open`), 'Desktop could not join its own session.');
    const settings = await desktopClient.evaluate('window.systemShareDesktop.getSettings()');
    const mobileUrl = `http://${lanAddress()}:${settings.port}`;

    const mobileDebugPort = await choosePort();
    let mobileLogs = '';
    mobile = spawn(edgeExecutable(), [
      '--headless=new',
      '--disable-gpu',
      '--disable-extensions',
      '--no-first-run',
      `--remote-debugging-port=${mobileDebugPort}`,
      `--user-data-dir=${mobileData}`,
      '--user-agent=Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36',
      '--window-size=390,844',
      mobileUrl,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    mobile.stdout.on('data', (chunk) => { mobileLogs += chunk.toString(); });
    mobile.stderr.on('data', (chunk) => { mobileLogs += chunk.toString(); });
    const mobilePage = await findPage(mobileDebugPort, (url) => url.startsWith(mobileUrl), mobile, () => mobileLogs);
    const mobileClient = await connectPage(mobilePage);
    await mobileClient.command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
    await waitFor(() => mobileClient.evaluate(`document.readyState === 'complete' && document.querySelector('#connectDialog')?.open`), 'Mobile join dialog did not open.');
    await mobileClient.evaluate(`document.querySelector('#deviceName').value='Cast phone'; document.querySelector('#codeInput').value='${settings.pairingCode}'; document.querySelector('#connectForm').requestSubmit();`);
    await waitFor(() => mobileClient.evaluate(`!document.querySelector('#connectDialog').open`), 'Mobile could not join the desktop session.');
    await waitFor(() => desktopClient.evaluate(`Boolean([...document.querySelectorAll('.device-item')].find((item) => item.textContent.includes('Cast phone')))`), 'Phone did not appear on the desktop.');

    await desktopClient.evaluate(`(async () => {
      document.querySelector('[data-workspace="castWorkspace"]').click();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const phone = [...document.querySelectorAll('[data-cast-peer]')].find((input) => input.closest('label').textContent.includes('Cast phone'));
      phone.click();
      document.querySelector('#startCast').click();
    })()`, { userGesture: true });
    await waitFor(() => mobileClient.evaluate(`document.querySelector('#castInviteDialog')?.open`), 'Phone did not receive the cast invitation.', 200, 100);
    await mobileClient.evaluate(`document.querySelector('#acceptCast').click()`, { userGesture: true });
    const viewer = await waitFor(() => mobileClient.evaluate(`(() => {
      const track = document.querySelector('#castVideo').srcObject?.getVideoTracks?.()[0];
      return track?.readyState === 'live' ? { live: true, label: track.label, status: document.querySelector('#castStatus').textContent } : null;
    })()`), 'Phone did not receive a live screen video track.', 240, 125);
    const casterStatus = await desktopClient.evaluate(`document.querySelector('#castStatus').textContent`);
    if (!/live|connecting/i.test(casterStatus)) throw new Error(`Unexpected caster status: ${casterStatus}`);
    if (desktopClient.exceptions.length || mobileClient.exceptions.length) {
      throw new Error(`Cast renderer exceptions: ${[...desktopClient.exceptions, ...mobileClient.exceptions].join('; ')}`);
    }
    await desktopClient.evaluate(`document.querySelector('#stopCast').click()`, { userGesture: true });
    await waitFor(() => mobileClient.evaluate(`!document.querySelector('#castVideo').srcObject`), 'Phone cast did not stop cleanly.');
    desktopClient.socket.close();
    mobileClient.socket.close();
    console.log(JSON.stringify({
      ok: true,
      result: {
        mobileUrl,
        invitationAccepted: true,
        liveVideoTrack: viewer,
        casterStatus,
        stoppedCleanly: true,
      },
    }, null, 2));
  } finally {
    await stopChild(mobile);
    await stopChild(desktop);
  }
}

run().finally(async () => {
  await fsp.rm(testRoot, { recursive: true, force: true }).catch(() => {});
}).catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
