import type { RecordingProject } from "@/lib/recording";
import type { RoomCredentials } from "@/lib/room/protocol";
import type { Device } from "./useLocalSources";

const sessionKey = "cowork.room";

export type Layout = "auto" | "focus" | "grid" | "pip";
export type StudioMode = "host" | "join" | "solo";
export type StudioStage = { layout: Layout; focusPeerId?: string; hideNames?: boolean };
type StudioCut = StudioStage & { timeMs: number };
export type CaptureTiming = { at: number; elapsedMs: number; paused: boolean };

export type LocalProject = RecordingProject & {
  owner?: "host" | "guest";
  cuts?: StudioCut[];
  guestIds?: string[];
  capture?: CaptureTiming;
};

export type RoomCommand =
  | { type: "start"; id: string; startedAt: number; title: string; capture?: CaptureTiming }
  | { type: "capture"; id: string; capture: CaptureTiming }
  | { type: "stop"; id: string; durationMs: number; at?: number }
  | ({ type: "layout" } & StudioStage);

export type CaptureControl = Extract<RoomCommand, { type: "capture" | "stop" }>;
export type Session = { credentials: RoomCredentials; projectId?: string; captureIncomplete?: boolean; devices?: Device[]; intent?: CaptureControl; stage?: StudioStage };

export function matchesSavedRoom(project: LocalProject, connection: { role: "host" | "guest"; code: string; participantId: string }) {
  if (project.owner && project.owner !== connection.role) return false;
  // For legacy takes the authenticated, browser-saved session is the only binding.
  return !project.roomSession || (project.roomSession.code === connection.code && project.roomSession.participantId === connection.participantId);
}

function readSession(value: unknown): Session | undefined {
  if (!value || typeof value !== "object") return;
  const saved = value as Partial<Session>;
  const auth = saved.credentials;
  if (!auth || typeof auth.code !== "string" || !/^[2-9A-HJ-NP-Z]{8}$/.test(auth.code)
    || typeof auth.token !== "string" || !/^[0-9a-f]{64}$/.test(auth.token)) return;
  const intent = readCommand(saved.intent);
  const stage = readCommand({ ...saved.stage, type: "layout" });
  return {
    credentials: { code: auth.code, token: auth.token, connectionVersion: Number.isSafeInteger(auth.connectionVersion) ? auth.connectionVersion : undefined },
    projectId: typeof saved.projectId === "string" ? saved.projectId : undefined,
    captureIncomplete: saved.captureIncomplete === true,
    devices: Array.isArray(saved.devices) ? saved.devices.filter((d) => d === "camera" || d === "microphone" || d === "screen") : undefined,
    intent: intent?.type === "capture" || intent?.type === "stop" ? intent : undefined,
    stage: stage?.type === "layout" ? stage : undefined,
  };
}

const savedRoomKey = (code: string) => `cowork.rejoin.${code.toUpperCase().replace(/[\s-]/g, "")}`;

export function getSession(): Session | undefined {
  try {
    const stored = sessionStorage.getItem(sessionKey);
    return stored ? readSession(JSON.parse(stored)) : undefined;
  } catch {
    return undefined;
  }
}

export function setSession(session?: Session) {
  try {
    if (session) sessionStorage.setItem(sessionKey, JSON.stringify(session));
    else sessionStorage.removeItem(sessionKey);
  } catch {
    // A blocked session store only disables reconnecting after a reload.
  }
}

export function saveGuestSession(session: Session, expiresAt: number) {
  try {
    if (newerGuestSession(session.credentials)) return;
    localStorage.setItem(savedRoomKey(session.credentials.code), JSON.stringify({ ...session, expiresAt }));
  } catch {
    // Reopening still works from the original tab's session storage.
  }
}

export function getGuestSession(code: string): Session | undefined {
  try {
    const key = savedRoomKey(code);
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const saved = JSON.parse(raw) as Session & { expiresAt: number };
    const session = readSession(saved);
    if (saved?.expiresAt > Date.now() && session?.credentials.code === code.toUpperCase().replace(/[\s-]/g, "")) return session;
    localStorage.removeItem(key);
  } catch {
    return undefined;
  }
}

function newerGuestSession(credentials: RoomCredentials) {
  const other = getGuestSession(credentials.code)?.credentials;
  return other?.token === credentials.token && (other.connectionVersion ?? 0) > (credentials.connectionVersion ?? 0);
}

export function removeGuestSession(credentials: RoomCredentials) {
  try {
    const saved = getGuestSession(credentials.code)?.credentials;
    if (saved?.token === credentials.token && (saved.connectionVersion ?? 0) <= (credentials.connectionVersion ?? 0)) {
      localStorage.removeItem(savedRoomKey(credentials.code));
    }
  } catch {}
}

function readCaptureTiming(value: unknown): CaptureTiming | undefined {
  if (!value || typeof value !== "object") return;
  const { at, elapsedMs, paused } = value as Record<string, unknown>;
  if (typeof at === "number" && Number.isFinite(at) && typeof elapsedMs === "number"
    && Number.isFinite(elapsedMs) && elapsedMs >= 0 && typeof paused === "boolean") {
    return { at, elapsedMs, paused };
  }
}

export function readCommand(data: unknown): RoomCommand | null {
  if (!data || typeof data !== "object") return null;
  const command = data as Record<string, unknown>;
  if (command.type === "layout" && (command.layout === "auto" || command.layout === "focus" || command.layout === "grid" || command.layout === "pip")) {
    return {
      type: "layout", layout: command.layout, focusPeerId: typeof command.focusPeerId === "string" ? command.focusPeerId : undefined,
      hideNames: command.hideNames === true,
    };
  }
  if (typeof command.id !== "string" || !/^[a-f0-9-]{36}$/i.test(command.id)) return null;
  const capture = readCaptureTiming(command.capture);
  if (command.type === "start" && typeof command.startedAt === "number" && Number.isFinite(command.startedAt) && typeof command.title === "string") {
    return { type: "start", id: command.id, startedAt: command.startedAt, title: command.title, capture };
  }
  if (command.type === "capture" && capture) return { type: "capture", id: command.id, capture };
  if (command.type === "stop" && typeof command.durationMs === "number" && Number.isFinite(command.durationMs) && command.durationMs >= 0) {
    const at = typeof command.at === "number" && Number.isFinite(command.at) ? command.at : undefined;
    return { type: "stop", id: command.id, durationMs: command.durationMs, at };
  }
  return null;
}

export function formatTime(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return [hours, minutes, seconds % 60].map((value) => String(value).padStart(2, "0")).join(":");
}

export function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0]).join("").toUpperCase() || "CW";
}
