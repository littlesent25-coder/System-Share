'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');

const testData = path.join(os.tmpdir(), `system-share-test-${process.pid}`);
process.env.SYSTEM_SHARE_DATA = testData;
process.env.SYSTEM_SHARE_CODE = '314159';

const { start, server, peers, transfers, constants } = require('../server');

let baseUrl;

async function request(route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, options);
  const body = await response.json().catch(() => null);
  return { response, body };
}

async function join(name, clientId, code = '314159') {
  const { response, body } = await request('/api/peers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, clientId, code }),
  });
  assert.equal(response.status, 201);
  return body;
}

function auth(session, extra = {}) {
  return { ...extra, Authorization: `Bearer ${session.token}` };
}

test.before(async () => {
  await start(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  peers.clear();
  transfers.clear();
  await fs.rm(testData, { recursive: true, force: true });
});

test('rejects an incorrect pairing code', async () => {
  const { response, body } = await request('/api/peers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Unknown laptop', clientId: 'unknown', code: '000000' }),
  });
  assert.equal(response.status, 403);
  assert.match(body.error, /pairing code/i);
});

test('shares a multi-file batch with multiple independent recipients', async () => {
  const sender = await join('Sender laptop', 'sender');
  const recipientOne = await join('Design laptop', 'recipient-one');
  const recipientTwo = await join('Accounts laptop', 'recipient-two');
  const files = [Buffer.from('Quarterly notes\n'), Buffer.from('Local transfer test\n')];

  const created = await request('/api/transfers', {
    method: 'POST',
    headers: auth(sender, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      recipientIds: [recipientOne.id, recipientTwo.id],
      files: [
        { name: 'notes.txt', size: files[0].length, type: 'text/plain' },
        { name: 'results.txt', size: files[1].length, type: 'text/plain' },
      ],
    }),
  });
  assert.equal(created.response.status, 201);
  const transferId = created.body.id;

  for (let index = 0; index < files.length; index += 1) {
    const uploaded = await fetch(`${baseUrl}/api/transfers/${transferId}/files/${index}`, {
      method: 'PUT',
      headers: auth(sender, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(files[index].length) }),
      body: files[index],
    });
    assert.equal(uploaded.status, 200);
  }

  const completed = await request(`/api/transfers/${transferId}/complete`, { method: 'POST', headers: auth(sender) });
  assert.equal(completed.response.status, 200);
  assert.equal(completed.body.state, 'ready');

  const incoming = await request('/api/transfers', { headers: auth(recipientOne) });
  assert.equal(incoming.body.transfers.length, 1);
  assert.equal(incoming.body.transfers[0].files.length, 2);
  assert.equal(incoming.body.transfers[0].myStatus, 'waiting');

  const accepted = await request(`/api/transfers/${transferId}/accept`, { method: 'POST', headers: auth(recipientOne) });
  assert.equal(accepted.response.status, 200);
  const download = await fetch(`${baseUrl}/api/transfers/${transferId}/download`, { headers: auth(recipientOne) });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-type'), /application\/zip/);
  const archive = Buffer.from(await download.arrayBuffer());
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  assert.ok(archive.includes(files[0]));
  assert.ok(archive.includes(files[1]));
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);

  const rejected = await request(`/api/transfers/${transferId}/reject`, { method: 'POST', headers: auth(recipientTwo) });
  assert.equal(rejected.response.status, 200);
  assert.equal(rejected.body.myStatus, 'rejected');

  const senderView = await request('/api/transfers', { headers: auth(sender) });
  const statuses = Object.fromEntries(senderView.body.transfers[0].recipients.map((recipient) => [recipient.name, recipient.status]));
  assert.equal(statuses['Design laptop'], 'complete');
  assert.equal(statuses['Accounts laptop'], 'rejected');
});

test('does not expose transfers or downloads to unrelated peers', async () => {
  const outsider = await join('Outside laptop', 'outsider');
  const visible = await request('/api/transfers', { headers: auth(outsider) });
  assert.deepEqual(visible.body.transfers, []);
  const transferId = [...transfers.keys()][0];
  const response = await fetch(`${baseUrl}/api/transfers/${transferId}/download`, { headers: auth(outsider) });
  assert.equal(response.status, 404);
});

test('accepts a 10 GB single-file transfer manifest by default', async () => {
  const sender = await join('Large sender', 'large-sender');
  const recipient = await join('Large recipient', 'large-recipient');
  const tenGigabytes = 10 * 1024 * 1024 * 1024;
  assert.ok(constants.MAX_FILE_BYTES >= tenGigabytes);
  const created = await request('/api/transfers', {
    method: 'POST',
    headers: auth(sender, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      recipientIds: [recipient.id],
      files: [{ name: 'large-video.mp4', size: tenGigabytes, type: 'video/mp4' }],
    }),
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.totalBytes, tenGigabytes);
  await request(`/api/transfers/${created.body.id}/cancel`, { method: 'POST', headers: auth(sender) });
});

test('rejects ZIP batches above the classic 4 GB archive boundary', async () => {
  const sender = await join('Archive sender', 'archive-sender');
  const recipient = await join('Archive recipient', 'archive-recipient');
  const created = await request('/api/transfers', {
    method: 'POST',
    headers: auth(sender, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      recipientIds: [recipient.id],
      files: [
        { name: 'part-one.bin', size: 3 * 1024 * 1024 * 1024 },
        { name: 'part-two.bin', size: 2 * 1024 * 1024 * 1024 },
      ],
    }),
  });
  assert.equal(created.response.status, 413);
  assert.match(created.body.error, /ZIP|4 GB/i);
});
