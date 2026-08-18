'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const configArgument = process.argv.indexOf('--config');
const configPath = path.resolve(configArgument >= 0 ? process.argv[configArgument + 1] : 'agent.config.json');
const stateDirectory = path.resolve(process.env.SYSTEM_SHARE_AGENT_DATA || path.join(path.dirname(configPath), '.system-share-agent'));
const stateFile = path.join(stateDirectory, 'state.json');
const CHUNK_BYTES = 32 * 1024 * 1024;

const extensionTags = {
  document: new Set(['pdf', 'doc', 'docx', 'txt', 'rtf', 'odt', 'md']),
  spreadsheet: new Set(['xls', 'xlsx', 'csv', 'ods', 'numbers']),
  image: new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'tif', 'tiff', 'heic', 'svg']),
  video: new Set(['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v']),
  audio: new Set(['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg']),
  archive: new Set(['zip', '7z', 'rar', 'tar', 'gz', 'bz2']),
  code: new Set(['js', 'ts', 'jsx', 'tsx', 'py', 'java', 'cs', 'go', 'rs', 'cpp', 'c', 'html', 'css', 'json', 'yaml', 'yml', 'sql']),
};

let config;
let persisted = { snapshots: {}, shareIds: {}, pending: {} };
let session = null;
let peers = [];
let stopped = false;
let scanning = false;
const handledTransfers = new Set();
const shareRoots = new Map();

function log(message) {
  console.log(`[${new Date().toLocaleTimeString()}] ${message}`);
}

function tagsFor(filename) {
  const extension = path.extname(filename).slice(1).toLowerCase();
  const tags = Object.entries(extensionTags).filter(([, values]) => values.has(extension)).map(([tag]) => tag);
  return tags.length ? tags : ['other'];
}

function contentType(filename) {
  const extension = path.extname(filename).toLowerCase();
  return ({
    '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv',
    '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
    '.zip': 'application/zip',
  })[extension] || 'application/octet-stream';
}

function safeLocalPath(root, ...parts) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts.flatMap((part) => String(part || '').replace(/\\/g, '/').split('/').filter((item) => item && item !== '.' && item !== '..')));
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) throw new Error('Resolved path is outside the configured folder.');
  return target;
}

async function loadConfiguration() {
  try {
    config = JSON.parse(await fsp.readFile(configPath, 'utf8'));
  } catch (error) {
    console.error(`Cannot read ${configPath}: ${error.message}`);
    console.error('Create it from agent.config.example.json, then run npm run agent.');
    process.exit(1);
  }
  if (!config.server || !config.code || !config.name) throw new Error('Agent config requires server, code, and name.');
  config.server = String(config.server).replace(/\/$/, '');
  config.watchFolders = Array.isArray(config.watchFolders) ? config.watchFolders : [];
  config.scanIntervalMs = Math.max(2000, Number(config.scanIntervalMs || 5000));
  await fsp.mkdir(stateDirectory, { recursive: true });
  persisted = JSON.parse(await fsp.readFile(stateFile, 'utf8').catch(() => '{"snapshots":{},"shareIds":{}}'));
  persisted.snapshots ||= {};
  persisted.shareIds ||= {};
  persisted.pending ||= {};
}

async function saveState() {
  await fsp.writeFile(stateFile, JSON.stringify(persisted, null, 2), 'utf8');
}

async function api(route, options = {}) {
  const headers = new Headers(options.headers || {});
  if (session?.token) headers.set('Authorization', `Bearer ${session.token}`);
  if (options.body && !Buffer.isBuffer(options.body) && typeof options.body !== 'string') {
    headers.set('Content-Type', 'application/json');
    options.body = JSON.stringify(options.body);
  }
  const response = await fetch(`${config.server}${route}`, { ...options, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const requestError = new Error(body.error || `Request failed (${response.status})`);
    requestError.status = response.status;
    requestError.offset = body.offset;
    throw requestError;
  }
  return body;
}

async function connect() {
  const clientId = crypto.createHash('sha256').update(`${os.hostname()}:${configPath}`).digest('hex');
  session = await api('/api/peers', {
    method: 'POST',
    body: { name: config.name, code: String(config.code), clientId },
  });
  log(`Connected to ${config.server} as ${session.name}.`);
  await refreshPeers();
}

async function refreshPeers() {
  peers = (await api('/api/peers')).peers;
}

function idsForNames(names) {
  const wanted = new Set((names || []).map((name) => String(name).toLowerCase()));
  return peers.filter((peer) => wanted.has(peer.name.toLowerCase())).map((peer) => peer.id);
}

async function listFiles(root, relative = '', results = []) {
  const directory = safeLocalPath(root, relative);
  for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await listFiles(root, childRelative, results);
    else if (entry.isFile()) {
      const filename = safeLocalPath(root, childRelative);
      const stat = await fsp.stat(filename);
      results.push({ path: childRelative.replace(/\\/g, '/'), filename, name: entry.name, size: stat.size, modifiedAt: stat.mtimeMs, type: contentType(entry.name), tags: tagsFor(entry.name) });
      if (results.length >= 20000) return results;
    }
  }
  return results;
}

