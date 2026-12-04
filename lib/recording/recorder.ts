import { finishTrack, openTrack, writeChunk } from "./storage";
import type { RecordingProject, RecordingTrack, TrackIdentity, TrackKind } from "./types";

interface RecorderOptions {
  project: RecordingProject;
  peerId: string;
  label: string;
  clockOffsetMs?: number;
  startedAt?: number;
  offsetMs?: number;
  cameraSettings?: () => MediaTrackSettings | undefined;
  onTrack?: (track: RecordingTrack) => void;
  onError?: (error: Error) => void;
}

interface SourceRecorder {
  source: MediaStreamTrack;
  stop: (cutoffMs?: number) => void;
}

const mimeTypes = {
  video: ["video/webm;codecs=vp8", "video/webm", "video/mp4"],
  audio: ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"],
};

function encodingRate(kind: TrackKind, source: MediaStreamTrack, cameraSettings?: MediaTrackSettings) {
  if (source.kind === "audio") return { audioBitsPerSecond: kind === "screen-audio" ? 192_000 : 128_000 };
  const { width = 1920, height = 1080, frameRate = 30 } = cameraSettings ?? source.getSettings();
  const baseRate = kind === "screen" ? 8_000_000 : 5_500_000;
  const ceiling = kind === "screen" ? 40_000_000 : 30_000_000;
  const rate = baseRate * width * height / (1920 * 1080) * frameRate / 30;
  return { videoBitsPerSecond: Math.round(Math.min(ceiling, Math.max(1_200_000, rate))) };
}

export function createRecorder(options: RecorderOptions) {
  const { project, peerId, label, clockOffsetMs = 0, startedAt = project.startedAt, offsetMs = 0, onTrack, onError } = options;
  const projectClock = performance.now() - (Date.now() + clockOffsetMs - startedAt + offsetMs);
  const sources = new Map<TrackKind, SourceRecorder>();
  const pending = new Set<Promise<void>>();
  let stopped = false;

  function setSource(kind: TrackKind, source: MediaStreamTrack | null) {
    if (stopped) return;
    const previous = sources.get(kind);
    if (previous?.source === source) return;
    previous?.stop();
    sources.delete(kind);
    if (!source || source.readyState === "ended") return;

    let recorder: MediaRecorder;
    try {
      const type = source.kind === "audio" ? "audio" : "video";
      const mimeType = mimeTypes[type].find((mime) => MediaRecorder.isTypeSupported(mime));
      const bitsPerSecond = encodingRate(kind, source, kind === "camera" ? options.cameraSettings?.() : undefined);
      recorder = new MediaRecorder(new MediaStream([source]), { ...bitsPerSecond, ...(mimeType && { mimeType }) });
    } catch (error) {
      onError?.(error instanceof Error ? error : new Error("This browser could not record the source."));
      return;
    }

    const start = performance.now();
    let stopAt: number | undefined;
    let endMs = Infinity;
    let failed = false;
    let chunkCount = 0;
    let persisted: Promise<unknown> | undefined;
    const identity: TrackIdentity = {
      id: crypto.randomUUID(),
      projectId: project.id,
      peerId,
      label,
      kind,
      mimeType: recorder.mimeType,
      offsetMs: Math.max(0, Math.round(start - projectClock)),
    };

    function onEnded() {
      stopSource();
    }

    function stopSource(cutoffMs = Infinity) {
      endMs = Math.min(endMs, cutoffMs - identity.offsetMs);
      stopAt ??= performance.now();
      source?.removeEventListener("ended", onEnded);
      if (recorder.state !== "inactive") recorder.stop();
      if (sources.get(kind)?.source === source) sources.delete(kind);
    }

    function fail(error: unknown) {
      if (failed) return;
      failed = true;
      stopSource();
      onError?.(error instanceof Error ? error : new Error("This source could not be saved."));
    }

    function elapsed() {
      return Math.max(0, Math.min(Math.floor(endMs), Math.round((stopAt ?? performance.now()) - start)));
    }

    const done = new Promise<void>((resolve) => {
      recorder.onstop = async () => {
        source.removeEventListener("ended", onEnded);
        try {
          await persisted;
          if (!failed && !chunkCount && elapsed() > 0) fail(new Error("The recorder produced no media for this source."));
          if (!failed && chunkCount > 0) {
            const track = await finishTrack(identity.id, chunkCount, elapsed());
            onTrack?.(track);
          }
        } catch (error) {
          fail(error);
        } finally {
          resolve();
        }
      };
    });

    recorder.ondataavailable = ({ data }) => {
      const durationMs = elapsed();
      if (!data.size || failed || (stopAt !== undefined && durationMs === 0)) return;
      const index = chunkCount++;
      persisted = (persisted ?? openTrack({ ...identity, mimeType: data.type || identity.mimeType }))
        .then(() => writeChunk(identity.id, index, data, durationMs))
        .then((track) => onTrack?.(track));
      void persisted.catch(fail);
    };
    recorder.onerror = () => fail(new Error("The browser stopped recording this source."));

    try {
      recorder.start(1000);
    } catch (error) {
      fail(error);
      return;
    }
    source.addEventListener("ended", onEnded, { once: true });
    sources.set(kind, { source, stop: stopSource });
    pending.add(done);
    void done.then(() => pending.delete(done));
  }

  async function stop(cutoffMs?: number): Promise<void> {
    stopped = true;
    for (const source of sources.values()) source.stop(cutoffMs);
    await Promise.all(pending);
  }

  return { setSource, stop };
}
