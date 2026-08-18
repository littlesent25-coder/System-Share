'use strict';

const advancedElements = Object.fromEntries([
  'syncCapability', 'watchFolderButton', 'watchFolderName', 'syncDeviceList', 'syncDestination',
  'publishFolder', 'pushFolderChanges', 'toggleWatcher', 'receiveFolderButton', 'receiveFolderName', 'autoReceive',
  'watcherState', 'lastScan', 'trackedFiles', 'syncLog', 'refreshShares', 'shareList',
  'activeShareName', 'activeShareOwner', 'shareSearch', 'pullDestination', 'shareFiles',
  'routeTag', 'routeRecipients', 'routeDestination', 'addRoute', 'routeList',
  'watchFolderFallback', 'pullRequestDialog', 'pullRequestText', 'pullRequestError',
  'declinePullRequest', 'acceptPullRequest',
].map((id) => [id, document.getElementById(id)]));

const advancedState = {
  token: '',
  peers: [],
  syncRecipientIds: new Set(),
  sourceHandle: null,
  sourceFiles: null,
  sourceFolderName: '',
  receiveHandle: null,
  watching: false,
  scanning: false,
  scanTimer: null,
  snapshot: {},
  shareId: localStorage.getItem('system-share-published-share') || '',
  publishedRecipientKey: '',
  shares: [],
  activeShareId: '',
  rules: JSON.parse(localStorage.getItem('system-share-routes') || '[]'),
  events: null,
  handledTransfers: new Set(),
  handledPullRequests: new Set(),
  queuedPullRequestIds: new Set(),
  pendingPullRequests: [],
  activePullRequest: null,
};

const tagExtensions = {
  document: new Set(['pdf', 'doc', 'docx', 'txt', 'rtf', 'odt', 'md']),
  spreadsheet: new Set(['xls', 'xlsx', 'csv', 'ods', 'numbers']),
  image: new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'tif', 'tiff', 'heic', 'svg']),
  video: new Set(['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v']),
  audio: new Set(['mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg']),
  archive: new Set(['zip', '7z', 'rar', 'tar', 'gz', 'bz2']),
  code: new Set(['js', 'ts', 'jsx', 'tsx', 'py', 'java', 'cs', 'go', 'rs', 'cpp', 'c', 'html', 'css', 'json', 'yaml', 'yml', 'sql']),
};

const MANAGED_UPLOAD_CHUNK_BYTES = ((navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) ? 8 : 32) * 1024 * 1024;

function advEscape(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]);
}

function advFormatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const order = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** order);
  return `${value >= 10 || order === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[order]}`;
}

function advDelay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function smartTags(filename, type = '') {
  const extension = filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
  const tags = Object.entries(tagExtensions).filter(([, extensions]) => extensions.has(extension)).map(([tag]) => tag);
  if (!tags.length && type.includes('/')) {
    const family = type.split('/')[0];
    if (['image', 'video', 'audio'].includes(family)) tags.push(family);
  }
  return tags.length ? tags : ['other'];
}

function currentToken() {
  return localStorage.getItem('system-share-token') || '';
}

