import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function loadRecordingModule(name, storage, globals) {
  const source = readFileSync(new URL(`../lib/recording/${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(outputText, { exports, require: () => storage, ...globals });
  return exports;
}

test("a previously saved fractional duration transfers in whole milliseconds", async (t) => {
  const projectId = "5ab1ac52-1b9b-4426-a88b-8d9756318900";
  const track = {
    id: "242b37d5-a83b-41e3-b109-05e62c7a11e8", peerId: "guest", projectId, kind: "microphone",
    label: "Guest", mimeType: "audio/webm", offsetMs: 0, chunkCount: 1, durationMs: 11796.5, complete: true,
  };
  const { connectRecordingChannel } = loadRecordingModule("transfer", {
    listTracks: async () => [track],
    readChunk: async () => new Blob(["recorded audio"]),
    getProject: async () => ({ id: projectId, closed: true }),
    subscribeRecordingChanges: () => () => {},
  }, { TextEncoder, setTimeout, clearTimeout });
  const messages = [];
  const channel = Object.assign(new EventTarget(), { readyState: "open", bufferedAmount: 0 });
  function acknowledge(message) {
    queueMicrotask(() => channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ projectId, ...message }) })));
  }
  channel.send = (data) => {
    if (typeof data !== "string") {
      acknowledge({ type: "saved", id: track.id, index: 0 });
      return;
    }
    const message = JSON.parse(data);
    messages.push(message);
    if (message.type === "offer") acknowledge({ type: "position", id: track.id, next: 0, complete: false });
    if (message.type === "finish") acknowledge({ type: "finished", id: track.id });
    if (message.type === "end") acknowledge({ type: "ended", complete: message.complete });
  };
  const done = Promise.withResolvers();
  const transfer = connectRecordingChannel({
    channel, projectId, localPeerId: "guest", remotePeerId: "host", role: "guest",
    onError: done.reject,
    onStatus: (status) => { if (status === "saved" || status === "incomplete") done.resolve(status); },
  });
  t.after(() => transfer.dispose());
  assert.equal(await done.promise, "saved");
  assert.deepEqual(messages.map(({ type }) => type), ["offer", "chunk", "finish", "end"]);
  assert.equal(messages[1].durationMs, 11796);
  assert.equal(messages[2].durationMs, 11796);
});

test("the local recorder saves whole milliseconds when the shared stop time is fractional", async () => {
  const savedDurations = [];
  let now = 1_000;
  class MediaRecorder {
    static isTypeSupported() { return true; }
    mimeType = "audio/webm";
    state = "inactive";
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      this.ondataavailable({ data: new Blob(["final audio"]) });
      queueMicrotask(() => this.onstop());
    }
  }
  const { createRecorder } = loadRecordingModule("recorder", {
    openTrack: async () => {},
    writeChunk: async (_id, _index, _blob, duration) => savedDurations.push(["chunk", duration]),
    finishTrack: async (_id, _count, duration) => savedDurations.push(["finish", duration]),
  }, { performance: { now: () => now }, Date: { now: () => 0 }, crypto, MediaRecorder, MediaStream: class {} });
  const recorder = createRecorder({ project: { id: "take", startedAt: 0 }, peerId: "guest", label: "Guest" });
  recorder.setSource("microphone", Object.assign(new EventTarget(), { kind: "audio", readyState: "live" }));
  now += 12_000;
  await recorder.stop(11796.5);
  assert.deepEqual(savedDurations, [["chunk", 11796], ["finish", 11796]]);
});

test("guest completion distinguishes a listener from a failed or empty capture", async (t) => {
  for (const { name, captureIncomplete, tracks, expected } of [
    { name: "listener", tracks: [], expected: "saved" },
    { name: "recorder never opened", captureIncomplete: true, tracks: [], expected: "incomplete" },
    { name: "first chunk failed", tracks: [{ peerId: "guest", chunkCount: 0 }], expected: "incomplete" },
  ]) await t.test(name, async (t) => {
    const projectId = "take";
    const { connectRecordingChannel } = loadRecordingModule("transfer", {
      listTracks: async () => tracks, getProject: async () => ({ closed: true, captureIncomplete }),
      subscribeRecordingChanges: () => () => {},
    }, { TextEncoder, setTimeout, clearTimeout });
    const channel = Object.assign(new EventTarget(), { readyState: "open", send(data) {
      const { type, complete } = JSON.parse(data);
      assert.equal(type, "end");
      queueMicrotask(() => channel.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ projectId, type: "ended", complete }),
      })));
    } });
    const done = Promise.withResolvers();
    const binding = connectRecordingChannel({ channel, projectId, localPeerId: "guest", remotePeerId: "host", role: "guest",
      onError: done.reject, onStatus(status) { if (status !== "waiting") done.resolve(status); } });
    t.after(() => binding.dispose());
    assert.equal(await done.promise, expected);
  });
});

test("changing a 4K camera to a generated framing track preserves its encoding rate", async () => {
  const rates = [];
  class MediaRecorder {
    static isTypeSupported() { return true; }
    constructor(_stream, options) { rates.push(options.videoBitsPerSecond); }
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; queueMicrotask(() => this.onstop()); }
  }
  const settings = { width: 3840, height: 2160, frameRate: 20 };
  const source = (reported) => Object.assign(new EventTarget(), { kind: "video", readyState: "live", getSettings: () => reported });
  const { createRecorder } = loadRecordingModule("recorder", {}, {
    performance: { now: () => 0 }, crypto, MediaRecorder, MediaStream: class {},
  });
  const recorder = createRecorder({ project: { id: "take", startedAt: Date.now() }, peerId: "host", label: "Host",
    cameraSettings: () => settings });
  recorder.setSource("camera", source(settings));
  recorder.setSource("camera", source({}));
  await recorder.stop();
  assert.deepEqual(rates, [14_666_667, 14_666_667]);
});

test("the host commits a guest receipt before acknowledging delivery", async (t) => {
  for (const commit of [true, false]) await t.test(commit ? "commit" : "storage failure", async (t) => {
    const projectId = "take";
    const receipt = Promise.withResolvers();
    const writing = Promise.withResolvers();
    const result = Promise.withResolvers();
    const { connectRecordingChannel } = loadRecordingModule("transfer", {
      listTracks: async () => [],
      saveGuestReceipt(identity) {
        assert.equal(identity.projectId, projectId);
        assert.equal(identity.peerId, "guest");
        assert.equal(identity.hostId, "host");
        writing.resolve();
        return receipt.promise;
      },
      subscribeRecordingChanges: () => () => {},
    }, { TextEncoder, setTimeout, clearTimeout });
    const replies = [];
    const channel = Object.assign(new EventTarget(), { readyState: "open", send(data) {
      replies.push(JSON.parse(data));
      result.resolve();
    } });
    const binding = connectRecordingChannel({ channel, projectId, localPeerId: "host", remotePeerId: "guest", role: "host" });
    t.after(() => binding.dispose());
    channel.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ projectId, type: "end", complete: true }) }));
    await writing.promise;
    assert.equal(replies.length, 0);
    if (commit) receipt.resolve(true);
    else receipt.reject(new Error("Storage full"));
    await result.promise;
    assert.deepEqual(replies, [commit ? { projectId, type: "ended", complete: true } : { projectId, type: "error" }]);
  });
});

test("a slow receiver bounds queued bytes and queued messages independently", async (t) => {
  for (const frame of [new ArrayBuffer(16 * 1024), "{}"]) await t.test(typeof frame, (t) => {
    const errors = [];
    const { connectRecordingChannel } = loadRecordingModule("transfer", {
      subscribeRecordingChanges: () => () => {},
    }, { TextEncoder, ArrayBuffer });
    const channel = Object.assign(new EventTarget(), { readyState: "open", send() {} });
    const binding = connectRecordingChannel({ channel, projectId: "take", localPeerId: "host", remotePeerId: "guest",
      role: "host", onError: (error) => errors.push(error.message) });
    t.after(() => binding.dispose());
    const limit = typeof frame === "string" ? 512 : 256;
    for (let i = 0; i < limit; i++) channel.dispatchEvent(new MessageEvent("message", { data: frame }));
    assert.equal(errors.length, 0);
    channel.dispatchEvent(new MessageEvent("message", { data: frame }));
    assert.deepEqual(errors, ["Guest recording transfer exceeded the receive buffer limit."]);
  });
});

test("recording fragments spanning storage blocks are saved in order to their authenticated owner", async (t) => {
  const projectId = "take";
  const id = "242b37d5-a83b-41e3-b109-05e62c7a11e8";
  const saved = Promise.withResolvers();
  const { connectRecordingChannel } = loadRecordingModule("transfer", {
    subscribeRecordingChanges: () => () => {}, openTrack: async () => ({ chunkCount: 0, complete: false }),
    async writeGuestChunk(owner, trackId, index, data) {
      assert.deepEqual({ ...owner }, { projectId, hostId: "host", peerId: "guest" });
      assert.equal(trackId, id);
      assert.equal(index, 0);
      saved.resolve(new Uint8Array(await data.arrayBuffer()));
      return {};
    },
  }, { TextEncoder, ArrayBuffer, Uint8Array, Blob });
  const channel = Object.assign(new EventTarget(), { readyState: "open", send() {} });
  const binding = connectRecordingChannel({ channel, projectId, role: "host", localPeerId: "host", remotePeerId: "guest", onError: saved.reject });
  t.after(() => binding.dispose());
  const emit = (data) => channel.dispatchEvent(new MessageEvent("message", { data }));
  const control = (data) => emit(JSON.stringify({ projectId, id, ...data }));
  const original = Uint8Array.from({ length: 85_001 }, (_, i) => i % 251);
  control({ type: "offer", kind: "camera", label: "Guest", mimeType: "video/webm", offsetMs: 0 });
  control({ type: "chunk", index: 0, byteLength: original.length, durationMs: 1000 });
  const tag = new TextEncoder().encode(projectId);
  for (let start = 0; start < original.length; start += 10_000) {
    const part = original.subarray(start, start + 10_000);
    const frame = new Uint8Array(tag.length + part.length);
    frame.set(tag);
    frame.set(part, tag.length);
    emit(frame.buffer);
  }
  assert.deepEqual(await saved.promise, original);
});
