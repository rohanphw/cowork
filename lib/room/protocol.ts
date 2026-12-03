export const ROOM_SOURCES = ["camera", "microphone", "screen", "screenAudio"] as const;
export type RoomSource = (typeof ROOM_SOURCES)[number];
export type RoomRole = "host" | "guest";

export const SOURCE_KIND: Record<RoomSource, "audio" | "video"> = {
  camera: "video",
  microphone: "audio",
  screen: "video",
  screenAudio: "audio",
};

export interface RoomParticipant {
  id: string;
  name: string;
  role: RoomRole;
  status: "pending" | "approved";
  connectionVersion: number;
  sources: RoomSource[];
}

export interface RoomSnapshot {
  code: string;
  hostId: string;
  expiresAt: number;
  serverTime: number;
  participants: RoomParticipant[];
}

export interface RoomCredentials {
  code: string;
  token: string;
}

export type RoomSignal =
  | { kind: "description"; description: RTCSessionDescriptionInit }
  | { kind: "candidate"; candidate: RTCIceCandidateInit };

export type RoomEvent =
  | { id: number; kind: "signal"; from: string; fromVersion: number; signal: RoomSignal }
  | { id: number; kind: "control"; from: string; data: unknown };

export interface RoomSession {
  code: string;
  participantId: string;
  hostId: string;
  role: RoomRole;
  token: string;
  connectionVersion: number;
  snapshot: RoomSnapshot;
}

export interface RoomPoll {
  snapshot: RoomSnapshot;
  events: RoomEvent[];
  iceServers?: RTCIceServer[];
}

export function normalizeRoomCode(code: string) {
  return code.toUpperCase().replace(/[\s-]/g, "");
}