async function advancedApi(route, options = {}) {
  const token = currentToken();
  if (!token) throw new Error('Join System Share first.');
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  if (options.body && typeof options.body !== 'string') {
    headers.set('Content-Type', 'application/json');
    options.body = JSON.stringify(options.body);
  }
  const response = await fetch(route, { ...options, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const requestError = new Error(body.error || `Request failed (${response.status})`);
    requestError.status = response.status;
    requestError.offset = body.offset;
    throw requestError;
  }
  return body;
}

function syncLog(title, detail = '', error = false) {
  if (advancedElements.syncLog.querySelector(':scope > p:only-child')?.textContent === 'No sync activity yet.') advancedElements.syncLog.innerHTML = '';
  const row = document.createElement('p');
  row.className = error ? 'error' : '';
  row.innerHTML = `<strong>${advEscape(title)}</strong>${advEscape(detail)}`;
  advancedElements.syncLog.prepend(row);
  while (advancedElements.syncLog.children.length > 30) advancedElements.syncLog.lastElementChild.remove();
}

function openHandleDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('system-share-handles', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('handles');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function storeHandle(key, handle) {
  const database = await openHandleDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction('handles', 'readwrite');
    transaction.objectStore('handles').put(handle, key);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
  database.close();
}

async function restoreHandle(key) {
  const database = await openHandleDatabase();
  const value = await new Promise((resolve, reject) => {
    const request = database.transaction('handles').objectStore('handles').get(key);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
  database.close();
  return value;
}

async function ensurePermission(handle, write = false) {
  if (!handle) return false;
  const options = write ? { mode: 'readwrite' } : { mode: 'read' };
  if ((await handle.queryPermission(options)) === 'granted') return true;
  return (await handle.requestPermission(options)) === 'granted';
}

async function walkDirectory(directory, prefix = '', results = []) {
  for await (const [name, handle] of directory.entries()) {
    if (name.startsWith('.')) continue;
    const relativePath = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === 'directory') await walkDirectory(handle, relativePath, results);
    else {
      const file = await handle.getFile();
      results.push({ path: relativePath, file, handle, tags: smartTags(file.name, file.type) });
      if (results.length >= 20000) return results;
    }
  }
  return results;
}

async function sourceEntries() {
  if (advancedState.sourceHandle) return walkDirectory(advancedState.sourceHandle);
  return advancedState.sourceFiles || [];
}

function sourceFolderName() {
  return advancedState.sourceHandle?.name || advancedState.sourceFolderName || 'Shared folder';
}

async function getFileHandle(root, relativePath) {
  const parts = relativePath.split('/').filter((part) => part && part !== '.' && part !== '..');
  let directory = root;
  for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part);
  return directory.getFileHandle(parts.at(-1));
}

async function writeReceivedFile(root, relativePath, blob) {
  const parts = relativePath.split('/').filter((part) => part && part !== '.' && part !== '..');
  let directory = root;
  for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part, { create: true });
  const handle = await directory.getFileHandle(parts.at(-1), { create: true });
  const writer = await handle.createWritable();
  await writer.write(blob);
  await writer.close();
}

function uploadManagedChunk(transferId, index, blob, start, total) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', `/api/transfers/${transferId}/files/${index}`);
    request.setRequestHeader('Authorization', `Bearer ${currentToken()}`);
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    if (total > 0) request.setRequestHeader('Content-Range', `bytes ${start}-${start + blob.size - 1}/${total}`);
    request.onload = () => {
      let body = {};
      try { body = JSON.parse(request.responseText || '{}'); } catch {}
      if (request.status >= 200 && request.status < 300) resolve(body);
      else {
        const uploadError = new Error(body.error || 'Upload failed.');
        uploadError.status = request.status;
        reject(uploadError);
      }
    };
    request.onerror = () => reject(new Error('Network interrupted.'));
    request.send(blob);
  });
}

async function resumableManagedUpload(transferId, file) {
  let status = await advancedApi(`/api/transfers/${transferId}/files/0/status`);
  let offset = status.offset;
  if (file.size === 0 && !status.complete) return uploadManagedChunk(transferId, 0, file.slice(0, 0), 0, 0);
  let failures = 0;
  while (offset < file.size) {
    try {
      const chunk = file.slice(offset, Math.min(offset + MANAGED_UPLOAD_CHUNK_BYTES, file.size));
      const result = await uploadManagedChunk(transferId, 0, chunk, offset, file.size);
      offset = result.offset;
      failures = 0;
    } catch (error) {
      if ([400, 401, 403, 404, 413].includes(error.status)) throw error;
      if (!navigator.onLine) await new Promise((resolve) => window.addEventListener('online', resolve, { once: true }));
      await advDelay(Math.min(1000 * (2 ** failures), 15000));
      failures += 1;
      status = await advancedApi(`/api/transfers/${transferId}/files/0/status`);
      offset = status.offset;
    }
  }
}

async function sendManagedFile(entry, recipientIds, destinationPath, mode = 'sync', requestId = null, routeId = null) {
  const transfer = await advancedApi('/api/transfers', {
    method: 'POST',
    body: {
      recipientIds,
      mode,
      destinationPath,
      requestId,
      routeId,
      files: [{ name: entry.file.name, size: entry.file.size, type: entry.file.type, modifiedAt: entry.file.lastModified, relativePath: entry.path, tags: entry.tags }],
    },
  });
  await resumableManagedUpload(transfer.id, entry.file);
  await advancedApi(`/api/transfers/${transfer.id}/complete`, { method: 'POST' });
  return transfer;
}

