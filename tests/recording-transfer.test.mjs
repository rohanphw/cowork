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
