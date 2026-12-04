import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function compileRoomModule(name) {
  const source = readFileSync(new URL(`../lib/room/${name}.ts`, import.meta.url), "utf8");
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

const protocol = {};
runInNewContext(compileRoomModule("protocol"), { exports: protocol });
const clientModule = compileRoomModule("client");

async function hostRoom(t, { dropAction, commitBeforeDrop = false } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const self = { id: "host", name: "Host", role: "host", status: "approved", connectionVersion: 1, sources: [] };
  const snapshot = () => ({
    code: "TESTROOM", hostId: self.id, participants: [self], expiresAt: 10_000_000, serverTime: Date.now(),
  });
  const requests = [];
  const errors = [];
  const closed = [];
  const snapshots = [];
  const recovery = [];
  const pollErrors = [];
  const requestHeaders = [];
  const session = () => ({
    code: "TESTROOM", participantId: self.id, hostId: self.id, role: self.role, token: "test",
    connectionVersion: self.connectionVersion, snapshot: snapshot(),
  });
  async function fetch(_url, init) {
    requestHeaders.push(init.headers);
    if (!init.body) return pollErrors.shift() ?? Response.json({ snapshot: snapshot(), iceServers: [], events: [] });
    const body = JSON.parse(init.body);
    if (body.action === "create") return Response.json(session());
    requests.push(body);
    if (body.action === "resume") {
      self.connectionVersion++;
      self.sources = [];
      return Response.json(session());
    }
    if (body.action === dropAction && requests.filter((entry) => entry.action === dropAction).length === 1) {
      if (commitBeforeDrop && body.action === "sources") self.sources = body.sources;
      throw new TypeError("Failed to fetch");
    }
    if (body.action === "sources") self.sources = body.sources;
    return Response.json({ ok: true });
  }
  const exports = {};
  runInNewContext(clientModule, {
    exports, require: () => protocol, fetch, Date, setTimeout, clearTimeout, AbortController, AbortSignal,
    Headers, URLSearchParams, Error, TypeError, DOMException, crypto, RTCPeerConnection: class {},
    process: { env: { NEXT_PUBLIC_COWORK_DEPLOYMENT_ID: "dpl_test" } },
  });
  const connection = await exports.RoomConnection.create("Host", {
    onError: (error) => errors.push(error.message),
    onRoom: (snapshot) => snapshots.push(snapshot),
    onClose: (error) => closed.push(error.message),
    onReconnecting: (reconnecting) => recovery.push(reconnecting),
  });
  t.after(() => connection.close());

  async function advance(milliseconds) {
    for (let elapsed = 0; elapsed < milliseconds; elapsed += 100) {
      t.mock.timers.tick(100);
      await setImmediate();
    }
  }
  await advance(100);
  return { connection, advance, requests, errors, self, closed, snapshots, recovery, pollErrors, requestHeaders };
}

function camera() {
  return Object.assign(new EventTarget(), { kind: "video", readyState: "live" });
}

test("republishes an enabled camera after its presence request fails", async (t) => {
  const { connection, advance, requests, errors, self } = await hostRoom(t, { dropAction: "sources" });
  connection.setSources({ camera: camera() });
  await advance(5_000);
  assert.deepEqual(self.sources, ["camera"]);
  assert.deepEqual(requests.filter(({ action }) => action === "sources").map(({ sources }) => sources),
    [["camera"], ["camera"]]);
  assert.ok(!errors.some((message) => message.includes("Failed to fetch")));
});

test("clears camera presence when it was enabled but its response was lost", async (t) => {
  const { connection, advance, requests, self } = await hostRoom(t, { dropAction: "sources", commitBeforeDrop: true });
  connection.setSources({ camera: camera() });
  await advance(100);
  assert.deepEqual(self.sources, ["camera"]);
  connection.setSources({});
  await advance(1_000);
  assert.deepEqual(self.sources, []);
  assert.deepEqual(requests.filter(({ action }) => action === "sources").map(({ sources }) => sources), [["camera"], []]);
});

test("retries the original recording start after its control request fails", async (t) => {
  const { connection, advance, requests, errors, requestHeaders } = await hostRoom(t, { dropAction: "control" });
  const start = { type: "start", id: "109d53bf-4624-4f59-b1ae-79599a393d76", startedAt: Date.now() + 1_500, title: "Take" };
  const delivery = Promise.allSettled([connection.sendControl(start, true)]);
  await advance(5_000);
  assert.equal((await delivery)[0].status, "fulfilled");
  assert.deepEqual(requests.filter(({ action }) => action === "control").map(({ data }) => data), [start, start]);
  assert.ok(requestHeaders.every((headers) => headers.get("x-deployment-id") === "dpl_test"));
  assert.ok(!errors.some((message) => message.includes("Failed to fetch")));
});

test("recovers a missed event buffer without closing the room, while another tab still displaces it", async (t) => {
  const { connection, advance, requests, self, closed, recovery, pollErrors } = await hostRoom(t);
  connection.setSources({ camera: camera() });
  await advance(100);
  pollErrors.push(Response.json({ error: "This room connection needs to rejoin.", code: "room_events_missed" }, { status: 409 }));
  await advance(5_000);
  assert.deepEqual(closed, []);
  assert.deepEqual(recovery, [true, false]);
  assert.ok(requests.some(({ action, resyncId }) => action === "resume" && typeof resyncId === "string"));
  assert.equal(connection.snapshot.participants[0].connectionVersion, 2);
  assert.deepEqual(self.sources, ["camera"]);

  pollErrors.push(Response.json({ error: "This room is open in another tab." }, { status: 409 }));
  await advance(1_000);
  assert.deepEqual(closed, ["This room is open in another tab."]);
});

test("host presence changes reach the waiting room even when membership is unchanged", async (t) => {
  const { advance, snapshots, pollErrors, closed } = await hostRoom(t);
  const last = snapshots.at(-1);
  pollErrors.push(Response.json({ snapshot: { ...last, hostOnline: false }, events: [] }));
  await advance(600);
  assert.equal(snapshots.at(-1).hostOnline, false);
  pollErrors.push(Response.json({ error: "The host is offline." }, { status: 410 }));
  await advance(600);
  assert.deepEqual(closed, ["The host is offline."]);
});
