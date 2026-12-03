import { drawComposite } from "./compositor";
import { exportFormats, exportSize, type ExportFormat, type ExportResolution, type OutputAspect } from "./export-settings";
import { loadSource, prepareSources, syncSources, type MediaSource } from "./media";
import { isAudio, type EditorEdit, type EditorTrack } from "./model";

export type ExportedVideo = { blob: Blob; extension: "mp4" | "webm"; release: () => Promise<void> };

type ExportOutput = {
  write: (chunk: Blob) => Promise<void>;
  finish: (type: string) => Promise<Blob>;
  release: () => Promise<void>;
};

function mimeTypes(format: ExportFormat, hasAudio: boolean, resolution: ExportResolution) {
  const highResolution = resolution === "4K" || resolution === "1440p";
  if (format === "MP4") {
    const audio = hasAudio ? ",mp4a.40.2" : "";
    const profile = highResolution ? "avc1.640033" : "avc1.42002a";
    return [`video/mp4;codecs=${profile}${audio}`, `video/mp4;codecs=avc1.420034${audio}`, "video/mp4"];
  }
  const audio = hasAudio ? ",opus" : "";
  return [...(highResolution ? [`video/webm;codecs=vp9${audio}`] : []), `video/webm;codecs=vp8${audio}`, "video/webm"];
}

export function supportedExportFormats(hasAudio: boolean, resolution: ExportResolution): ExportFormat[] {
  if (typeof MediaRecorder === "undefined") return [];
  return exportFormats.filter((format) => mimeTypes(format, hasAudio, resolution).some((mimeType) => MediaRecorder.isTypeSupported(mimeType)));
}

async function exportOutput(): Promise<ExportOutput> {
  if (navigator.storage?.getDirectory) {
    const root = await navigator.storage.getDirectory().catch(() => null);
    if (root) {
      const name = `cowork-export-${crypto.randomUUID()}.tmp`;
      const file = await root.getFileHandle(name, { create: true });
      try {
        if (typeof file.createWritable === "function") {
          const writer = await file.createWritable();
          return {
            write: (chunk) => writer.write(chunk),
            finish: async (type) => {
              await writer.close();
              const result = await file.getFile();
              return result.slice(0, result.size, type);
            },
            release: async () => {
              await writer.abort().catch(() => {});
              await root.removeEntry(name).catch(() => {});
            },
          };
        }
        await root.removeEntry(name).catch(() => {});
      } catch (error) {
        await root.removeEntry(name).catch(() => {});
        throw error;
      }
    }
  }
  const chunks: Blob[] = [];
  return {
    write: async (chunk) => { chunks.push(chunk); },
    finish: async (type) => new Blob(chunks, { type }),
    release: async () => { chunks.length = 0; },
  };
}

