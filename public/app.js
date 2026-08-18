'use strict';

const elements = {
  app: document.querySelector('#app'),
  connectionDot: document.querySelector('#connectionDot'),
  connectionText: document.querySelector('#connectionText'),
  identity: document.querySelector('#identity'),
  settingsButton: document.querySelector('#settingsButton'),
  deviceList: document.querySelector('#deviceList'),
  deviceEmpty: document.querySelector('#deviceEmpty'),
  peerCount: document.querySelector('#peerCount'),
  hostCard: document.querySelector('#hostCard'),
  pairCode: document.querySelector('#pairCode'),
  shareAddress: document.querySelector('#shareAddress'),
  copyCode: document.querySelector('#copyCode'),
  copyAddress: document.querySelector('#copyAddress'),
  recipientStrip: document.querySelector('#recipientStrip'),
  dropZone: document.querySelector('#dropZone'),
  fileInput: document.querySelector('#fileInput'),
  fileQueue: document.querySelector('#fileQueue'),
  queueList: document.querySelector('#queueList'),
  fileSummary: document.querySelector('#fileSummary'),
  sizeSummary: document.querySelector('#sizeSummary'),
  clearFiles: document.querySelector('#clearFiles'),
  sendButton: document.querySelector('#sendButton'),
  sendHint: document.querySelector('#sendHint'),
  transferList: document.querySelector('#transferList'),
  transferEmpty: document.querySelector('#transferEmpty'),
  connectDialog: document.querySelector('#connectDialog'),
  connectForm: document.querySelector('#connectForm'),
  deviceName: document.querySelector('#deviceName'),
  codeField: document.querySelector('#codeField'),
  codeInput: document.querySelector('#codeInput'),
  connectError: document.querySelector('#connectError'),
  toastRegion: document.querySelector('#toastRegion'),
};

const state = {
  config: null,
  self: null,
  token: localStorage.getItem('system-share-token') || '',
  peers: [],
  selectedPeers: new Set(),
  files: [],
  transfers: new Map(),
  uploadProgress: new Map(),
  uploadMetrics: new Map(),
  filter: 'all',
  events: null,
  reconnectTimer: null,
  sending: false,
};

function createBrowserId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }

  const bytes = new Uint8Array(16);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const value = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

window.systemShareCreateId = createBrowserId;

const clientId = localStorage.getItem('system-share-client-id') || createBrowserId();
localStorage.setItem('system-share-client-id', clientId);

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
  })[character]);
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  if (!Number.isFinite(bytes)) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  const order = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** order);
  return `${value >= 10 || order === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[order]}`;
}

function formatTime(timestamp) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(timestamp));
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.round(seconds % 60);
  return `${minutes}m ${remainder}s`;
}

async function systemNotification(title, body) {
  if (window.systemShareDesktop?.notify) {
    await window.systemShareDesktop.notify(title, body).catch(() => {});
    return;
  }
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification(title, { body });
  }
}

async function requestSystemNotificationPermission() {
  if (window.systemShareDesktop?.isDesktop) return true;
  if (!('Notification' in window)) return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  return (await Notification.requestPermission()) === 'granted';
}

window.systemShareNotify = systemNotification;
window.systemShareRequestNotifications = requestSystemNotificationPermission;

