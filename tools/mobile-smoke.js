'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const testRoot = path.join(os.tmpdir(), `system-share-mobile-smoke-${process.pid}-${Date.now()}`);
const dataRoot = path.join(testRoot, 'data');
const edgeProfile = path.join(testRoot, 'edge-profile');
const downloadRoot = path.join(testRoot, 'downloads');
const mobileUpload = path.join(testRoot, 'mobile-upload.txt');
const sharedFolder = path.join(testRoot, 'browse-folder');
const folderFileOne = path.join(sharedFolder, 'folder-one.txt');
const folderFileTwo = path.join(sharedFolder, 'folder-two.txt');
process.env.SYSTEM_SHARE_DATA = dataRoot;
process.env.SYSTEM_SHARE_CODE = '246810';

const backend = require('../server');

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function lanAddress() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries || []) if (info.family === 'IPv4' && !info.internal) return info.address;
  }
  throw new Error('No LAN IPv4 address is available for the mobile smoke test.');
}

function edgeExecutable() {
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  const executable = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!executable) throw new Error('Microsoft Edge is required for the mobile smoke test.');
  return executable;
}

function chooseDebugPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

async function waitFor(predicate, message, attempts = 100, interval = 100) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await predicate();
    if (value) return value;
    await delay(interval);
  }
  throw new Error(message);
}

