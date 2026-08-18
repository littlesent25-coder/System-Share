'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');

function manifestPath(uploadDir, transferId) {
  return path.join(uploadDir, transferId, 'manifest.json');
}

async function persistTransfer(uploadDir, transfer) {
  const directory = path.join(uploadDir, transfer.id);
  await fsp.mkdir(directory, { recursive: true });
  const snapshot = JSON.parse(JSON.stringify(transfer, (key, value) => key === 'uploading' ? undefined : value));
  await fsp.writeFile(manifestPath(uploadDir, transfer.id), JSON.stringify(snapshot), 'utf8');
}

async function restoreTransfers(uploadDir, transfers, now = Date.now()) {
  let directories = [];
  try {
    directories = await fsp.readdir(uploadDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const directory of directories) {
    if (!directory.isDirectory()) continue;
    try {
      const manifest = JSON.parse(await fsp.readFile(manifestPath(uploadDir, directory.name), 'utf8'));
      if (!manifest.id || manifest.expiresAt <= now || !Array.isArray(manifest.files)) {
        await fsp.rm(path.join(uploadDir, directory.name), { recursive: true, force: true });
        continue;
      }
      for (const file of manifest.files) {
        const finalPath = path.join(uploadDir, manifest.id, `${file.index}.bin`);
        const partialPath = `${finalPath}.part`;
        file.path = finalPath;
        file.uploading = false;
        if (file.uploaded) {
          const stat = await fsp.stat(finalPath);
          if (stat.size !== file.size) throw new Error('Completed file size does not match its manifest.');
          file.uploadedBytes = file.size;
        } else {
          const committed = Number(file.uploadedBytes || 0);
          const stat = await fsp.stat(partialPath).catch(() => null);
          if (!stat && committed) throw new Error('Partial upload is missing.');
          if (stat && stat.size !== committed) await fsp.truncate(partialPath, committed);
          file.uploadedBytes = committed;
        }
      }
      transfers.set(manifest.id, manifest);
    } catch {
      await fsp.rm(path.join(uploadDir, directory.name), { recursive: true, force: true });
    }
  }
}

function reattachPeer(transfers, shares, peer) {
  for (const transfer of transfers.values()) {
    if (transfer.sender.clientId === peer.clientId) {
      transfer.sender.id = peer.id;
      transfer.sender.name = peer.name;
    }
    for (const recipient of transfer.recipients) {
      if (recipient.clientId === peer.clientId) {
        recipient.id = peer.id;
        recipient.name = peer.name;
      }
    }
  }
  for (const share of shares.values()) {
    if (share.owner.clientId === peer.clientId) {
      share.owner.id = peer.id;
      share.owner.name = peer.name;
    }
    for (const recipient of share.recipients) {
      if (recipient.clientId === peer.clientId) {
        recipient.id = peer.id;
        recipient.name = peer.name;
      }
    }
  }
}

async function persistShares(filename, shares) {
  await fsp.mkdir(path.dirname(filename), { recursive: true });
  await fsp.writeFile(filename, JSON.stringify([...shares.values()]), 'utf8');
}

async function restoreShares(filename, shares) {
  try {
    const values = JSON.parse(await fsp.readFile(filename, 'utf8'));
    if (!Array.isArray(values)) return;
    for (const share of values) if (share?.id && share?.owner && Array.isArray(share.entries)) shares.set(share.id, share);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`Could not restore folder shares: ${error.message}`);
  }
}

module.exports = { persistTransfer, restoreTransfers, reattachPeer, persistShares, restoreShares };
