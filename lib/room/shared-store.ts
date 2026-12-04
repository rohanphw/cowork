import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { RoomEvent, RoomParticipant } from "./protocol";

export type RoomMember = RoomParticipant & {
  token: string;
  lastSeenAt: number;
  pendingUntil?: number;
  signalingBudget?: { remaining: number; at: number };
  lastResyncId?: string;
  joinRequestId?: string;
  createRequestId?: string;
  events: RoomEvent[];
  nextEventId: number;
};

export type StoredRoom = {
  code: string;
  hostId: string;
  expiresAt: number;
  ended?: boolean;
  deniedJoins?: { id: string; until: number }[];
  members: Map<string, RoomMember>;
};

type RoomRecord = Omit<StoredRoom, "members"> & { members: [string, RoomMember][] };

// Create the record and reserve a capacity slot in the same operation.
const createRoom = `
  if KEYS[3] then
    local receipt = redis.call("GET", KEYS[3])
    if receipt then return receipt end
  end
  redis.call("ZREMRANGEBYSCORE", KEYS[2], "-inf", ARGV[1])
  if redis.call("EXISTS", KEYS[1]) == 1 then return 0 end
  if redis.call("ZCARD", KEYS[2]) >= tonumber(ARGV[2]) then return -1 end
  redis.call("SET", KEYS[1], ARGV[3], "PXAT", ARGV[4])
  if KEYS[3] then redis.call("SET", KEYS[3], ARGV[5], "PXAT", ARGV[4]) end
  redis.call("ZADD", KEYS[2], ARGV[4], KEYS[1])
  local latest = redis.call("ZREVRANGE", KEYS[2], 0, 0, "WITHSCORES")
  redis.call("PEXPIREAT", KEYS[2], latest[2])
  return 1
`;

// A stale request can neither overwrite a concurrent update nor recreate a closed room.
const updateRoom = `
  if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
  if ARGV[2] == "" then
    redis.call("DEL", KEYS[1])
    redis.call("ZREM", KEYS[2], KEYS[1])
  else
    redis.call("SET", KEYS[1], ARGV[2], "PXAT", ARGV[3])
    if ARGV[4] == "1" then redis.call("ZREM", KEYS[2], KEYS[1]) end
  end
  return 1
`;

const limitEntry = `
  local count = redis.call("GET", KEYS[1])
  if count then
    if tonumber(count) >= tonumber(ARGV[1]) then return 0 end
    redis.call("INCR", KEYS[1])
  else
    redis.call("ZREMRANGEBYSCORE", KEYS[2], "-inf", ARGV[2])
    if redis.call("ZCARD", KEYS[2]) >= tonumber(ARGV[3]) then return 0 end
    redis.call("PSETEX", KEYS[1], ARGV[4], 1)
    redis.call("ZADD", KEYS[2], ARGV[2] + ARGV[4], KEYS[1])
    redis.call("PEXPIRE", KEYS[2], ARGV[4])
  end
  return 1
`;

export class RoomStoreUnavailable extends Error {}

let shared: SharedRoomStore | undefined;

export function sharedRoomStore() {
  if (shared) return shared;
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  const secret = process.env.COWORK_ROOM_STORE_KEY;
  if (!url && !token && !secret && process.env.VERCEL_ENV !== "production") return;
  if (!url || !token || !secret || !/^[0-9a-f]{64}$/i.test(secret) || !URL.canParse(url)) throw new RoomStoreUnavailable();
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" && !(process.env.VERCEL !== "1" && endpoint.origin === `http://127.0.0.1:${endpoint.port}`)) {
    throw new RoomStoreUnavailable();
  }
  shared = new SharedRoomStore(endpoint, token, Buffer.from(secret, "hex"));
  return shared;
}

function serialize(room: StoredRoom) {
  return JSON.stringify({ ...room, members: [...room.members] } satisfies RoomRecord);
}

class SharedRoomStore {
  private readonly cipherKey: Buffer;
  private readonly namespace: string;

  constructor(private readonly url: URL, private readonly token: string, private readonly key: Buffer) {
    this.cipherKey = createHmac("sha256", key).update("cowork encryption v1").digest();
    const namespace = createHmac("sha256", key).update("cowork namespace v1").digest("hex").slice(0, 24);
    this.namespace = `cowork:{${namespace}}`;
  }

  private recordKey(kind: "room" | "rate" | "creation", id: string) {
    const hash = createHmac("sha256", this.key).update(`${kind}:${id}`).digest("hex");
    return `${this.namespace}:${kind}:${hash}`;
  }

  private seal(data: string, key: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.cipherKey, iv);
    cipher.setAAD(Buffer.from(key));
    const ciphertext = Buffer.concat([cipher.update(data, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
  }

  private open(sealed: string, key: string) {
    try {
      const data = Buffer.from(sealed, "base64url");
      const cipher = createDecipheriv("aes-256-gcm", this.cipherKey, data.subarray(0, 12));
      cipher.setAAD(Buffer.from(key));
      cipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8");
    } catch {
      throw new RoomStoreUnavailable();
    }
  }

  private async command<T>(...args: (string | number)[]) {
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(4_000),
        cache: "no-store",
        redirect: "error",
      });
      const data: { result?: T; error?: string } = await response.json();
      if (!response.ok || data.error || data.result === undefined) throw new RoomStoreUnavailable();
      return data.result;
    } catch {
      throw new RoomStoreUnavailable();
    }
  }

  async create(room: StoredRoom, now: number, capacity: number, requestId?: string) {
    const key = this.recordKey("room", room.code);
    const keys = [key, `${this.namespace}:active`];
    const receiptKey = requestId && this.recordKey("creation", requestId);
    if (receiptKey) keys.push(receiptKey);
    const result = await this.command<number | string>("EVAL", createRoom, keys.length, ...keys,
      now, capacity, this.seal(serialize(room), key), room.expiresAt, receiptKey ? this.seal(room.code, receiptKey) : "");
    if (typeof result === "string" && receiptKey) return { code: this.open(result, receiptKey) };
    return result === 1 ? "created" : result === 0 ? "collision" : "full";
  }

  async allowEntry(address: string, now: number, attempts: number, capacity: number, window: number) {
    return (await this.command<number>("EVAL", limitEntry, 2, this.recordKey("rate", address),
      `${this.namespace}:rate-window`, attempts, now, capacity, window)) === 1;
  }

  async change<T>(code: string, handle: (room: StoredRoom, close: () => void, now: number) => T): Promise<T | undefined> {
    const key = this.recordKey("room", code);
    for (let attempt = 0; attempt < 8; attempt++) {
      // Membership and connection-version decisions must observe the primary, including immediately after admission.
      const existing = await this.command<string | null>("EVAL", 'return redis.call("GET", KEYS[1])', 1, key);
      if (existing === null) return;
      const before = this.open(existing, key);
      const { members, ...record } = JSON.parse(before) as RoomRecord;
      const now = Date.now();
      if (record.expiresAt <= now) return;
      const room = { ...record, members: new Map(members) };
      let deleted = false;
      const result = handle(room, () => { deleted = true; }, now);
      const after = deleted ? "" : serialize(room);
      if (!deleted && before === after) return result;
      if (await this.command<number>("EVAL", updateRoom, 2, key, `${this.namespace}:active`,
        existing, deleted ? "" : this.seal(after, key), room.expiresAt, room.ended ? 1 : 0) === 1) return result;
    }
    throw new RoomStoreUnavailable();
  }
}
