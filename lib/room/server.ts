import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  normalizeRoomCode,
  ROOM_SOURCES,
  type RoomEvent,
  type RoomParticipant,
  type RoomPoll,
  type RoomSession,
  type RoomSignal,
  type RoomSnapshot,
  type RoomSource,
} from "./protocol";

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const MAX_ROOMS = 200;
const MAX_PARTICIPANTS = 5;
const MAX_EVENTS = 256;
const MAX_BODY = 64 * 1024;
const MAX_EVENT_BYTES = 256 * 1024;
const ROOM_LIFETIME = 4 * 60 * 60 * 1000;
const PENDING_LIFETIME = 5 * 60 * 1000;
const GUEST_GRACE = 20 * 60 * 1000;
const JOIN_WINDOW = 60 * 1000;
const MAX_JOIN_ATTEMPTS = 24;
const MAX_RATE_ENTRIES = 2000;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

type Member = RoomParticipant & {
  token: string;
  lastSeenAt: number;
  events: RoomEvent[];
  nextEventId: number;
};

type Room = {
  code: string;
  hostId: string;
  expiresAt: number;
  members: Map<string, Member>;
};

type RoomState = {
  rooms: Map<string, Room>;
  joinLimits: Map<string, { count: number; expiresAt: number }>;
  rateKey: Buffer;
  lastCleanupAt: number;
  cleanupTimer?: ReturnType<typeof setInterval>;
};

const runtime = globalThis as typeof globalThis & { coworkRoomState?: RoomState };
const state: RoomState = (runtime.coworkRoomState ??= {
  rooms: new Map(),
  joinLimits: new Map(),
  rateKey: randomBytes(32),
  lastCleanupAt: 0,
});
state.cleanupTimer ??= setInterval(() => cleanup(Date.now()), 15_000).unref();

class RouteError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

export function respond(data: unknown, status = 200) {
  return Response.json(data, { status, headers });
}

export async function roomRoute(handle: () => Response | Promise<Response>) {
  try {
    return await handle();
  } catch (error) {
    if (error instanceof RouteError) {
      return respond({ error: error.message }, error.status);
    }
    return respond({ error: "Something went wrong with the room. Try again." }, 500);
  }
}

async function readObject(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new RouteError(400, "A JSON request is required.");
  const decoder = new TextDecoder();
  let size = 0;
  let json = "";

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      void reader.cancel().catch(() => undefined);
      throw new RouteError(413, "This room message is too large.");
    }
    json += decoder.decode(value, { stream: true });
  }

  try {
    const data: unknown = JSON.parse(json + decoder.decode());
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
  } catch {
    // Surface the same response for invalid JSON and non-object payloads.
  }
  throw new RouteError(400, "A valid JSON object is required.");
}

function cleanup(now: number) {
  if (now - state.lastCleanupAt < 15_000) return;
  state.lastCleanupAt = now;
  for (const [code, room] of state.rooms) {
    if (room.expiresAt <= now) {
      state.rooms.delete(code);
      continue;
    }
    pruneGuests(room, now);
  }
  for (const [key, entry] of state.joinLimits) {
    if (entry.expiresAt <= now) state.joinLimits.delete(key);
  }
}

function pruneGuests(room: Room, now: number) {
  for (const [id, member] of room.members) {
    if (member.role === "host") continue;
    const grace = member.status === "pending" ? PENDING_LIFETIME : GUEST_GRACE;
    if (now - member.lastSeenAt > grace) room.members.delete(id);
  }
}

function limitRoomEntry(request: Request, now: number) {
  // A reverse proxy should overwrite x-forwarded-for or append the actual client.
  const address = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "local";
  const key = createHmac("sha256", state.rateKey).update(address).digest("hex");
  const current = state.joinLimits.get(key);
  if (!current || current.expiresAt <= now) {
    if (state.joinLimits.size >= MAX_RATE_ENTRIES && !state.joinLimits.has(key)) {
      throw new RouteError(429, "Too many room requests. Try again in a minute.");
    }
    state.joinLimits.set(key, { count: 1, expiresAt: now + JOIN_WINDOW });
    return;
  }
  if (current.count >= MAX_JOIN_ATTEMPTS) {
    throw new RouteError(429, "Too many room requests. Try again in a minute.");
  }
  current.count += 1;
}

function checkedCode(value: unknown) {
  if (typeof value !== "string" || value.length > 32) {
    throw new RouteError(404, "This room code has expired or does not exist.");
  }
  const code = normalizeRoomCode(value);
  if (code.length !== 8 || [...code].some((character) => !CODE_ALPHABET.includes(character))) {
    throw new RouteError(404, "This room code has expired or does not exist.");
  }
  return code;
}

function findRoom(value: unknown, now: number) {
  const code = checkedCode(value);
  const room = state.rooms.get(code);
  if (!room || room.expiresAt <= now) {
    state.rooms.delete(code);
    throw new RouteError(404, "This room code has expired or does not exist.");
  }
  pruneGuests(room, now);
  return room;
}