function toast(message, kind = 'success') {
  const item = document.createElement('div');
  item.className = `toast ${kind === 'error' ? 'error' : ''}`;
  item.textContent = message;
  elements.toastRegion.appendChild(item);
  setTimeout(() => item.remove(), 4200);
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (state.token) headers.set('Authorization', `Bearer ${state.token}`);
  if (options.body && typeof options.body !== 'string') {
    headers.set('Content-Type', 'application/json');
    options.body = JSON.stringify(options.body);
  }
  const response = await fetch(path, { ...options, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const requestError = new Error(body.error || `Request failed (${response.status})`);
    requestError.status = response.status;
    throw requestError;
  }
  return body;
}

function setConnection(online) {
  elements.connectionDot.className = `connection-dot ${online ? 'online' : 'offline'}`;
  elements.connectionText.textContent = online ? 'Connected locally' : 'Reconnecting';
}

function openConnectDialog() {
  state.events?.close();
  clearTimeout(state.reconnectTimer);
  elements.deviceName.value = state.self?.name || localStorage.getItem('system-share-name') || 'My laptop';
  elements.codeInput.value = state.config?.pairCode || '';
  elements.codeField.hidden = Boolean(state.config?.isHost);
  elements.connectError.textContent = '';
  if (!elements.connectDialog.open) elements.connectDialog.showModal();
  setTimeout(() => elements.deviceName.select(), 0);
}

async function connect(event) {
  event.preventDefault();
  const submit = elements.connectForm.querySelector('[type="submit"]');
  submit.disabled = true;
  elements.connectError.textContent = '';
  try {
    const session = await api('/api/peers', {
      method: 'POST',
      body: { name: elements.deviceName.value.trim(), code: elements.codeInput.value.trim(), clientId },
    });
    state.self = { id: session.id, name: session.name };
    state.token = session.token;
    localStorage.setItem('system-share-token', session.token);
    localStorage.setItem('system-share-name', session.name);
    elements.identity.textContent = session.name;
    elements.connectDialog.close();
    await loadTransfers();
    connectEvents();
    setConnection(true);
  } catch (requestError) {
    elements.connectError.textContent = requestError.message;
  } finally {
    submit.disabled = false;
  }
}

function connectEvents() {
  state.events?.close();
  clearTimeout(state.reconnectTimer);
  const source = new EventSource(`/api/events?token=${encodeURIComponent(state.token)}`);
  state.events = source;
  source.addEventListener('open', () => setConnection(true));
  source.addEventListener('peers', (event) => {
    state.peers = JSON.parse(event.data);
    const onlineIds = new Set(state.peers.map((peer) => peer.id));
    state.selectedPeers = new Set([...state.selectedPeers].filter((id) => onlineIds.has(id)));
    renderDevices();
    renderRecipients();
    window.dispatchEvent(new CustomEvent('system-share:peers', { detail: state.peers }));
  });
  source.addEventListener('transfer', (event) => {
    const transfer = JSON.parse(event.data);
    const wasKnown = state.transfers.has(transfer.id);
    state.transfers.set(transfer.id, transfer);
    renderTransfers();
    if (!wasKnown && !transfer.isSender && transfer.state === 'ready') toast(`${transfer.sender.name} wants to send ${transfer.files.length === 1 ? transfer.files[0].name : `${transfer.files.length} files`}.`);
  });
  for (const type of ['cast-invite', 'cast-response', 'cast-signal', 'cast-ended', 'cast-viewer-left']) {
    source.addEventListener(type, (event) => {
      window.dispatchEvent(new CustomEvent(`system-share:${type}`, { detail: JSON.parse(event.data) }));
    });
  }
  source.onerror = () => {
    setConnection(false);
    source.close();
    state.reconnectTimer = setTimeout(async () => {
      try {
        await api('/api/heartbeat', { method: 'POST' });
        connectEvents();
      } catch (requestError) {
        if (requestError.status === 401) openConnectDialog();
        else connectEvents();
      }
    }, 2200);
  };
}

function renderDevices() {
  elements.peerCount.textContent = state.peers.length;
  elements.deviceEmpty.hidden = state.peers.length > 0;
  elements.deviceList.innerHTML = state.peers.map((peer) => `
    <label class="device-item ${state.selectedPeers.has(peer.id) ? 'selected' : ''}" data-peer-id="${escapeHtml(peer.id)}">
      <input type="checkbox" ${state.selectedPeers.has(peer.id) ? 'checked' : ''}>
      <span class="device-icon"><i data-lucide="laptop"></i></span>
      <span class="device-copy">
        <strong>${escapeHtml(peer.name)}</strong>
        <span>Online now</span>
      </span>
      <span class="device-check"><i data-lucide="check"></i></span>
    </label>
  `).join('');
  window.lucide.createIcons(elements.deviceList);
  elements.deviceList.querySelectorAll('.device-item').forEach((item) => {
    item.addEventListener('change', () => {
      const id = item.dataset.peerId;
      if (state.selectedPeers.has(id)) state.selectedPeers.delete(id);
      else state.selectedPeers.add(id);
      renderDevices();
      renderRecipients();
    });
  });
  updateSendState();
}

function renderRecipients() {
  const selected = state.peers.filter((peer) => state.selectedPeers.has(peer.id));
  if (!selected.length) {
    elements.recipientStrip.innerHTML = '<span class="recipient-placeholder">Select one or more devices</span>';
    return;
  }
  elements.recipientStrip.innerHTML = selected.map((peer) => `
    <span class="recipient-chip">
      ${escapeHtml(peer.name)}
      <button type="button" data-remove-peer="${escapeHtml(peer.id)}" aria-label="Remove ${escapeHtml(peer.name)}"><i data-lucide="x"></i></button>
    </span>
  `).join('');
  window.lucide.createIcons(elements.recipientStrip);
  elements.recipientStrip.querySelectorAll('[data-remove-peer]').forEach((button) => button.addEventListener('click', () => {
    state.selectedPeers.delete(button.dataset.removePeer);
    renderDevices();
    renderRecipients();
  }));
}

function setFiles(fileList) {
  const additions = [...fileList];
  const keys = new Set(state.files.map((file) => `${file.name}:${file.size}:${file.lastModified}`));
  for (const file of additions) {
    const key = `${file.name}:${file.size}:${file.lastModified}`;
    if (!keys.has(key)) {
      state.files.push(file);
      keys.add(key);
    }
  }
  renderFiles();
}

function renderFiles() {
  const total = state.files.reduce((sum, file) => sum + file.size, 0);
  elements.fileQueue.hidden = state.files.length === 0;
  elements.clearFiles.hidden = state.files.length === 0;
  elements.fileSummary.textContent = `${state.files.length} ${state.files.length === 1 ? 'file' : 'files'}`;
  elements.sizeSummary.textContent = formatBytes(total);
  elements.queueList.innerHTML = state.files.map((file, index) => `
    <div class="queue-file">
      <i data-lucide="file"></i>
      <span class="queue-file-copy">
        <strong>${escapeHtml(file.name)}</strong>
        <span>${formatBytes(file.size)}</span>
      </span>
      <button class="icon-button small" type="button" data-remove-file="${index}" title="Remove file" aria-label="Remove ${escapeHtml(file.name)}"><i data-lucide="x"></i></button>
    </div>
  `).join('');
  window.lucide.createIcons(elements.queueList);
  elements.queueList.querySelectorAll('[data-remove-file]').forEach((button) => button.addEventListener('click', () => {
    state.files.splice(Number(button.dataset.removeFile), 1);
    renderFiles();
  }));
  updateSendState();
}

function updateSendState() {
  const ready = state.selectedPeers.size > 0 && state.files.length > 0 && !state.sending;
  elements.sendButton.disabled = !ready;
  if (state.sending) elements.sendHint.textContent = 'Uploading securely to this laptop...';
  else if (!state.selectedPeers.size && !state.files.length) elements.sendHint.textContent = 'Choose devices and files to begin.';
  else if (!state.selectedPeers.size) elements.sendHint.textContent = 'Choose at least one destination.';
  else if (!state.files.length) elements.sendHint.textContent = 'Add one or more files.';
  else elements.sendHint.textContent = `Ready for ${state.selectedPeers.size} ${state.selectedPeers.size === 1 ? 'device' : 'devices'}.`;
}

const MOBILE_CLIENT = Boolean(navigator.userAgentData?.mobile)
  || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  || (navigator.maxTouchPoints > 1 && Math.min(screen.width, screen.height) < 768);
const UPLOAD_CHUNK_BYTES = (MOBILE_CLIENT ? 8 : 32) * 1024 * 1024;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function waitForNetwork() {
  if (navigator.onLine) return Promise.resolve();
  return new Promise((resolve) => window.addEventListener('online', resolve, { once: true }));
}

function uploadChunk(transferId, index, blob, start, total, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', `/api/transfers/${transferId}/files/${index}`);
    request.setRequestHeader('Authorization', `Bearer ${state.token}`);
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    if (total > 0) request.setRequestHeader('Content-Range', `bytes ${start}-${start + blob.size - 1}/${total}`);
    request.upload.onprogress = (event) => onProgress(start + (event.lengthComputable ? event.loaded : 0));
    request.onload = () => {
      let body = {};
      try { body = JSON.parse(request.responseText || '{}'); } catch {}
      if (request.status >= 200 && request.status < 300) resolve(body);
      else {
        const requestError = new Error(body.error || 'File upload failed.');
        requestError.status = request.status;
        requestError.offset = body.offset;
        reject(requestError);
      }
    };
    request.onerror = () => reject(new Error('The network connection was interrupted.'));
    request.send(blob);
  });
}