function matchingRoutes(entry) {
  return advancedState.rules.filter((rule) => entry.tags.includes(rule.tag) && rule.recipientIds.some((id) => advancedState.peers.some((peer) => peer.id === id)));
}

async function publishManifest(entries) {
  if (!advancedElements.publishFolder.checked || !advancedState.syncRecipientIds.size) return;
  const recipientKey = [...advancedState.syncRecipientIds].sort().join(',');
  const share = await advancedApi('/api/shares', {
    method: 'POST',
    body: {
      id: advancedState.shareId || undefined,
      name: sourceFolderName(),
      recipientIds: [...advancedState.syncRecipientIds],
      entries: entries.map((entry) => ({ path: entry.path, size: entry.file.size, type: entry.file.type, modifiedAt: entry.file.lastModified, tags: entry.tags })),
    },
  });
  advancedState.shareId = share.id;
  advancedState.publishedRecipientKey = recipientKey;
  localStorage.setItem('system-share-published-share', share.id);
  if (advancedState.sourceHandle) await storeHandle(`share:${share.id}`, advancedState.sourceHandle);
}

async function scanAndSync() {
  if (!advancedState.watching || advancedState.scanning) return;
  advancedState.scanning = true;
  try {
    const entries = await sourceEntries();
    const nextSnapshot = {};
    const changed = [];
    for (const entry of entries) {
      const signature = `${entry.file.size}:${entry.file.lastModified}`;
      nextSnapshot[entry.path] = signature;
      if (advancedState.snapshot[entry.path] !== signature) changed.push(entry);
    }
    advancedElements.trackedFiles.textContent = entries.length;
    if (advancedElements.pushFolderChanges.checked) {
      for (const entry of changed) {
        const routes = matchingRoutes(entry);
        const destinations = routes.length ? routes : [{ id: null, recipientIds: [...advancedState.syncRecipientIds], destination: advancedElements.syncDestination.value.trim() }];
        for (const route of destinations) {
          await sendManagedFile(entry, route.recipientIds, route.destination, 'sync', null, route.id);
          syncLog(`Pushed ${entry.file.name}`, `${entry.path} to ${route.recipientIds.length} device${route.recipientIds.length === 1 ? '' : 's'}`);
        }
      }
    }
    const recipientKey = [...advancedState.syncRecipientIds].sort().join(',');
    if (advancedElements.publishFolder.checked && (changed.length || !advancedState.shareId || recipientKey !== advancedState.publishedRecipientKey)) {
      await publishManifest(entries);
      syncLog('Folder published to Browse', `${entries.length} file${entries.length === 1 ? '' : 's'} available for approved pull requests.`);
    }
    advancedState.snapshot = nextSnapshot;
    localStorage.setItem(`system-share-snapshot:${sourceFolderName()}`, JSON.stringify(nextSnapshot));
    advancedElements.lastScan.textContent = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(new Date());
  } catch (error) {
    syncLog('Sync scan failed', error.message, true);
  } finally {
    advancedState.scanning = false;
  }
}

async function chooseSourceFolder() {
  if (!('showDirectoryPicker' in window)) {
    advancedElements.watchFolderFallback.click();
    return;
  }
  try {
    advancedState.sourceHandle = await window.showDirectoryPicker({ id: 'system-share-source', mode: 'read' });
    advancedState.sourceFiles = null;
    advancedState.sourceFolderName = advancedState.sourceHandle.name;
    await storeHandle('source', advancedState.sourceHandle);
    advancedElements.watchFolderName.textContent = advancedState.sourceHandle.name;
    advancedState.snapshot = JSON.parse(localStorage.getItem(`system-share-snapshot:${advancedState.sourceHandle.name}`) || '{}');
    updateWatcherButton();
  } catch (error) {
    if (error.name !== 'AbortError') syncLog('Folder access failed', error.message, true);
  }
}

