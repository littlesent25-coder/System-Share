'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const packagedExecutable = process.argv[2] ? path.resolve(process.argv[2]) : '';

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function chooseDebugPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function findPage(port, child, getLogs) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json());
      const page = targets.find((target) => target.type === 'page' && target.url.startsWith('http://localhost:'));
      if (page) return page;
    } catch {}
    if (child.exitCode !== null) {
      throw new Error(`Electron exited with code ${child.exitCode}.\n${getLogs()}`);
    }
    await delay(250);
  }
  throw new Error(`The Electron renderer did not become available.\n${getLogs()}`);
}

async function run() {
  const debugPort = await chooseDebugPort();
  const smokeData = path.join(os.tmpdir(), `system-share-desktop-smoke-${process.pid}-${Date.now()}`);
  const childEnvironment = { ...process.env };
  delete childEnvironment.ELECTRON_RUN_AS_NODE;
  const executable = packagedExecutable || electron;
  const launchArguments = packagedExecutable
    ? [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${smokeData}`, '--smoke-test']
    : [`--remote-debugging-port=${debugPort}`, `--user-data-dir=${smokeData}`, root, '--smoke-test'];
  const child = spawn(executable, launchArguments, {
    cwd: root,
    env: childEnvironment,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });

  try {
    const page = await findPage(debugPort, child, () => logs);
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
    await command('Runtime.enable');
    let ready = false;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const state = await command('Runtime.evaluate', {
        expression: `document.readyState === 'complete' && Boolean(window.systemShareDesktop?.isDesktop) && !document.querySelector('#desktopSettings')?.hidden`,
        returnByValue: true,
      });
      if (state.result.value) {
        ready = true;
        break;
      }
      await delay(250);
    }
    if (!ready) throw new Error('Desktop controls did not initialize.');
    await command('Runtime.evaluate', {
      expression: `document.querySelector('#deviceName').value='Desktop smoke test'; document.querySelector('#connectForm').requestSubmit();`,
    });
    let joined = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const state = await command('Runtime.evaluate', { expression: `!document.querySelector('#connectDialog').open`, returnByValue: true });
      if (state.result.value) {
        joined = true;
        break;
      }
      await delay(200);
    }
    if (!joined) {
      const diagnostics = await command('Runtime.evaluate', {
        expression: `JSON.stringify({ error: document.querySelector('#connectError').textContent, code: document.querySelector('#codeInput').value, codeRequired: document.querySelector('#codeInput').required, codeFieldHidden: document.querySelector('#codeField').hidden, formValid: document.querySelector('#connectForm').checkValidity(), url: location.href })`,
        returnByValue: true,
      });
      throw new Error(`Desktop app did not join its local sharing session: ${diagnostics.result.value}`);
    }
    const captureEvaluation = await command('Runtime.evaluate', {
      expression: `(async () => {
        try {
          const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
          const tracks = stream.getVideoTracks();
          const result = { ok: tracks.length > 0, label: tracks[0]?.label || '', readyState: tracks[0]?.readyState || '' };
          stream.getTracks().forEach((track) => track.stop());
          return result;
        } catch (error) {
          return { ok: false, error: error.message, name: error.name };
        }
      })()`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    const evaluation = await command('Runtime.evaluate', {
      expression: `(async () => {
        document.querySelector('[data-workspace="castWorkspace"]').click();
        await new Promise((resolve) => setTimeout(resolve, 100));
        document.querySelector('#settingsButton').click();
        await new Promise((resolve) => setTimeout(resolve, 100));
        const desktop = await window.systemShareDesktop.getSettings();
        return {
          desktopApi: window.systemShareDesktop.isDesktop,
          nativeNotify: typeof window.systemShareDesktop.notify === 'function',
          castWorkspaceVisible: !document.querySelector('#castWorkspace').hidden,
          castCapability: document.querySelector('#castCapability').textContent,
          displayCapture: ${JSON.stringify(captureEvaluation.result.value.ok)},
          folderFallback: document.querySelector('#watchFolderFallback').type === 'file',
          rendererRequire: typeof require,
          rendererProcess: typeof process,
          userAgent: navigator.userAgent,
          settingsOpen: document.querySelector('#settingsDialog').open,
          desktopSettingsVisible: !document.querySelector('#desktopSettings').hidden,
          version: desktop.version,
          port: desktop.port,
          pairingCodeLength: desktop.pairingCode.length,
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
        };
      })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    const result = evaluation.result.value;
    await command('Runtime.evaluate', {
      expression: `document.querySelector('#settingsDialog').close(); document.querySelector('#transferEmpty').hidden=true; document.querySelector('#transferList').innerHTML='<article class="transfer-card"><div class="transfer-title-row"><strong>Very-long-mobile-transfer-name-that-must-not-overflow-the-screen.mp4</strong><span class="direction-label">Incoming</span></div><p class="transfer-meta">From Mobile phone � 10 GB � 12:30</p><div class="file-preview"><span>Very-long-mobile-transfer-name-that-must-not-overflow-the-screen.mp4</span></div><div class="transfer-progress"><span style="--progress:67%"></span></div><div class="transfer-status"><span>Uploading � 86.4 MB/s � 1m 22s left</span><span>67%</span></div><div class="transfer-actions"><button class="action-button">Decline</button><button class="action-button accept">Accept</button></div></article>';`,
    });
    const layouts = [];
    for (const viewport of [{ width: 1024, height: 720, mobile: false }, { width: 768, height: 720, mobile: false }, { width: 390, height: 844, mobile: true }, { width: 320, height: 700, mobile: true }]) {
      await command('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1 });
      for (const workspace of ['sendWorkspace', 'syncWorkspace', 'browseWorkspace', 'routesWorkspace', 'castWorkspace']) {
        const layout = await command('Runtime.evaluate', {
          expression: `(async () => {
            document.querySelector('[data-workspace="${workspace}"]').click();
            await new Promise((resolve) => setTimeout(resolve, 40));
            const offenders = [...document.querySelectorAll('body *')].filter((element) => {
              if (element.closest('.mode-tabs')) return false;
              const style = getComputedStyle(element);
              if (style.display === 'none' || style.visibility === 'hidden') return false;
              const rect = element.getBoundingClientRect();
              return rect.width > 0 && (rect.left < -2 || rect.right > innerWidth + 2);
            }).slice(0, 8).map((element) => element.id || element.className || element.tagName);
            return {
              workspace: '${workspace}',
              width: innerWidth,
              rootOverflow: document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1,
              offenders,
            };
          })()`,
          awaitPromise: true,
          returnByValue: true,
        });
        layouts.push(layout.result.value);
      }
    }
    result.layouts = layouts;
    result.layoutFailures = layouts.filter((layout) => layout.rootOverflow || layout.offenders.length);
    socket.close();
    if (exceptions.length) throw new Error(`Renderer exceptions: ${exceptions.join('; ')}`);
    result.displayCaptureDetails = captureEvaluation.result.value;
    if (!result.desktopApi || !result.nativeNotify || !result.castWorkspaceVisible || !result.castCapability || !result.displayCapture || !result.folderFallback || result.rendererRequire !== 'undefined' || result.rendererProcess !== 'undefined' || !result.settingsOpen || !result.desktopSettingsVisible || result.pairingCodeLength !== 6 || result.overflow || result.layoutFailures.length) {
      throw new Error(`Desktop assertions failed: ${JSON.stringify(result)}`);
    }
    console.log(JSON.stringify({ ok: true, result }, null, 2));
  } finally {
    child.kill();
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(5000)]);
    if (!child.killed) child.kill('SIGKILL');
    await fs.rm(smokeData, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
