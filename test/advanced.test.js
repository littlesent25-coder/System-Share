'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');

const testData = path.join(os.tmpdir(), `system-share-advanced-${process.pid}`);
process.env.SYSTEM_SHARE_DATA = testData;
process.env.SYSTEM_SHARE_CODE = '271828';

const { start, server, peers, transfers, shares, casts } = require('../server');

let baseUrl;
let owner;
let recipient;
let outsider;
let transferId;

async function request(route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, options);
  const body = await response.json().catch(() => null);
  return { response, body };
}

async function join(name, clientId) {
  const { response, body } = await request('/api/peers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, clientId, code: '271828' }),
  });
  assert.ok([200, 201].includes(response.status));
  return body;
}

function auth(session, extra = {}) {
  return { ...extra, Authorization: `Bearer ${session.token}` };
}

async function stopServer() {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

test.before(async () => {
  await start(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  owner = await join('Operations laptop', 'operations-client');
  recipient = await join('Branch laptop', 'branch-client');
  outsider = await join('Unapproved laptop', 'outsider-client');
});

test.after(async () => {
  if (server.listening) await stopServer();
  peers.clear();
  transfers.clear();
  shares.clear();
  casts.clear();
  await fs.rm(testData, { recursive: true, force: true });
});

test('resumes at the exact committed byte after a server restart', async () => {
  const content = Buffer.from('abcdefghij');
  const created = await request('/api/transfers', {
    method: 'POST',
    headers: auth(owner, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      recipientIds: [recipient.id],
      mode: 'sync',
      destinationPath: 'Operations/Reports',
      files: [{ name: 'daily.txt', relativePath: 'Daily/daily.txt', size: content.length, type: 'text/plain', tags: ['document'] }],
    }),
  });
  assert.equal(created.response.status, 201);
  transferId = created.body.id;

  const firstChunk = await fetch(`${baseUrl}/api/transfers/${transferId}/files/0`, {
    method: 'PUT',
    headers: auth(owner, { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes 0-3/${content.length}`, 'Content-Length': '4' }),
    body: content.subarray(0, 4),
  });
  assert.equal(firstChunk.status, 200);
  assert.deepEqual(await firstChunk.json(), { offset: 4, complete: false });

  await stopServer();
  peers.clear();
  transfers.clear();
  shares.clear();
  await start(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  owner = await join('Operations laptop', 'operations-client');
  recipient = await join('Branch laptop', 'branch-client');
  outsider = await join('Unapproved laptop', 'outsider-client');

  const status = await request(`/api/transfers/${transferId}/files/0/status`, { headers: auth(owner) });
  assert.equal(status.response.status, 200);
  assert.equal(status.body.offset, 4);

  const wrongOffset = await fetch(`${baseUrl}/api/transfers/${transferId}/files/0`, {
    method: 'PUT',
    headers: auth(owner, { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes 0-5/${content.length}`, 'Content-Length': '6' }),
    body: content.subarray(0, 6),
  });
  assert.equal(wrongOffset.status, 409);
  assert.equal((await wrongOffset.json()).offset, 4);

  const remainder = await fetch(`${baseUrl}/api/transfers/${transferId}/files/0`, {
    method: 'PUT',
    headers: auth(owner, { 'Content-Type': 'application/octet-stream', 'Content-Range': `bytes 4-9/${content.length}`, 'Content-Length': '6' }),
    body: content.subarray(4),
  });
  assert.equal(remainder.status, 200);
  assert.deepEqual(await remainder.json(), { offset: 10, complete: true });

  const completed = await request(`/api/transfers/${transferId}/complete`, { method: 'POST', headers: auth(owner) });
  assert.equal(completed.body.mode, 'sync');
  assert.equal(completed.body.destinationPath, 'Operations/Reports');
  assert.deepEqual(completed.body.files[0].tags, ['document']);

  await request(`/api/transfers/${transferId}/accept`, { method: 'POST', headers: auth(recipient) });
  const download = await fetch(`${baseUrl}/api/transfers/${transferId}/download`, { headers: auth(recipient) });
  assert.equal(Buffer.compare(Buffer.from(await download.arrayBuffer()), content), 0);
});

test('requires folder-owner approval before an authorized recipient can download a pull', async () => {
  const published = await request('/api/shares', {
    method: 'POST',
    headers: auth(owner, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      name: 'Operations source',
      recipientIds: [recipient.id],
      entries: [
        { path: 'Reports/daily.txt', size: 10, type: 'text/plain', modifiedAt: Date.now(), tags: ['document'] },
        { path: '../unsafe/../Budget.xlsx', size: 24, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', tags: ['spreadsheet'] },
      ],
    }),
  });
  assert.equal(published.response.status, 201);
  const shareId = published.body.id;
  assert.equal(published.body.entries.length, 2);
  assert.ok(published.body.entries.every((entry) => !entry.path.includes('..')));

  const authorizedView = await request('/api/shares', { headers: auth(recipient) });
  assert.equal(authorizedView.body.shares.length, 1);
  assert.equal(authorizedView.body.shares[0].owner.name, 'Operations laptop');

  const outsiderView = await request('/api/shares', { headers: auth(outsider) });
  assert.deepEqual(outsiderView.body.shares, []);

  const deniedPull = await request(`/api/shares/${shareId}/pull`, {
    method: 'POST',
    headers: auth(outsider, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ path: 'Reports/daily.txt' }),
  });
  assert.equal(deniedPull.response.status, 404);

  const queuedPull = await request(`/api/shares/${shareId}/pull`, {
    method: 'POST',
    headers: auth(recipient, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ path: 'Reports/daily.txt', destinationPath: 'Requested/Reports' }),
  });
  assert.equal(queuedPull.response.status, 202);
  assert.equal(queuedPull.body.status, 'pending');

  const outsiderApproval = await request(`/api/pull-requests/${queuedPull.body.requestId}/accept`, {
    method: 'POST', headers: auth(outsider),
  });
  assert.equal(outsiderApproval.response.status, 404);

  const approved = await request(`/api/pull-requests/${queuedPull.body.requestId}/accept`, {
    method: 'POST', headers: auth(owner),
  });
  assert.equal(approved.response.status, 200);
  assert.equal(approved.body.status, 'approved');

  const content = Buffer.from('0123456789');
  const pulled = await request('/api/transfers', {
    method: 'POST',
    headers: auth(owner, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      recipientIds: [recipient.id], mode: 'pull', requestId: queuedPull.body.requestId,
      files: [{ name: 'daily.txt', relativePath: 'Reports/daily.txt', size: content.length, type: 'text/plain' }],
    }),
  });
  assert.equal(pulled.response.status, 201);
  assert.equal(pulled.body.recipients[0].status, 'accepted');
  await fetch(`${baseUrl}/api/transfers/${pulled.body.id}/files/0`, {
    method: 'PUT', headers: auth(owner, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(content.length) }), body: content,
  });
  await request(`/api/transfers/${pulled.body.id}/complete`, { method: 'POST', headers: auth(owner) });
  const directDownload = await fetch(`${baseUrl}/api/transfers/${pulled.body.id}/download`, { headers: auth(recipient) });
  assert.equal(directDownload.status, 200);
  assert.equal(Buffer.compare(Buffer.from(await directDownload.arrayBuffer()), content), 0);

  const budgetPath = published.body.entries.find((entry) => entry.name === 'Budget.xlsx').path;
  const secondPull = await request(`/api/shares/${shareId}/pull`, {
    method: 'POST', headers: auth(recipient, { 'Content-Type': 'application/json' }), body: JSON.stringify({ path: budgetPath }),
  });
  const declined = await request(`/api/pull-requests/${secondPull.body.requestId}/decline`, { method: 'POST', headers: auth(owner) });
  assert.equal(declined.body.status, 'declined');
  const declinedTransfer = await request('/api/transfers', {
    method: 'POST', headers: auth(owner, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ recipientIds: [recipient.id], mode: 'pull', requestId: secondPull.body.requestId, files: [{ name: 'Budget.xlsx', size: 24 }] }),
  });
  assert.equal(declinedTransfer.response.status, 409);
});

