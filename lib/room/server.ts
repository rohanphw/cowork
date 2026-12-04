import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  MAX_PARTICIPANTS,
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
import { RoomStoreUnavailable, sharedRoomStore, type RoomMember as Member, type StoredRoom as Room } from "./shared-store";

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const MAX_ROOMS = 200;
const MAX_PENDING_REQUESTS = 8;
const MAX_EVENTS = 256;
const MAX_BODY = 64 * 1024;
const MAX_EVENT_BYTES = 256 * 1024;
const ROOM_LIFETIME = 4 * 60 * 60 * 1000;
const END_NOTICE_LIFETIME = 60_000;
const PENDING_LIFETIME = 5 * 60 * 1000;
const GUEST_GRACE = 20 * 60 * 1000;
const HEARTBEAT_INTERVAL = 15_000;
const MEMBER_OFFLINE_AFTER = 90_000;
const JOIN_WINDOW = 60 * 1000;
const MAX_JOIN_ATTEMPTS = 24;
const MAX_RATE_ENTRIES = 2000;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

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
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
};

function respond(data: unknown, status = 200) {
  return Response.json(data, { status, headers });
}

export async function roomRoute(handle: () => Response | Promise<Response>) {
  try {
    return await handle();
  } catch (error) {
    if (error instanceof RouteError) {
      return respond({ error: error.message, code: error.code }, error.status);
    }
    if (error instanceof RoomStoreUnavailable) {
      return respond({ error: "Room signaling is temporarily unavailable. Try again shortly." }, 503);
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
    if (member.status === "pending") {
      // Existing waiting-room records predate the absolute deadline.
      member.pendingUntil ??= member.lastSeenAt + 2 * PENDING_LIFETIME;
      if (now >= member.pendingUntil || now - member.lastSeenAt > PENDING_LIFETIME) room.members.delete(id);
    } else if (now - member.lastSeenAt > GUEST_GRACE) {
      room.members.delete(id);
    }
  }
}

async function limitRoomEntry(request: Request, now: number) {
  // A reverse proxy should overwrite x-forwarded-for or append the actual client.
  const address = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "local";
  const shared = sharedRoomStore();
  if (shared) {
    if (await shared.allowEntry(address, now, MAX_JOIN_ATTEMPTS, MAX_RATE_ENTRIES, JOIN_WINDOW)) return;
    throw new RouteError(429, "Too many room requests. Try again in a minute.");
  }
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

async function withRoom(value: unknown, handle: (room: Room, close: () => void, now: number) => Response) {
  const code = checkedCode(value);
  const handleOpenRoom = (room: Room, close: () => void, now: number) => {
    if (room.ended) throw new RouteError(404, "The host ended this room.");
    pruneGuests(room, now);
    return handle(room, close, now);
  };
  const shared = sharedRoomStore();
  if (shared) {
    const result = await shared.change(code, handleOpenRoom);
    if (result) return result;
    throw new RouteError(404, "This room code has expired or does not exist.");
  }
  const now = Date.now();
  const room = state.rooms.get(code);
  if (!room || room.expiresAt <= now) {
    state.rooms.delete(code);
    throw new RouteError(404, "This room code has expired or does not exist.");
  }
  return handleOpenRoom(room, () => { state.rooms.delete(code); }, now);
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
    ...(role === "guest" && { pendingUntil: now + 2 * PENDING_LIFETIME }),
    events: [],
    nextEventId: 1,
  };
}

function hostAbsentFor(room: Room, now: number) {
  return now - (room.members.get(room.hostId)?.lastSeenAt ?? 0);
}

function requireAcceptingGuests(room: Room, now: number) {
  if (hostAbsentFor(room, now) >= PENDING_LIFETIME) {
    throw new RouteError(410, "The host is offline. Try the invite again when they return.");
  }
}

function snapshot(room: Room, viewer: Member, now: number): RoomSnapshot {
  const participants: RoomParticipant[] = [];
  for (const member of room.members.values()) {
    const visible = viewer.role === "host" || member.id === viewer.id
      || (viewer.status === "approved" && member.status === "approved");
    if (visible) {
      const { id, name, role, status, connectionVersion, sources } = member;
      participants.push({ id, name, role, status, connectionVersion, sources,
        online: now - member.lastSeenAt < MEMBER_OFFLINE_AFTER, supportsIceRestartRequest: member.supportsIceRestartRequest });
    }
  }
  return { code: room.code, hostId: room.hostId, expiresAt: room.expiresAt, serverTime: now, hostOnline: hostAbsentFor(room, now) < MEMBER_OFFLINE_AFTER, participants };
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

function memberToken(request: Request) {
  const token = request.headers.get("Authorization")?.match(/^Bearer ([0-9a-f]+)$/)?.[1];
  if (!token || !TOKEN_PATTERN.test(token)) throw new RouteError(401, "A room invitation is required.");
  return token;
}

function requireMember(token: string, room: Room) {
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

// Limits forwarded work per member while allowing an initial burst of ICE candidates for all four peers.
function chargeSignaling(member: Member, now: number, bytes: number) {
  const cost = 1 + Math.floor(bytes / 4096);
  const bucket = member.signalingBudget;
  const available = bucket ? Math.min(160, bucket.remaining + Math.max(0, now - bucket.at) / 50) : 160;
  if (available < cost) throw new RouteError(429, "Too many room messages. Try again shortly.");
  member.signalingBudget = { remaining: available - cost, at: now };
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

function iceUrls(raw: string | undefined, relay: boolean) {
  const urls: string[] = [];
  let invalid = false;
  for (const url of (raw ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    // ICE uses an opaque host:port URI, not the //authority syntax of an HTTP URL.
    const match = /^(stun|turn|turns):(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::([0-9]+))?(?:\?transport=(udp|tcp))?$/i.exec(url);
    if (!match || (relay !== (match[1].toLowerCase() !== "stun")) || (!relay && match[4])
      || (match[3] && Number(match[3]) === 0) || !URL.canParse(`https://${match[2]}:${match[3] ?? 3478}`)) invalid = true;
    else urls.push(url);
  }
  return { urls, invalid };
}

function iceServers(room: Room, member: Member) {
  const servers: RTCIceServer[] = [];
  const stun = iceUrls(process.env.COWORK_STUN_URLS, false);
  if (stun.urls.length) servers.push({ urls: stun.urls });
  const turn = iceUrls(process.env.COWORK_TURN_URLS, true);
  const turnUrls = turn.urls;
  const secret = process.env.COWORK_TURN_SECRET;
  if (turnUrls?.length && secret) {
    const username = `${Math.ceil(room.expiresAt / 1000)}:${member.id}`;
    const credential = createHmac("sha1", secret).update(username).digest("base64");
    servers.push({ urls: turnUrls, username, credential });
  }
  return { iceServers: servers, iceConfigInvalid: stun.invalid || turn.invalid || Boolean(turnUrls.length) !== Boolean(secret) };
}

function displayName(input: unknown) {
  const name = typeof input === "string" ? input.trim().replace(/\s+/g, " ") : "";
  if (!name || name.length > 40 || /[\u0000-\u001F\u007F]/.test(name)) {
    throw new RouteError(400, "Enter a display name between 1 and 40 characters.");
  }
  return name;
}

function replayCreation(room: Room, requestId: string, now: number) {
  const host = room.members.get(room.hostId);
  if (host?.createRequestId !== requestId || room.ended || room.expiresAt <= now) return;
  if (host.connectionVersion !== 1) throw new RouteError(409, "This room was already reopened in another tab.");
  return respond(session(room, host, now));
}

function requireJsonRequest(request: Request) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site === "same-site" || site === "cross-site") throw new RouteError(403, "Room requests must come from this origin.");
  if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new RouteError(415, "Room requests require application/json.");
  }
}

export async function enterRoom(request: Request) {
  requireJsonRequest(request);
  const shared = sharedRoomStore();
  if (!shared) cleanup(Date.now());
  await limitRoomEntry(request, Date.now());
  const data = await readObject(request);
  const name = displayName(data.name);
  const requestId = data.requestId;
  if (requestId !== undefined && (typeof requestId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))) {
    throw new RouteError(400, "Invalid room entry request.");
  }

  if (data.action === "create") {
    const now = Date.now();
    const host = makeMember(name, "host", now);
    host.createRequestId = requestId;
    if (!shared && requestId) {
      for (const existing of state.rooms.values()) {
        const replay = replayCreation(existing, requestId, now);
        if (replay) return replay;
      }
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = Array.from(randomBytes(8), (value) => CODE_ALPHABET[value & 31]).join("");
      const room: Room = { code, hostId: host.id, expiresAt: now + ROOM_LIFETIME, members: new Map([[host.id, host]]) };
      if (shared) {
        const result = await shared.create(room, now, MAX_ROOMS, requestId);
        if (result === "full") break;
        if (result === "collision") continue;
        if (typeof result === "object" && requestId) {
          const replay = await shared.change(result.code, (existing) => replayCreation(existing, requestId, now));
          if (replay) return replay;
          throw new RouteError(410, "This room has closed. Create another room.");
        }
      } else {
        if (state.rooms.has(code)) continue;
        if (state.rooms.size >= MAX_ROOMS && Array.from(state.rooms.values()).filter((room) => !room.ended).length >= MAX_ROOMS) break;
        state.rooms.set(code, room);
      }
      return respond(session(room, host, now), 201);
    }
    throw new RouteError(503, "Cowork is at capacity. Try again shortly.");
  }

  if (data.action === "join") {
    return withRoom(data.code, (room, _close, now) => {
      if (requestId) {
        if (room.deniedJoins?.some((entry) => entry.id === requestId && now < entry.until)) {
          throw new RouteError(403, "The host declined this join request.");
        }
        const existing = [...room.members.values()].find((member) => member.joinRequestId === requestId);
        if (existing) {
          if (existing.connectionVersion !== 1) throw new RouteError(409, "This room was already reopened in another tab.");
          if (existing.status === "pending") requireAcceptingGuests(room, now);
          return respond(session(room, existing, now));
        }
      }
      requireAcceptingGuests(room, now);
      if ([...room.members.values()].filter((entry) => entry.status === "pending").length >= MAX_PENDING_REQUESTS) {
        throw new RouteError(409, "The waiting list is full. Try again after the host reviews the requests.");
      }
      const guest = makeMember(name, "guest", now);
      guest.joinRequestId = requestId;
      room.members.set(guest.id, guest);
      return respond(session(room, guest, now), 201);
    });
  }

  throw new RouteError(400, "Choose whether to create or join a room.");
}

export function pollRoom(request: Request, code: string) {
  const token = memberToken(request);
  const params = new URL(request.url).searchParams;
  const after = Number(params.get("after") ?? "0");
  return withRoom(code, (room, _close, now) => {
    const member = requireMember(token, room);
    requireVersion(request, member);
    if (member.status === "pending" && hostAbsentFor(room, now) >= PENDING_LIFETIME) {
      room.members.delete(member.id);
      return respond({ error: "The host is offline. Try the invite again when they return." }, 410);
    }
    if (now - member.lastSeenAt >= HEARTBEAT_INTERVAL) member.lastSeenAt = now;

    if (!Number.isSafeInteger(after) || after < 0 || after >= member.nextEventId) {
      throw new RouteError(400, "Invalid room event cursor.");
    }
    if (params.get("ice") === "1") member.supportsIceRestartRequest = params.get("restart") === "1";
    const firstEvent = member.events[0];
    if (firstEvent && firstEvent.id > after + 1) {
      throw new RouteError(409, "This room connection needs to rejoin.", "room_events_missed");
    }
    if (firstEvent && firstEvent.id <= after) member.events = member.events.filter((event) => event.id > after);
    const result: RoomPoll = { snapshot: snapshot(room, member, now), events: member.events };
    if (params.get("ice") === "1" && member.status === "approved") Object.assign(result, iceServers(room, member));
    return respond(result);
  });
}

export async function actInRoom(request: Request, code: string) {
  requireJsonRequest(request);
  const token = memberToken(request);
  const data = await readObject(request);
  return withRoom(code, (room, close, now) => applyRoomAction(request, token, room, close, now, data));
}

function applyRoomAction(request: Request, token: string, room: Room, close: () => void, now: number, data: Record<string, unknown>) {
  const member = requireMember(token, room);

  if (data.action === "resume") {
    if (member.status === "pending") requireAcceptingGuests(room, now);
    const resyncId = data.resyncId ?? data.resumeId;
    if (resyncId !== undefined) {
      if (typeof resyncId !== "string" || !/^[0-9a-f-]{36}$/i.test(resyncId)) throw new RouteError(400, "Invalid room recovery request.");
      if (member.lastResyncId === resyncId) return respond(session(room, member, now));
      // Older persisted credentials do not yet include a connection version.
      if (data.resyncId !== undefined || request.headers.has("X-Cowork-Connection")) requireVersion(request, member);
    }
    member.lastResyncId = resyncId;
    member.lastSeenAt = now;
    member.supportsIceRestartRequest = false;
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
    case "end": {
      requireHost(member);
      room.ended = true;
      room.hostId = "";
      room.members.clear();
      delete room.deniedJoins;
      room.expiresAt = Math.min(room.expiresAt, now + END_NOTICE_LIFETIME);
      return respond({ ok: true });
    }
    case "leave": {
      if (member.role === "host") close();
      else room.members.delete(member.id);
      return respond({ ok: true });
    }
    case "approve":
    case "deny": {
      requireHost(member);
      const target = typeof data.id === "string" ? room.members.get(data.id) : undefined;
      if (!target && data.action === "deny") return respond({ ok: true });
      if (!target || target.role !== "guest") throw new RouteError(404, "That guest has left the room.");
      if (data.action === "approve") {
        if (target.status === "pending" && [...room.members.values()].filter((entry) => entry.status === "approved").length >= MAX_PARTICIPANTS) {
          throw new RouteError(409, "Four guests are already in the room. A seat must open before you can approve another guest.");
        }
        target.status = "approved";
        delete target.pendingUntil;
      } else {
        if (target.joinRequestId) {
          room.deniedJoins = [...(room.deniedJoins ?? []).filter((entry) => entry.until > now),
            { id: target.joinRequestId, until: now + PENDING_LIFETIME }].slice(-MAX_EVENTS);
        }
        room.members.delete(target.id);
      }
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
      if (data.sources.includes("screen")) {
        const owner = [...room.members.values()].find((other) => other !== member && other.sources.includes("screen"));
        if (owner) {
          if (now - owner.lastSeenAt < MEMBER_OFFLINE_AFTER) throw new RouteError(423, "Someone is already sharing their screen.");
          owner.sources = owner.sources.filter((source) => source !== "screen" && source !== "screenAudio");
        }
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
      chargeSignaling(member, now, Buffer.byteLength(JSON.stringify(signal)));
      enqueue(target, { kind: "signal", from: member.id, fromVersion: member.connectionVersion, signal });
      return respond({ ok: true });
    }
    case "control": {
      requireHost(member);
      if (!data.data || typeof data.data !== "object" || JSON.stringify(data.data).length > 4096) {
        throw new RouteError(400, "Invalid studio control message.");
      }
      chargeSignaling(member, now, Buffer.byteLength(JSON.stringify(data.data)));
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
    if (signal.kind === "restart") return { kind: "restart" };
    if (signal.kind === "description") {
      const description = signal.description;
      if (description && (description.type === "offer" || description.type === "answer")
        && typeof description.sdp === "string" && description.sdp.length <= 48_000) {
        const offerId = signal.offerId;
        if (offerId !== undefined && (!Number.isSafeInteger(offerId) || offerId < 1)) {
          throw new RouteError(400, "Invalid offer identifier.");
        }
        return { kind: "description", description: { type: description.type, sdp: description.sdp }, offerId };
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