function chooseFallbackSourceFolder(event) {
  const files = [...event.target.files];
  if (!files.length) return;
  const firstPath = files[0].webkitRelativePath || files[0].name;
  const rootName = firstPath.includes('/') ? firstPath.split('/')[0] : 'Selected folder';
  advancedState.sourceHandle = null;
  advancedState.sourceFolderName = rootName;
  advancedState.sourceFiles = files.slice(0, 20000).map((file) => {
    const fullPath = file.webkitRelativePath || file.name;
    const relativePath = fullPath.startsWith(`${rootName}/`) ? fullPath.slice(rootName.length + 1) : fullPath;
    return { path: relativePath, file, handle: null, tags: smartTags(file.name, file.type) };
  });
  advancedElements.watchFolderName.textContent = rootName;
  advancedState.snapshot = JSON.parse(localStorage.getItem(`system-share-snapshot:${rootName}`) || '{}');
  syncLog('Folder selected', `${advancedState.sourceFiles.length} files ready for a one-time LAN sync.`);
  updateWatcherButton();
  event.target.value = '';
}

async function chooseReceiveFolder() {
  if (!('showDirectoryPicker' in window)) {
    syncLog('Automatic receive unavailable in this browser', 'Use normal downloads, the desktop app, or the native sync agent for automatic folder writes.', true);
    return;
  }
  try {
    advancedState.receiveHandle = await window.showDirectoryPicker({ id: 'system-share-receive', mode: 'readwrite' });
    await storeHandle('receive', advancedState.receiveHandle);
    advancedElements.receiveFolderName.textContent = advancedState.receiveHandle.name;
    advancedElements.autoReceive.disabled = false;
  } catch (error) {
    if (error.name !== 'AbortError') syncLog('Receive folder access failed', error.message, true);
  }
}

function updateWatcherButton() {
  const hasSource = Boolean(advancedState.sourceHandle || advancedState.sourceFiles?.length);
  const hasMode = advancedElements.publishFolder.checked || advancedElements.pushFolderChanges.checked;
  advancedElements.toggleWatcher.disabled = !hasSource || !advancedState.syncRecipientIds.size || !hasMode;
  let label = 'Share selected folder';
  if (advancedState.watching) label = 'Stop sharing';
  else if (advancedState.sourceHandle) label = advancedElements.pushFolderChanges.checked ? 'Start sharing and syncing' : 'Publish folder';
  else if (!advancedElements.pushFolderChanges.checked) label = 'Publish to Browse';
  advancedElements.toggleWatcher.querySelector('span').textContent = label;
  advancedElements.watcherState.textContent = advancedState.watching ? 'Active' : 'Stopped';
}

async function toggleWatcher() {
  if (advancedState.watching) {
    advancedState.watching = false;
    clearInterval(advancedState.scanTimer);
    syncLog('Watcher stopped');
    updateWatcherButton();
    return;
  }
  if (advancedState.sourceHandle && !await ensurePermission(advancedState.sourceHandle)) return syncLog('Folder permission required', 'Choose the source folder again.', true);
  advancedState.watching = true;
  updateWatcherButton();
  if (!advancedState.sourceHandle) {
    syncLog('One-time folder share started', sourceFolderName());
    await scanAndSync();
    advancedState.watching = false;
    updateWatcherButton();
    syncLog('Folder share complete', advancedElements.pushFolderChanges.checked ? 'Re-select the folder later to send new changes.' : 'The approved device can now find it under Browse.');
    return;
  }
  syncLog('Watcher started', `Scanning ${sourceFolderName()} every 5 seconds`);
  await scanAndSync();
  advancedState.scanTimer = setInterval(scanAndSync, 5000);
}

async function refreshAdvancedPeers() {
  if (!currentToken()) return;
  try {
    const body = await advancedApi('/api/peers');
    advancedState.peers = body.peers;
    const onlineIds = new Set(body.peers.map((peer) => peer.id));
    advancedState.syncRecipientIds = new Set([...advancedState.syncRecipientIds].filter((id) => onlineIds.has(id)));
    renderAdvancedPeers();
  } catch {}
}

function renderAdvancedPeers() {
  advancedElements.syncDeviceList.innerHTML = advancedState.peers.length ? advancedState.peers.map((peer) => `
    <label class="choice-item"><input type="checkbox" data-sync-peer="${advEscape(peer.id)}" ${advancedState.syncRecipientIds.has(peer.id) ? 'checked' : ''}><span>${advEscape(peer.name)}</span></label>
  `).join('') : '<span class="inline-empty">Connect another device first.</span>';
  advancedElements.syncDeviceList.querySelectorAll('[data-sync-peer]').forEach((input) => input.addEventListener('change', () => {
    if (input.checked) advancedState.syncRecipientIds.add(input.dataset.syncPeer);
    else advancedState.syncRecipientIds.delete(input.dataset.syncPeer);
    updateWatcherButton();
  }));
  const selected = new Set([...advancedElements.routeRecipients.selectedOptions].map((option) => option.value));
  advancedElements.routeRecipients.innerHTML = advancedState.peers.map((peer) => `<option value="${advEscape(peer.id)}" ${selected.has(peer.id) ? 'selected' : ''}>${advEscape(peer.name)}</option>`).join('');
  renderRoutes();
}