function makeMember(name: string, role: "host" | "guest", now: number): Member {
  return {
    id: randomUUID(),
    name,
    role,
    status: role === "host" ? "approved" : "pending",
    connectionVersion: 1,
    sources: [],
    token: randomBytes(32).toString("hex"),
    lastSeenAt: now,
    events: [],
    nextEventId: 1,
  };
}

function snapshot(room: Room, viewer: Member, now: number): RoomSnapshot {
  const participants: RoomParticipant[] = [];
  for (const member of room.members.values()) {
    const visible = viewer.role === "host" || member.id === viewer.id
      || (viewer.status === "approved" && member.status === "approved");
    if (visible) {
      const { id, name, role, status, connectionVersion, sources } = member;
      participants.push({ id, name, role, status, connectionVersion, sources });
    }
  }
  return { code: room.code, hostId: room.hostId, expiresAt: room.expiresAt, serverTime: now, participants };
}

function session(room: Room, member: Member, now: number): RoomSession {
  return {
    code: room.code,
    participantId: member.id,
    hostId: room.hostId,
    role: member.role,
    token: member.token,
    connectionVersion: member.connectionVersion,
    snapshot: snapshot(room, member, now),
  };
}

function requireMember(request: Request, room: Room) {
  const token = request.headers.get("Authorization")?.match(/^Bearer ([0-9a-f]+)$/)?.[1];
  if (!token || !TOKEN_PATTERN.test(token)) throw new RouteError(401, "A room invitation is required.");
  const member = [...room.members.values()].find((candidate) => candidate.token === token);
  if (!member) throw new RouteError(403, "You no longer have access to this room.");
  return member;
}

function requireVersion(request: Request, member: Member) {
  if (request.headers.get("X-Cowork-Connection") !== String(member.connectionVersion)) {
    throw new RouteError(409, "This room is open in another tab.");
  }
}

function requireHost(member: Member) {
  if (member.role !== "host") throw new RouteError(403, "Only the host can do that.");
}

function enqueue(member: Member, event: Omit<Extract<RoomEvent, { kind: "control" }>, "id"> | Omit<Extract<RoomEvent, { kind: "signal" }>, "id">) {
  member.events.push({ ...event, id: member.nextEventId++ });
  let bytes = 0;
  let keepFrom = member.events.length;
  while (keepFrom > 0 && member.events.length - keepFrom < MAX_EVENTS) {
    bytes += Buffer.byteLength(JSON.stringify(member.events[keepFrom - 1]));
    if (bytes > MAX_EVENT_BYTES) break;
    keepFrom -= 1;
  }
  if (keepFrom > 0) member.events.splice(0, keepFrom);
}

function iceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [];
  const stun = process.env.COWORK_STUN_URLS ?? "";
  const stunUrls = stun.split(",").map((url) => url.trim()).filter(Boolean);
  if (stunUrls.length) servers.push({ urls: stunUrls });
  const turnUrls = process.env.COWORK_TURN_URLS?.split(",").map((url) => url.trim()).filter(Boolean);
  const secret = process.env.COWORK_TURN_SECRET;
  if (turnUrls?.length && secret) {
    const username = `${Math.floor((Date.now() + ROOM_LIFETIME + JOIN_WINDOW) / 1000)}:${randomUUID()}`;
    const credential = createHmac("sha1", secret).update(username).digest("base64");
    servers.push({ urls: turnUrls, username, credential });
  }
  return servers;
}

function displayName(input: unknown) {
  const name = typeof input === "string" ? input.trim().replace(/\s+/g, " ") : "";
  if (!name || name.length > 40 || /[\u0000-\u001F\u007F]/.test(name)) {
    throw new RouteError(400, "Enter a display name between 1 and 40 characters.");
  }
  return name;
}

export async function enterRoom(request: Request) {
  const now = Date.now();
  cleanup(now);
  limitRoomEntry(request, now);
  const data = await readObject(request);
  const name = displayName(data.name);

  if (data.action === "create") {
    if (state.rooms.size >= MAX_ROOMS) throw new RouteError(503, "Cowork is at capacity. Try again shortly.");
    let code: string;
    do {
      code = Array.from(randomBytes(8), (value) => CODE_ALPHABET[value & 31]).join("");
    } while (state.rooms.has(code));

    const host = makeMember(name, "host", now);
    const room: Room = {
      code,
      hostId: host.id,
      expiresAt: now + ROOM_LIFETIME,
      members: new Map([[host.id, host]]),
    };
    state.rooms.set(code, room);
    return respond(session(room, host, now), 201);
  }

  if (data.action === "join") {
    const room = findRoom(data.code, now);
    if (room.members.size >= MAX_PARTICIPANTS) {
      throw new RouteError(409, "This room already has four guests or requests to join.");
    }
    const guest = makeMember(name, "guest", now);
    room.members.set(guest.id, guest);
    return respond(session(room, guest, now), 201);
  }

  throw new RouteError(400, "Choose whether to create or join a room.");
}