async function uploadFile(transferId, index, file, completedBefore, totalBytes) {
  let status = await api(`/api/transfers/${transferId}/files/${index}/status`);
  let offset = status.offset;
  let failures = 0;
  const report = (fileOffset) => {
    const sent = completedBefore + fileOffset;
    state.uploadProgress.set(transferId, totalBytes ? Math.round((sent / totalBytes) * 100) : 100);
    const now = performance.now();
    const metric = state.uploadMetrics.get(transferId) || { startedAt: now, lastRenderAt: 0 };
    metric.sent = sent;
    metric.total = totalBytes;
    metric.bytesPerSecond = sent > 0 ? sent / Math.max((now - metric.startedAt) / 1000, 0.001) : 0;
    state.uploadMetrics.set(transferId, metric);
    if (now - metric.lastRenderAt >= 250 || sent >= totalBytes) {
      metric.lastRenderAt = now;
      const percent = state.uploadProgress.get(transferId);
      const remaining = metric.bytesPerSecond > 0 ? (metric.total - metric.sent) / metric.bytesPerSecond : NaN;
      elements.sendHint.textContent = `Uploading ${percent}% � ${formatBytes(metric.bytesPerSecond)}/s${Number.isFinite(remaining) ? ` � ${formatDuration(remaining)} left` : ''}`;
      renderTransfers();
    }
  };

  if (file.size === 0 && !status.complete) {
    await uploadChunk(transferId, index, file.slice(0, 0), 0, 0, report);
    report(0);
    return;
  }

  while (offset < file.size) {
    const chunk = file.slice(offset, Math.min(offset + UPLOAD_CHUNK_BYTES, file.size));
    try {
      const result = await uploadChunk(transferId, index, chunk, offset, file.size, report);
      offset = Number(result.offset);
      failures = 0;
      report(offset);
    } catch (requestError) {
      if ([400, 401, 403, 404, 413].includes(requestError.status)) throw requestError;
      await waitForNetwork();
      await delay(Math.min(1000 * (2 ** failures), 15000));
      failures += 1;
      status = await api(`/api/transfers/${transferId}/files/${index}/status`);
      offset = status.offset;
      report(offset);
    }
  }
}
async function sendFiles() {
  if (state.sending || !state.files.length || !state.selectedPeers.size) return;
  state.sending = true;
  updateSendState();
  let transfer;
  try {
    const files = [...state.files];
    transfer = await api('/api/transfers', {
      method: 'POST',
      body: {
        recipientIds: [...state.selectedPeers],
        files: files.map((file) => ({ name: file.name, size: file.size, type: file.type, modifiedAt: file.lastModified })),
      },
    });
    state.transfers.set(transfer.id, transfer);
    state.uploadProgress.set(transfer.id, 0);
    state.uploadMetrics.set(transfer.id, { startedAt: performance.now(), lastRenderAt: 0, sent: 0, total: transfer.totalBytes, bytesPerSecond: 0 });
    renderTransfers();
    let completed = 0;
    for (let index = 0; index < files.length; index += 1) {
      await uploadFile(transfer.id, index, files[index], completed, transfer.totalBytes);
      completed += files[index].size;
    }
    transfer = await api(`/api/transfers/${transfer.id}/complete`, { method: 'POST' });
    state.transfers.set(transfer.id, transfer);
    state.uploadProgress.delete(transfer.id);
    state.uploadMetrics.delete(transfer.id);
    state.files = [];
    renderFiles();
    renderTransfers();
    toast(`Sent to ${transfer.recipients.length} ${transfer.recipients.length === 1 ? 'device' : 'devices'}.`);
  } catch (requestError) {
    toast(requestError.message, 'error');
    if (transfer?.id) {
      state.uploadProgress.delete(transfer.id);
      state.uploadMetrics.delete(transfer.id);
    }
    if (transfer?.id) await api(`/api/transfers/${transfer.id}/cancel`, { method: 'POST' }).catch(() => {});
  } finally {
    state.sending = false;
    updateSendState();
  }
}