function saveRules() {
  localStorage.setItem('system-share-routes', JSON.stringify(advancedState.rules));
  renderRoutes();
}

function renderRoutes() {
  if (!advancedState.rules.length) {
    advancedElements.routeList.innerHTML = '<div class="inline-empty">No routing rules yet.</div>';
    return;
  }
  advancedElements.routeList.innerHTML = advancedState.rules.map((rule) => {
    const names = rule.recipientIds.map((id) => advancedState.peers.find((peer) => peer.id === id)?.name || 'Offline device').join(', ');
    return `<div class="route-item"><span class="smart-tag ${advEscape(rule.tag)}">${advEscape(rule.tag)}</span><span class="route-copy"><strong>${advEscape(names)}</strong><span>Recipients</span></span><span class="route-copy route-destination"><strong>${advEscape(rule.destination || 'Root')}</strong><span>Destination</span></span><button class="icon-button small" data-remove-route="${advEscape(rule.id)}" title="Delete route" aria-label="Delete route"><i data-lucide="x"></i></button></div>`;
  }).join('');
  window.lucide.createIcons(advancedElements.routeList);
  advancedElements.routeList.querySelectorAll('[data-remove-route]').forEach((button) => button.addEventListener('click', () => {
    advancedState.rules = advancedState.rules.filter((rule) => rule.id !== button.dataset.removeRoute);
    saveRules();
  }));
}

function addRoute() {
  const recipientIds = [...advancedElements.routeRecipients.selectedOptions].map((option) => option.value);
  if (!recipientIds.length) return syncLog('Route not added', 'Select at least one destination device.', true);
  advancedState.rules.push({ id: window.systemShareCreateId(), tag: advancedElements.routeTag.value, recipientIds, destination: advancedElements.routeDestination.value.trim() });
  advancedElements.routeDestination.value = '';
  saveRules();
}

async function loadShares() {
  if (!currentToken()) return;
  try {
    advancedState.shares = (await advancedApi('/api/shares')).shares;
    if (advancedState.activeShareId && !advancedState.shares.some((share) => share.id === advancedState.activeShareId)) advancedState.activeShareId = '';
    renderShares();
  } catch (error) {
    advancedElements.shareList.innerHTML = `<div class="inline-empty">${advEscape(error.message)}</div>`;
  }
}

function renderShares() {
  const remote = advancedState.shares.filter((share) => !share.isOwner);
  advancedElements.shareList.innerHTML = remote.length ? remote.map((share) => `
    <button class="share-item ${share.id === advancedState.activeShareId ? 'active' : ''}" data-share-id="${advEscape(share.id)}"><strong>${advEscape(share.name)}</strong><span>${advEscape(share.owner.name)} · ${share.entries.length} files${share.owner.online ? '' : ' · offline'}</span></button>
  `).join('') : '<div class="inline-empty">No remote folders available.</div>';
  advancedElements.shareList.querySelectorAll('[data-share-id]').forEach((button) => button.addEventListener('click', () => {
    advancedState.activeShareId = button.dataset.shareId;
    renderShares();
    renderShareFiles();
  }));
  renderShareFiles();
}