async function join(baseUrl, name, clientId) {
  const response = await fetch(`${baseUrl}/api/peers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, clientId, code: '246810' }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error);
  return body;
}

function auth(session, extra = {}) {
  return { ...extra, Authorization: `Bearer ${session.token}` };
}

async function createReadyTransfer(baseUrl, sender, recipientId, filename, content) {
  const createdResponse = await fetch(`${baseUrl}/api/transfers`, {
    method: 'POST',
    headers: auth(sender, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ recipientIds: [recipientId], files: [{ name: filename, size: content.length, type: 'text/plain' }] }),
  });
  const transfer = await createdResponse.json();
  if (!createdResponse.ok) throw new Error(transfer.error);
  const upload = await fetch(`${baseUrl}/api/transfers/${transfer.id}/files/0`, {
    method: 'PUT',
    headers: auth(sender, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(content.length) }),
    body: content,
  });
  if (!upload.ok) throw new Error((await upload.json()).error);
  const completed = await fetch(`${baseUrl}/api/transfers/${transfer.id}/complete`, { method: 'POST', headers: auth(sender) });
  if (!completed.ok) throw new Error((await completed.json()).error);
  return backend.transfers.get(transfer.id);
}

async function run() {
  await fsp.mkdir([testRoot, dataRoot, edgeProfile, downloadRoot][0], { recursive: true });
  await Promise.all([dataRoot, edgeProfile, downloadRoot, sharedFolder].map((directory) => fsp.mkdir(directory, { recursive: true })));
  await fsp.writeFile(mobileUpload, 'Uploaded from the emulated phone.\n');
  await fsp.writeFile(folderFileOne, 'Browse file one.\n');
  await fsp.writeFile(folderFileTwo, 'Browse file two.\n');
  await backend.start(0, '0.0.0.0');
  const port = backend.server.address().port;
  const address = lanAddress();
  const baseUrl = `http://${address}:${port}`;
  const sender = await join(baseUrl, 'Laptop smoke', 'laptop-mobile-smoke');

  const debugPort = await chooseDebugPort();
  const mobileUserAgent = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36';
  const child = spawn(edgeExecutable(), [
    '--headless=new',
    '--disable-gpu',
    '--disable-extensions',
    '--no-first-run',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${edgeProfile}`,
    `--user-agent=${mobileUserAgent}`,
    '--window-size=390,844',
    baseUrl,
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });

  try {
    const page = await waitFor(async () => {
      try {
        const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((response) => response.json());
        return targets.find((target) => target.type === 'page' && target.url.startsWith(baseUrl));
      } catch {
        return null;
      }
    }, `Mobile Edge page did not start.\n${logs}`, 120, 250);

    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let commandId = 1;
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
      const id = commandId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression, options = {}) => {
      const response = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...options });
      return response.result.value;
    };
    await command('Runtime.enable');
    await command('DOM.enable');
    await command('Page.enable');
    await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
    await command('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadRoot, eventsEnabled: true });

    await waitFor(() => evaluate(`document.readyState === 'complete' && document.querySelector('#connectDialog')?.open`), 'Phone join dialog did not open.');
    await evaluate(`document.querySelector('#deviceName').value='Phone smoke'; document.querySelector('#codeInput').value='246810'; document.querySelector('#connectForm').requestSubmit();`);
    await waitFor(() => evaluate(`!document.querySelector('#connectDialog').open`), 'Phone could not join System Share.');
    const phonePeer = await waitFor(() => [...backend.peers.values()].find((peer) => peer.name === 'Phone smoke'), 'Phone peer was not registered.');
    await waitFor(() => evaluate(`Boolean(document.querySelector('[data-peer-id="${sender.id}"]'))`), 'Laptop did not appear on the phone.');

    const chunkBytes = await evaluate('UPLOAD_CHUNK_BYTES');
    if (chunkBytes !== 8 * 1024 * 1024) throw new Error(`Expected an 8 MB mobile upload chunk, received ${chunkBytes}.`);

    const incoming = await createReadyTransfer(baseUrl, sender, phonePeer.id, 'incoming-phone-test.txt', Buffer.from('Incoming phone download.\n'));
    await waitFor(() => evaluate(`Boolean(document.querySelector('[data-id="${incoming.id}"][data-action="accept"]'))`), 'Accept button did not appear on the phone.');
    await evaluate(`document.querySelector('[data-id="${incoming.id}"][data-action="accept"]').click()`, { userGesture: true });
    await waitFor(() => backend.transfers.get(incoming.id)?.recipients[0].status === 'accepted', 'Phone accept request did not reach the server.');
    await waitFor(() => evaluate(`Boolean(document.querySelector('[data-id="${incoming.id}"][data-action="download"]'))`), 'Download button did not appear after accepting.');
    await evaluate(`document.querySelector('[data-id="${incoming.id}"][data-action="download"]').click()`, { userGesture: true });
    await waitFor(() => backend.transfers.get(incoming.id)?.recipients[0].status === 'complete', 'Phone download did not complete.', 150, 100);
    await waitFor(async () => (await fsp.readdir(downloadRoot)).length > 0, 'Downloaded phone file was not saved.');

    const documentNode = (await command('DOM.getDocument', { depth: -1 })).root.nodeId;
    const fileInputNode = (await command('DOM.querySelector', { nodeId: documentNode, selector: '#fileInput' })).nodeId;
    await evaluate(`document.querySelector('[data-peer-id="${sender.id}"] input').click()`);
    await command('DOM.setFileInputFiles', { nodeId: fileInputNode, files: [mobileUpload] });
    await waitFor(() => evaluate(`!document.querySelector('#sendButton').disabled`), 'Phone send button did not become ready.');
    await evaluate(`document.querySelector('#sendButton').click()`, { userGesture: true });
    const mobileTransfer = await waitFor(() => [...backend.transfers.values()].find((transfer) => transfer.sender.id === phonePeer.id && transfer.mode === 'send' && transfer.files[0].name === path.basename(mobileUpload) && transfer.state === 'ready'), 'Phone upload did not complete.', 200, 100);
    if (mobileTransfer.files[0].uploadedBytes !== (await fsp.stat(mobileUpload)).size) throw new Error('Phone upload byte count is incorrect.');

    await evaluate(`document.querySelector('[data-workspace="syncWorkspace"]').click()`);
    await waitFor(() => evaluate(`Boolean(document.querySelector('[data-sync-peer="${sender.id}"]'))`), 'Folder destination did not appear on the phone.');
    const folderInputNode = (await command('DOM.querySelector', { nodeId: documentNode, selector: '#watchFolderFallback' })).nodeId;
    await command('DOM.setFileInputFiles', { nodeId: folderInputNode, files: [sharedFolder] });
    await evaluate(`
      document.querySelector('[data-sync-peer="${sender.id}"]').click();
      document.querySelector('#publishFolder').checked = true;
      document.querySelector('#pushFolderChanges').checked = false;
      document.querySelector('#publishFolder').dispatchEvent(new Event('change'));
      document.querySelector('#pushFolderChanges').dispatchEvent(new Event('change'));
    `);
    await waitFor(() => evaluate(`!document.querySelector('#toggleWatcher').disabled`), 'Publish-to-Browse button did not become ready.');
    const syncCountBefore = [...backend.transfers.values()].filter((transfer) => transfer.sender.id === phonePeer.id && transfer.mode === 'sync').length;
    await evaluate(`document.querySelector('#toggleWatcher').click()`, { userGesture: true });
    const publishedShare = await waitFor(() => [...backend.shares.values()].find((share) => share.owner.id === phonePeer.id), 'Phone folder was not published to Browse.', 150, 100);
    if (publishedShare.entries.length !== 2) throw new Error(`Expected two Browse entries, received ${publishedShare.entries.length}.`);
    const syncCountAfter = [...backend.transfers.values()].filter((transfer) => transfer.sender.id === phonePeer.id && transfer.mode === 'sync').length;
    if (syncCountAfter !== syncCountBefore) throw new Error('Browse-only folder publishing incorrectly created Live sync transfers.');
    const sharesResponse = await fetch(`${baseUrl}/api/shares`, { headers: auth(sender) });
    const visibleShares = await sharesResponse.json();
    if (!visibleShares.shares.some((share) => share.id === publishedShare.id)) throw new Error('Published phone folder is not visible to the approved laptop.');

    const pullResponse = await fetch(`${baseUrl}/api/shares/${publishedShare.id}/pull`, {
      method: 'POST',
      headers: auth(sender, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path: publishedShare.entries[0].path }),
    });
    const pullRequest = await pullResponse.json();
    if (!pullResponse.ok || pullRequest.status !== 'pending') throw new Error(`Pull request was not queued for owner approval: ${JSON.stringify(pullRequest)}`);
    await waitFor(() => evaluate(`document.querySelector('#pullRequestDialog')?.open && /Laptop smoke/.test(document.querySelector('#pullRequestText').textContent)`), 'Phone folder owner did not receive the approval dialog.');
    if ([...backend.transfers.values()].some((transfer) => transfer.requestId === pullRequest.requestId)) throw new Error('Pull transfer started before the folder owner approved it.');
    await evaluate(`document.querySelector('#acceptPullRequest').click()`, { userGesture: true });
    const approvedPull = await waitFor(() => [...backend.transfers.values()].find((transfer) => transfer.requestId === pullRequest.requestId && transfer.state === 'ready'), 'Approved pull was not uploaded by the phone owner.', 200, 100);
    if (approvedPull.recipients[0].status !== 'accepted') throw new Error('Requester was incorrectly asked to accept an owner-approved pull.');
    const pulledDownload = await fetch(`${baseUrl}/api/transfers/${approvedPull.id}/download`, { headers: auth(sender) });
    if (!pulledDownload.ok) throw new Error(`Requester could not directly download approved pull (${pulledDownload.status}).`);
    const expectedPullBytes = await fsp.readFile(path.join(sharedFolder, approvedPull.files[0].relativePath));
    if (Buffer.compare(Buffer.from(await pulledDownload.arrayBuffer()), expectedPullBytes)) throw new Error('Approved pull download bytes are incorrect.');

    const castGuidance = await evaluate(`(async () => {
      document.querySelector('[data-workspace="castWorkspace"]').click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      document.querySelector('[data-cast-peer="${sender.id}"]').click();
      document.querySelector('#startCast').click();
      return { captureAvailable: Boolean(navigator.mediaDevices?.getDisplayMedia), status: document.querySelector('#castStatus').textContent };
    })()`, { userGesture: true });
    if (castGuidance.captureAvailable || !/does not provide screen capture/i.test(castGuidance.status)) throw new Error('Phone casting guidance is not clear.');

    const layout = await evaluate(`({
      width: innerWidth,
      rootOverflow: document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1,
      appOverflow: document.querySelector('#app').scrollWidth > innerWidth + 1,
    })`);
    if (layout.rootOverflow || layout.appOverflow) throw new Error(`Phone layout overflows: ${JSON.stringify(layout)}`);
    if (exceptions.length) throw new Error(`Mobile renderer exceptions: ${exceptions.join('; ')}`);

    socket.close();
    console.log(JSON.stringify({
      ok: true,
      result: {
        address: baseUrl,
        mobileChunkBytes: chunkBytes,
        acceptedAndDownloaded: true,
        uploadedBytes: mobileTransfer.files[0].uploadedBytes,
        browseEntries: publishedShare.entries.length,
        browseOnlyCreatedSyncTransfers: syncCountAfter - syncCountBefore,
        ownerApprovedPull: true,
        requesterDownloadedWithoutAccepting: true,
        castGuidance,
        layout,
      },
    }, null, 2));
  } finally {
    child.kill();
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(5000)]);
    if (!child.killed) child.kill('SIGKILL');
  }
}

run().finally(async () => {
  if (backend.server.listening) {
    backend.server.closeAllConnections();
    await new Promise((resolve) => backend.server.close(resolve));
  }
  backend.peers.clear();
  backend.transfers.clear();
  backend.shares.clear();
  backend.casts.clear();
  await fsp.rm(testRoot, { recursive: true, force: true }).catch(() => {});
}).catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