export function pollRoom(request: Request, code: string) {
  const now = Date.now();
  const room = findRoom(code, now);
  const member = requireMember(request, room);
  requireVersion(request, member);
  member.lastSeenAt = now;

  const params = new URL(request.url).searchParams;
  const after = Number(params.get("after") ?? "0");
  if (!Number.isSafeInteger(after) || after < 0 || after >= member.nextEventId) {
    throw new RouteError(400, "Invalid room event cursor.");
  }
  const firstEvent = member.events[0];
  if (firstEvent && firstEvent.id > after + 1) {
    throw new RouteError(409, "This room connection needs to rejoin.");
  }
  member.events = member.events.filter((event) => event.id > after);

  const result: RoomPoll = { snapshot: snapshot(room, member, now), events: member.events };
  if (params.get("ice") === "1" && member.status === "approved") {
    result.iceServers = iceServers();
  }
  return respond(result);
}

export async function actInRoom(request: Request, code: string) {
  const data = await readObject(request);
  const now = Date.now();
  const room = findRoom(code, now);
  const member = requireMember(request, room);

  if (data.action === "resume") {
    member.lastSeenAt = now;
    member.connectionVersion += 1;
    member.sources = [];
    member.events = [];
    member.nextEventId = 1;
    return respond(session(room, member, now));
  }

  requireVersion(request, member);
  member.lastSeenAt = now;

  switch (data.action) {
    case "rename": {
      member.name = displayName(data.name);
      return respond(snapshot(room, member, now));
    }
    case "leave": {
      if (member.role === "host") state.rooms.delete(room.code);
      else room.members.delete(member.id);
      return respond({ ok: true });
    }
    case "approve":
    case "deny": {
      requireHost(member);
      const target = typeof data.id === "string" ? room.members.get(data.id) : undefined;
      if (!target || target.role !== "guest") throw new RouteError(404, "That guest has left the room.");
      if (data.action === "approve") target.status = "approved";
      else room.members.delete(target.id);
      return respond({ ok: true });
    }
    case "sources": {
      if (member.status !== "approved") throw new RouteError(403, "Wait for the host to let you in.");
      if (!Array.isArray(data.sources) || data.sources.length > ROOM_SOURCES.length
        || !data.sources.every((source) => ROOM_SOURCES.includes(source as RoomSource))) {
        throw new RouteError(400, "Invalid source list.");
      }
      if (data.sources.includes("screenAudio") && !data.sources.includes("screen")) {
        throw new RouteError(400, "Screen audio requires an active screen share.");
      }
      if (data.sources.includes("screen") && [...room.members.values()].some(
        (other) => other !== member && other.sources.includes("screen"),
      )) {
        throw new RouteError(423, "Someone is already sharing their screen.");
      }
      member.sources = [...new Set(data.sources as RoomSource[])];
      return respond({ ok: true });
    }
    case "signal": {
      if (member.status !== "approved") throw new RouteError(403, "Wait for the host to let you in.");
      const target = typeof data.to === "string" ? room.members.get(data.to) : undefined;
      if (!target || target === member || target.status !== "approved") {
        throw new RouteError(404, "That participant is unavailable.");
      }
      if (data.toVersion !== target.connectionVersion) {
        throw new RouteError(409, "That participant has reconnected.");
      }
      const signal = validateSignal(data.signal);
      enqueue(target, { kind: "signal", from: member.id, fromVersion: member.connectionVersion, signal });
      return respond({ ok: true });
    }
    case "control": {
      requireHost(member);
      if (!data.data || typeof data.data !== "object" || JSON.stringify(data.data).length > 4096) {
        throw new RouteError(400, "Invalid studio control message.");
      }
      for (const target of room.members.values()) {
        if (target !== member && target.status === "approved") {
          enqueue(target, { kind: "control", from: member.id, data: data.data });
        }
      }
      return respond({ ok: true });
    }
    default:
      throw new RouteError(400, "Unknown room action.");
  }
}

function validateSignal(value: unknown): RoomSignal {
  if (value && typeof value === "object") {
    const signal = value as Partial<RoomSignal>;
    if (signal.kind === "description") {
      const description = signal.description;
      if (description && (description.type === "offer" || description.type === "answer")
        && typeof description.sdp === "string" && description.sdp.length <= 48_000) {
        return { kind: "description", description: { type: description.type, sdp: description.sdp } };
      }
    }

    if (signal.kind === "candidate") {
      const candidate = signal.candidate;
      if (candidate && typeof candidate.candidate === "string" && candidate.candidate.length <= 2048
        && (candidate.sdpMid == null || (typeof candidate.sdpMid === "string" && candidate.sdpMid.length < 64))
        && (candidate.sdpMLineIndex == null || (Number.isInteger(candidate.sdpMLineIndex) && candidate.sdpMLineIndex >= 0))
        && (candidate.usernameFragment == null || (typeof candidate.usernameFragment === "string" && candidate.usernameFragment.length < 128))) {
        return {
          kind: "candidate",
          candidate: {
            candidate: candidate.candidate,
            sdpMid: candidate.sdpMid,
            sdpMLineIndex: candidate.sdpMLineIndex,
            usernameFragment: candidate.usernameFragment,
          },
        };
      }
    }
  }
  throw new RouteError(400, "Invalid browser connection message.");
}
