"use strict";

// A low-bandwidth, on-demand fallback for networks that block WebRTC.
// The server forwards ephemeral JPEG/PCM packets only within the same room.
const MAX_RELAY_VIEWERS = 8;
const MAX_FRAME = 48 * 1024;
const MAX_AUDIO = 8 * 1024;
const MAX_BUFFER = 128 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function createRelay({ rooms, send }) {
  const subscriptions = new Map(); // host socket -> set of viewer sockets
  function demand(host) {
    send(host, { type: "relay-demand", active: Boolean(subscriptions.get(host)?.size) });
  }
  function removeViewer(host, viewer) {
    const viewers = subscriptions.get(host);
    if (!viewers || !viewers.delete(viewer)) return;
    if (!viewers.size) subscriptions.delete(host);
    demand(host);
  }
  function cleanup(ws) {
    subscriptions.delete(ws);
    for (const host of [...subscriptions.keys()]) removeViewer(host, ws);
  }
  function allowedPacket(ws, type, size, now) {
    let budget = ws.relayBudget;
    if (!budget || now - budget.start >= 1000) {
      budget = ws.relayBudget = { start: now, frames: 0, audio: 0, bytes: 0 };
    }
    if (budget.bytes + size > 384 * 1024) return false;
    if (type === "relay-frame" && ++budget.frames > 8) return false;
    if (type === "relay-audio" && ++budget.audio > 32) return false;
    budget.bytes += size;
    return true;
  }
  function handle(ws, data) {
    if (!["relay-subscribe", "relay-unsubscribe", "relay-frame", "relay-audio"].includes(data.type)) return false;
    const members = rooms.get(ws.room);
    if (!members || members.get(ws.id) !== ws) return true;
    if (data.type === "relay-subscribe" || data.type === "relay-unsubscribe") {
      const host = members.get(data.to);
      if (!host || host === ws || host.role !== "host") return true;
      if (data.type === "relay-unsubscribe") { removeViewer(host, ws); return true; }
      let viewers = subscriptions.get(host);
      if (!viewers) subscriptions.set(host, viewers = new Set());
      if (!viewers.has(ws) && viewers.size >= MAX_RELAY_VIEWERS) {
        send(ws, { type: "relay-unavailable", from: host.id, reason: "limit" });
        return true;
      }
      const added = !viewers.has(ws);
      viewers.add(ws);
      if (added) demand(host);
      return true;
    }
    if (ws.role !== "host") return true;
    const viewers = subscriptions.get(ws);
    if (!viewers?.size || typeof data.payload !== "string") return true;
    const limit = data.type === "relay-frame" ? MAX_FRAME : MAX_AUDIO;
    const payload = data.payload;
    if (!payload.length || payload.length > limit || payload.length % 4 !== 0 || !BASE64.test(payload)) return true;
    if (!allowedPacket(ws, data.type, payload.length, Date.now())) return true;
    const message = { type: data.type, from: ws.id, payload };
    for (const viewer of [...viewers]) {
      if (members.get(viewer.id) !== viewer) { removeViewer(ws, viewer); continue; }
      // Drop media frames for slow clients instead of growing memory/latency.
      if (viewer.bufferedAmount < MAX_BUFFER) send(viewer, message);
    }
    return true;
  }
  return { handle, cleanup };
}
module.exports = { createRelay };