async function uploadFile(transferId, entry) {
  let status = await api(`/api/transfers/${transferId}/files/0/status`);
  let offset = status.offset;
  const handle = await fsp.open(entry.filename, 'r');
  try {
    if (entry.size === 0 && !status.complete) {
      await api(`/api/transfers/${transferId}/files/0`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '0' }, body: Buffer.alloc(0) });
      return;
    }
    let failures = 0;
    while (offset < entry.size && !stopped) {
      const length = Math.min(CHUNK_BYTES, entry.size - offset);
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length, offset);
      try {
        const result = await api(`/api/transfers/${transferId}/files/0`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytesRead), 'Content-Range': `bytes ${offset}-${offset + bytesRead - 1}/${entry.size}` },
          body: chunk.subarray(0, bytesRead),
        });
        offset = result.offset;
        failures = 0;
      } catch (error) {
        if ([400, 403, 404, 413].includes(error.status)) throw error;
        if (error.status === 401) await connect();
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * (2 ** failures), 15000)));
        failures += 1;
        try {
          status = await api(`/api/transfers/${transferId}/files/0/status`);
        } catch (statusError) {
          if (statusError.status !== 401) throw statusError;
          await connect();
          status = await api(`/api/transfers/${transferId}/files/0/status`);
        }
        offset = status.offset;
      }
    }
  } finally {
    await handle.close();
  }
}

async function sendEntry(entry, recipientIds, destinationPath, mode = 'sync', requestId = null, routeId = null) {
  if (!recipientIds.length) throw new Error('No configured recipient is currently online.');
  const pendingKey = crypto.createHash('sha256').update(`${entry.filename}:${entry.path}:${entry.size}:${entry.modifiedAt}:${mode}:${destinationPath}:${requestId || ''}:${routeId || ''}`).digest('hex');
  let transferId = persisted.pending[pendingKey];
  if (!transferId) {
    const transfer = await api('/api/transfers', {
      method: 'POST',
      body: {
        recipientIds, mode, destinationPath, requestId, routeId,
        files: [{ name: entry.name, relativePath: entry.path, size: entry.size, modifiedAt: entry.modifiedAt, type: entry.type, tags: entry.tags }],
      },
    });
    transferId = transfer.id;
    persisted.pending[pendingKey] = transferId;
    await saveState();
  }
  try {
    await uploadFile(transferId, entry);
    await api(`/api/transfers/${transferId}/complete`, { method: 'POST' });
    delete persisted.pending[pendingKey];
    await saveState();
    log(`${mode === 'pull' ? 'Pulled' : 'Synced'} ${entry.path} to ${recipientIds.length} device(s).`);
  } catch (error) {
    if (error.status === 404) {
      delete persisted.pending[pendingKey];
      await saveState();
      return sendEntry(entry, recipientIds, destinationPath, mode, requestId, routeId);
    }
    throw error;
  }
}
function routesFor(watch, entry) {
  return (watch.routes || []).filter((route) => {
    const tags = Array.isArray(route.tags) ? route.tags : [route.tag];
    return tags.some((tag) => entry.tags.includes(tag));
  });
}

async function publishWatch(index, watch, entries, recipientIds) {
  if (!watch.publish || !recipientIds.length) return;
  const share = await api('/api/shares', {
    method: 'POST',
    body: {
      id: persisted.shareIds[index],
      name: watch.name || path.basename(path.resolve(watch.path)),
      recipientIds,
      entries: entries.map(({ path: relativePath, size, type, modifiedAt, tags }) => ({ path: relativePath, size, type, modifiedAt, tags })),
    },
  });
  persisted.shareIds[index] = share.id;
  shareRoots.set(share.id, path.resolve(watch.path));
}