function statusLabel(status) {
  return ({ waiting: 'Waiting', accepted: 'Accepted', downloading: 'Downloading', complete: 'Downloaded', rejected: 'Declined', cancelled: 'Cancelled' })[status] || status;
}

function transferCard(transfer) {
  const progress = state.uploadProgress.get(transfer.id);
  const metric = state.uploadMetrics.get(transfer.id);
  const title = transfer.files.length === 1 ? transfer.files[0].name : `${transfer.files.length} files`;
  const counterpart = transfer.isSender ? `To ${transfer.recipients.map((recipient) => recipient.name).join(', ')}` : `From ${transfer.sender.name}`;
  const preview = transfer.files.length === 1 ? transfer.files[0].name : `${transfer.files[0].name} + ${transfer.files.length - 1} more`;
  let details = '';
  if (transfer.isSender && transfer.recipients) {
    details = `<div class="recipient-statuses">${transfer.recipients.map((recipient) => `
      <div class="recipient-status"><span>${escapeHtml(recipient.name)}</span><span class="status-pill ${escapeHtml(recipient.status)}">${escapeHtml(statusLabel(recipient.status))}</span></div>
    `).join('')}</div>`;
  }
  let actions = '';
  if (!transfer.isSender && transfer.state === 'ready' && transfer.myStatus === 'waiting') {
    actions = `<div class="transfer-actions"><button class="action-button" data-action="reject" data-id="${transfer.id}">Decline</button><button class="action-button accept" data-action="accept" data-id="${transfer.id}"><i data-lucide="download"></i>Accept</button></div>`;
  } else if (!transfer.isSender && transfer.state === 'ready' && ['accepted', 'downloading', 'complete'].includes(transfer.myStatus)) {
    actions = `<div class="transfer-actions single"><button class="action-button accept" data-action="download" data-id="${transfer.id}"><i data-lucide="download"></i>${transfer.myStatus === 'complete' ? 'Download again' : 'Download'}</button></div>`;
  } else if (transfer.isSender && ['uploading', 'ready'].includes(transfer.state)) {
    actions = `<div class="transfer-actions single"><button class="action-button danger" data-action="cancel" data-id="${transfer.id}">Cancel transfer</button></div>`;
  }
  const remainingSeconds = metric?.bytesPerSecond > 0 ? (metric.total - metric.sent) / metric.bytesPerSecond : NaN;
  const speedText = metric?.bytesPerSecond > 0 ? ` � ${formatBytes(metric.bytesPerSecond)}/s${Number.isFinite(remainingSeconds) ? ` � ${formatDuration(remainingSeconds)} left` : ''}` : '';
  const progressMarkup = progress !== undefined ? `
    <div class="transfer-progress"><span style="--progress:${progress}%"></span></div>
    <div class="transfer-status"><span>Uploading${speedText}</span><span>${progress}%</span></div>
  ` : '';
  return `<article class="transfer-card">
    <div class="transfer-title-row"><strong title="${escapeHtml(title)}">${escapeHtml(title)}</strong><span class="direction-label">${transfer.isSender ? 'Sent' : 'Incoming'}</span></div>
    <p class="transfer-meta">${escapeHtml(counterpart)} · ${formatBytes(transfer.totalBytes)} · ${formatTime(transfer.createdAt)}</p>
    <div class="file-preview"><i data-lucide="${transfer.files.length > 1 ? 'archive' : 'file'}"></i><span>${escapeHtml(preview)}</span></div>
    ${progressMarkup}${details}${actions}
  </article>`;
}

