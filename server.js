'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { persistTransfer, restoreTransfers, reattachPeer, persistShares, restoreShares } = require('./storage');

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.SYSTEM_SHARE_DATA || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const PAIR_CODE = process.env.SYSTEM_SHARE_CODE || String(crypto.randomInt(100000, 1000000));
const TRANSFER_TTL_MS = Number(process.env.SYSTEM_SHARE_TTL_MS || 2 * 60 * 60 * 1000);
const PEER_TTL_MS = 45 * 1000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = Number(process.env.SYSTEM_SHARE_MAX_FILE_BYTES || 20 * 1024 * 1024 * 1024);
const MAX_BATCH_BYTES = Number(process.env.SYSTEM_SHARE_MAX_BATCH_BYTES || 20 * 1024 * 1024 * 1024);
const MAX_ZIP32_BYTES = 0xffffffff - 1024 * 1024;

const peers = new Map();
const transfers = new Map();
const shares = new Map();
const pullRequests = new Map();
const casts = new Map();
const SHARES_FILE = path.join(DATA_DIR, 'shares.json');
const CRC32_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (0xedb88320 & -(value & 1));
  CRC32_TABLE[index] = value >>> 0;
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function error(res, status, message) {
  json(res, status, { error: message });
}

function isLoopback(address = '') {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function localAddresses() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const info of entries || []) {
      if (info.family === 'IPv4' && !info.internal) addresses.push(info.address);
    }
  }
  return [...new Set(addresses)];
}

function safeName(value, fallback = 'file') {
  const normalized = String(value || '').normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const base = path.basename(normalized.replace(/[\\/]+/g, path.sep));
  return (base || fallback).slice(0, 180);
}

function cleanPeerName(value) {
  return String(value || '').normalize('NFKC').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 40);
}

function safeRelativePath(value) {
  return String(value || '').replace(/\\/g, '/').split('/').filter((part) => part && part !== '.' && part !== '..').slice(0, 30).map((part) => safeName(part)).join('/').slice(0, 1500);
}
function bearer(req, url) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7);
  return url.searchParams.get('token') || '';
}

function authenticate(req, url) {
  const token = bearer(req, url);
  for (const peer of peers.values()) {
    if (peer.token === token) {
      peer.lastSeen = Date.now();
      return peer;
    }
  }
  return null;
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) throw Object.assign(new Error('Request is too large.'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('Invalid JSON body.'), { status: 400 });
  }
}

function publicPeer(peer) {
  return { id: peer.id, name: peer.name, joinedAt: peer.joinedAt, online: Date.now() - peer.lastSeen < PEER_TTL_MS };
}

function recipientState(transfer, peerId) {
  return transfer.recipients.find((recipient) => recipient.id === peerId);
}

function publicTransfer(transfer, viewerId) {
  const isSender = transfer.sender.id === viewerId;
  const recipient = recipientState(transfer, viewerId);
  return {
    id: transfer.id,
    sender: { id: transfer.sender.id, name: transfer.sender.name },
    recipients: isSender ? transfer.recipients.map(({ id, name, status }) => ({ id, name, status })) : undefined,
    files: transfer.files.map(({ name, size, type, relativePath, tags }) => ({ name, size, type, relativePath, tags })),
    totalBytes: transfer.totalBytes,
    state: transfer.state,
    mode: transfer.mode || 'send',
    destinationPath: transfer.destinationPath || '',
    routeId: transfer.routeId || null,
    requestId: transfer.requestId || null,
    myStatus: recipient?.status,
    isSender,
    createdAt: transfer.createdAt,
    expiresAt: transfer.expiresAt,
  };
}
function publicShare(share, viewerId) {
  const isOwner = share.owner.id === viewerId;
  return {
    id: share.id,
    name: share.name,
    owner: { id: share.owner.id, name: share.owner.name, online: peers.has(share.owner.id) },
    recipients: isOwner ? share.recipients.map(({ id, name }) => ({ id, name })) : undefined,
    entries: share.entries,
    isOwner,
    updatedAt: share.updatedAt,
  };
}
function sendEvent(peer, type, data) {
  const message = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const response of peer.events) response.write(message);
}

function notifyPresence() {
  const list = [...peers.values()].filter((peer) => Date.now() - peer.lastSeen < PEER_TTL_MS).map(publicPeer);
  for (const peer of peers.values()) sendEvent(peer, 'peers', list.filter((item) => item.id !== peer.id));
}