function renderShareFiles() {
  const share = advancedState.shares.find((item) => item.id === advancedState.activeShareId);
  if (!share) {
    advancedElements.activeShareName.textContent = 'Select a shared folder';
    advancedElements.activeShareOwner.textContent = '';
    advancedElements.shareFiles.innerHTML = '<div class="browser-empty"><span>Choose a folder to browse its published files.</span></div>';
    return;
  }
  advancedElements.activeShareName.textContent = share.name;
  advancedElements.activeShareOwner.textContent = `${share.owner.name}${share.owner.online ? ' · online' : ' · offline'}`;
  const query = advancedElements.shareSearch.value.trim().toLowerCase();
  const entries = share.entries.filter((entry) => !query || entry.path.toLowerCase().includes(query));
  advancedElements.shareFiles.innerHTML = entries.length ? entries.map((entry) => `
    <div class="file-row"><span class="file-name"><strong>${advEscape(entry.name)}</strong><span>${advEscape(entry.path)}</span></span><span class="file-tags">${entry.tags.slice(0, 2).map((tag) => `<span class="smart-tag ${advEscape(tag)}">${advEscape(tag)}</span>`).join('')}</span><span class="file-size">${advFormatBytes(entry.size)}</span><button class="action-button" data-pull-path="${advEscape(entry.path)}">Pull</button></div>
  `).join('') : '<div class="browser-empty"><span>No matching files.</span></div>';
  advancedElements.shareFiles.querySelectorAll('[data-pull-path]').forEach((button) => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const result = await advancedApi(`/api/shares/${share.id}/pull`, { method: 'POST', body: { path: button.dataset.pullPath, destinationPath: advancedElements.pullDestination.value.trim() } });
      button.dataset.pullRequestId = result.requestId;
      button.textContent = 'Requested';
      syncLog('Pull requested', `${button.dataset.pullPath} from ${share.owner.name}`);
    } catch (error) {
      button.disabled = false;
      syncLog('Pull request failed', error.message, true);
    }
  }));
}

function showNextPullRequest() {
  if (advancedState.activePullRequest || !advancedState.pendingPullRequests.length) return;
  advancedState.activePullRequest = advancedState.pendingPullRequests.shift();
  const request = advancedState.activePullRequest;
  advancedElements.pullRequestText.textContent = `${request.requester.name} requested ${request.entry?.name || request.path} from your shared folder.`;
  advancedElements.pullRequestError.textContent = '';
  advancedElements.acceptPullRequest.textContent = request.status === 'approved' ? 'Retry sending' : 'Accept request';
  if (!advancedElements.pullRequestDialog.open) advancedElements.pullRequestDialog.showModal();
}

function finishPullRequest(request) {
  advancedState.queuedPullRequestIds.delete(request.id);
  advancedState.handledPullRequests.add(request.id);
  advancedState.activePullRequest = null;
  advancedElements.pullRequestDialog.close();
  showNextPullRequest();
}

function handlePullRequest(request) {
  if (advancedState.handledPullRequests.has(request.id) || advancedState.queuedPullRequestIds.has(request.id)) return;
  advancedState.queuedPullRequestIds.add(request.id);
  advancedState.pendingPullRequests.push(request);
  window.systemShareNotify?.('System Share file request', `${request.requester.name} requested ${request.entry?.name || request.path}. Open System Share to accept or decline.`);
  showNextPullRequest();
}

async function fulfillApprovedPull(request) {
  try {
    const handle = await restoreHandle(`share:${request.shareId}`).catch(() => null) || advancedState.sourceHandle;
    let fileHandle = null;
    let file = null;
    if (handle) {
      if (!await ensurePermission(handle)) throw new Error('Open the published source folder to grant access again.');
      fileHandle = await getFileHandle(handle, request.path);
      file = await fileHandle.getFile();
    } else {
      const entry = advancedState.sourceFiles?.find((item) => item.path === request.path);
      if (!entry) throw new Error('Re-select the published folder so this file can be read.');
      file = entry.file;
    }
    await sendManagedFile({ path: request.path, file, handle: fileHandle, tags: smartTags(file.name, file.type) }, [request.requester.id], request.destinationPath, 'pull', request.id);
    syncLog(`Pull sent to ${request.requester.name}`, request.path);
    window.systemShareNotify?.('System Share file sent', `${request.entry?.name || request.path} is ready for ${request.requester.name} to download.`);
    finishPullRequest(request);
  } catch (error) {
    syncLog('Could not fulfill pull request', error.message, true);
    advancedElements.pullRequestError.textContent = error.message;
    advancedElements.acceptPullRequest.textContent = 'Retry sending';
    window.systemShareNotify?.('System Share needs folder access', `${request.requester.name} requested ${request.entry?.name || request.path}. Open System Share and grant folder access again.`);
  }
}

