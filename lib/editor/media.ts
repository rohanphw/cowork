import { isAudio, type EditorTrack } from "./model";

export type MediaSource = {
  track: EditorTrack;
  element: HTMLAudioElement | HTMLVideoElement;
  dispose: () => void;
  playPending: boolean;
  playBlocked: boolean;
};

function waitForMedia(element: HTMLMediaElement, event: "loadeddata" | "seeked", signal?: AbortSignal) {
  if ((event === "loadeddata" && element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) || (event === "seeked" && !element.seeking)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => fail(new Error("The browser could not read this source in time.")), 8_000);
    const cleanup = () => {
      window.clearTimeout(timeout);
      element.removeEventListener(event, ready);
      element.removeEventListener("error", decodeError);
      signal?.removeEventListener("abort", abort);
    };
    function ready() { cleanup(); resolve(); }
    function fail(error: unknown) { cleanup(); reject(error); }
    function decodeError() { fail(new Error("The browser could not decode this source.")); }
    function abort() { fail(signal?.reason); }
    element.addEventListener(event, ready, { once: true });
    element.addEventListener("error", decodeError, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    if (element.error) decodeError();
  });
}

export async function loadSource(track: EditorTrack, signal?: AbortSignal): Promise<MediaSource> {
  const blob = await track.load();
  signal?.throwIfAborted();
  if (!blob.size) throw new Error(`The ${track.label} source is empty.`);
  const element = document.createElement(isAudio(track.kind) ? "audio" : "video");
  const url = URL.createObjectURL(blob);
  const dispose = () => {
    element.pause();
    element.removeAttribute("src");
    element.load();
    URL.revokeObjectURL(url);
  };
  try {
    element.preload = "auto";
    if (element instanceof HTMLVideoElement) {
      element.playsInline = true;
      element.muted = true;
    }
    element.src = url;
    await waitForMedia(element, "loadeddata", signal);
    return { track, element, dispose, playPending: false, playBlocked: false };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function sourceTime(source: MediaSource, timeMs: number): number | null {
  const elapsed = timeMs - source.track.startMs;
  const duration = source.track.durationMs && source.track.durationMs > 0
    ? source.track.durationMs
    : source.element.duration * 1000;
  if (elapsed < 0 || (Number.isFinite(duration) && elapsed >= duration)) return null;
  const seconds = elapsed / 1000;
  if (Number.isFinite(source.element.duration) && source.element.duration > 0) {
    return Math.min(seconds, Math.max(0, source.element.duration - .001));
  }
  return seconds;
}

export async function prepareSources(sources: MediaSource[], timeMs: number, signal?: AbortSignal) {
  await Promise.all(sources.map(async (source) => {
    const seconds = sourceTime(source, timeMs);
    if (seconds === null || Math.abs(source.element.currentTime - seconds) < .005) return;
    source.element.currentTime = seconds;
    await waitForMedia(source.element, "seeked", signal);
  }));
}

export function syncSources(sources: Iterable<MediaSource>, timeMs: number, playing: boolean, volume?: Record<string, number>) {
  for (const source of sources) {
    const { element, track } = source;
    const seconds = sourceTime(source, timeMs);
    if (volume && isAudio(track.kind)) element.volume = volume[track.id] ?? 1;
    if (seconds === null) {
      if (!element.paused) element.pause();
      continue;
    }
    if (!playing && !element.paused) element.pause();
    const seekThreshold = playing && !element.paused ? .30 : .012;
    if ((!playing || !element.seeking) && Math.abs(element.currentTime - seconds) > seekThreshold) element.currentTime = seconds;
    if (playing && element.paused && !source.playPending && !source.playBlocked) {
      source.playPending = true;
      void element.play().catch((error: unknown) => {
        source.playBlocked = error instanceof DOMException && error.name === "NotAllowedError";
      }).finally(() => { source.playPending = false; });
    }
  }
}