test('isolates screen-cast invitations and signaling to invited devices', async () => {
  const recipientEvents = [];
  const ownerEvents = [];
  const recipientPeer = peers.get(recipient.id);
  const ownerPeer = peers.get(owner.id);
  const recipientSink = { write: (message) => recipientEvents.push(message) };
  const ownerSink = { write: (message) => ownerEvents.push(message) };
  recipientPeer.events.add(recipientSink);
  ownerPeer.events.add(ownerSink);
  try {
    const created = await request('/api/casts', {
      method: 'POST',
      headers: auth(owner, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ recipientIds: [recipient.id] }),
    });
    assert.equal(created.response.status, 201);
    const castId = created.body.id;
    assert.ok(recipientEvents.some((message) => message.includes('event: cast-invite') && message.includes(castId)));

    const denied = await request(`/api/casts/${castId}/signal`, {
      method: 'POST',
      headers: auth(outsider, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ targetId: recipient.id, signal: { candidate: { candidate: 'blocked' } } }),
    });
    assert.equal(denied.response.status, 404);

    const response = await request(`/api/casts/${castId}/respond`, {
      method: 'POST',
      headers: auth(recipient, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ accepted: true }),
    });
    assert.equal(response.response.status, 200);
    assert.ok(ownerEvents.some((message) => message.includes('event: cast-response') && message.includes(castId)));

    const signal = await request(`/api/casts/${castId}/signal`, {
      method: 'POST',
      headers: auth(owner, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ targetId: recipient.id, signal: { description: { type: 'offer', sdp: 'test' } } }),
    });
    assert.equal(signal.response.status, 202);
    assert.ok(recipientEvents.some((message) => message.includes('event: cast-signal') && message.includes(castId)));

    const ended = await request(`/api/casts/${castId}/end`, {
      method: 'POST',
      headers: auth(owner, { 'Content-Type': 'application/json' }),
      body: '{}',
    });
    assert.equal(ended.response.status, 200);
    assert.equal(casts.has(castId), false);
  } finally {
    recipientPeer.events.delete(recipientSink);
    ownerPeer.events.delete(ownerSink);
  }
});