async function acceptCurrentPullRequest() {
  let request = advancedState.activePullRequest;
  if (!request) return;
  advancedElements.acceptPullRequest.disabled = true;
  advancedElements.declinePullRequest.disabled = true;
  advancedElements.pullRequestError.textContent = '';
  try {
    if (request.status !== 'approved') request = await advancedApi(`/api/pull-requests/${request.id}/accept`, { method: 'POST' });
    advancedState.activePullRequest = request;
    advancedElements.acceptPullRequest.textContent = 'Sending...';
    await fulfillApprovedPull(request);
  } catch (error) {
    advancedElements.pullRequestError.textContent = error.message;
    advancedElements.acceptPullRequest.textContent = request.status === 'approved' ? 'Retry sending' : 'Accept request';
  } finally {
    advancedElements.acceptPullRequest.disabled = false;
    advancedElements.declinePullRequest.disabled = false;
  }
}

async function declineCurrentPullRequest() {
  const request = advancedState.activePullRequest;
  if (!request) return;
  advancedElements.acceptPullRequest.disabled = true;
  advancedElements.declinePullRequest.disabled = true;
  try {
    await advancedApi(`/api/pull-requests/${request.id}/decline`, { method: 'POST' });
    syncLog(`Pull declined for ${request.requester.name}`, request.path);
    finishPullRequest(request);
  } catch (error) {
    advancedElements.pullRequestError.textContent = error.message;
  } finally {
    advancedElements.acceptPullRequest.disabled = false;
    advancedElements.declinePullRequest.disabled = false;
  }
}

function handlePullStatus(status) {
  const button = advancedElements.shareFiles.querySelector(`[data-pull-request-id="${CSS.escape(status.id)}"]`);
  if (button) {
    if (status.status === 'declined') {
      button.disabled = false;
      button.textContent = 'Pull';
      delete button.dataset.pullRequestId;
    } else if (status.status === 'approved') button.textContent = 'Approved - preparing';
    else if (status.status === 'fulfilled') button.textContent = 'Ready in Transfers';
    else button.textContent = 'Requested';
  }
  if (status.status === 'declined') window.systemShareNotify?.('System Share request declined', `${status.entry?.name || status.path} was not approved by the folder owner.`);
  if (status.status === 'approved') window.systemShareNotify?.('System Share request approved', `${status.entry?.name || status.path} was approved and is being prepared.`);
}

async function handleAutomatedTransfer(transfer) {
  if (transfer.isSender || transfer.state !== 'ready' || !['sync', 'pull'].includes(transfer.mode) || advancedState.handledTransfers.has(transfer.id)) return;
  if (!advancedElements.autoReceive.checked || !advancedState.receiveHandle) return;
  advancedState.handledTransfers.add(transfer.id);
  try {
    if (!await ensurePermission(advancedState.receiveHandle, true)) throw new Error('Receive folder write permission is no longer active.');
    await advancedApi(`/api/transfers/${transfer.id}/accept`, { method: 'POST' });
    const response = await fetch(`/api/transfers/${transfer.id}/download`, { headers: { Authorization: `Bearer ${currentToken()}` } });
    if (!response.ok) throw new Error('Download failed.');
    const file = transfer.files[0];
    const relativePath = [transfer.destinationPath, file.relativePath || file.name].filter(Boolean).join('/');
    await writeReceivedFile(advancedState.receiveHandle, relativePath, await response.blob());
    syncLog(`Received ${file.name}`, `Saved to ${relativePath}`);
  } catch (error) {
    advancedState.handledTransfers.delete(transfer.id);
    syncLog('Automatic receive failed', error.message, true);
  }
}

function connectAdvancedEvents() {
  const token = currentToken();
  if (!token || token === advancedState.token && advancedState.events) return;
  advancedState.events?.close();
  advancedState.token = token;
  const source = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  advancedState.events = source;
  source.addEventListener('pull', (event) => handlePullRequest(JSON.parse(event.data)));
  source.addEventListener('pull-status', (event) => handlePullStatus(JSON.parse(event.data)));
  source.addEventListener('transfer', (event) => handleAutomatedTransfer(JSON.parse(event.data)));
  source.addEventListener('shares', loadShares);
  source.onerror = () => {
    source.close();
    advancedState.events = null;
    setTimeout(connectAdvancedEvents, 2500);
  };
  refreshAdvancedPeers();
  loadShares();
}

