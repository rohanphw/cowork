export type EditorLayout = "auto" | "focus" | "grid" | "pip";
export type EditorTrackKind = "camera" | "microphone" | "screen" | "screen-audio";
export type BubblePosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";
export type FramePlacement = { x: number; y: number; width: number; height: number };

export type EditorBackdrop = {
  mode: "solid" | "gradient" | "image";
  color: string;
  gradientColor: string;
  angle: number;
  padding: number;
  radius: number;
  shadow: number;
  blur: number;
};

export type SourceTransform = {
  mirrorX: boolean;
  flipY: boolean;
  rotation: 0 | 90 | 180 | 270;
  fit: "auto" | "cover" | "contain";
  zoom: number;
  x: number;
  y: number;
};

export type EditorTrack = {
  id: string;
  kind: EditorTrackKind;
  label: string;
  participantId: string;
  startMs: number;
  durationMs?: number;
  mimeType: string;
  load: () => Promise<Blob>;
};

export type EditorCut = {
  timeMs: number;
  layout: EditorLayout;
  focusTrackId?: string;
  focusParticipantId?: string;
  hideNames?: boolean;
  zoom?: number;
  bubblePosition?: BubblePosition;
  placements?: Record<string, FramePlacement>;
};

export type EditorProject = {
  id: string;
  title: string;
  durationMs: number;
  tracks: EditorTrack[];
  cuts?: EditorCut[];
};

export type EditorEdit = {
  startMs: number;
  endMs: number | null;
  cuts: EditorCut[];
  volume: Record<string, number>;
  backdrop: EditorBackdrop;
  transforms: Record<string, SourceTransform>;
};

export const defaultCut: EditorCut = { timeMs: 0, layout: "auto", zoom: 1, bubblePosition: "bottom-right" };
export const defaultBackdrop: EditorBackdrop = { mode: "solid", color: "#151514", gradientColor: "#565664", angle: 135, padding: 4.6, radius: 1.4, shadow: 0, blur: 0 };
export const defaultTransform: SourceTransform = { mirrorX: false, flipY: false, rotation: 0, fit: "auto", zoom: 1, x: 0, y: 0 };

export function sourceTransformKey(track: EditorTrack) {
  return `${track.participantId}:${track.kind}`;
}

export function isAudio(kind: EditorTrackKind) {
  return kind === "microphone" || kind === "screen-audio";
}

export function timelineDuration(project: EditorProject) {
  return Math.max(
    0,
    project.durationMs,
    ...project.tracks.map((track) => track.startMs + (track.durationMs ?? 0)),
  );
}

export function initialEdit(project: EditorProject): EditorEdit {
  const cuts = [...(project.cuts ?? [])].sort((a, b) => a.timeMs - b.timeMs);
  if (cuts[0]?.timeMs !== 0) cuts.unshift(defaultCut);
  return { startMs: 0, endMs: null, cuts, volume: {}, backdrop: defaultBackdrop, transforms: {} };
}

export function currentCut(cuts: EditorCut[], timeMs: number) {
  return cuts.findLast((cut) => cut.timeMs <= timeMs) ?? defaultCut;
}

export function formatTime(milliseconds: number, precise = false) {
  const seconds = Math.floor(Math.max(0, milliseconds) / 1000);
  const minutes = Math.floor(seconds / 60);
  const prefix = minutes >= 60 ? `${Math.floor(minutes / 60)}:` : "";
  const basic = `${prefix}${String(minutes % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  return precise ? `${basic}.${Math.floor((Math.max(0, milliseconds) % 1000) / 100)}` : basic;
}