function notifyTransfer(transfer) {
  const involved = new Set([transfer.sender.id, ...transfer.recipients.map((recipient) => recipient.id)]);
  for (const id of involved) {
    const peer = peers.get(id);
    if (peer) sendEvent(peer, 'transfer', publicTransfer(transfer, id));
  }
}

function pullStatusPayload(request) {
  return {
    id: request.id,
    shareId: request.shareId,
    path: request.path,
    entry: request.entry,
    requester: request.requester,
    status: request.status,
    createdAt: request.createdAt,
    decidedAt: request.decidedAt || null,
  };
}

function notifyPullRequester(request) {
  const requester = [...peers.values()].find((item) => item.clientId === request.requester.clientId);
  if (requester) sendEvent(requester, 'pull-status', pullStatusPayload(request));
}

function transferForPeer(transfer, peerId) {
  return transfer && (transfer.sender.id === peerId || transfer.recipients.some((recipient) => recipient.id === peerId));
}

function crc32Update(crc, buffer) {
  let value = crc ^ 0xffffffff;
  for (const byte of buffer) value = CRC32_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return value ^ 0xffffffff;
}

async function crc32File(filename) {
  let crc = 0;
  for await (const chunk of fs.createReadStream(filename)) crc = crc32Update(crc, chunk);
  return crc >>> 0;
}