async function restoreAdvancedHandles() {
  if (!('showDirectoryPicker' in window)) {
    advancedElements.syncCapability.textContent = 'One-time folder sync available';
    advancedElements.syncCapability.classList.add('ready');
    advancedElements.receiveFolderButton.disabled = true;
    advancedElements.receiveFolderButton.title = 'Automatic folder writes require the desktop app or native sync agent.';
    updateWatcherButton();
    return;
  }
  advancedElements.syncCapability.textContent = 'Folder access available';
  advancedElements.syncCapability.classList.add('ready');
  advancedState.sourceHandle = await restoreHandle('source').catch(() => null);
  advancedState.receiveHandle = await restoreHandle('receive').catch(() => null);
  if (advancedState.sourceHandle) {
    advancedElements.watchFolderName.textContent = advancedState.sourceHandle.name;
    advancedState.snapshot = JSON.parse(localStorage.getItem(`system-share-snapshot:${advancedState.sourceHandle.name}`) || '{}');
  }
  if (advancedState.receiveHandle) {
    advancedElements.receiveFolderName.textContent = advancedState.receiveHandle.name;
    advancedElements.autoReceive.disabled = false;
  } else advancedElements.autoReceive.disabled = true;
  updateWatcherButton();
}

function bindAdvancedEvents() {
  document.querySelectorAll('.mode-tab').forEach((tab) => tab.addEventListener('click', () => {
    document.querySelectorAll('.mode-tab').forEach((item) => item.classList.toggle('active', item === tab));
    ['sendWorkspace', 'syncWorkspace', 'browseWorkspace', 'routesWorkspace', 'castWorkspace'].forEach((id) => document.getElementById(id).hidden = id !== tab.dataset.workspace);
    if (tab.dataset.workspace === 'browseWorkspace') loadShares();
  }));
  advancedElements.watchFolderButton.addEventListener('click', chooseSourceFolder);
  advancedElements.watchFolderFallback.addEventListener('change', chooseFallbackSourceFolder);
  advancedElements.receiveFolderButton.addEventListener('click', chooseReceiveFolder);
  advancedElements.toggleWatcher.addEventListener('click', toggleWatcher);
  advancedElements.autoReceive.addEventListener('change', () => localStorage.setItem('system-share-auto-receive', String(advancedElements.autoReceive.checked)));
  advancedElements.publishFolder.addEventListener('change', () => {
    localStorage.setItem('system-share-publish-folder', String(advancedElements.publishFolder.checked));
    if (advancedElements.publishFolder.checked) window.systemShareRequestNotifications?.().catch?.(() => {});
    updateWatcherButton();
  });
  advancedElements.pushFolderChanges.addEventListener('change', () => {
    localStorage.setItem('system-share-push-folder', String(advancedElements.pushFolderChanges.checked));
    updateWatcherButton();
  });
  advancedElements.syncDestination.addEventListener('change', () => localStorage.setItem('system-share-sync-destination', advancedElements.syncDestination.value));
  advancedElements.refreshShares.addEventListener('click', loadShares);
  advancedElements.shareSearch.addEventListener('input', renderShareFiles);
  advancedElements.addRoute.addEventListener('click', addRoute);
  advancedElements.acceptPullRequest.addEventListener('click', acceptCurrentPullRequest);
  advancedElements.declinePullRequest.addEventListener('click', declineCurrentPullRequest);
}

async function initAdvanced() {
  bindAdvancedEvents();
  advancedElements.autoReceive.checked = localStorage.getItem('system-share-auto-receive') === 'true';
  if (localStorage.getItem('system-share-folder-mode-v2') !== 'configured') {
    localStorage.setItem('system-share-publish-folder', 'true');
    localStorage.setItem('system-share-push-folder', 'false');
    localStorage.setItem('system-share-folder-mode-v2', 'configured');
  }
  advancedElements.publishFolder.checked = localStorage.getItem('system-share-publish-folder') !== 'false';
  advancedElements.pushFolderChanges.checked = localStorage.getItem('system-share-push-folder') === 'true';
  advancedElements.syncDestination.value = localStorage.getItem('system-share-sync-destination') || '';
  renderRoutes();
  await restoreAdvancedHandles();
  connectAdvancedEvents();
  setInterval(() => {
    connectAdvancedEvents();
    refreshAdvancedPeers();
  }, 8000);
}

initAdvanced();
