'use strict';

const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const chromePath = process.argv[2];
const appUrl = process.argv[3] || 'http://localhost:4173';
if (!chromePath) throw new Error('Pass the Chrome or Edge executable path.');

const profile = path.join(os.tmpdir(), `system-share-chrome-${process.pid}`);
const browser = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function debuggerUrl() {
  return new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error(`Chrome DevTools did not start. ${output}`)), 15000);
    browser.stderr.on('data', (chunk) => {
      output += chunk.toString();
      const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    browser.once('exit', (code) => reject(new Error(`Chrome exited before DevTools started (${code}).`)));
  });
}

async function run() {
  const socket = new WebSocket(await debuggerUrl());
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  const exceptions = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  const command = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
  const attached = await command('Target.attachToTarget', { targetId, flatten: true });
  const sessionId = attached.sessionId;
  const page = (method, params = {}) => command(method, params, sessionId);
  await page('Page.enable');
  await page('Runtime.enable');
  await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await page('Page.navigate', { url: appUrl });
  await delay(1800);
  await page('Runtime.evaluate', {
    expression: `document.querySelector('#deviceName').value='UI smoke laptop'; document.querySelector('#connectForm').requestSubmit();`,
  });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await page('Runtime.evaluate', { expression: `!document.querySelector('#connectDialog').open`, returnByValue: true });
    if (result.result.value) break;
    await delay(250);
  }

  const themeCheck = await page('Runtime.evaluate', {
    expression: `(() => {
      document.querySelector('#settingsButton').click();
      const dark = document.querySelector('input[name="theme"][value="dark"]');
      dark.checked = true;
      dark.dispatchEvent(new Event('change', { bubbles: true }));
      const values = {
        dialogOpen: document.querySelector('#settingsDialog').open,
        preference: document.documentElement.dataset.theme,
        resolved: document.documentElement.dataset.resolvedTheme,
        stored: localStorage.getItem('system-share-theme'),
        canvas: getComputedStyle(document.documentElement).getPropertyValue('--canvas').trim(),
        accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      };
      document.querySelector('#settingsDialog').close();
      return values;
    })()`,
    returnByValue: true,
  });
  const results = [];
  for (const viewport of [{ name: 'desktop', width: 1440, height: 1000, mobile: false }, { name: 'mobile', width: 390, height: 844, mobile: true }]) {
    await page('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile });
    for (const workspace of ['sendWorkspace', 'syncWorkspace', 'browseWorkspace', 'routesWorkspace']) {
      const check = await page('Runtime.evaluate', {
        expression: `(() => {
          document.querySelector('[data-workspace="${workspace}"]').click();
          const target = document.querySelector('#${workspace}');
          const rect = target.getBoundingClientRect();
          return { hidden: target.hidden, width: rect.width, scrollWidth: document.documentElement.scrollWidth, innerWidth };
        })()`,
        returnByValue: true,
      });
      const value = check.result.value;
      results.push({ viewport: viewport.name, workspace, ...value, overflow: value.scrollWidth > value.innerWidth + 1 });
    }
  }
  await command('Browser.close').catch(() => {});
  socket.close();
  if (exceptions.length) throw new Error(`Browser exceptions: ${exceptions.join('; ')}`);
  if (!themeCheck.result.value.dialogOpen || themeCheck.result.value.resolved !== 'dark' || themeCheck.result.value.stored !== 'dark' || themeCheck.result.value.accent !== '#4a9ddd') throw new Error(`Theme check failed: ${JSON.stringify(themeCheck.result.value)}`);  if (results.some((result) => result.hidden || result.width <= 0 || result.overflow)) throw new Error(`Layout check failed: ${JSON.stringify(results)}`);
  console.log(JSON.stringify({ ok: true, theme: themeCheck.result.value, checks: results.length, results }, null, 2));
}

run().finally(async () => {
  if (!browser.killed) browser.kill();
  await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
}).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
