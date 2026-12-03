import type { RecordingProject } from "@/lib/recording";
import type { RoomCredentials } from "@/lib/room/protocol";

const sessionKey = "cowork.room";

export type Layout = "auto" | "focus" | "grid" | "pip";
export type StudioMode = "host" | "join" | "projects" | "solo";
export type StudioCut = { timeMs: number; layout: Layout; focusPeerId?: string };

export type LocalProject = RecordingProject & {
  owner?: "host" | "guest";
  cuts?: StudioCut[];
  guestIds?: string[];
};

export type RoomCommand =
  | { type: "start"; id: string; startedAt: number; title: string }
  | { type: "stop"; id: string; durationMs: number }
  | { type: "layout"; layout: Layout; focusPeerId?: string };

type Session = { credentials: RoomCredentials; projectId?: string };

const savedRoomKey = (code: string) => `cowork.rejoin.${code.toUpperCase().replace(/[\s-]/g, "")}`;

export function getSession(): Session | undefined {
  try {
    const stored = sessionStorage.getItem(sessionKey);
    return stored ? JSON.parse(stored) as Session : undefined;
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
    if (saved.expiresAt > Date.now()) return saved;
    localStorage.removeItem(key);
  } catch {
    return undefined;
  }
}

export function removeGuestSession(code: string) {
  try { localStorage.removeItem(savedRoomKey(code)); } catch {}
}

export function readCommand(data: unknown): RoomCommand | null {
  if (!data || typeof data !== "object") return null;
  const command = data as Record<string, unknown>;
  if (command.type === "layout" && (command.layout === "auto" || command.layout === "focus" || command.layout === "grid" || command.layout === "pip")) {
    return { type: "layout", layout: command.layout, focusPeerId: typeof command.focusPeerId === "string" ? command.focusPeerId : undefined };
  }
  if (typeof command.id !== "string" || !/^[a-f0-9-]{36}$/i.test(command.id)) return null;
  if (command.type === "start" && typeof command.startedAt === "number" && Number.isFinite(command.startedAt) && typeof command.title === "string") {
    return { type: "start", id: command.id, startedAt: command.startedAt, title: command.title };
  }
  if (command.type === "stop" && typeof command.durationMs === "number" && Number.isFinite(command.durationMs) && command.durationMs >= 0) {
    return { type: "stop", id: command.id, durationMs: command.durationMs };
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
