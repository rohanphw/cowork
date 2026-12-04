import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { IDBFactory } from "fake-indexeddb";
import ts from "typescript";

const { outputText } = ts.transpileModule(readFileSync(new URL("../lib/recording/storage.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const GiB = 1024 ** 3;
const project = { id: "take", title: "Original", startedAt: 10, durationMs: 50, closed: true,
  roomSession: { code: "room-one", participantId: "guest-one" } };
const track = { id: "track", projectId: "take", peerId: "guest", kind: "camera", label: "Guest", offsetMs: 0, mimeType: "video/webm" };

const guestWrite = { hostId: "host", peerId: track.peerId, projectId: track.projectId };
const hostProject = { ...project, roomSession: { code: "room", participantId: "host" } };

function storage(free = 64 * GiB) {
  const indexedDB = new IDBFactory();
  const context = () => {
    const exports = {};
    const navigator = { storage: { estimate: async () => ({ quota: free, usage: 0 }) },
      locks: { request: async (_name, write) => write() } };
    runInNewContext(outputText, { exports, indexedDB, navigator });
    return exports;
  };
  return { context, async seed(rows) {
    const request = indexedDB.open("cowork-recordings");
    await new Promise((resolve) => { request.onsuccess = resolve; });
    const tx = request.result.transaction("tracks", "readwrite");
    for (const row of rows) tx.objectStore("tracks").put(row);
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = reject; });
    request.result.close();
  } };
}

test("a new take cannot replace an existing project, including a legacy project or concurrent start", async () => {
  const db = storage().context();
  for (const [i, original] of [project, { ...project, roomSession: undefined }].entries()) {
    const record = { ...original, id: String(i) };
    await db.createProject(record);
    await assert.rejects(db.createProject({ ...record, roomSession: { code: "other", participantId: "other" }, title: "Other" }), /already exists/);
    assert.deepEqual(await db.getProject(record.id), record);
  }
  const results = await Promise.allSettled([db.createProject(project), db.createProject(project)]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
});

test("guest track admission uses durable totals across connections and admits existing tracks at capacity", async () => {
  const store = storage();
  const db = store.context();
  await db.createProject(hostProject);
  const first = await db.openTrack(track, "host");
  await store.seed(Array.from({ length: 126 }, (_, i) => ({ ...first, id: String(i) })));
  const next = store.context();
  const results = await Promise.allSettled(["a", "b"].map((id) => next.openTrack({ ...track, id }, "host")));
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  await assert.rejects(next.openTrack({ ...track, id: "extra" }, "host"), /track limit/);
  assert.equal((await next.openTrack(track, "host")).id, track.id);
});

test("guest byte and chunk budgets survive resume, include other guests, and leave local capture writable", async () => {
  for (const [bytes, chunks, otherGuest] of [[16 * GiB - 1, 1, false], [0, 131_071, false], [32 * GiB - 1, 1, true]]) {
    const store = storage();
    const db = store.context();
    await db.createProject(hostProject);
    const first = await db.openTrack(track, "host");
    await store.seed([{ ...first, id: "prior", peerId: otherGuest ? "other" : "guest", chunkCount: chunks, byteLength: bytes }]);
    const next = store.context();
    const blob = new Blob(["x"]);
    await next.writeGuestChunk(guestWrite, track.id, 0, blob, 1);
    // Retrying a committed chunk at the boundary must not count against the budget again.
    await next.writeGuestChunk(guestWrite, track.id, 0, blob, 1);
    await assert.rejects(next.writeGuestChunk(guestWrite, track.id, 1, blob, 2), /recording limit/);
    assert.equal(await next.readChunk(track.id, 1), undefined);
    await next.openTrack({ ...track, id: "local", peerId: "host" });
    assert.equal((await next.writeChunk("local", 0, blob, 1)).byteLength, 1);
  }
});

test("a guest transfer stops before consuming the host storage reserve", async () => {
  const db = storage(GiB / 4).context();
  await db.createProject(hostProject);
  await db.openTrack(track, "host");
  await assert.rejects(db.writeGuestChunk(guestWrite, track.id, 0, new Blob(["x"]), 1), /preserve local recording space/);
  assert.equal(await db.readChunk(track.id, 0), undefined);
});

test("resuming a saved take checks the authenticated room, participant and role", () => {
  const { outputText } = ts.transpileModule(readFileSync(new URL("../components/studio/session.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(outputText, { exports });
  const connection = { ...project.roomSession, role: "guest" };
  const record = { ...project, owner: "guest" };
  assert.equal(exports.matchesSavedRoom(record, connection), true);
  for (const mismatch of [{ code: "other" }, { participantId: "other" }, { role: "host" }]) {
    assert.equal(exports.matchesSavedRoom(record, { ...connection, ...mismatch }), false);
  }
  assert.equal(exports.matchesSavedRoom({ ...record, roomSession: undefined }, connection), true);
});

test("concurrent guests cannot double-spend the last bytes of a take's budget", async () => {
  const store = storage();
  const db = store.context();
  await db.createProject(hostProject);
  const a = await db.openTrack(track, "host");
  const b = await db.openTrack({ ...track, id: "second", peerId: "second-guest" }, "host");
  await store.seed([
    { ...a, id: "prior-a", peerId: "prior-guest-a", byteLength: 16 * GiB, chunkCount: 1 },
    { ...b, id: "prior-b", peerId: "prior-guest-b", byteLength: 16 * GiB - 1, chunkCount: 1 },
  ]);
  const writes = await Promise.allSettled([a, b].map((item) => store.context().writeGuestChunk({ ...guestWrite, peerId: item.peerId }, item.id, 0, new Blob(["x"]), 1)));
  assert.equal(writes.filter(({ status }) => status === "fulfilled").length, 1);
  assert.match(writes.find(({ status }) => status === "rejected").reason.message, /recording limit/);
});

test("late writes stay bound to the recorded participant and project", async () => {
  const db = storage().context();
  await db.createProject(hostProject);
  await db.openTrack(track, "host");
  const data = new Blob(["clip"]);
  for (const mismatch of [{ peerId: "other" }, { projectId: "other" }, { hostId: track.peerId }]) {
    const stale = { ...guestWrite, ...mismatch };
    await assert.rejects(db.writeGuestChunk(stale, track.id, 0, data, 10), /different recording or participant/);
    await assert.rejects(db.finishTrack(track.id, 0, 10, stale), /different recording or participant/);
  }
  assert.equal(await db.saveGuestReceipt(guestWrite), false);
  await db.writeGuestChunk(guestWrite, track.id, 0, data, 10);
  await db.finishTrack(track.id, 1, 10, guestWrite);
  assert.equal(await db.saveGuestReceipt(guestWrite), true);
  assert.equal(await db.saveGuestReceipt(guestWrite), true);
  assert.equal((await db.openTrack(track, "host")).complete, true);
  await assert.rejects(db.openTrack({ ...track, id: "extra" }, "host"), /already been delivered/);
  await assert.rejects(db.finishTrack(track.id, 1, 20, guestWrite), /already finalized/);
});

test("stale edits and transfers cannot create or change an unrelated take", async () => {
  const db = storage().context();
  await assert.rejects(db.saveProject(project), /no longer available/);
  await assert.rejects(db.openTrack(track, "host"), /no longer available/);
  await db.createProject(project);
  await assert.rejects(db.saveProject(hostProject), /no longer available/);
  await assert.rejects(db.saveGuestReceipt(guestWrite), /no longer available/);
  await assert.rejects(db.openTrack(track, "host"), /no longer available/);
  assert.deepEqual(await db.getProject(project.id), project);
});