function renderTransfers() {
  const visible = [...state.transfers.values()]
    .filter((transfer) => state.filter === 'all' || (state.filter === 'sent' ? transfer.isSender : !transfer.isSender))
    .filter((transfer) => transfer.isSender || transfer.state !== 'uploading')
    .sort((a, b) => b.createdAt - a.createdAt);
  elements.transferEmpty.hidden = visible.length > 0;
  elements.transferList.innerHTML = visible.map(transferCard).join('');
  window.lucide.createIcons(elements.transferList);
  elements.transferList.querySelectorAll('[data-action]').forEach((button) => button.addEventListener('click', () => handleTransferAction(button.dataset.id, button.dataset.action)));
}

async function handleTransferAction(id, action) {
  const button = elements.transferList.querySelector(`[data-id="${CSS.escape(id)}"][data-action="${CSS.escape(action)}"]`);
  if (button) button.disabled = true;
  try {
    if (action === 'download') {
      const link = document.createElement('a');
      link.href = `/api/transfers/${id}/download?token=${encodeURIComponent(state.token)}`;
      link.download = '';
      link.hidden = true;
      document.body.appendChild(link);
      link.click();
      setTimeout(() => link.remove(), 1000);
      toast('Download started. On a phone, check the browser Downloads list or Files app.');
      return;
    }
    const transfer = await api(`/api/transfers/${id}/${action}`, { method: 'POST' });
    if (action === 'cancel') {
      const existing = state.transfers.get(id);
      if (existing) {
        existing.state = 'cancelled';
        state.transfers.set(id, existing);
      }
      toast('Transfer cancelled.');
    } else {
      state.transfers.set(id, transfer);
      if (action === 'accept') {
        toast('Transfer accepted. Tap Download to save it on this device.');
      }
    }
    renderTransfers();
  } catch (requestError) {
    toast(requestError.message, 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

async function loadTransfers() {
  const body = await api('/api/transfers');
  state.transfers = new Map(body.transfers.map((transfer) => [transfer.id, transfer]));
  renderTransfers();
}

async function copyText(text, successMessage) {
  try {
    await navigator.clipboard.writeText(text);
    toast(successMessage);
  } catch {
    toast('Could not access the clipboard.', 'error');
  }
}

function bindEvents() {
  elements.connectForm.addEventListener('submit', connect);
  elements.settingsButton.addEventListener('click', () => window.dispatchEvent(new Event('system-share:settings')));
  elements.dropZone.addEventListener('click', () => elements.fileInput.click());
  elements.fileInput.addEventListener('change', () => {
    setFiles(elements.fileInput.files);
    elements.fileInput.value = '';
  });
  for (const type of ['dragenter', 'dragover']) elements.dropZone.addEventListener(type, (event) => {
    event.preventDefault();
    elements.dropZone.classList.add('dragging');
  });
  for (const type of ['dragleave', 'drop']) elements.dropZone.addEventListener(type, (event) => {
    event.preventDefault();
    elements.dropZone.classList.remove('dragging');
  });
  elements.dropZone.addEventListener('drop', (event) => setFiles(event.dataTransfer.files));
  elements.clearFiles.addEventListener('click', () => { state.files = []; renderFiles(); });
  elements.sendButton.addEventListener('click', sendFiles);
  elements.copyCode.addEventListener('click', () => copyText(state.config.pairCode, 'Pairing code copied.'));
  elements.copyAddress.addEventListener('click', () => copyText(state.config.addresses[0], 'Share address copied.'));
  document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
    state.filter = tab.dataset.filter;
    document.querySelectorAll('.tab').forEach((item) => {
      item.classList.toggle('active', item === tab);
      item.setAttribute('aria-selected', String(item === tab));
    });
    renderTransfers();
  }));
  window.addEventListener('online', () => connectEvents());
}

async function init() {
  bindEvents();
  try {
    state.config = await api('/api/config');
    if (state.config.isHost) {
      elements.hostCard.hidden = false;
      elements.pairCode.textContent = state.config.pairCode;
      elements.shareAddress.textContent = state.config.addresses[0] || location.origin;
    }
    if (state.token) {
      try {
        await api('/api/heartbeat', { method: 'POST' });
        state.self = { name: localStorage.getItem('system-share-name') || 'This laptop' };
        elements.identity.textContent = state.self.name;
        await loadTransfers();
        connectEvents();
      } catch {
        state.token = '';
        localStorage.removeItem('system-share-token');
        openConnectDialog();
      }
    } else {
      openConnectDialog();
    }
  } catch (requestError) {
    toast(`Cannot reach System Share: ${requestError.message}`, 'error');
    setConnection(false);
  } finally {
    elements.app.setAttribute('aria-busy', 'false');
  }
}

setInterval(() => {
  if (state.token) api('/api/heartbeat', { method: 'POST' }).catch(() => setConnection(false));
}, 15000);

init();
