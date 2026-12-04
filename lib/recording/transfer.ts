import {
  finishTrack,
  getProject,
  listTracks,
  openTrack,
  readChunk,
  saveGuestReceipt,
  subscribeRecordingChanges,
  writeGuestChunk,
} from "./storage";
import type { RecordingTrack, TrackKind } from "./types";

export type TransferStatus = "waiting" | "transferring" | "saved" | "disconnected" | "incomplete" | "error";

interface TransferOptions {
  channel: RTCDataChannel;
  projectId: string;
  localPeerId: string;
  remotePeerId: string;
  role: "host" | "guest";
  onTrack?: (track: RecordingTrack) => void;
  onStatus?: (status: TransferStatus) => void;
  onError?: (error: Error) => void;
}

type Message =
  | { type: "offer"; id: string; kind: TrackKind; label: string; mimeType: string; offsetMs: number }
  | { type: "position"; id: string; next: number; complete: boolean }
  | { type: "chunk"; id: string; index: number; byteLength: number; durationMs: number }
  | { type: "saved"; id: string; index: number }
  | { type: "finish"; id: string; chunkCount: number; durationMs: number }
  | { type: "finished"; id: string }
  | { type: "end"; complete: boolean }
  | { type: "ended"; complete: boolean }
  | { type: "error" };

type WireMessage = Message & { projectId: string };

interface IncomingChunk {
  header: Extract<Message, { type: "chunk" }>;
  received: number;
  blocks: Uint8Array<ArrayBuffer>[];
}

const FRAME_BYTES = 16 * 1024;
const MAX_BUFFERED_BYTES = 512 * 1024;
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const WAIT_MS = 30_000;
const kinds = new Set<TrackKind>(["camera", "microphone", "screen", "screen-audio"]);

function natural(number: number): boolean {
  return Number.isSafeInteger(number) && number >= 0;
}

/**
 * Binds the dedicated, ordered recording channel to one room project.
 * The sender resumes from the receiver's durable chunk count on every new channel.
 */
