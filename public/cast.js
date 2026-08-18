'use strict';

(function initializeCasting() {
  const castElements = Object.fromEntries([
    'castCapability', 'castDeviceList', 'startCast', 'stopCast', 'castStatus',
    'castVideo', 'castEmpty', 'castInviteDialog', 'castInviteText', 'acceptCast', 'declineCast',
  ].map((id) => [id, document.getElementById(id)]));

  const castState = {
    peers: [],
    selectedIds: new Set(),
    castId: '',
    role: '',
    stream: null,
    connections: new Map(),
    queuedCandidates: new Map(),
    pendingInvite: null,
    ending: false,
  };

  function castEscape(value) {
    return String(value ?? '').replace(/[&<>'"]/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
    })[character]);
  }

  function setCastStatus(message) {
    castElements.castStatus.textContent = message;
  }

  function showVideo(stream, muted) {
    castElements.castVideo.srcObject = stream;
    castElements.castVideo.muted = muted;
    castElements.castVideo.hidden = false;
    castElements.castEmpty.hidden = true;
    castElements.castVideo.play().catch(() => {});
  }

  function clearVideo() {
    castElements.castVideo.srcObject = null;
    castElements.castVideo.hidden = true;
    castElements.castEmpty.hidden = false;
  }

  function renderCastPeers() {
    const onlineIds = new Set(castState.peers.map((peer) => peer.id));
    castState.selectedIds = new Set([...castState.selectedIds].filter((id) => onlineIds.has(id)));
    castElements.castDeviceList.innerHTML = castState.peers.length ? castState.peers.map((peer) => `
      <label class="choice-item"><input type="checkbox" data-cast-peer="${castEscape(peer.id)}" ${castState.selectedIds.has(peer.id) ? 'checked' : ''} ${castState.castId ? 'disabled' : ''}><span>${castEscape(peer.name)}</span></label>
    `).join('') : '<span class="inline-empty">Connect another device first.</span>';
    castElements.castDeviceList.querySelectorAll('[data-cast-peer]').forEach((input) => input.addEventListener('change', () => {
      if (input.checked) castState.selectedIds.add(input.dataset.castPeer);
      else castState.selectedIds.delete(input.dataset.castPeer);
      updateCastControls();
    }));
    updateCastControls();
  }

  function updateCastControls() {
    castElements.startCast.disabled = Boolean(castState.castId) || !castState.selectedIds.size;
    castElements.stopCast.hidden = !castState.castId;
    if (!castState.castId) {
      if (!navigator.mediaDevices?.getDisplayMedia) setCastStatus('This device can view casts, but its browser or operating system does not provide screen capture.');
      else if (!castState.selectedIds.size) setCastStatus('Select at least one viewer.');
      else setCastStatus(`Ready to cast to ${castState.selectedIds.size} device${castState.selectedIds.size === 1 ? '' : 's'}.`);
    }
  }

  async function sendCastSignal(targetId, signal) {
    if (!castState.castId) return;
    await api(`/api/casts/${castState.castId}/signal`, {
      method: 'POST',
      body: { targetId, signal },
    });
  }

  async function flushCandidates(peerId, connection) {
    const candidates = castState.queuedCandidates.get(peerId) || [];
    castState.queuedCandidates.delete(peerId);
    for (const candidate of candidates) await connection.addIceCandidate(candidate);
  }

  function createConnection(peerId) {
    if (castState.connections.has(peerId)) return castState.connections.get(peerId);
    const connection = new RTCPeerConnection({ iceServers: [] });
    castState.connections.set(peerId, connection);

    if (castState.role === 'sender' && castState.stream) {
      for (const track of castState.stream.getTracks()) connection.addTrack(track, castState.stream);
    }
    connection.onicecandidate = (event) => {
      if (event.candidate) sendCastSignal(peerId, { candidate: event.candidate.toJSON() }).catch(() => {});
    };
    connection.ontrack = (event) => {
      const [stream] = event.streams;
      if (stream) showVideo(stream, true);
      setCastStatus('Viewing live screen.');
    };
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === 'connected') setCastStatus(castState.role === 'sender' ? 'Screen is live.' : 'Viewing live screen.');
      if (['failed', 'disconnected'].includes(connection.connectionState)) setCastStatus('Cast connection interrupted.');
    };
    return connection;
  }

  async function offerTo(peerId) {
    const connection = createConnection(peerId);
    const offer = await connection.createOffer();
    await connection.setLocalDescription(offer);
    await sendCastSignal(peerId, { description: connection.localDescription.toJSON() });
  }

  async function handleCastSignal(event) {
    const payload = event.detail;
    if (!castState.castId || payload.castId !== castState.castId) return;
    const peerId = payload.from.id;
    const connection = createConnection(peerId);
    try {
      if (payload.signal.description) {
        const description = payload.signal.description;
        await connection.setRemoteDescription(description);
        await flushCandidates(peerId, connection);
        if (description.type === 'offer') {
          const answer = await connection.createAnswer();
          await connection.setLocalDescription(answer);
          await sendCastSignal(peerId, { description: connection.localDescription.toJSON() });
        }
      } else if (payload.signal.candidate) {
        if (connection.remoteDescription) await connection.addIceCandidate(payload.signal.candidate);
        else {
          const queued = castState.queuedCandidates.get(peerId) || [];
          queued.push(payload.signal.candidate);
          castState.queuedCandidates.set(peerId, queued);
        }
      }
    } catch {
      setCastStatus('Could not establish the screen connection.');
    }
  }

  async function startCasting() {
    if (!castState.selectedIds.size) return;
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setCastStatus('This device can view casts, but its browser or operating system does not provide screen capture.');
      toast('Screen capture is not available in this browser or operating system.', 'error');
      return;
    }
    castElements.startCast.disabled = true;
    setCastStatus('Choose the screen or window you want to share...');
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 24, max: 30 } },
        audio: false,
      });
      const cast = await api('/api/casts', {
        method: 'POST',
        body: { recipientIds: [...castState.selectedIds] },
      });
      castState.castId = cast.id;
      castState.role = 'sender';
      castState.stream = stream;
      stream.getVideoTracks()[0]?.addEventListener('ended', () => endCasting(true), { once: true });
      showVideo(stream, true);
      setCastStatus(`Waiting for ${cast.recipients.length} viewer${cast.recipients.length === 1 ? '' : 's'} to accept.`);
      renderCastPeers();
    } catch (error) {
      setCastStatus(error.name === 'NotAllowedError' ? 'Screen selection was cancelled.' : error.message);
      updateCastControls();
    }
  }

  async function endCasting(notifyPeers = true) {
    if (castState.ending) return;
    castState.ending = true;
    const castId = castState.castId;
    castState.castId = '';
    if (notifyPeers && castId) {
      await api(`/api/casts/${castId}/end`, { method: 'POST', body: {} }).catch(() => {});
    }
    for (const connection of castState.connections.values()) connection.close();
    castState.connections.clear();
    castState.queuedCandidates.clear();
    if (castState.stream && castState.role === 'sender') {
      for (const track of castState.stream.getTracks()) track.stop();
    }
    castState.stream = null;
    castState.role = '';
    clearVideo();
    setCastStatus('Cast ended.');
    castState.ending = false;
    renderCastPeers();
  }

  function openCastWorkspace() {
    document.querySelector('[data-workspace="castWorkspace"]')?.click();
  }

  function receiveInvitation(event) {
    const invitation = event.detail;
    if (castState.castId || castState.pendingInvite?.id === invitation.id) return;
    castState.pendingInvite = invitation;
    castElements.castInviteText.textContent = `${invitation.sender.name} wants to share a screen with this device.`;
    if (!castElements.castInviteDialog.open) castElements.castInviteDialog.showModal();
    window.systemShareNotify?.('System Share screen invitation', `${invitation.sender.name} wants to share a screen.`);
  }

  async function acceptInvitation() {
    const invitation = castState.pendingInvite;
    if (!invitation) return;
    castElements.acceptCast.disabled = true;
    try {
      await api(`/api/casts/${invitation.id}/respond`, { method: 'POST', body: { accepted: true } });
      castState.castId = invitation.id;
      castState.role = 'viewer';
      castState.pendingInvite = null;
      castElements.castInviteDialog.close();
      openCastWorkspace();
      setCastStatus(`Connecting to ${invitation.sender.name}...`);
      renderCastPeers();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      castElements.acceptCast.disabled = false;
    }
  }

  async function declineInvitation() {
    const invitation = castState.pendingInvite;
    castState.pendingInvite = null;
    if (castElements.castInviteDialog.open) castElements.castInviteDialog.close();
    if (invitation) await api(`/api/casts/${invitation.id}/respond`, { method: 'POST', body: { accepted: false } }).catch(() => {});
  }

  async function handleCastResponse(event) {
    const response = event.detail;
    if (castState.role !== 'sender' || response.castId !== castState.castId) return;
    if (!response.accepted) {
      setCastStatus(`${response.peer.name} declined the cast.`);
      return;
    }
    setCastStatus(`Connecting to ${response.peer.name}...`);
    await offerTo(response.peer.id).catch(() => setCastStatus(`Could not connect to ${response.peer.name}.`));
  }

  function bindCasting() {
    castElements.startCast.addEventListener('click', startCasting);
    castElements.stopCast.addEventListener('click', () => endCasting(true));
    castElements.acceptCast.addEventListener('click', acceptInvitation);
    castElements.declineCast.addEventListener('click', declineInvitation);
    window.addEventListener('system-share:peers', (event) => {
      castState.peers = event.detail;
      renderCastPeers();
    });
    window.addEventListener('system-share:cast-invite', receiveInvitation);
    window.addEventListener('system-share:cast-response', handleCastResponse);
    window.addEventListener('system-share:cast-signal', handleCastSignal);
    window.addEventListener('system-share:cast-ended', (event) => {
      if (event.detail.castId === castState.castId) endCasting(false);
    });
    window.addEventListener('system-share:cast-viewer-left', (event) => {
      if (castState.role !== 'sender' || event.detail.castId !== castState.castId) return;
      castState.connections.get(event.detail.peer.id)?.close();
      castState.connections.delete(event.detail.peer.id);
      setCastStatus(`${event.detail.peer.name} left the cast.`);
    });
    window.addEventListener('beforeunload', () => {
      if (castState.castId) navigator.sendBeacon?.(`/api/casts/${castState.castId}/end?token=${encodeURIComponent(state.token)}`, '{}');
    });
  }

  function initializeCapability() {
    if (!('RTCPeerConnection' in window)) {
      castElements.castCapability.textContent = 'Casting unavailable';
      castElements.castCapability.classList.add('unsupported');
      castElements.startCast.disabled = true;
      return;
    }
    castElements.castCapability.textContent = navigator.mediaDevices?.getDisplayMedia ? 'Share and view available' : 'Viewing available';
    castElements.castCapability.classList.add('ready');
    clearVideo();
    renderCastPeers();
  }

  bindCasting();
  initializeCapability();
})();
