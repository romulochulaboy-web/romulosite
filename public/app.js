(() => {
"use strict";
const $ = id => document.getElementById(id);
const roomInput = $("roomInput"), linkText = $("linkText"), qualitySelect = $("qualitySelect");
const watchBtn = $("watchBtn"), shareBtn = $("shareBtn"), streamGrid = $("streamGrid");
const MAX_SHARES = 3;
function getStableClientId() {
  const key = "shareroom-client-id";
  try {
    let value = sessionStorage.getItem(key);
    if (!value) {
      value = crypto.randomUUID();
      sessionStorage.setItem(key, value);
    }
    return value;
  } catch {
    return crypto.randomUUID();
  }
}
const CLIENT_ID = getStableClientId();
const CLIENT_INSTANCE_ID = crypto.randomUUID();
let ICE_CONFIG = { iceServers: [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" }
] };
const iceConfigReady = fetch("/rtc-config", { cache: "no-store" }).then(response => response.ok ? response.json() : null).then(config => {
  if (config && Array.isArray(config.iceServers) && config.iceServers.length) ICE_CONFIG = { iceServers: config.iceServers };
}).catch(() => {});
let socket = null, room = "", role = "viewer", localStream = null, myId = null, shareCount = 0, primaryTileId = null;
const peers = new Map(), remoteTiles = new Map(), remoteStreams = new Map();
const members = new Map(), fallbackSince = new Map(), peerRetry = new Map();
const networkMode = $("networkMode");
const relay = new HttpsRelay({
  send: signal, localStream: () => localStream,
  localVideo: () => $("localTile")?.querySelector("video"), render: renderRelay
});
const fallbackTimer = setInterval(checkFallbacks, 3000);
let monitoringStats = false;
let reconnectTimer = null, reconnectAttempts = 0, connectGeneration = 0;
const statsTimer = setInterval(monitorConnections, 8000);

function preset() {
  const choices = {
    auto: { width: 1920, height: 1080, fps: 60, bitrate: 5500000, aggregateBitrate: 8500000, label: "1080p · 60 FPS (recomendada)" },
    p1080: { width: 1920, height: 1080, fps: 30, bitrate: 3000000, aggregateBitrate: 5000000, label: "1080p · 30 FPS" },
    fluid: { width: 1920, height: 1080, fps: 60, bitrate: 6500000, aggregateBitrate: 9500000, label: "1080p · 60 FPS (alta taxa)" },
    p720: { width: 1280, height: 720, fps: 30, bitrate: 1500000, aggregateBitrate: 3200000, label: "720p · 30 FPS" },
    p480: { width: 854, height: 480, fps: 24, bitrate: 650000, aggregateBitrate: 1800000, label: "480p · 24 FPS" }
  };
  return choices[qualitySelect.value] || choices.auto;
}
function normalizeRoom(v) { return String(v || "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 48); }
function currentRoom() {
  const value = normalizeRoom(roomInput.value);
  if (value.length < 3) { notice("Use um código de sala com pelo menos 3 caracteres.", true); return ""; }
  roomInput.value = value;
  return value;
}
function roomUrl() { const u = new URL(location.href); u.searchParams.set("sala", normalizeRoom(roomInput.value) || "rrzin"); return u.toString(); }
function updateUrl(value) { const u = new URL(location.href); u.searchParams.set("sala", value); history.replaceState({}, "", u); linkText.textContent = u.toString(); }
function setConnection(value, connected = false) { $("connectionLabel").textContent = value; $("connectionDot").classList.toggle("connected", connected); }
function notice(value, error = false) { $("notice").textContent = value; $("notice").classList.toggle("error", error); }
async function copyText(value) {
  try { await navigator.clipboard.writeText(value); notice("Link copiado. Envie para quem vai entrar na sala."); }
  catch { notice("Não foi possível copiar automaticamente. Copie o link exibido.", true); }
}
function signal(data) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  if ((data.type === "relay-frame" || data.type === "relay-audio") && socket.bufferedAmount > 128 * 1024) return false;
  socket.send(JSON.stringify(data)); return true;
}
function remoteName(id) { return members.get(id)?.name || "Tela compartilhada"; }
function renderRelay(id, rec) {
  if (!rec.image || members.get(id)?.role !== "host") return;
  let tile = remoteTiles.get(id);
  if (!tile || !tile.classList.contains("https-relay") || tile.querySelector("video").srcObject !== rec.stream) {
    tile = addTile(id, remoteName(id), rec.stream);
    tile.classList.add("https-relay");
    let image = tile.querySelector(".relay-picture");
    if (!image) {
      image = document.createElement("img");
      image.className = "relay-picture";
      image.alt = "Tela de " + remoteName(id);
      tile.prepend(image);
    }
    tile.querySelector(".stream-resolution").textContent = "VPN / HTTPS • qualidade reduzida";
  }
  const image = tile.querySelector(".relay-picture");
  if (image.src !== rec.image) image.src = rec.image;
}
function showNative(id) {
  const stream = remoteStreams.get(id);
  if (!stream || !stream.getVideoTracks().some(t => t.readyState === "live")) return;
  const tile = remoteTiles.get(id);
  if (tile) { tile.classList.remove("https-relay"); tile.querySelector(".relay-picture")?.remove(); }
  relay.unsubscribe(id);
  addTile(id, remoteName(id), stream);
}
function checkFallbacks() {
  if (!myId) return;
  const forced = networkMode?.value === "https";
  for (const [id, person] of members) {
    if (id === myId || !shouldConnect(person.role)) continue;
    const now = Date.now();
    let peer = peers.get(id);
    if (!forced && (!peer || ["failed", "disconnected"].includes(peer.pc.connectionState)) && now - (peerRetry.get(id) || 0) >= 30000) {
      peerRetry.set(id, now);
      if (peer) recoverPeer(id, peer);
      else peer = createPeer(id, person.role, myId.localeCompare(id) < 0);
    }
    if (person.role !== "host") continue;
    const rec = relay.get(id);
    if (!fallbackSince.has(id)) fallbackSince.set(id, now);
    const nativeReady = peer && peer.pc.connectionState === "connected" && peer.lastNativeFrame && now - peer.lastNativeFrame < 20000;
    if (!forced && nativeReady && rec) {
      showNative(id);
      fallbackSince.set(id, now);
    } else if (forced || rec || (!nativeReady && now - Math.max(fallbackSince.get(id), peer?.lastNativeFrame || 0) >= 12000)) {
      if (!rec) notice("Conexão direta indisponível ou modo VPN selecionado. Tentando receber a tela por HTTPS.");
      relay.subscribe(id);
      const active = relay.get(id);
      if (active?.lastFrame && now - active.lastFrame > 12000) {
        const tile = remoteTiles.get(id);
        if (tile?.classList.contains("https-relay")) tile.querySelector(".stream-resolution").textContent = "VPN / HTTPS • reconectando…";
      } else if (active?.lastFrame) {
        const tile = remoteTiles.get(id);
        if (tile?.classList.contains("https-relay")) tile.querySelector(".stream-resolution").textContent = "VPN / HTTPS • qualidade reduzida";
      }
    }
  }
}
function setShareCount(value) {
  shareCount = Math.max(0, Math.min(MAX_SHARES, value));
  $("shareCount").textContent = shareCount + " / " + MAX_SHARES + " telas compartilhadas";
  $("shareCount").classList.toggle("limit-reached", shareCount >= MAX_SHARES);
}
function clearRemoteTile(id) {
  const tile = remoteTiles.get(id);
  if (tile) { tile.remove(); remoteTiles.delete(id); }
  remoteStreams.delete(id);
  if (primaryTileId === id) primaryTileId = null;
  selectPrimaryTile(primaryTileId);
}
function selectPrimaryTile(id) {
  const tiles = [...streamGrid.querySelectorAll(".stream-tile")];
  if (!tiles.length) {
    primaryTileId = null;
    streamGrid.classList.remove("has-primary");
    return;
  }
  const selected = tiles.find(tile => tile.dataset.peer === id) || tiles.find(tile => tile.dataset.peer === primaryTileId) || tiles[0];
  primaryTileId = selected.dataset.peer;
  streamGrid.classList.add("has-primary");
  tiles.forEach(tile => {
    const active = tile === selected;
    tile.classList.toggle("is-primary", active);
    const button = tile.querySelector(".stream-primary-button");
    if (button) {
      button.textContent = active ? "Tela principal" : "Definir como principal";
      button.disabled = active;
      button.setAttribute("aria-pressed", String(active));
    }
  });
}
function addTile(id, title, stream, isLocal = false) {
  let tile = isLocal ? $("localTile") : remoteTiles.get(id);
  if (!tile) {
    tile = document.createElement("article");
    tile.className = "stream-tile";
    if (isLocal) tile.id = "localTile";
    tile.dataset.peer = id;
    const video = document.createElement("video");
    video.autoplay = true; video.playsInline = true; video.muted = isLocal; video.volume = 1;
    const meta = document.createElement("div"); meta.className = "stream-meta";
    const name = document.createElement("strong"); name.className = "stream-name"; name.textContent = title;
    const resolution = document.createElement("span"); resolution.className = "stream-resolution"; resolution.textContent = "Conectando…";
    const audioButton = document.createElement("button");
    audioButton.type = "button"; audioButton.className = "stream-audio-button";
    audioButton.textContent = "Áudio ligado"; audioButton.hidden = isLocal;
    const volumeControl = document.createElement("label");
    volumeControl.className = "stream-volume-control";
    volumeControl.title = "Volume do compartilhamento";
    const volumeIcon = document.createElement("span");
    volumeIcon.textContent = "🔊";
    volumeIcon.setAttribute("aria-hidden", "true");
    const volumeSlider = document.createElement("input");
    volumeSlider.type = "range";
    volumeSlider.min = "0";
    volumeSlider.max = "1";
    volumeSlider.step = "0.05";
    volumeSlider.value = "1";
    volumeSlider.setAttribute("aria-label", "Volume do áudio");
    volumeSlider.addEventListener("input", () => {
      video.volume = Number(volumeSlider.value);
      if (video.volume > 0 && video.muted) video.muted = false;
      if (video.volume === 0) video.muted = true;
      video.dataset.audioEnabled = String(!video.muted);
      audioButton.textContent = video.muted ? "Ativar áudio" : "Áudio ligado";
    });
    volumeControl.append(volumeIcon, volumeSlider);
    const primaryButton = document.createElement("button");
    primaryButton.type = "button";
    primaryButton.className = "stream-primary-button";
    primaryButton.textContent = "Definir como principal";
    primaryButton.addEventListener("click", () => selectPrimaryTile(isLocal ? "local" : id));
    audioButton.addEventListener("click", () => {
      // O botão também serve como gesto do usuário quando o autoplay com som é bloqueado.
      if (video.muted || video.paused) {
        video.muted = false;
        if (video.volume === 0) video.volume = 1;
      } else {
        video.muted = true;
      }
      video.dataset.audioEnabled = String(!video.muted);
      audioButton.textContent = video.muted ? "Ativar áudio" : "Silenciar áudio";
      video.play().catch(() => {
        audioButton.textContent = "Toque para ouvir";
        notice("O navegador ainda não liberou o áudio. Toque novamente para tentar reproduzir.");
      });
    });
    meta.append(name, resolution, audioButton, volumeControl, primaryButton); tile.append(video, meta); streamGrid.append(tile);
    if (!isLocal) remoteTiles.set(id, tile);
    video.addEventListener("loadedmetadata", () => {
      if (video.videoWidth && video.videoHeight) resolution.textContent = video.videoWidth + " × " + video.videoHeight;
    });
    video.addEventListener("stalled", () => { video.play().catch(() => {}); });
  }
  const video = tile.querySelector("video");
  if (video.srcObject !== stream) video.srcObject = stream;
  if (isLocal) {
    video.muted = true;
  } else if (video.dataset.audioInitialized !== "true") {
    // Toda nova tela recebida começa com áudio habilitado e volume máximo.
    video.muted = false;
    video.volume = 1;
    video.dataset.audioEnabled = "true";
    video.dataset.audioInitialized = "true";
  }
  const audioButton = tile.querySelector(".stream-audio-button");
  const volumeSlider = tile.querySelector(".stream-volume-control input");
  if (volumeSlider && !isLocal) volumeSlider.value = String(video.volume);
  if (audioButton && !isLocal) {
    const hasAudio = stream.getAudioTracks().some(track => track.readyState === "live");
    audioButton.disabled = !hasAudio;
    audioButton.textContent = hasAudio ? (video.muted ? "Ativar áudio" : "Áudio ligado") : "Sem áudio compartilhado";
    const volumeControl = tile.querySelector(".stream-volume-control");
    if (volumeControl) volumeControl.hidden = !hasAudio;
  }
  video.play().catch(async () => {
    if (isLocal) return;
    // Opera/Chromium pode bloquear autoplay com som. Nesse caso, iniciar
    // o vídeo silenciado evita que a tela inteira fique preta; o usuário
    // pode liberar o áudio pelo botão sem interromper a transmissão.
    video.muted = true;
    video.dataset.audioEnabled = "false";
    if (audioButton && !audioButton.disabled) audioButton.textContent = "Ativar áudio";
    try {
      await video.play();
      notice("A tela está sendo reproduzida. Toque em “Ativar áudio” para liberar o som neste navegador.");
    } catch (error) {
      console.debug("Autoplay de vídeo bloqueado pelo navegador:", error);
      if (audioButton && !audioButton.disabled) audioButton.textContent = "Toque para reproduzir";
    }
  });
  tile.querySelector(".stream-name").textContent = title;
  selectPrimaryTile(primaryTileId || (isLocal ? "local" : id));
  return tile;
}
function addLocalTile() { if (localStream) addTile("local", "Sua tela (você)", localStream, true); }
function removeLocalTile() {
  const tile = $("localTile");
  if (tile) tile.remove();
  if (primaryTileId === "local") primaryTileId = null;
  selectPrimaryTile(primaryTileId);
}
function updateRoomStatus() {
  const remoteSharers = [...peers.values()].filter(p => p.role === "host" && p.pc.connectionState !== "closed").length;
  setShareCount(remoteSharers + (localStream ? 1 : 0));
}
async function connect(nextRole, nextRoom, automatic = false) {
  const generation = ++connectGeneration;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  const old = socket; socket = null;
  if (old) { old.onclose = null; old.close(); }
  // Em uma reconexão automática (por exemplo, durante um deploy), não
  // encerramos os RTCPeerConnections nem removemos os vídeos já recebidos.
  // O tráfego de mídia é ponto a ponto e pode continuar mesmo com o WS fora.
  relay.stopSending();
  if (!automatic) {
    relay.reset(); members.clear(); fallbackSince.clear(); peerRetry.clear();
    for (const [id, peer] of peers) {
      if (peer.recoveryTimer) clearTimeout(peer.recoveryTimer);
      peer.pc.close();
      peers.delete(id);
    }
    for (const id of [...remoteTiles.keys()]) clearRemoteTile(id);
  }
  myId = null; role = nextRole; room = nextRoom; updateUrl(room);
  setConnection(automatic ? "Reconectando à sala…" : "Conectando…");
  await Promise.race([iceConfigReady, new Promise(resolve => setTimeout(resolve, 4000))]);
  if (generation !== connectGeneration) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(protocol + "//" + location.host + "/ws"); socket = ws;
  let messageQueue = Promise.resolve();
  const connectionTimer = setTimeout(() => {
    if (socket === ws && ws.readyState === WebSocket.CONNECTING) ws.close();
  }, 12000);
  ws.addEventListener("open", () => {
    clearTimeout(connectionTimer);
    if (socket !== ws || generation !== connectGeneration) return;
    ws.send(JSON.stringify({ type: "join", room, role, clientId: CLIENT_ID, instanceId: CLIENT_INSTANCE_ID }));
  });
  ws.addEventListener("message", event => {
    if (socket !== ws) return;
    messageQueue = messageQueue.then(async () => {
      if (socket !== ws) return;
      let data; try { data = JSON.parse(event.data); } catch { return; }
      await handleSignal(data);
    }).catch(error => {
      console.error(error);
      notice("Falha ao negociar a transmissão. O sistema tentará recuperar a conexão.", true);
    });
  });
  ws.addEventListener("close", () => {
    clearTimeout(connectionTimer);
    if (socket !== ws || generation !== connectGeneration) return;
    setConnection("Conexão perdida. Reconectando…");
    const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(reconnectAttempts++, 4)));
    reconnectTimer = setTimeout(() => {
      if (socket === ws && room) connect(role, room, true);
    }, delay);
  });
  ws.addEventListener("error", () => { if (socket === ws) notice("Não foi possível conectar ao servidor. Tente novamente.", true); });
}
function shouldConnect(peerRole) { return role === "host" || peerRole === "host"; }
function preferCompatibleVideoCodecs(pc) {
  try {
    const caps = RTCRtpSender.getCapabilities && RTCRtpSender.getCapabilities("video");
    if (!caps || !Array.isArray(caps.codecs)) return;
    const priority = { "video/vp8": 0, "video/h264": 1, "video/vp9": 2, "video/av1": 3, "video/rtx": 4 };
    const codecs = caps.codecs.map((codec, index) => ({ codec, index }))
      .sort((a, b) => (priority[String(a.codec.mimeType || "").toLowerCase()] ?? 5) - (priority[String(b.codec.mimeType || "").toLowerCase()] ?? 5) || a.index - b.index)
      .map(item => item.codec);
    for (const transceiver of pc.getTransceivers()) {
      const isVideo = (transceiver.sender && transceiver.sender.track && transceiver.sender.track.kind === "video") || (transceiver.receiver && transceiver.receiver.track && transceiver.receiver.track.kind === "video");
      if (isVideo && typeof transceiver.setCodecPreferences === "function") transceiver.setCodecPreferences(codecs);
    }
  } catch (error) { console.debug("Preferência de codec não aplicada; mantendo negociação padrão:", error); }
}
function createPeer(id, peerRole, initiator) {
  if (peers.has(id)) return peers.get(id);
  if (!shouldConnect(peerRole)) return null;
  let pc;
  try { pc = new RTCPeerConnection(ICE_CONFIG); }
  catch {
    if (peerRole === "host") relay.subscribe(id);
    return null;
  }
  const entry = { pc, role: peerRole, candidates: [], initiator, currentBitrate: preset().bitrate, lastLoss: 0, lastRtt: 0, recoveryTimer: null, recovering: false, recoveryAttempts: 0 };
  peers.set(id, entry);
  pc.onicecandidate = event => { if (event.candidate) signal({ type: "ice", to: id, candidate: event.candidate }); };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "connected") {
      entry.recovering = false;
      if (entry.recoveryTimer) { clearTimeout(entry.recoveryTimer); entry.recoveryTimer = null; }
      setConnection("Conectado à sala", true); updateRoomStatus();
    } else if (pc.connectionState === "disconnected") {
      if (!entry.recoveryTimer) entry.recoveryTimer = setTimeout(() => recoverPeer(id, entry), 4000);
    } else if (pc.connectionState === "failed") {
      recoverPeer(id, entry);
    } else if (pc.connectionState === "closed") {
      updateRoomStatus();
    }
  };
  pc.oniceconnectionstatechange = () => {
    if (pc.iceConnectionState === "failed") recoverPeer(id, entry);
    else if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
      entry.recoveryAttempts = 0;
      if (entry.recoveryTimer) { clearTimeout(entry.recoveryTimer); entry.recoveryTimer = null; }
    }
  };
  pc.onicecandidateerror = event => console.debug("ICE candidate error", event.errorCode, event.errorText);
  pc.ontrack = event => {
    if (entry.role !== "host") return;
    let stream = event.streams && event.streams[0];
    if (stream) {
      remoteStreams.set(id, stream);
    } else {
      stream = remoteStreams.get(id) || new MediaStream();
      if (!stream.getTracks().some(track => track.id === event.track.id)) stream.addTrack(event.track);
      remoteStreams.set(id, stream);
    }
    if (!relay.get(id)?.image) addTile(id, remoteName(id), stream);
    if (event.track.kind === "video") {
      event.track.addEventListener("ended", () => { if (peers.get(id) === entry && !relay.get(id)?.image) clearRemoteTile(id); }, { once: true });
    } else {
      event.track.addEventListener("ended", () => {
        const current = remoteStreams.get(id);
        if (current && peers.get(id) === entry && !relay.get(id)?.image) addTile(id, remoteName(id), current);
      }, { once: true });
    }
  };
  if (localStream) {
    for (const track of localStream.getTracks()) {
      const sender = pc.addTrack(track, localStream);
      if (track.kind === "video") {
        try { const params = sender.getParameters(); params.degradationPreference = "maintain-framerate"; sender.setParameters(params).catch(() => {}); } catch {}
      }
    }
    if (!localStream.getAudioTracks().length) pc.addTransceiver("audio", { direction: "recvonly" });
  } else {
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });
  }
  // As transceivers só existem depois de addTrack/addTransceiver.
  // Aplicar preferências antes disso não altera a negociação de codecs.
  preferCompatibleVideoCodecs(pc);
  if (initiator) makeOffer(id, entry, false);
  return entry;
}
function perPeerBitrate() {
  const outgoing = [...peers.values()].filter(item => item.pc.connectionState !== "closed" && item.pc.getSenders().some(sender => sender.track && sender.track.kind === "video")).length;
  const quality = preset();
  return Math.max(250000, Math.min(quality.bitrate, quality.aggregateBitrate / Math.max(1, outgoing)));
}
async function applyBitrate(entry, target = null) {
  try {
    const sender = entry.pc.getSenders().find(item => item.track && item.track.kind === "video");
    if (!sender) return;
    const params = sender.getParameters();
    params.encodings = params.encodings && params.encodings.length ? params.encodings : [{}];
    const ceiling = perPeerBitrate();
    const wanted = Math.max(250000, Math.min(ceiling, target || entry.currentBitrate || ceiling));
    params.encodings[0].maxBitrate = Math.round(wanted);
    params.encodings[0].maxFramerate = preset().fps;
    params.degradationPreference = "maintain-framerate";
    await sender.setParameters(params);
    entry.currentBitrate = wanted;
  } catch (error) { console.debug("Ajuste adaptativo de bitrate não suportado", error); }
}
async function makeOffer(id, entry, iceRestart = false) {
  try {
    const offer = await entry.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
    await entry.pc.setLocalDescription(offer);
    signal({ type: "offer", to: id, description: entry.pc.localDescription });
  } catch (error) { if (iceRestart) entry.recovering = false; console.warn("Não foi possível criar oferta WebRTC", error); }
}
async function flushCandidates(entry) {
  for (const candidate of entry.candidates.splice(0)) {
    try { await entry.pc.addIceCandidate(candidate); } catch (error) { console.debug("ICE candidate ignorado", error); }
  }
}
async function recoverPeer(id, entry) {
  if (!myId || !socket || socket.readyState !== WebSocket.OPEN || !peers.has(id) || peers.get(id) !== entry || entry.recovering || entry.pc.connectionState === "closed") return;
  if (entry.recoveryTimer) { clearTimeout(entry.recoveryTimer); entry.recoveryTimer = null; }
  entry.recovering = true;
  entry.recoveryAttempts = (entry.recoveryAttempts || 0) + 1;

  if (!entry.initiator) {
    // The deterministic offerer owns renegotiation. Ask it to restart ICE.
    signal({ type: "ice-restart-request", to: id });
    entry.recoveryTimer = setTimeout(() => {
      if (peers.get(id) !== entry || entry.pc.connectionState === "connected") return;
      entry.recovering = false;
      if (entry.recoveryAttempts >= 3) {
        dropPeer(id);
        if (!relay.get(id)?.image) clearRemoteTile(id);
        updateRoomStatus();
        notice("A conexão desta tela não respondeu à recuperação. O sistema continuará tentando quando a outra ponta voltar.", true);
      }
    }, 7000);
    return;
  }

  try {
    if (entry.recoveryAttempts <= 2) {
      if (entry.pc.signalingState !== "stable") {
        try { await entry.pc.setLocalDescription({ type: "rollback" }); } catch {}
      }
      entry.pc.restartIce();
      await makeOffer(id, entry, true);
      setConnection("Recuperando transmissão…");
      entry.recoveryTimer = setTimeout(() => {
        if (peers.get(id) === entry && entry.pc.connectionState !== "connected") {
          entry.recovering = false;
          recoverPeer(id, entry);
        }
      }, 8000);
      return;
    }

    // ICE restart did not recover: recreate the peer connection from scratch.
    signal({ type: "peer-reset", to: id });
    dropPeer(id);
    if (!relay.get(id)?.image) clearRemoteTile(id);
    const replacement = createPeer(id, entry.role, true);
    if (replacement) {
      replacement.recoveryAttempts = 0;
      setConnection("Reconectando transmissão…");
    }
  } catch (error) {
    console.warn("Recuperação de conexão falhou", error);
    entry.recovering = false;
  }
}
async function handleSignal(data) {
  switch (data.type) {
    case "joined":
      reconnectAttempts = 0; myId = data.id; setConnection("Sala conectada", true); setShareCount(data.activeShares || 0);
      $("viewerTitle").textContent = role === "host" ? "Compartilhando sua tela" : "Pronto para assistir";
      $("viewerSubtitle").textContent = "Sala #" + room;
      notice("Sala conectada. Até 3 pessoas podem compartilhar simultaneamente.");
      break;
    case "peer-joined":
      members.set(data.id, { id: data.id, role: data.role, name: data.name });
      if (!fallbackSince.has(data.id)) fallbackSince.set(data.id, Date.now());
      if (myId && shouldConnect(data.role)) {
        const existing = peers.get(data.id);
        // Se a outra ponta recarregou a página ou a conexão antiga caiu,
        // refazemos somente aquele par. Conexões ainda ativas são preservadas.
        if (existing && (data.reconnected || existing.role !== data.role || existing.pc.connectionState !== "connected")) {
          dropPeer(data.id);
          if (!relay.get(data.id)?.image) clearRemoteTile(data.id);
        }
        if (!peers.has(data.id)) createPeer(data.id, data.role, myId.localeCompare(data.id) < 0);
      }
      updateRoomStatus();
      if (data.role === "host") notice("Uma nova tela está entrando na sala.");
      else notice("Um participante entrou na sala.");
      break;
    case "participant-list": {
      const current = new Set();
      for (const person of data.participants || []) {
        current.add(person.id); members.set(person.id, person);
        if (!fallbackSince.has(person.id)) fallbackSince.set(person.id, Date.now());
        if (person.role !== "host" && relay.get(person.id)) { relay.unsubscribe(person.id); clearRemoteTile(person.id); }
      }
      for (const id of [...members.keys()]) if (!current.has(id)) {
        members.delete(id); fallbackSince.delete(id); peerRetry.delete(id); relay.unsubscribe(id, false);
        dropPeer(id); clearRemoteTile(id);
      }
      checkFallbacks();
      break;
    }
    case "relay-demand":
      relay.demand(data.active === true);
      break;
    case "relay-frame":
    case "relay-audio":
      relay.receive(data);
      break;
    case "relay-unavailable":
      notice("O modo VPN/HTTPS desta tela atingiu o limite de espectadores por retransmissão. A conexão direta continuará tentando.", true);
      break;
    case "room-state":
      if (Number.isFinite(data.activeShares)) setShareCount(data.activeShares);
      break;
    case "server-restarting":
      notice(data.message || "O ShareRoom está atualizando. Reconectaremos automaticamente sem encerrar sua captura.");
      break;
    case "offer": {
      const entry = createPeer(data.from, members.get(data.from)?.role || data.fromRole || "host", false);
      if (!entry) break;
      if (entry.recoveryTimer) { clearTimeout(entry.recoveryTimer); entry.recoveryTimer = null; }
      if (entry.pc.signalingState !== "stable") {
        try { await entry.pc.setLocalDescription({ type: "rollback" }); } catch {}
      }
      await entry.pc.setRemoteDescription(data.description);
      await flushCandidates(entry);
      await entry.pc.setLocalDescription(await entry.pc.createAnswer());
      signal({ type: "answer", to: data.from, description: entry.pc.localDescription });
      await applyBitrate(entry);
      break;
    }
    case "answer": {
      const entry = peers.get(data.from);
      if (entry && entry.pc.signalingState === "have-local-offer") {
        await entry.pc.setRemoteDescription(data.description);
        await flushCandidates(entry);
        await applyBitrate(entry);
        entry.recovering = false;
      }
      break;
    }
    case "ice-restart-request": {
      const entry = peers.get(data.from);
      if (entry && entry.initiator && !entry.recovering) {
        entry.recovering = false;
        recoverPeer(data.from, entry);
      }
      break;
    }
    case "peer-reset": {
      const previous = peers.get(data.from);
      if (previous) dropPeer(data.from);
      if (!relay.get(data.from)?.image) clearRemoteTile(data.from);
      const remoteRole = members.get(data.from)?.role || data.fromRole || (role === "host" ? "viewer" : "host");
      createPeer(data.from, remoteRole, false);
      break;
    }
    case "ice": {
      const entry = peers.get(data.from);
      if (entry && data.candidate) {
        if (entry.pc.remoteDescription) {
          try { await entry.pc.addIceCandidate(data.candidate); } catch (error) { console.debug("ICE candidate ignorado", error); }
        } else entry.candidates.push(data.candidate);
      }
      break;
    }
    case "peer-left":
      members.delete(data.id); fallbackSince.delete(data.id); peerRetry.delete(data.id); relay.unsubscribe(data.id, false);
      dropPeer(data.id); clearRemoteTile(data.id); updateRoomStatus(); setConnection("Sala conectada", true);
      notice(data.role === "host" ? "Uma transmissão foi encerrada." : "Um participante saiu da sala.");
      break;
    case "host-stopped":
      relay.unsubscribe(data.from); fallbackSince.delete(data.from);
      clearRemoteTile(data.from);
      updateRoomStatus();
      notice("Um participante encerrou o compartilhamento.");
      break;
    case "error":
      notice(data.message || "Ocorreu um erro.", true); setConnection("Atenção");
      if (data.code === "SHARE_LIMIT") {
        if (localStream) stopSharing(false, false);
        if (socket) { const failed = socket; socket = null; failed.close(); }
        role = "viewer"; setShareCount(MAX_SHARES);
        if (room) connect("viewer", room);
      }
      break;
  }
}
function dropPeer(id) {
  const entry = peers.get(id);
  if (entry) {
    remoteStreams.delete(id);
    if (entry.recoveryTimer) clearTimeout(entry.recoveryTimer);
    entry.pc.ontrack = null;
    entry.pc.close();
    peers.delete(id);
  }
}
async function monitorConnections() {
  if (document.hidden || monitoringStats || peers.size === 0) return;
  monitoringStats = true;
  try {
  for (const [id, entry] of peers) {
    if (entry.pc.connectionState !== "connected") continue;
    try {
      const stats = await entry.pc.getStats();
      let loss = 0, rtt = 0, receivedFrames = 0, receivedBytes = 0;
      stats.forEach(report => {
        if (report.type === "inbound-rtp" && (report.kind === "video" || report.mediaType === "video")) {
          receivedFrames += report.framesDecoded || 0; receivedBytes += report.bytesReceived || 0;
        }
        if (report.type === "remote-inbound-rtp" && (report.kind === "video" || report.mediaType === "video")) {
          loss = Math.max(loss, report.fractionLost || 0);
          if (typeof report.roundTripTime === "number") rtt = Math.max(rtt, report.roundTripTime);
        }
      });
      const video = remoteTiles.get(id)?.querySelector("video");
      if (receivedFrames > (entry.lastFrames || 0) || (receivedBytes > (entry.lastBytes || 0) && video?.videoWidth && !relay.get(id)?.image)) entry.lastNativeFrame = Date.now();
      entry.lastFrames = receivedFrames; entry.lastBytes = receivedBytes;
      entry.lastLoss = loss; entry.lastRtt = rtt;
      if (localStream && entry.pc.getSenders().some(sender => sender.track && sender.track.kind === "video")) {
        const ceiling = perPeerBitrate();
        let target = entry.currentBitrate || ceiling;
        if (loss > 0.08 || rtt > 0.55) target = Math.max(350000, target * 0.68);
        else if (loss > 0.035 || rtt > 0.32) target = Math.max(450000, target * 0.84);
        else target = Math.min(ceiling, target * 1.08);
        if (Math.abs(target - (entry.currentBitrate || ceiling)) > 100000) await applyBitrate(entry, target);
      }
    } catch (error) { console.debug("Monitoramento WebRTC indisponível", error); }
  }
  } finally {
    monitoringStats = false;
  }
}
async function startSharing() {
  if (localStream) { notice("Sua tela já está sendo compartilhada."); return; }
  relay.unlock();
  const targetRoom = currentRoom(); if (!targetRoom) return;

  // Screen capture is only available where the browser exposes getDisplayMedia
  // in a secure context. Do not rely on browser names/user-agent detection.
  const capture = navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia;
  if (!capture) {
    notice("Este navegador ou dispositivo não oferece compartilhamento de tela. Atualize o navegador e tente em um computador usando Chrome, Edge, Firefox, Opera ou Safari compatível.", true);
    return;
  }

  try {
    const quality = preset();
    let stream;
    // Prefer audio from the selected browser/window source and explicitly
    // exclude system audio where the browser supports these display-capture
    // hints. This avoids mixing Discord/system sounds into the share.
    // Firefox/Safari/older Chromium may reject the advanced hints, so retry
    // with the standard request (still asking for source audio).
    let audioCaptureMode = "source-only";
    try {
      stream = await capture.call(navigator.mediaDevices, {
        video: true,
        audio: true,
        systemAudio: "exclude",
        windowAudio: "window",
        selfBrowserSurface: "exclude",
        surfaceSwitching: "include",
        monitorTypeSurfaces: "include"
      });
    } catch (advancedError) {
      if (advancedError && (advancedError.name === "TypeError" || advancedError.name === "OverconstrainedError" || advancedError.name === "NotSupportedError")) {
        audioCaptureMode = "standard";
        try {
          stream = await capture.call(navigator.mediaDevices, { video: true, audio: true });
        } catch (firstError) {
          if (firstError && (firstError.name === "TypeError" || firstError.name === "OverconstrainedError" || firstError.name === "NotSupportedError")) {
            notice("Este navegador não aceitou a captura de áudio. Tentando compartilhar somente a imagem…");
            stream = await capture.call(navigator.mediaDevices, { video: true });
            audioCaptureMode = "video-only";
          } else {
            throw firstError;
          }
        }
      } else {
        throw advancedError;
      }
    }

    const capturedTrack = stream.getVideoTracks()[0];
    if (!capturedTrack) {
      stream.getTracks().forEach(track => track.stop());
      throw new Error("NO_VIDEO_TRACK");
    }
    try {
      await capturedTrack.applyConstraints({
        width: { ideal: quality.width },
        height: { ideal: quality.height },
        frameRate: { ideal: quality.fps }
      });
    } catch (constraintError) {
      console.debug("Mantendo a qualidade padrão da captura:", constraintError);
    }

    localStream = stream;
    capturedTrack.contentHint = qualitySelect.value === "fluid" ? "motion" : "detail";
    capturedTrack.addEventListener("ended", () => stopSharing(true, true), { once: true });
    addLocalTile();
    $("viewerTitle").textContent = "Compartilhando sua tela";
    $("viewerSubtitle").textContent = "A tela será enviada aos participantes";
    $("qualityBadge").textContent = quality.label;
    connect("host", targetRoom);
    shareBtn.disabled = true; shareBtn.textContent = "Compartilhando…";

    const hasAudio = stream.getAudioTracks().some(track => track.readyState === "live");
    if (hasAudio && audioCaptureMode === "source-only") {
      notice("Áudio da fonte ativado. Para evitar o Discord, prefira compartilhar uma aba do navegador com áudio; sons do sistema são excluídos quando suportado.");
    } else if (hasAudio) {
      notice("Áudio solicitado. Este navegador não oferece o filtro de áudio da fonte; para evitar Discord/som do sistema, escolha uma aba do navegador e marque compartilhar áudio.");
    } else {
      notice("Compartilhamento iniciado com imagem. Este navegador, sistema ou fonte selecionada não disponibilizou áudio; a transmissão de vídeo continuará normalmente.");
    }
  } catch (error) {
    console.warn("Falha ao iniciar compartilhamento de tela:", error);
    if (error && error.message === "NO_VIDEO_TRACK") {
      notice("O navegador não forneceu uma faixa de vídeo. Tente selecionar uma tela ou janela diferente.", true);
    } else if (error && error.name === "NotAllowedError") {
      notice("A captura foi bloqueada ou cancelada. Clique novamente, selecione uma tela, janela ou aba e confirme o compartilhamento.", true);
    } else if (error && error.name === "InvalidStateError") {
      notice("Para compartilhar, mantenha esta aba aberta e clique diretamente no botão de compartilhamento.", true);
    } else if (error && error.name === "NotReadableError") {
      notice("O sistema não conseguiu capturar essa tela. Feche outras capturas ativas e tente novamente.", true);
    } else if (error && error.name === "NotFoundError") {
      notice("Nenhuma tela disponível para captura foi encontrada. Verifique as permissões do sistema.", true);
    } else if (error && error.name === "SecurityError") {
      notice("O navegador bloqueou a captura por segurança. Acesse o ShareRoom por HTTPS e verifique as permissões do navegador.", true);
    } else {
      notice("Não foi possível iniciar o compartilhamento (" + ((error && error.name) || "erro desconhecido") + "). Atualize o navegador e tente novamente.", true);
    }
  }
}
function stopSharing(notifyPeers = true, reconnectViewer = true) {
  relay.stopSending();
  if (notifyPeers) signal({ type: "host-stopped" });
  if (localStream) { localStream.getTracks().forEach(track => track.stop()); localStream = null; }
  removeLocalTile(); shareBtn.disabled = false; shareBtn.innerHTML = "<span>▣</span> Compartilhar minha tela";
  if (reconnectViewer && room) {
    const current = room; connect("viewer", current);
    notice("Compartilhamento encerrado. Você continua na sala para assistir às outras telas.");
  } else {
    if (socket) { const old = socket; socket = null; old.close(); }
    role = "viewer";
  }
  $("viewerTitle").textContent = "Pronto para assistir";
  $("viewerSubtitle").textContent = "Sala #" + room;
  $("qualityBadge").textContent = "AO VIVO";
  updateRoomStatus();
}
watchBtn.addEventListener("click", () => {
  const targetRoom = currentRoom(); if (!targetRoom) return;
  if (localStream) { notice("Você já está compartilhando; também pode receber outras telas."); return; }
  if (socket && socket.readyState === WebSocket.OPEN && role === "viewer" && room === targetRoom) {
    notice("Você já está conectado à sala e recebendo as atualizações em tempo real.");
    return;
  }
  connect("viewer", targetRoom);
  $("viewerTitle").textContent = "Conectando à sala";
  $("viewerSubtitle").textContent = "Sala #" + targetRoom;
  notice("Conectando às transmissões da sala…");
});
shareBtn.addEventListener("click", startSharing);
$("stopShareBtn").addEventListener("click", () => { if (localStream) stopSharing(true, true); });
$("copyRoom").addEventListener("click", () => copyText(roomUrl()));
$("copyLink").addEventListener("click", () => copyText(roomUrl()));
$("fullscreenBtn").addEventListener("click", async () => {
  const tile = streamGrid.querySelector(".stream-tile.is-primary") || streamGrid.querySelector(".stream-tile");
  const video = tile && tile.querySelector("video");
  if (!video) {
    notice("Entre na sala e aguarde uma tela compartilhada para expandi-la.", true);
    return;
  }
  // iOS Safari não oferece requestFullscreen() para todos os elementos.
  // O modo de tela cheia nativo do vídeo é a alternativa compatível no iPhone.
  try {
    if (typeof video.webkitEnterFullscreen === "function") {
      video.webkitEnterFullscreen();
      return;
    }
    if (typeof video.requestFullscreen === "function") {
      await video.requestFullscreen();
      return;
    }
    if (typeof tile.requestFullscreen === "function") {
      await tile.requestFullscreen();
      return;
    }
    notice("A tela cheia não é suportada por este navegador. Toque duas vezes no vídeo ou use o botão de tela cheia do próprio player, se disponível.", true);
  } catch (error) {
    console.warn("Não foi possível expandir o vídeo:", error);
    notice("Não foi possível abrir a tela cheia neste navegador. Tente tocar no vídeo para abrir os controles do player.", true);
  }
});
roomInput.addEventListener("input", () => {
  const clean = normalizeRoom(roomInput.value);
  if (roomInput.value !== clean) roomInput.value = clean;
  const u = new URL(location.href); u.searchParams.set("sala", clean || "rrzin"); linkText.textContent = u.toString();
});
qualitySelect.addEventListener("change", async () => {
  if (!localStream) return;
  const quality = preset(), track = localStream.getVideoTracks()[0];
  try { await track.applyConstraints({ width: { ideal: quality.width, max: quality.width }, height: { ideal: quality.height, max: quality.height }, frameRate: { ideal: quality.fps, max: quality.fps } }); }
  catch (error) { console.debug("Captura não aceitou as restrições", error); }
  for (const entry of peers.values()) await applyBitrate(entry, quality.bitrate);
  $("qualityBadge").textContent = quality.label; notice("Preferência de qualidade atualizada.");
});
networkMode?.addEventListener("change", () => {
  checkFallbacks();
  if (networkMode.value === "auto") for (const [id, entry] of peers) {
    if (entry.pc.connectionState !== "connected") recoverPeer(id, entry);
  }
});
window.addEventListener("online", () => {
  if (!room) return;
  if (!socket || socket.readyState !== WebSocket.OPEN) connect(role, room, true);
  else {
    for (const [id, entry] of peers) if (entry.pc.connectionState !== "connected") recoverPeer(id, entry);
    checkFallbacks();
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && room && (!socket || socket.readyState === WebSocket.CLOSED)) {
    connect(role, room, true);
  }
});
window.addEventListener("beforeunload", () => {
  clearInterval(statsTimer); clearInterval(fallbackTimer); relay.reset();
  if (reconnectTimer) clearTimeout(reconnectTimer);
  for (const entry of peers.values()) { if (entry.recoveryTimer) clearTimeout(entry.recoveryTimer); entry.pc.close(); }
  if (socket) socket.close();
});
roomInput.value = normalizeRoom(new URLSearchParams(location.search).get("sala") || "rrzin");
updateUrl(roomInput.value); setShareCount(0);
// Entrar como espectador assim que o link da sala for aberto. Assim a lista
// de participantes e os compartilhamentos aparecem sem exigir um clique extra.
connect("viewer", roomInput.value);
})();
