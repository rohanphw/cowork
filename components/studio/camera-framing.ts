export type CameraFraming = { zoom: number; x: number; y: number; mirror: boolean };
export const defaultFraming: CameraFraming = { zoom: 1, x: 0, y: 0, mirror: false };
export const framingKey = "cowork.camera-framing";

export function readFraming(): CameraFraming {
  try {
    const value = JSON.parse(localStorage.getItem(framingKey) ?? "null");
    if (value && Number.isFinite(value.zoom) && value.zoom >= 1 && value.zoom <= 3
      && [-1, 0, 1].includes(value.x) && [-1, 0, 1].includes(value.y) && typeof value.mirror === "boolean") return value;
  } catch {}
  return defaultFraming;
}

type FrameStreams = {
  MediaStreamTrackProcessor?: new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<VideoFrame> };
  MediaStreamTrackGenerator?: new (init: { kind: "video" }) => MediaStreamTrack & { writable: WritableStream<VideoFrame> };
};

export function frameCamera(input: MediaStreamTrack, settings: () => CameraFraming, onFailure: () => void) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Camera framing is unavailable in this browser.");
  const draw = (image: VideoFrame | HTMLVideoElement, w: number, h: number) => {
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const { zoom, x, y, mirror } = settings();
    const width = w / zoom;
    const height = h / zoom;
    const left = (w - width) * (1 + (mirror ? -x : x)) / 2;
    const top = (h - height) * (1 + y) / 2;
    ctx.setTransform(mirror ? -1 : 1, 0, 0, 1, mirror ? w : 0, 0);
    ctx.drawImage(image, left, top, width, height, 0, 0, w, h);
  };

  const { MediaStreamTrackProcessor, MediaStreamTrackGenerator } = window as Window & FrameStreams;
  if (MediaStreamTrackProcessor && MediaStreamTrackGenerator && typeof VideoFrame !== "undefined") {
    const source = new MediaStreamTrackProcessor({ track: input });
    const output = new MediaStreamTrackGenerator({ kind: "video" });
    const abort = new AbortController();
    const frames = new TransformStream<VideoFrame, VideoFrame>({
      transform(frame, controller) {
        if (settings().zoom === 1 && !settings().mirror) { controller.enqueue(frame); return; }
        try {
          draw(frame, frame.displayWidth, frame.displayHeight);
          controller.enqueue(new VideoFrame(canvas, { timestamp: frame.timestamp }));
        } finally { frame.close(); }
      },
    });
    void source.readable.pipeThrough(frames).pipeTo(output.writable, { signal: abort.signal })
      .catch(() => { if (!abort.signal.aborted) onFailure(); });
    return { track: output, stop() { abort.abort(); output.stop(); } };
  }

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  const dimensions = input.getSettings();
  canvas.width = dimensions.width ?? 640;
  canvas.height = dimensions.height ?? 480;
  const output = canvas.captureStream(dimensions.frameRate || 30).getVideoTracks()[0];
  let callback = 0;
  let stopped = false;
  function nextFrame() {
    if (stopped) return;
    try {
      if (video.videoWidth && video.videoHeight) draw(video, video.videoWidth, video.videoHeight);
      callback = video.requestVideoFrameCallback(nextFrame);
    } catch { onFailure(); }
  }
  video.srcObject = new MediaStream([input]);
  void video.play().then(nextFrame).catch(() => { if (!stopped) onFailure(); });
  return { track: output, stop() {
    stopped = true;
    if (callback) video.cancelVideoFrameCallback(callback);
    video.pause();
    video.srcObject = null;
    output.stop();
  } };
}