function dosDateTime(timestamp) {
  const date = new Date(timestamp);
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function zipLocalHeader(file) {
  const name = Buffer.from(file.name, 'utf8');
  const stamp = dosDateTime(file.modifiedAt);
  const buffer = Buffer.alloc(30 + name.length);
  buffer.writeUInt32LE(0x04034b50, 0);
  buffer.writeUInt16LE(20, 4);
  buffer.writeUInt16LE(0x0800, 6);
  buffer.writeUInt16LE(0, 8);
  buffer.writeUInt16LE(stamp.time, 10);
  buffer.writeUInt16LE(stamp.date, 12);
  buffer.writeUInt32LE(file.crc >>> 0, 14);
  buffer.writeUInt32LE(file.size, 18);
  buffer.writeUInt32LE(file.size, 22);
  buffer.writeUInt16LE(name.length, 26);
  buffer.writeUInt16LE(0, 28);
  name.copy(buffer, 30);
  return buffer;
}

function zipCentralHeader(file, offset) {
  const name = Buffer.from(file.name, 'utf8');
  const stamp = dosDateTime(file.modifiedAt);
  const buffer = Buffer.alloc(46 + name.length);
  buffer.writeUInt32LE(0x02014b50, 0);
  buffer.writeUInt16LE(20, 4);
  buffer.writeUInt16LE(20, 6);
  buffer.writeUInt16LE(0x0800, 8);
  buffer.writeUInt16LE(0, 10);
  buffer.writeUInt16LE(stamp.time, 12);
  buffer.writeUInt16LE(stamp.date, 14);
  buffer.writeUInt32LE(file.crc >>> 0, 16);
  buffer.writeUInt32LE(file.size, 20);
  buffer.writeUInt32LE(file.size, 24);
  buffer.writeUInt16LE(name.length, 28);
  buffer.writeUInt16LE(0, 30);
  buffer.writeUInt16LE(0, 32);
  buffer.writeUInt16LE(0, 34);
  buffer.writeUInt16LE(0, 36);
  buffer.writeUInt32LE(0, 38);
  buffer.writeUInt32LE(offset, 42);
  name.copy(buffer, 46);
  return buffer;
}

function zipEnd(count, centralSize, centralOffset) {
  const buffer = Buffer.alloc(22);
  buffer.writeUInt32LE(0x06054b50, 0);
  buffer.writeUInt16LE(0, 4);
  buffer.writeUInt16LE(0, 6);
  buffer.writeUInt16LE(count, 8);
  buffer.writeUInt16LE(count, 10);
  buffer.writeUInt32LE(centralSize, 12);
  buffer.writeUInt32LE(centralOffset, 16);
  buffer.writeUInt16LE(0, 20);
  return buffer;
}

function zipLength(files) {
  const local = files.reduce((sum, file) => sum + 30 + Buffer.byteLength(file.name) + file.size, 0);
  const central = files.reduce((sum, file) => sum + 46 + Buffer.byteLength(file.name), 0);
  return local + central + 22;
}

async function writeBuffer(res, buffer) {
  if (!res.write(buffer)) await new Promise((resolve) => res.once('drain', resolve));
}

async function streamZip(res, transfer) {
  const central = [];
  let offset = 0;
  for (const file of transfer.files) {
    const header = zipLocalHeader(file);
    await writeBuffer(res, header);
    central.push(zipCentralHeader(file, offset));
    offset += header.length + file.size;
    await pipeline(fs.createReadStream(file.path), res, { end: false });
  }
  const centralOffset = offset;
  for (const header of central) {
    await writeBuffer(res, header);
    offset += header.length;
  }
  await writeBuffer(res, zipEnd(central.length, offset - centralOffset, centralOffset));
  res.end();
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

async function serveDownload(req, res, transfer, recipient) {
  if (!['accepted', 'downloading', 'complete'].includes(recipient.status)) return error(res, 409, 'Accept this transfer before downloading it.');
  recipient.status = 'downloading';
  persistTransfer(UPLOAD_DIR, transfer).catch(() => {});
  notifyTransfer(transfer);

  const markComplete = () => {
    if (!res.writableFinished) return;
    recipient.status = 'complete';
    persistTransfer(UPLOAD_DIR, transfer).catch(() => {});
    notifyTransfer(transfer);
  };
  res.once('finish', markComplete);

  if (transfer.files.length === 1) {
    const file = transfer.files[0];
    let start = 0;
    let end = file.size - 1;
    let status = 200;
    const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
    if (range) {
      start = range[1] ? Number(range[1]) : 0;
      end = range[2] ? Math.min(Number(range[2]), end) : end;
      if (!Number.isSafeInteger(start) || start < 0 || start > end) return error(res, 416, 'Invalid byte range.');
      status = 206;
    }
    const headers = {
      'Content-Type': file.type || 'application/octet-stream',
      'Content-Length': end - start + 1,
      'Content-Disposition': contentDisposition(file.name),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${file.size}`;
    if (file.size === 0) {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    res.writeHead(status, headers);
    return pipeline(fs.createReadStream(file.path, { start, end }), res);
  }

  const archiveName = `System-Share-${transfer.id.slice(0, 8)}.zip`;
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Length': zipLength(transfer.files),
    'Content-Disposition': contentDisposition(archiveName),
    'Cache-Control': 'private, no-store',
  });
  return streamZip(res, transfer);
}

async function removeTransfer(transfer) {
  transfers.delete(transfer.id);
  await fsp.rm(path.join(UPLOAD_DIR, transfer.id), { recursive: true, force: true });
}

function mimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  return ({
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
  })[ext] || 'application/octet-stream';
}

async function serveStatic(url, res) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const filename = path.resolve(PUBLIC_DIR, `.${pathname}`);
  if (!filename.startsWith(`${PUBLIC_DIR}${path.sep}`)) return false;
  try {
    const stat = await fsp.stat(filename);
    if (!stat.isFile()) return false;
    res.writeHead(200, {
      'Content-Type': mimeType(filename),
      'Content-Length': stat.size,
      'Cache-Control': pathname === '/index.html' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    await pipeline(fs.createReadStream(filename), res);
    return true;
  } catch {
    return false;
  }
}

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/config') {
    return json(res, 200, {
      appName: 'System Share',
      hostDevice: os.hostname(),
      pairCode: isLoopback(req.socket.remoteAddress) ? PAIR_CODE : null,
      isHost: isLoopback(req.socket.remoteAddress),
      addresses: isLoopback(req.socket.remoteAddress) ? localAddresses().map((address) => `http://${address}:${server.address()?.port || PORT}`) : [],
      maxFileBytes: MAX_FILE_BYTES,
      maxBatchBytes: MAX_BATCH_BYTES,
      ttlMs: TRANSFER_TTL_MS,
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/peers') {
    const body = await readJson(req);
    const name = cleanPeerName(body.name);
    if (!name) return error(res, 400, 'Enter a device name.');
    if (String(body.code || '') !== PAIR_CODE) return error(res, 403, 'That pairing code is not correct.');
    const existing = body.clientId && [...peers.values()].find((peer) => peer.clientId === String(body.clientId));
    if (existing) {
      existing.name = name;
      existing.lastSeen = Date.now();
      notifyPresence();
      return json(res, 200, { id: existing.id, token: existing.token, name: existing.name });
    }
    const peer = {
      id: crypto.randomUUID(),
      clientId: String(body.clientId || crypto.randomUUID()).slice(0, 100),
      token: crypto.randomBytes(24).toString('base64url'),
      name,
      joinedAt: Date.now(),
      lastSeen: Date.now(),
      events: new Set(),
    };
    reattachPeer(transfers, shares, peer);
    peers.set(peer.id, peer);
    notifyPresence();
    return json(res, 201, { id: peer.id, token: peer.token, name: peer.name });
  }

  const peer = authenticate(req, url);
  if (!peer) return error(res, 401, 'Your session has expired. Reconnect to System Share.');

  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    peer.events.add(res);
    sendEvent(peer, 'peers', [...peers.values()].filter((item) => item.id !== peer.id && Date.now() - item.lastSeen < PEER_TTL_MS).map(publicPeer));
    for (const request of pullRequests.values()) {
      const share = shares.get(request.shareId);
      if (share?.owner.clientId === peer.clientId && ['pending', 'approved'].includes(request.status)) sendEvent(peer, 'pull', request);
      if (request.requester.clientId === peer.clientId) sendEvent(peer, 'pull-status', pullStatusPayload(request));
    }
    for (const cast of casts.values()) {
      if (cast.recipients.some((recipient) => recipient.clientId === peer.clientId)) {
        sendEvent(peer, 'cast-invite', { id: cast.id, sender: cast.sender, createdAt: cast.createdAt });
      }
    }
    req.once('close', () => peer.events.delete(res));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/heartbeat') {
    peer.lastSeen = Date.now();
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/peers') {
    const online = [...peers.values()].filter((item) => item.id !== peer.id && Date.now() - item.lastSeen < PEER_TTL_MS).map(publicPeer);
    return json(res, 200, { peers: online });
  }

  if (req.method === 'POST' && url.pathname === '/api/casts') {
    const body = await readJson(req);
    const recipientIds = [...new Set(Array.isArray(body.recipientIds) ? body.recipientIds.map(String) : [])].filter((id) => id !== peer.id);
    const recipientPeers = recipientIds.map((id) => peers.get(id)).filter(Boolean);
    if (!recipientPeers.length || recipientPeers.length !== recipientIds.length) return error(res, 400, 'Choose one or more online devices.');
    const cast = {
      id: crypto.randomUUID(),
      sender: { id: peer.id, clientId: peer.clientId, name: peer.name },
      recipients: recipientPeers.map((item) => ({ id: item.id, clientId: item.clientId, name: item.name })),
      createdAt: Date.now(),
    };
    casts.set(cast.id, cast);
    for (const recipient of cast.recipients) {
      const target = peers.get(recipient.id);
      if (target) sendEvent(target, 'cast-invite', { id: cast.id, sender: cast.sender, createdAt: cast.createdAt });
    }
    return json(res, 201, { id: cast.id, recipients: cast.recipients, createdAt: cast.createdAt });
  }

  const castMatch = url.pathname.match(/^\/api\/casts\/([0-9a-f-]+)\/(signal|respond|end)$/i);
  if (castMatch && req.method === 'POST') {
    const cast = casts.get(castMatch[1]);
    const isSender = cast?.sender.id === peer.id;
    const isRecipient = cast?.recipients.some((recipient) => recipient.id === peer.id);
    if (!cast || (!isSender && !isRecipient)) return error(res, 404, 'Screen cast not found.');
    const body = await readJson(req);
    if (castMatch[2] === 'signal') {
      const targetId = String(body.targetId || '');
      const validTarget = isSender ? cast.recipients.some((recipient) => recipient.id === targetId) : targetId === cast.sender.id;
      if (!validTarget || !body.signal || typeof body.signal !== 'object') return error(res, 400, 'Invalid cast signal.');
      const target = peers.get(targetId);
      if (!target) return error(res, 409, 'The target device is offline.');
      sendEvent(target, 'cast-signal', { castId: cast.id, from: publicPeer(peer), signal: body.signal });
      return json(res, 202, { ok: true });
    }
    if (castMatch[2] === 'respond') {
      if (!isRecipient) return error(res, 403, 'Only an invited viewer can respond.');
      const sender = peers.get(cast.sender.id);
      if (sender) sendEvent(sender, 'cast-response', { castId: cast.id, peer: publicPeer(peer), accepted: Boolean(body.accepted) });
      return json(res, 200, { ok: true });
    }
    if (isRecipient) {
      cast.recipients = cast.recipients.filter((recipient) => recipient.id !== peer.id);
      const sender = peers.get(cast.sender.id);
      if (sender) sendEvent(sender, 'cast-viewer-left', { castId: cast.id, peer: publicPeer(peer) });
      if (!cast.recipients.length) casts.delete(cast.id);
      return json(res, 200, { ok: true });
    }
    const involvedIds = new Set(cast.recipients.map((recipient) => recipient.id));
    for (const id of involvedIds) {
      if (id === peer.id) continue;
      const target = peers.get(id);
      if (target) sendEvent(target, 'cast-ended', { castId: cast.id, by: publicPeer(peer) });
    }
    casts.delete(cast.id);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/shares') {
    const visible = [...shares.values()]
      .filter((share) => share.owner.id === peer.id || share.recipients.some((recipient) => recipient.id === peer.id))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((share) => publicShare(share, peer.id));
    return json(res, 200, { shares: visible });
  }

  if (req.method === 'POST' && url.pathname === '/api/shares') {
    const body = await readJson(req);
    const current = body.id ? shares.get(String(body.id)) : null;
    if (current && current.owner.id !== peer.id) return error(res, 403, 'Only the folder owner can update this share.');
    if (!Array.isArray(body.entries) || body.entries.length > 20000) return error(res, 400, 'A shared folder can publish up to 20,000 files.');
    const recipientIds = [...new Set(Array.isArray(body.recipientIds) ? body.recipientIds.map(String) : [])].filter((id) => id !== peer.id);
    const recipientPeers = recipientIds.map((id) => peers.get(id)).filter(Boolean);
    if (!recipientPeers.length || recipientPeers.length !== recipientIds.length) return error(res, 400, 'Authorize one or more online devices.');
    const uniqueEntries = new Map();
    for (const item of body.entries) {
      const relativePath = safeRelativePath(item.path);
      if (!relativePath) continue;
      const size = Number(item.size);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) continue;
      uniqueEntries.set(relativePath, {
        path: relativePath,
        name: safeName(relativePath.split('/').pop()),
        size,
        type: String(item.type || '').slice(0, 120),
        modifiedAt: Number(item.modifiedAt) || Date.now(),
        tags: Array.isArray(item.tags) ? item.tags.map((tag) => String(tag).slice(0, 30)).slice(0, 12) : [],
      });
    }
    const share = {
      id: current?.id || crypto.randomUUID(),
      name: safeName(body.name, 'Shared folder'),
      owner: { id: peer.id, clientId: peer.clientId, name: peer.name },
      recipients: recipientPeers.map((item) => ({ id: item.id, clientId: item.clientId, name: item.name })),
      entries: [...uniqueEntries.values()].sort((a, b) => a.path.localeCompare(b.path)),
      updatedAt: Date.now(),
    };
    shares.set(share.id, share);
    await persistShares(SHARES_FILE, shares);
    for (const recipient of share.recipients) {
      const target = peers.get(recipient.id);
      if (target) sendEvent(target, 'shares', { changed: true });
    }
    return json(res, current ? 200 : 201, publicShare(share, peer.id));
  }

  const shareMatch = url.pathname.match(/^\/api\/shares\/([0-9a-f-]+)(?:\/(pull))?$/i);
  if (shareMatch && req.method === 'DELETE' && !shareMatch[2]) {
    const share = shares.get(shareMatch[1]);
    if (!share || share.owner.id !== peer.id) return error(res, 404, 'Shared folder not found.');
    shares.delete(share.id);
    await persistShares(SHARES_FILE, shares);
    return json(res, 200, { ok: true });
  }

  if (shareMatch && req.method === 'POST' && shareMatch[2] === 'pull') {
    const share = shares.get(shareMatch[1]);
    if (!share || !share.recipients.some((recipient) => recipient.id === peer.id)) return error(res, 404, 'Shared folder not found.');
    const body = await readJson(req);
    const requestedPath = safeRelativePath(body.path);
    const entry = share.entries.find((item) => item.path === requestedPath);
    if (!entry) return error(res, 404, 'The requested file is no longer published.');
    const owner = peers.get(share.owner.id);
    if (!owner) return error(res, 409, 'The folder owner is offline. Try again when they reconnect.');
    const existing = [...pullRequests.values()].find((item) => item.shareId === share.id && item.path === entry.path && item.requester.clientId === peer.clientId && ['pending', 'approved'].includes(item.status));
    if (existing) return json(res, 202, { requestId: existing.id, status: existing.status });
    const request = {
      id: crypto.randomUUID(),
      shareId: share.id,
      path: entry.path,
      entry,
      requester: { id: peer.id, clientId: peer.clientId, name: peer.name },
      destinationPath: safeRelativePath(body.destinationPath),
      status: 'pending',
      createdAt: Date.now(),
    };
    pullRequests.set(request.id, request);
    sendEvent(owner, 'pull', request);
    notifyPullRequester(request);
    return json(res, 202, { requestId: request.id, status: request.status });
  }

  const pullDecisionMatch = url.pathname.match(/^\/api\/pull-requests\/([0-9a-f-]+)\/(accept|decline)$/i);
  if (pullDecisionMatch && req.method === 'POST') {
    const request = pullRequests.get(pullDecisionMatch[1]);
    const share = request && shares.get(request.shareId);
    if (!request || !share || share.owner.clientId !== peer.clientId) return error(res, 404, 'Pull request not found.');
    if (!['pending', 'approved'].includes(request.status)) return error(res, 409, 'This pull request has already been decided.');
    if (pullDecisionMatch[2] === 'decline') {
      request.status = 'declined';
      request.decidedAt = Date.now();
      notifyPullRequester(request);
      return json(res, 200, pullStatusPayload(request));
    }
    const requester = [...peers.values()].find((item) => item.clientId === request.requester.clientId);
    if (!requester) return error(res, 409, 'The requester is offline. Ask them to reconnect and try again.');
    request.requester = { id: requester.id, clientId: requester.clientId, name: requester.name };
    request.status = 'approved';
    request.decidedAt = Date.now();
    notifyPullRequester(request);
    return json(res, 200, { ...request, status: request.status });
  }
  if (req.method === 'GET' && url.pathname === '/api/transfers') {
    const visible = [...transfers.values()]
      .filter((transfer) => transferForPeer(transfer, peer.id))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((transfer) => publicTransfer(transfer, peer.id));
    return json(res, 200, { transfers: visible });
  }

  if (req.method === 'POST' && url.pathname === '/api/transfers') {
    const body = await readJson(req);
    const transferMode = ['sync', 'pull'].includes(body.mode) ? body.mode : 'send';
    let approvedPullRequest = null;
    if (transferMode === 'pull') {
      approvedPullRequest = pullRequests.get(String(body.requestId || ''));
      const share = approvedPullRequest && shares.get(approvedPullRequest.shareId);
      if (!approvedPullRequest || !share || share.owner.clientId !== peer.clientId) return error(res, 403, 'This pull request is not owned by this device.');
      if (approvedPullRequest.status !== 'approved') return error(res, 409, 'Accept the pull request before sending the file.');
    }
    const recipientIds = [...new Set(Array.isArray(body.recipientIds) ? body.recipientIds.map(String) : [])].filter((id) => id !== peer.id);
    const recipientPeers = recipientIds.map((id) => peers.get(id)).filter(Boolean);
    if (!recipientPeers.length || recipientPeers.length !== recipientIds.length) return error(res, 400, 'Choose one or more online devices.');
    if (approvedPullRequest && (recipientPeers.length !== 1 || recipientPeers[0].clientId !== approvedPullRequest.requester.clientId)) return error(res, 403, 'The approved file can only be sent to its requester.');
    if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > 200) return error(res, 400, 'Choose between 1 and 200 files.');
    const files = body.files.map((file, index) => ({
      index,
      name: safeName(file.name, `file-${index + 1}`),
      size: Number(file.size),
      type: String(file.type || '').slice(0, 120),
      modifiedAt: Number(file.modifiedAt) || Date.now(),
      relativePath: safeRelativePath(file.relativePath || file.name),
      tags: Array.isArray(file.tags) ? file.tags.map((tag) => String(tag).slice(0, 30)).slice(0, 12) : [],
      uploadedBytes: 0,
      crc: 0,
      uploaded: false,
    }));
    if (files.some((file) => !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES)) return error(res, 413, 'One or more files exceed the per-file limit.');
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (totalBytes > MAX_BATCH_BYTES) return error(res, 413, 'This batch exceeds the total transfer limit.');
    if (files.length > 1 && (totalBytes > MAX_ZIP32_BYTES || files.some((file) => file.size > MAX_ZIP32_BYTES))) {
      return error(res, 413, 'Multi-file ZIP transfers must stay below 4 GB. Send very large files separately.');
    }
    const id = crypto.randomUUID();
    const transfer = {
      id,
      sender: { id: peer.id, clientId: peer.clientId, name: peer.name },
      recipients: recipientPeers.map((item) => ({ id: item.id, clientId: item.clientId, name: item.name, status: transferMode === 'pull' ? 'accepted' : 'waiting' })),
      files,
      mode: transferMode,
      destinationPath: safeRelativePath(body.destinationPath),
      routeId: body.routeId ? String(body.routeId).slice(0, 100) : null,
      requestId: body.requestId ? String(body.requestId).slice(0, 100) : null,
      totalBytes,
      state: 'uploading',
      createdAt: Date.now(),
      expiresAt: Date.now() + TRANSFER_TTL_MS,
    };
    transfers.set(id, transfer);
    await fsp.mkdir(path.join(UPLOAD_DIR, id), { recursive: true });
    await persistTransfer(UPLOAD_DIR, transfer);
    if (approvedPullRequest) {
      approvedPullRequest.status = 'fulfilled';
      notifyPullRequester(approvedPullRequest);
      pullRequests.delete(approvedPullRequest.id);
    }
    sendEvent(peer, 'transfer', publicTransfer(transfer, peer.id));
    return json(res, 201, publicTransfer(transfer, peer.id));
  }

  const statusMatch = url.pathname.match(/^\/api\/transfers\/([0-9a-f-]+)\/files\/(\d+)\/status$/i);
  if (req.method === 'GET' && statusMatch) {
    const transfer = transfers.get(statusMatch[1]);
    if (!transfer || transfer.sender.id !== peer.id) return error(res, 404, 'Transfer file not found.');
    const file = transfer.files[Number(statusMatch[2])];
    if (!file) return error(res, 404, 'Transfer file not found.');
    return json(res, 200, { offset: file.uploaded ? file.size : Number(file.uploadedBytes || 0), size: file.size, complete: Boolean(file.uploaded) });
  }
  const match = url.pathname.match(/^\/api\/transfers\/([0-9a-f-]+)(?:\/(files\/(\d+)|complete|accept|reject|cancel|download))?$/i);
  if (!match) return error(res, 404, 'API route not found.');
  const transfer = transfers.get(match[1]);
  if (!transfer || !transferForPeer(transfer, peer.id)) return error(res, 404, 'Transfer not found.');
  const action = match[2];

  if (req.method === 'PUT' && action?.startsWith('files/')) {
    if (transfer.sender.id !== peer.id || transfer.state !== 'uploading') return error(res, 409, 'This transfer is not accepting uploads.');
    const file = transfer.files[Number(match[3])];
    if (!file) return error(res, 404, 'File not found.');
    if (file.uploading) return json(res, 409, { error: 'Another chunk is being committed.', offset: Number(file.uploadedBytes || 0) });

    const length = Number(req.headers['content-length']);
    const contentRange = String(req.headers['content-range'] || '').match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    const start = contentRange ? Number(contentRange[1]) : 0;
    const end = contentRange ? Number(contentRange[2]) : length - 1;
    const total = contentRange ? Number(contentRange[3]) : file.size;
    const expectedLength = file.size === 0 ? 0 : end - start + 1;
    const currentOffset = file.uploaded ? file.size : Number(file.uploadedBytes || 0);
    if (![length, start, end, total].every(Number.isSafeInteger) || length < 0 || start < 0 || total !== file.size || expectedLength !== length || end >= file.size) {
      return error(res, 400, 'Invalid upload byte range.');
    }
    if (start !== currentOffset) return json(res, 409, { error: 'Resume from the committed server offset.', offset: currentOffset });
    if (file.uploaded) return json(res, 200, { offset: file.size, complete: true });

    const destination = path.join(UPLOAD_DIR, transfer.id, `${file.index}.bin`);
    const temporary = `${destination}.part`;
    let received = 0;
    const requiresCrc = transfer.files.length > 1;
    let crc = Number(file.crc || 0);
    file.uploading = true;
    const counter = new Transform({
      transform(chunk, encoding, callback) {
        received += chunk.length;
        if (received > expectedLength) return callback(new Error('Upload exceeded its declared byte range.'));
        if (requiresCrc) crc = crc32Update(crc, chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(req, counter, fs.createWriteStream(temporary, { flags: start === 0 ? 'w' : 'a', highWaterMark: 1024 * 1024 }));
      if (received !== expectedLength) throw new Error('Upload ended before the declared byte range was received.');
      file.uploadedBytes = start + received;
      file.crc = requiresCrc ? crc >>> 0 : 0;
      if (file.uploadedBytes === file.size) {
        await fsp.rename(temporary, destination);
        file.path = destination;
        file.uploaded = true;
      }
      await persistTransfer(UPLOAD_DIR, transfer);
      return json(res, 200, { offset: file.uploadedBytes, complete: file.uploaded });
    } catch (uploadError) {
      const stat = await fsp.stat(temporary).catch(() => null);
      file.uploadedBytes = stat?.size || 0;
      file.crc = stat && requiresCrc ? await crc32File(temporary) : 0;
      await persistTransfer(UPLOAD_DIR, transfer).catch(() => {});
      return json(res, 409, { error: uploadError.message, offset: file.uploadedBytes });
    } finally {
      file.uploading = false;
    }
  }
  if (req.method === 'POST' && action === 'complete') {
    if (transfer.sender.id !== peer.id || transfer.state !== 'uploading') return error(res, 409, 'Transfer cannot be completed.');
    if (transfer.files.some((file) => !file.uploaded)) return error(res, 409, 'Finish uploading every file first.');
    transfer.state = 'ready';
    await persistTransfer(UPLOAD_DIR, transfer);
    notifyTransfer(transfer);
    return json(res, 200, publicTransfer(transfer, peer.id));
  }

  if (req.method === 'POST' && (action === 'accept' || action === 'reject')) {
    const recipient = recipientState(transfer, peer.id);
    if (!recipient || transfer.state !== 'ready') return error(res, 409, 'This transfer is no longer available.');
    recipient.status = action === 'accept' ? 'accepted' : 'rejected';
    await persistTransfer(UPLOAD_DIR, transfer);
    notifyTransfer(transfer);
    return json(res, 200, publicTransfer(transfer, peer.id));
  }

  if (req.method === 'POST' && action === 'cancel') {
    if (transfer.sender.id !== peer.id) return error(res, 403, 'Only the sender can cancel this transfer.');
    const wasReady = transfer.state === 'ready';
    transfer.state = 'cancelled';
    for (const recipient of transfer.recipients) if (!['complete', 'rejected'].includes(recipient.status)) recipient.status = 'cancelled';
    await persistTransfer(UPLOAD_DIR, transfer);
    if (wasReady) notifyTransfer(transfer);
    else sendEvent(peer, 'transfer', publicTransfer(transfer, peer.id));
    setTimeout(() => removeTransfer(transfer).catch(() => {}), 5000).unref();
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && action === 'download') {
    const recipient = recipientState(transfer, peer.id);
    if (!recipient || transfer.state !== 'ready') return error(res, 403, 'This download is not available.');
    return serveDownload(req, res, transfer, recipient);
  }

  return error(res, 405, 'Method not allowed.');
}

async function requestHandler(req, res) {
  req.socket.setNoDelay(true);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return error(res, 405, 'Method not allowed.');
    if (await serveStatic(url, res)) return;
    return error(res, 404, 'Page not found.');
  } catch (requestError) {
    if (!res.headersSent) error(res, requestError.status || 500, requestError.status ? requestError.message : 'Unexpected server error.');
    else res.destroy(requestError);
    if (!requestError.status) console.error(requestError);
  }
}

const server = http.createServer(requestHandler);

async function start(port = PORT, host = HOST) {
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  await restoreTransfers(UPLOAD_DIR, transfers);
  await restoreShares(SHARES_FILE, shares);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

const cleanupTimer = setInterval(async () => {
  const now = Date.now();
  let presenceChanged = false;
  for (const peer of peers.values()) {
    if (now - peer.lastSeen > PEER_TTL_MS && peer.events.size === 0) {
      peers.delete(peer.id);
      presenceChanged = true;
    }
  }
  if (presenceChanged) notifyPresence();
  for (const request of pullRequests.values()) if (now - request.createdAt > 15 * 60 * 1000) pullRequests.delete(request.id);
  for (const cast of casts.values()) if (now - cast.createdAt > 4 * 60 * 60 * 1000) casts.delete(cast.id);
  for (const transfer of transfers.values()) if (now > transfer.expiresAt) await removeTransfer(transfer).catch(() => {});
}, 15000);
cleanupTimer.unref();

if (require.main === module) {
  start().then(() => {
    console.log('\n  SYSTEM SHARE');
    console.log(`  Pairing code: ${PAIR_CODE}`);
    console.log(`  This laptop:  http://localhost:${server.address().port}`);
    for (const address of localAddresses()) console.log(`  Other laptops: http://${address}:${server.address().port}`);
    console.log('\n  Keep this window open while sharing. Press Ctrl+C to stop.\n');
  }).catch((startError) => {
    console.error(`Could not start System Share: ${startError.message}`);
    process.exitCode = 1;
  });
}

module.exports = { start, server, peers, transfers, shares, casts, constants: { PAIR_CODE, UPLOAD_DIR, MAX_FILE_BYTES, MAX_BATCH_BYTES } };