async function scanWatch(index, watch) {
  const root = path.resolve(watch.path);
  const entries = await listFiles(root);
  const prior = persisted.snapshots[index] || {};
  const next = {};
  const defaultRecipientIds = idsForNames(watch.recipients);
  for (const entry of entries) {
    const signature = `${entry.size}:${entry.modifiedAt}`;
    next[entry.path] = signature;
    if (prior[entry.path] === signature) continue;
    const routes = routesFor(watch, entry);
    const destinations = routes.length ? routes.map((route) => ({ id: route.id || null, recipientIds: idsForNames(route.recipients), destination: route.destination || '' })) : [{ id: null, recipientIds: defaultRecipientIds, destination: watch.destination || '' }];
    for (const route of destinations) await sendEntry(entry, route.recipientIds, route.destination, 'sync', null, route.id);
  }
  await publishWatch(String(index), watch, entries, defaultRecipientIds);
  persisted.snapshots[index] = next;
}

async function scanAll() {
  if (scanning || stopped) return;
  scanning = true;
  try {
    await refreshPeers();
    for (let index = 0; index < config.watchFolders.length; index += 1) await scanWatch(index, config.watchFolders[index]);
    await saveState();
  } catch (error) {
    log(`Scan failed: ${error.message}`);
  } finally {
    scanning = false;
  }
}

async function fulfillPull(request) {
  try {
    if (config.autoApprovePullRequests !== true) {
      log(`Pull request awaiting manual approval in System Share: ${request.requester.name} requested ${request.path}`);
      return;
    }
    request = await api(`/api/pull-requests/${request.id}/accept`, { method: 'POST' });
    const root = shareRoots.get(request.shareId);
    if (!root) throw new Error('Published folder is not configured on this agent.');
    const filename = safeLocalPath(root, request.path);
    const stat = await fsp.stat(filename);
    const entry = { path: request.path, filename, name: path.basename(filename), size: stat.size, modifiedAt: stat.mtimeMs, type: contentType(filename), tags: tagsFor(filename) };
    await sendEntry(entry, [request.requester.id], request.destinationPath, 'pull', request.id);
  } catch (error) {
    log(`Pull request failed: ${error.message}`);
  }
}

async function receiveTransfer(transfer) {
  if (!config.autoReceive || !config.receiveFolder || transfer.isSender || transfer.state !== 'ready' || !['sync', 'pull'].includes(transfer.mode) || handledTransfers.has(transfer.id)) return;
  handledTransfers.add(transfer.id);
  try {
    await api(`/api/transfers/${transfer.id}/accept`, { method: 'POST' });
    const response = await fetch(`${config.server}/api/transfers/${transfer.id}/download`, { headers: { Authorization: `Bearer ${session.token}` } });
    if (!response.ok) throw new Error(`Download failed (${response.status}).`);
    const file = transfer.files[0];
    const destination = safeLocalPath(config.receiveFolder, transfer.destinationPath, file.relativePath || file.name);
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(destination));
    log(`Received ${file.name} at ${destination}.`);
  } catch (error) {
    handledTransfers.delete(transfer.id);
    log(`Automatic receive failed: ${error.message}`);
  }
}

async function consumeEvents() {
  while (!stopped) {
    try {
      const response = await fetch(`${config.server}/api/events?token=${encodeURIComponent(session.token)}`);
      if (!response.ok) throw new Error(`Event connection failed (${response.status}).`);
      let pending = '';
      for await (const chunk of Readable.fromWeb(response.body)) {
        pending += chunk.toString('utf8');
        let boundary;
        while ((boundary = pending.indexOf('\n\n')) >= 0) {
          const packet = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          let eventName = 'message';
          let data = '';
          for (const line of packet.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (!data) continue;
          const value = JSON.parse(data);
          if (eventName === 'peers') peers = value;
          if (eventName === 'pull') fulfillPull(value);
          if (eventName === 'transfer') receiveTransfer(value);
        }
      }
    } catch (error) {
      if (!stopped) log(`Event stream reconnecting: ${error.message}`);
    }
    if (!stopped) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      try { await connect(); } catch {}
    }
  }
}

async function main() {
  await loadConfiguration();
  await connect();
  for (const [index, shareId] of Object.entries(persisted.shareIds)) {
    const watch = config.watchFolders[Number(index)];
    if (watch) shareRoots.set(shareId, path.resolve(watch.path));
  }
  consumeEvents();
  await scanAll();
  setInterval(scanAll, config.scanIntervalMs).unref();
  setInterval(() => api('/api/heartbeat', { method: 'POST' }).catch(() => {}), 15000).unref();
  log(`Watching ${config.watchFolders.length} folder(s). Press Ctrl+C to stop.`);
}

process.on('SIGINT', () => { stopped = true; process.exit(0); });
process.on('SIGTERM', () => { stopped = true; process.exit(0); });

main().catch((error) => {
  console.error(`System Share agent failed: ${error.message}`);
  process.exitCode = 1;
});