export async function exportVideo({
  tracks, edit, endMs, resolution, format = "MP4", aspect = "landscape", backgroundImage, signal, onProgress,
}: {
  tracks: EditorTrack[];
  edit: EditorEdit;
  endMs: number;
  resolution: ExportResolution;
  format?: ExportFormat;
  aspect?: OutputAspect;
  backgroundImage?: ImageBitmap;
  signal: AbortSignal;
  onProgress: (progress: number) => void;
}): Promise<ExportedVideo> {
  const sources: MediaSource[] = [];
  const audioTracks = tracks.some((track) => isAudio(track.kind));
  const canvas = document.createElement("canvas");
  const size = exportSize(resolution, aspect);
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d", { alpha: false });
  const durationMs = endMs - edit.startMs;
  if (!context || !canvas.captureStream || !supportedExportFormats(audioTracks, resolution).length) {
    throw new Error("This browser can’t export video. Open this project in desktop Chrome or Edge.");
  }
  if (durationMs <= 0) throw new Error("Choose a trim range before exporting.");
  const fallback = resolution === "4K" ? "Try 1440p or change the format." : resolution === "720p" ? "Try changing the format or using desktop Chrome or Edge." : "Try a lower resolution or change the format.";
  const encoderError = () => new Error(`This browser couldn’t encode ${resolution} ${format}. ${fallback}`);

  const audioContext = audioTracks ? new AudioContext() : null;
  let videoStream: MediaStream;
  try {
    videoStream = canvas.captureStream(30);
  } catch {
    await audioContext?.close().catch(() => {});
    throw encoderError();
  }
  const exportController = new AbortController();
  const abort = () => exportController.abort(signal.reason);
  const visibilityChanged = () => {
    if (document.hidden) exportController.abort(new Error("Export stopped when the tab was hidden. Keep Cowork visible and try again."));
  };
  signal.addEventListener("abort", abort, { once: true });
  document.addEventListener("visibilitychange", visibilityChanged);
  if (signal.aborted) abort();
  visibilityChanged();
  let output: ExportOutput | undefined;
  let finished = false;
  try {
    if (audioContext) await audioContext.resume();
    exportController.signal.throwIfAborted();
    const loaded = await Promise.allSettled(tracks.map((track) => loadSource(track, exportController.signal)));
    for (const source of loaded) {
      if (source.status === "fulfilled") sources.push(source.value);
    }
    exportController.signal.throwIfAborted();
    const invalidIndex = loaded.findIndex((source) => source.status === "rejected");
    if (invalidIndex !== -1) throw new Error(`Couldn’t open ${tracks[invalidIndex].label} for export.`);

    if (audioContext) {
      const destination = audioContext.createMediaStreamDestination();
      const compressor = audioContext.createDynamicsCompressor();
      compressor.connect(destination);
      for (const source of sources.filter(({ track }) => isAudio(track.kind))) {
        const input = audioContext.createMediaElementSource(source.element);
        const gain = audioContext.createGain();
        gain.gain.value = edit.volume[source.track.id] ?? 1;
        input.connect(gain).connect(compressor);
      }
      for (const track of destination.stream.getAudioTracks()) videoStream.addTrack(track);
    }

    output = await exportOutput();
    const sink = output;
    await prepareSources(sources, edit.startMs, exportController.signal);
    drawComposite(context, sources, edit, edit.startMs, backgroundImage);
    exportController.signal.throwIfAborted();

    let recorder: MediaRecorder | undefined;
    for (const mimeType of mimeTypes(format, audioTracks, resolution)) {
      if (!MediaRecorder.isTypeSupported(mimeType)) continue;
      try {
        const candidate = new MediaRecorder(videoStream, { mimeType, videoBitsPerSecond: size.bitrate, audioBitsPerSecond: 192_000 });
        candidate.start(750);
        recorder = candidate;
        break;
      } catch {
        // Some browsers advertise a format that their current encoder configuration cannot open.
      }
    }
    if (!recorder) throw encoderError();
    const type = recorder.mimeType;
    let writes = Promise.resolve();
    let writeError: unknown;
    let frameId = 0;
    const internalSignal = exportController.signal;
    await new Promise<void>((resolve, reject) => {
      const stop = () => {
        if (recorder.state !== "inactive") recorder.stop();
      };
      const cleanup = () => {
        cancelAnimationFrame(frameId);
        internalSignal.removeEventListener("abort", cancel);
        sources.forEach((source) => source.element.pause());
      };
      const cancel = () => {
        cleanup();
        stop();
        reject(internalSignal.reason);
      };
      recorder.ondataavailable = ({ data }) => {
        if (!data.size || internalSignal.aborted) return;
        writes = writes.then(() => sink.write(data)).catch((error: unknown) => {
          writeError = error;
          stop();
        });
      };
      recorder.onerror = () => {
        cleanup();
        stop();
        reject(encoderError());
      };
      recorder.onstop = () => { cleanup(); resolve(); };
      internalSignal.addEventListener("abort", cancel, { once: true });
      const started = performance.now();
      const frame = (now: number) => {
        const elapsed = Math.max(0, now - started);
        if (elapsed >= durationMs) {
          onProgress(1);
          stop();
          return;
        }
        const at = edit.startMs + elapsed;
        syncSources(sources, at, true);
        drawComposite(context, sources, edit, at, backgroundImage);
        onProgress(elapsed / durationMs);
        frameId = requestAnimationFrame(frame);
      };
      frame(started);
    }).finally(() => writes);
    if (writeError) throw writeError;
    const blob = await sink.finish(type);
    if (!blob.size) throw encoderError();
    finished = true;
    return { blob, extension: type.startsWith("video/mp4") ? "mp4" : "webm", release: sink.release };
  } finally {
    signal.removeEventListener("abort", abort);
    document.removeEventListener("visibilitychange", visibilityChanged);
    for (const media of sources) media.dispose();
    for (const track of videoStream.getTracks()) track.stop();
    if (audioContext) await audioContext.close().catch(() => {});
    if (!finished) await output?.release();
  }
}