export function connectRecordingChannel(options: TransferOptions) {
  const { channel, projectId, localPeerId, remotePeerId, role, onTrack, onStatus, onError } = options;
  const guestWrite = { hostId: localPeerId, peerId: remotePeerId, projectId };
  const projectTag = new TextEncoder().encode(projectId);
  const frameSize = FRAME_BYTES - projectTag.byteLength;
  const offered = new Set<string>();
  const progress = new Map<string, { next: number; complete: boolean }>();
  let incoming: IncomingChunk | undefined;
  let receiveQueue = Promise.resolve();
  let queuedFrames = 0;
  let queuedBytes = 0;
  let respond: ((message: Message) => void) | undefined;
  let failResponse: ((error: Error) => void) | undefined;
  let releaseBuffer: (() => void) | undefined;
  let pumping = false;
  let dirty = true;
  let finishRequested = false;
  let reportedEnd = false;
  let peerEnded = false;
  let disposed = false;
  let failed = false;
  let currentStatus: TransferStatus | undefined;

  channel.binaryType = "arraybuffer";
  channel.bufferedAmountLowThreshold = MAX_BUFFERED_BYTES / 4;

  function status(next: TransferStatus) {
    if (currentStatus === next) return;
    currentStatus = next;
    onStatus?.(next);
  }

  function send(message: Message) {
    channel.send(JSON.stringify({ ...message, projectId } satisfies WireMessage));
  }

  function fail(cause: unknown) {
    if (disposed || failed || channel.readyState !== "open") return;
    failed = true;
    incoming = undefined;
    const error = cause instanceof Error ? cause : new Error("Recording transfer failed.");
    failResponse?.(error);
    releaseBuffer?.();
    status("error");
    onError?.(error);
    if (role === "host" && channel.readyState === "open") {
      try {
        send({ type: "error" });
      } catch {
        // The channel can close while an IndexedDB failure is being reported.
      }
    }
  }

  function request<T extends Message["type"]>(
    message: Message, type: T, matches: (reply: Message) => boolean = () => true,
  ): Promise<Extract<Message, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("The other browser stopped responding during a recording transfer.")), WAIT_MS);

      function finish(result: Message | Error) {
        clearTimeout(timer);
        respond = undefined;
        failResponse = undefined;
        if (result instanceof Error) reject(result);
        else resolve(result as Extract<Message, { type: T }>);
      }

      respond = (reply) => {
        if (reply.type === "error") finish(new Error("The host could not save this recording."));
        else if (reply.type === type && matches(reply)) finish(reply);
      };
      failResponse = finish;
      try {
        send(message);
      } catch (error) {
        finish(error instanceof Error ? error : new Error("Recording transfer was interrupted."));
      }
    });
  }

  function waitForBuffer(): Promise<void> {
    if (channel.bufferedAmount <= MAX_BUFFERED_BYTES) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        releaseBuffer = undefined;
        reject(new Error("The connection is too slow to send the recording."));
      }, WAIT_MS);
      releaseBuffer = () => {
        clearTimeout(timer);
        releaseBuffer = undefined;
        if (disposed || failed || channel.readyState !== "open") reject(new Error("Recording transfer was interrupted."));
        else resolve();
      };
    });
  }

  async function sendTrack(track: RecordingTrack) {
    const id = track.id;
    const durationMs = Math.floor(track.durationMs);
    let remote = progress.get(id);
    if (!remote) {
      const { kind, label, mimeType, offsetMs } = track;
      const reply = await request(
        { type: "offer", id, kind, label, mimeType, offsetMs }, "position",
        (reply) => "id" in reply && reply.id === id,
      );
      if (!natural(reply.next) || reply.next > track.chunkCount || (reply.complete && !track.complete)) {
        throw new Error("The host reported an inconsistent recording state.");
      }
      remote = { next: reply.next, complete: reply.complete };
      progress.set(id, remote);
    }

    while (remote.next < track.chunkCount) {
      const index = remote.next;
      const data = await readChunk(id, index);
      if (!data) throw new Error("A local recording chunk is missing.");
      if (disposed || channel.readyState !== "open") return;
      const saved = request(
        { type: "chunk", id, index, byteLength: data.size, durationMs },
        "saved",
        (reply) => reply.type === "saved" && reply.id === id && reply.index === index,
      );
      // A close or timeout can arrive before the last fragment is read from disk.
      void saved.catch(() => undefined);
      for (let offset = 0; offset < data.size; offset += frameSize) {
        await waitForBuffer();
        if (disposed || failed || channel.readyState !== "open") return;
        const part = await data.slice(offset, offset + frameSize).arrayBuffer();
        const frame = new Uint8Array(projectTag.byteLength + part.byteLength);
        frame.set(projectTag);
        frame.set(new Uint8Array(part), projectTag.byteLength);
        channel.send(frame.buffer);
      }
      await saved;
      remote.next++;
    }

    if (track.complete && !remote.complete) {
      await request(
        { type: "finish", id, chunkCount: track.chunkCount, durationMs }, "finished",
        (reply) => "id" in reply && reply.id === id,
      );
      remote.complete = true;
    }
  }

  async function pump() {
    if (role !== "guest" || pumping || disposed || failed || channel.readyState !== "open") return;
    pumping = true;
    try {
      while (dirty && !disposed && !failed && channel.readyState === "open") {
        dirty = false;
        const tracks = (await listTracks(projectId)).filter((track) => track.peerId === localPeerId);
        for (const track of tracks) {
          if (!track.chunkCount) continue;
          const remote = progress.get(track.id);
          if (remote && remote.next === track.chunkCount && (!track.complete || remote.complete)) continue;
          status("transferring");
          await sendTrack(track);
        }

        const project = await getProject(projectId);
        if (!reportedEnd && (finishRequested || project?.closed) && !dirty && !disposed && channel.readyState === "open") {
          const complete = project?.closed === true && !project.captureIncomplete && tracks.every((track) => track.chunkCount > 0 && track.complete && progress.get(track.id)?.complete);
          const reply = await request({ type: "end", complete }, "ended");
          reportedEnd = true;
          status(reply.complete ? "saved" : "incomplete");
        }
      }
    } catch (error) {
      fail(error);
    } finally {
      pumping = false;
    }
  }

  function sync() {
    dirty = true;
    void pump();
  }

  function finish() {
    finishRequested = true;
    sync();
  }

  async function receiveAtHost(data: unknown) {
    if (disposed || failed || channel.readyState !== "open") return;
    if (data instanceof ArrayBuffer) {
      const tag = new Uint8Array(data, 0, Math.min(data.byteLength, projectTag.byteLength));
      if (tag.length !== projectTag.byteLength || !tag.every((byte, index) => byte === projectTag[index])) return;
      if (!incoming || data.byteLength <= projectTag.byteLength || data.byteLength > FRAME_BYTES) {
        throw new Error("An unexpected recording fragment arrived.");
      }
      const chunk = incoming;
      const part = new Uint8Array(data, projectTag.byteLength);
      if (chunk.received + part.byteLength > chunk.header.byteLength) throw new Error("A recording chunk exceeded its declared size.");
      // Allocate in proportion to received bytes, with a bounded number of backing arrays.
      const blockSize = 64 * 1024;
      for (let start = 0; start < part.length;) {
        const offset = chunk.received % blockSize;
        if (offset === 0) chunk.blocks.push(new Uint8Array(Math.min(blockSize, chunk.header.byteLength - chunk.received)));
        const block = chunk.blocks[chunk.blocks.length - 1];
        const count = Math.min(part.length - start, block.length - offset);
        block.set(part.subarray(start, start + count), offset);
        chunk.received += count;
        start += count;
      }
      if (chunk.received < chunk.header.byteLength) return;
      incoming = undefined;
      const { id, index, durationMs } = chunk.header;
      const track = await writeGuestChunk(guestWrite, id, index, new Blob(chunk.blocks), durationMs);
      if (disposed || channel.readyState !== "open") return;
      onTrack?.(track);
      send({ type: "saved", id, index });
      return;
    }

    if (typeof data !== "string" || data.length > 2048) {
      throw new Error("The sender sent an invalid recording message.");
    }
    const message = JSON.parse(data) as WireMessage;
    if (message.projectId !== projectId) return;
    if (incoming || peerEnded) throw new Error("The sender sent an invalid recording message.");
    switch (message.type) {
      case "offer": {
        const { id, kind, label, mimeType, offsetMs } = message;
        if (
          typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id) || !kinds.has(kind) ||
          typeof label !== "string" || label.length > 120 || !natural(offsetMs) ||
          typeof mimeType !== "string" || !/^(audio|video)\/(webm|mp4)(?:;[^\r\n]{1,200})?$/.test(mimeType)
        ) {
          throw new Error("The sender offered an invalid recording track.");
        }
        const track = await openTrack({ id, projectId, peerId: remotePeerId, kind, label, mimeType, offsetMs }, localPeerId);
        offered.add(id);
        send({ type: "position", id, next: track.chunkCount, complete: track.complete });
        break;
      }
      case "chunk":
        if (
          !offered.has(message.id) || !natural(message.index) || !natural(message.durationMs) ||
          !natural(message.byteLength) || message.byteLength === 0 || message.byteLength > MAX_CHUNK_BYTES
        ) {
          throw new Error("The sender offered an invalid recording chunk.");
        }
        incoming = { header: message, received: 0, blocks: [] };
        status("transferring");
        break;
      case "finish": {
        if (!offered.has(message.id) || !natural(message.chunkCount) || !natural(message.durationMs)) {
          throw new Error("The sender ended an unknown recording track.");
        }
        const track = await finishTrack(message.id, message.chunkCount, message.durationMs, guestWrite);
        onTrack?.(track);
        send({ type: "finished", id: message.id });
        break;
      }
      case "end": {
        if (typeof message.complete !== "boolean") throw new Error("The sender ended the recording with an invalid message.");
        peerEnded = true;
        const complete = message.complete && await saveGuestReceipt(guestWrite);
        if (disposed || channel.readyState !== "open") return;
        send({ type: "ended", complete });
        status(complete ? "saved" : "incomplete");
        break;
      }
      default:
        throw new Error("The sender sent an unexpected recording message.");
    }
  }

  function onMessage(event: MessageEvent) {
    if (disposed || failed) return;
    if (role === "host") {
      const data: unknown = event.data;
      const bytes = typeof data === "string" ? data.length * 2 : data instanceof ArrayBuffer ? data.byteLength : Infinity;
      if (bytes > FRAME_BYTES || queuedFrames >= 512 || queuedBytes + bytes > 4 * 1024 * 1024) {
        fail(new Error("Guest recording transfer exceeded the receive buffer limit."));
        return;
      }
      queuedFrames++;
      queuedBytes += bytes;
      receiveQueue = receiveQueue.then(() => receiveAtHost(data)).catch(fail).finally(() => {
        queuedFrames--;
        queuedBytes -= bytes;
      });
    } else {
      try {
        if (typeof event.data !== "string" || event.data.length > 2048) return;
        const message = JSON.parse(event.data) as WireMessage;
        if (message.projectId === projectId) respond?.(message);
      } catch (error) {
        fail(error);
      }
    }
  }

  function onClose() {
    incoming = undefined;
    failResponse?.(new Error("Recording transfer was interrupted."));
    releaseBuffer?.();
    if (currentStatus !== "saved" && currentStatus !== "incomplete") status("disconnected");
  }

  function onBufferLow() {
    releaseBuffer?.();
  }

  function onChannelError() {
    fail(new Error("The recording connection reported an error."));
  }

  const unsubscribe = subscribeRecordingChanges((changedProjectId) => {
    if (changedProjectId === projectId) sync();
  });
  channel.addEventListener("open", sync);
  channel.addEventListener("message", onMessage);
  channel.addEventListener("close", onClose);
  channel.addEventListener("error", onChannelError);
  channel.addEventListener("bufferedamountlow", onBufferLow);
  status("waiting");
  sync();

  return {
    finish,
    dispose() {
      if (disposed) return;
      disposed = true;
      incoming = undefined;
      unsubscribe();
      channel.removeEventListener("open", sync);
      channel.removeEventListener("message", onMessage);
      channel.removeEventListener("close", onClose);
      channel.removeEventListener("error", onChannelError);
      channel.removeEventListener("bufferedamountlow", onBufferLow);
      failResponse?.(new Error("Recording transfer was interrupted."));
      releaseBuffer?.();
    },
  };
}
