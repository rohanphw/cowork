import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
function load(name, globals) {
  const source = readFileSync(new URL(`../lib/room/${name}.ts`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  runInNewContext(code, { exports, ...globals });
  return exports;
}

function server(env = {}) {
  let now = Date.now();
  const protocol = load("protocol");
  const modules = { "./protocol": protocol, "./shared-store": { sharedRoomStore: () => undefined, RoomStoreUnavailable: Error } };
  const api = load("server", {
    require: (id) => modules[id] ?? require(id), Buffer, Request, Response, URL, TextDecoder,
    setInterval: () => ({ unref() {} }), Date: class extends Date { static now() { return now; } },
    process: { env: { COWORK_TURN_URLS: "turn:relay.example:3478", COWORK_TURN_SECRET: "test-only", ...env } },
  });
  async function request(body, session) {
    const req = new Request("http://localhost/api/rooms?ice=1", {
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
      headers: session ? { Authorization: `Bearer ${session.token}`, "X-Cowork-Connection": String(session.connectionVersion) } : {},
    });
    const res = await api.roomRoute(() => !session ? api.enterRoom(req)
      : body ? api.actInRoom(req, session.code) : api.pollRoom(req, session.code));
    return { status: res.status, data: await res.json() };
  }
  return { request, advance: (ms) => { now += ms; } };
}

test("a lost join response reuses one private membership, even at capacity or after approval", async () => {
  const { request } = server();
  const { data: host } = await request({ action: "create", name: "Host" });
  const join = { action: "join", name: "Guest", code: host.code, requestId: randomUUID() };
  const [first, retry] = await Promise.all([request(join), request(join)]);
  assert.equal(first.status, 201);
  assert.equal(first.data.token, retry.data.token);
  const guest = first.data;
  for (let i = 0; i < 3; i++) assert.equal((await request({ ...join, requestId: randomUUID() })).status, 201);
  assert.equal((await request({ ...join, requestId: randomUUID() })).status, 409);
  assert.equal((await request(undefined, guest)).data.iceServers, undefined);
  await request({ action: "approve", id: guest.participantId }, host);
  const admitted = await request(join);
  assert.equal(admitted.data.participantId, guest.participantId);
  assert.equal(admitted.data.snapshot.participants.find((p) => p.id === guest.participantId).status, "approved");
  assert.ok(!JSON.stringify(admitted.data.snapshot).includes(join.requestId));
  const { iceServers } = (await request(undefined, guest)).data;
  assert.equal(iceServers[0].credential, createHmac("sha1", "test-only").update(iceServers[0].username).digest("base64"));
  assert.ok(Number(iceServers[0].username.split(":")[0]) > Date.now() / 1000);
});

test("waiting guests see host absence and recovery, then exit if the host stays away", async () => {
  const { request, advance } = server();
  const { data: host } = await request({ action: "create", name: "Host" });
  const join = { action: "join", name: "Guest", code: host.code }; // Existing clients omit the retry key.
  const { data: guest } = await request(join);
  assert.equal(guest.snapshot.hostOnline, true);
  advance(91_000);
  assert.equal((await request(undefined, guest)).data.snapshot.hostOnline, false);
  await request(undefined, host);
  assert.equal((await request(undefined, guest)).data.snapshot.hostOnline, true);
  advance(150_000);
  await request(undefined, guest);
  advance(150_001);
  assert.equal((await request(undefined, guest)).status, 410);
  assert.equal((await request(join)).status, 410);
  await request(undefined, host);
  assert.equal((await request(join)).status, 201);
});

test("repeating a committed resume keeps the version, offered sources and unread events", async () => {
  const { request } = server();
  const { data: host } = await request({ action: "create", name: "Host" });
  const { data: guest } = await request({ action: "join", code: host.code, name: "Guest" });
  await request({ action: "approve", id: guest.participantId }, host);
  const intent = { action: "resume", resumeId: randomUUID() };
  const { data: resumed } = await request(intent, guest);
  await request({ action: "sources", sources: ["camera"] }, resumed);
  await request({ action: "control", data: { type: "layout", layout: "grid" } }, host);
  const retry = await request(intent, guest);
  assert.equal(retry.data.connectionVersion, resumed.connectionVersion);
  assert.equal((await request(undefined, resumed)).data.events.length, 1);
  assert.deepEqual(retry.data.snapshot.participants.find((p) => p.id === guest.participantId).sources, ["camera"]);
  const next = await request({ action: "resume", resumeId: randomUUID() }, resumed);
  assert.equal(next.data.connectionVersion, resumed.connectionVersion + 1);
  assert.equal((await request(intent, guest)).status, 409);
});

test("creating a room twice with the same private intent recovers the host", async () => {
  const { request } = server();
  const create = { action: "create", name: "Host", requestId: randomUUID() };
  const [first, retry] = await Promise.all([request(create), request(create)]);
  assert.equal(first.data.token, retry.data.token);
  assert.equal(first.data.code, retry.data.code);
  assert.ok(!JSON.stringify(first.data.snapshot).includes(create.requestId));
  const fresh = await request({ ...create, requestId: randomUUID() });
  assert.notEqual(fresh.data.participantId, first.data.participantId);
});

test("a delayed join retry respects the host's decline", async () => {
  const { request } = server();
  const { data: host } = await request({ action: "create", name: "Host" });
  const join = { action: "join", code: host.code, name: "Guest", requestId: randomUUID() };
  const { data: guest } = await request(join);
  const decline = { action: "deny", id: guest.participantId };
  await request(decline, host);
  assert.equal((await request(decline, host)).status, 200);
  assert.equal((await request(join)).status, 403);
  assert.equal((await request(undefined, host)).data.snapshot.participants.length, 1);
});

test("an offline screen owner releases the share when another member claims it", async () => {
  const { request, advance } = server();
  const { data: host } = await request({ action: "create", name: "Host" });
  const { data: guest } = await request({ action: "join", code: host.code, name: "Guest" });
  await request({ action: "approve", id: guest.participantId }, host);
  await request({ action: "sources", sources: ["microphone", "screen", "screenAudio"] }, guest);
  const claim = { action: "sources", sources: ["screen"] };
  assert.equal((await request(claim, host)).status, 423);
  advance(91_000);
  assert.equal((await request(claim, host)).status, 200);
  const members = (await request(undefined, host)).data.snapshot.participants;
  assert.deepEqual(members.find((p) => p.id === guest.participantId).sources, ["microphone"]);
  assert.equal((await request(claim, guest)).status, 423);
});

test("invalid ICE entries do not discard usable STUN or authenticated TURN routes", async () => {
  const { request } = server({
    COWORK_TURN_URLS: "https://wrong.example,turn:relay.example:65536,turns:relay.example:443?transport=tcp",
    COWORK_STUN_URLS: "stun:stun.example:3478,turn:wrong.example:3478",
  });
  const { data: host } = await request({ action: "create", name: "Host" });
  const config = (await request(undefined, host)).data;
  assert.equal(config.iceConfigInvalid, true);
  assert.deepEqual(config.iceServers.map((s) => s.urls), [["stun:stun.example:3478"], ["turns:relay.example:443?transport=tcp"]]);
  assert.ok(!JSON.stringify(config).includes("test-only"));
});
