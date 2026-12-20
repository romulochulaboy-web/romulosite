const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createRelay } = require("../relay");

function setup() {
  const rooms = new Map();
  const inbox = new Map();
  const relay = createRelay({ rooms, send: (ws, data) => inbox.get(ws).push(data) });
  function peer(id, room, role) {
    const ws = { id, room, role, bufferedAmount: 0 };
    if (!rooms.has(room)) rooms.set(room, new Map());
    rooms.get(room).set(id, ws);
    inbox.set(ws, []);
    return ws;
  }
  const handle = (ws, type, extra = {}) => relay.handle(ws, { type, ...extra });
  return { rooms, inbox, relay, peer, handle };
}
const frame = { payload: Buffer.from("test-frame").toString("base64") };
test("only subscribed participants in the same room receive host media", () => {
  const { inbox, peer, handle } = setup();
  const host = peer("h", "a", "host"), viewer = peer("v", "a", "viewer");
  const other = peer("o", "a", "viewer"), foreign = peer("f", "b", "viewer");
  handle(foreign, "relay-subscribe", { to: "h" });
  handle(viewer, "relay-subscribe", { to: "h" });
  assert.deepEqual(inbox.get(host), [{ type: "relay-demand", active: true }]);
  handle(host, "relay-frame", frame);
  handle(host, "relay-audio", frame);
  assert.deepEqual(inbox.get(viewer).map(m => [m.type, m.from]), [["relay-frame","h"],["relay-audio","h"]]);
  assert.equal(inbox.get(other).length, 0);
  assert.equal(inbox.get(foreign).length, 0);
  handle(viewer, "relay-unsubscribe", { to: "h" });
  assert.equal(inbox.get(host).at(-1).active, false);
  handle(host, "relay-frame", frame);
  assert.equal(inbox.get(viewer).length, 2);
});
test("a host can watch another host; slow viewers, spoofing and oversize messages are ignored", () => {
  const { inbox, peer, handle } = setup();
  const host = peer("h", "a", "host"), second = peer("s", "a", "host"), viewer = peer("v", "a", "viewer");
  handle(second, "relay-subscribe", { to: "h" });
  handle(viewer, "relay-subscribe", { to: "h" });
  viewer.bufferedAmount = 999999;
  handle(host, "relay-frame", { ...frame, from: "fake" });
  assert.equal(inbox.get(second).at(-1).from, "h");
  assert.equal(inbox.get(viewer).length, 0);
  handle(viewer, "relay-frame", frame);
  handle(host, "relay-frame", { payload: "A".repeat(50000) });
  handle(host, "relay-audio", { payload: "not valid" });
  assert.equal(inbox.get(second).length, 1);
});
test("reconnect cleanup invalidates old socket subscriptions and rate limits media", () => {
  const { inbox, peer, handle, relay } = setup();
  const host = peer("h", "a", "host"), viewer = peer("v", "a", "viewer");
  handle(viewer, "relay-subscribe", { to: "h" });
  for (let i = 0; i < 20; i++) handle(host, "relay-frame", frame);
  assert.equal(inbox.get(viewer).length, 8);
  relay.cleanup(viewer);
  const replacement = peer("v", "a", "viewer");
  handle(viewer, "relay-subscribe", { to: "h" });
  assert.equal(inbox.get(host).at(-1).active, false);
  handle(replacement, "relay-subscribe", { to: "h" });
  assert.equal(inbox.get(host).at(-1).active, true);
  relay.cleanup(host);
});
test("relay fanout is bounded and normal signaling is not intercepted", () => {
  const { inbox, peer, handle } = setup();
  const host = peer("h", "a", "host");
  const people = Array.from({length:9}, (_,i) => peer("v"+i,"a","viewer"));
  for (const person of people) handle(person, "relay-subscribe", { to: "h" });
  assert.equal(inbox.get(people[8]).at(-1).type, "relay-unavailable");
  assert.equal(handle(host, "offer"), false);
});
