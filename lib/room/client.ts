"use client";

import {
  normalizeRoomCode,
  ROOM_SOURCES,
  SOURCE_KIND,
  type RoomCredentials,
  type RoomEvent,
  type RoomParticipant,
  type RoomPoll,
  type RoomRole,
  type RoomSession,
  type RoomSignal,
  type RoomSnapshot,
  type RoomSource,
} from "./protocol";

type RoomSources = Partial<Record<RoomSource, MediaStreamTrack | null>>;

export type PeerMediaState = "connecting" | "connected" | "reconnecting" | "unavailable" | "waiting-media" | "missing-media";

interface RoomCallbacks {
  onPeerState?(peerId: string, state: PeerMediaState | null): void;
  onRoom?(snapshot: RoomSnapshot): void;
  onMicrophone?(peerId: string, track: MediaStreamTrack | null): void;
  onTrack?(peerId: string, source: RoomSource, track: MediaStreamTrack | null): void;
  onChannel?(peerId: string, channel: RTCDataChannel): void;
  onControl?(data: unknown): void;
  onScreenRejected?(error: Error): void;
  onReconnecting?(reconnecting: boolean): void;
  onError?(error: Error): void;
  onClose?(reason: Error): void;
}

const receivedStreams = new WeakMap<MediaStreamTrack, MediaStream>();

export function playbackStream(track: MediaStreamTrack) {
  return receivedStreams.get(track) ?? new MediaStream([track]);
}

type Reception = {
  receiver: RTCRtpReceiver;
  since: number;
  lastProgress: number;
  count?: number;
  flowing: boolean;
};

type Peer = {
  id: string;
  version: number;
  initiator: boolean;
  pc: RTCPeerConnection;
  channel?: RTCDataChannel;
  playbackMic?: MediaStreamTrack;
  transceivers: Partial<Record<RoomSource, RTCRtpTransceiver>>;
  cameraStream: MediaStream;
  displayStream: MediaStream;
  activeSources: Set<RoomSource>;
  visibleTracks: RoomSources;
  mediaState?: PeerMediaState;
  waitingSince: number;
  nextIceAttempt: number;
  reception: Map<RoomSource, Reception>;
  mediaTimer?: ReturnType<typeof setTimeout>;
  supportsRestart: boolean;
  offerId: number;
  checkingMedia: boolean;
  candidates: RTCIceCandidateInit[];
  signalQueue: Promise<void>;
  sourceQueue: Promise<void>;
  retrySourcesAt?: number;
  negotiating: boolean;
  offerTimer?: ReturnType<typeof setTimeout>;
};

const CHANNEL_LABEL = "cowork-recording";
const POLL_DELAY = 550;
const MAX_POLL_DELAY = 2500;
const REQUEST_TIMEOUT = 7_000;
const RESTART_DELAY = 4500;
const MEDIA_TIMEOUT = 15_000;
const MAX_QUEUED_CANDIDATES = 128;
const VIDEO_BITRATE = { camera: 650_000, screen: 1_500_000 };

class RoomRequestError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }

  get retryable() {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

export function canRetryRoomRequest(error: unknown) {
  return error instanceof RoomRequestError && error.retryable;
}

export function roomSessionExpired(error: unknown) {
  return error instanceof RoomRequestError && [401, 403, 404, 410].includes(error.status);
}

function jsonPost(data: Record<string, unknown>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  };
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  const deployment = process.env.NEXT_PUBLIC_COWORK_DEPLOYMENT_ID;
  if (deployment) headers.set("X-Deployment-Id", deployment);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers, signal, cache: "no-store" });
  } catch (error) {
    if (init?.signal?.aborted) throw error;
    throw new RoomRequestError(0, "Couldn’t reach the room. Check your connection and try again.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (typeof data?.error === "string") throw new RoomRequestError(response.status, data.error, data.code);
    throw new RoomRequestError(0, "Couldn’t reach the room. Try again.");
  }
  if (!data || typeof data !== "object") throw new RoomRequestError(0, "The room returned an incomplete response. Try again.");
  return data as T;
}

async function retryRequest<T>(request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (const delay of [250, 750]) {
    try {
      return await request();
    } catch (error) {
      if (signal?.aborted || !canRetryRoomRequest(error)) throw error;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    signal?.throwIfAborted();
  }
  return request();
}

function checkBrowser() {
  if (typeof RTCPeerConnection === "undefined") {
    throw new Error("This browser does not support Cowork rooms.");
  }
}

function path(code: string) {
  return `/api/rooms/${encodeURIComponent(normalizeRoomCode(code))}`;
}

// Keep the intent until an ambiguous network response has been resolved, including across a reload.
const entryRequests = new Map<string, { session: string; id: string }>();
function entryRequestId(key: string, session: string) {
  const pending = entryRequests.get(key);
  if (pending?.session === session) return pending.id;
  let id: string = crypto.randomUUID();
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if ((saved?.session ?? saved?.code) === session && typeof saved.id === "string"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(saved.id)) id = saved.id;
    sessionStorage.setItem(key, JSON.stringify({ session, id }));
  } catch { /* The in-memory key still covers retries in this tab. */ }
  entryRequests.set(key, { session, id });
  return id;
}

function finishEntryRequest(key: string) {
  entryRequests.delete(key);
  try { sessionStorage.removeItem(key); } catch {}
}

export class RoomConnection {
  readonly code: string;
  readonly role: RoomRole;
  readonly participantId: string;
  readonly hostId: string;
  readonly credentials: RoomCredentials;
  serverTimeOffset = 0;
  snapshot: RoomSnapshot;

  private version: number;
  private readonly callbacks: RoomCallbacks;
  private readonly abort = new AbortController();
  private readonly peers = new Map<string, Peer>();
  private closed = false;
  private iceServers?: RTCIceServer[];
  private timer?: ReturnType<typeof setTimeout>;
  private cursor = 0;
  private fingerprint = "";
  private fastestRoundTrip = Infinity;
  private latestClockSample = 0;
  private pollFailures = 0;
  private resyncId?: string;
  private sources: RoomSources = {};
  private silentMic?: { context: AudioContext; track: MediaStreamTrack };
  private readonly sourceListeners = new Map<RoomSource, AbortController>();
  private presence: string | undefined = "";
  private screenApproved = false;
  private presenceRevision = 0;
  private publishingPresence = false;
  private controlQueue = Promise.resolve();

  private constructor(session: RoomSession, callbacks: RoomCallbacks, requestedAt: number) {
    this.code = session.code;
    this.role = session.role;
    this.participantId = session.participantId;
    this.hostId = session.hostId;
    this.credentials = { code: session.code, token: session.token, connectionVersion: session.connectionVersion };
    this.version = session.connectionVersion;
    this.snapshot = session.snapshot;
    this.callbacks = callbacks;
    this.updateClock(session.snapshot.serverTime, requestedAt);
    this.timer = setTimeout(() => {
      if (this.closed) return;
      this.notifyRoom(session.snapshot);
      void this.poll();
    }, 0);
  }

  static async create(name: string, callbacks: RoomCallbacks = {}) {
    checkBrowser();
    const requestedAt = Date.now();
    const requestId = entryRequestId("cowork.pending-create", name);
    const session = await retryRequest(() => api<RoomSession>("/api/rooms", jsonPost({ action: "create", name, requestId }))).catch((error) => {
      if (!canRetryRoomRequest(error)) finishEntryRequest("cowork.pending-create");
      throw error;
    });
    finishEntryRequest("cowork.pending-create");
    return new RoomConnection(session, callbacks, requestedAt);
  }

  static async join(code: string, name: string, callbacks: RoomCallbacks = {}) {
    checkBrowser();
    const requestedAt = Date.now();
    const requestId = entryRequestId("cowork.pending-join", normalizeRoomCode(code));
    const session = await retryRequest(() => api<RoomSession>("/api/rooms", jsonPost({ action: "join", code, name, requestId }))).catch((error) => {
      if (!canRetryRoomRequest(error)) finishEntryRequest("cowork.pending-join");
      throw error;
    });
    finishEntryRequest("cowork.pending-join");
    return new RoomConnection(session, callbacks, requestedAt);
  }

  static async resume(credentials: RoomCredentials, callbacks: RoomCallbacks = {}) {
    checkBrowser();
    const requestedAt = Date.now();
    const resumeId = entryRequestId("cowork.pending-resume", `${credentials.code}.${credentials.connectionVersion ?? 0}`);
    const headers: Record<string, string> = { Authorization: `Bearer ${credentials.token}` };
    if (credentials.connectionVersion !== undefined) headers["X-Cowork-Connection"] = String(credentials.connectionVersion);
    const session = await retryRequest(() => api<RoomSession>(path(credentials.code), jsonPost({ action: "resume", resumeId }, headers)));
    // The next successful adoption persists the new version. A refresh in between can still replay this intent.
    return new RoomConnection(session, callbacks, requestedAt);
  }

  async approve(id: string) {
    await retryRequest(() => this.action({ action: "approve", id }), this.abort.signal);
    this.refresh();
  }

  async deny(id: string) {
    await retryRequest(() => this.action({ action: "deny", id }), this.abort.signal);
    this.refresh();
  }

  async rename(name: string) {
    this.notifyRoom(await this.action<RoomSnapshot>({ action: "rename", name }));
  }

  async sendControl(data: unknown, usePeerChannel = false) {
    if (usePeerChannel && this.role === "host") {
      const message = JSON.stringify({ type: "capture-control", data });
      for (const { channel } of this.peers.values()) {
        if (channel?.readyState !== "open") continue;
        try { channel.send(message); } catch { /* The room poll still carries the command. */ }
      }
    }
    const result = this.controlQueue.then(() => retryRequest(
      () => this.action({ action: "control", data }), this.abort.signal,
    ));
    this.controlQueue = result.then(() => undefined, () => undefined);
    await result;
  }

  setSources(sources: RoomSources) {
    if (this.closed) return;
    const updated: RoomSources = {};
    for (const source of ROOM_SOURCES) {
      const track = sources[source];
      if (track?.kind === SOURCE_KIND[source] && track.readyState === "live") updated[source] = track;
    }
    if (!updated.screen) delete updated.screenAudio;
    for (const source of ROOM_SOURCES) {
      const track = updated[source];
      if (track === this.sources[source]) continue;
      this.sourceListeners.get(source)?.abort();
      this.sourceListeners.delete(source);
      if (track) {
        const controller = new AbortController();
        this.sourceListeners.set(source, controller);
        track.addEventListener("ended", () => this.setSources({ ...this.sources, [source]: null }), { once: true, signal: controller.signal });
      }
    }
    if (this.sources.screen !== updated.screen) {
      this.screenApproved = false;
      this.presence = undefined;
    }
    this.sources = updated;
    for (const peer of this.peers.values()) this.updateSenders(peer);
    this.publishPresence();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.abort.abort();
    for (const controller of this.sourceListeners.values()) controller.abort();
    this.sourceListeners.clear();
    this.sources = {};
    for (const peer of this.peers.values()) this.closePeer(peer);
    this.releaseSilentMic();
  }

  async leave() {
    if (this.closed) return;
    this.close();
    await api(path(this.code), {
      ...jsonPost({ action: "leave" }, this.headers()),
      keepalive: true,
    });
  }

  async endRoom() {
    try {
      await api(path(this.code), jsonPost({ action: "end" }, this.headers()));
    } catch (error) {
      if (!(error instanceof RoomRequestError) || error.status !== 404) throw error;
    }
    this.close();
  }

  private headers() {
    return {
      Authorization: `Bearer ${this.credentials.token}`,
      "X-Cowork-Connection": String(this.version),
    };
  }

  private action<T = unknown>(data: Record<string, unknown>) {
    return api<T>(path(this.code), { ...jsonPost(data, this.headers()), signal: this.abort.signal });
  }

  private report(error: unknown) {
    if (!this.closed) this.callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
  }

  private updateClock(serverTime: number, start: number) {
    const end = Date.now();
    const roundTrip = end - start;
    if (roundTrip <= this.fastestRoundTrip || end - this.latestClockSample > 30_000) {
      this.fastestRoundTrip = roundTrip;
      this.latestClockSample = end;
      this.serverTimeOffset = serverTime - (start + end) / 2;
    }
  }

  private notifyRoom(snapshot: RoomSnapshot) {
    this.snapshot = snapshot;
    const fingerprint = JSON.stringify([snapshot.hostOnline, snapshot.participants]);
    if (fingerprint === this.fingerprint) return;
    this.fingerprint = fingerprint;
    this.callbacks.onRoom?.(snapshot);
  }

  private refresh() {
    if (this.closed || !this.timer) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), 0);
  }

  private async poll() {
    this.timer = undefined;
    if (this.closed) return;
    const requestedAt = Date.now();
    try {
      if (this.resyncId) {
        await this.reopenEventStream(this.resyncId);
        if (this.pollFailures) this.callbacks.onReconnecting?.(false);
        this.pollFailures = 0;
        return;
      }
      const presenceRevision = this.presenceRevision;
      const params = new URLSearchParams({ after: String(this.cursor), ice: this.iceServers ? "0" : "1", restart: "1" });
      const reply = await api<RoomPoll>(`${path(this.code)}?${params}`, {
        signal: this.abort.signal,
        headers: this.headers(),
      });
      if (this.closed) return;
      if (this.pollFailures) this.callbacks.onReconnecting?.(false);
      this.pollFailures = 0;
      this.updateClock(reply.snapshot.serverTime, requestedAt);
      if (reply.iceServers) this.iceServers = reply.iceServers;
      if (reply.iceConfigInvalid && this.role === "host") this.report(new Error("Some ICE settings are invalid. Check the STUN and TURN URLs and relay secret."));
      if (presenceRevision === this.presenceRevision && this.screenApproved
        && reply.snapshot.participants.some((p) => p.id !== this.participantId && p.sources.includes("screen"))) {
        this.screenApproved = false;
        this.setSources({ ...this.sources, screen: null, screenAudio: null });
        this.callbacks.onScreenRejected?.(new Error("Another participant started sharing while you were offline."));
      }
      this.notifyRoom(reply.snapshot);
      this.publishPresence();
      this.reconcilePeers();
      for (const event of reply.events) {
        this.cursor = event.id;
        try {
          await this.handleEvent(event);
        } catch (error) {
          this.report(error);
        }
      }
    } catch (error) {
      if (this.closed) return;
      if (error instanceof RoomRequestError && error.code === "room_events_missed") {
        this.resyncId = crypto.randomUUID();
      } else if (error instanceof RoomRequestError && [401, 403, 404, 409, 410].includes(error.status)) {
        this.close();
        this.callbacks.onClose?.(error);
        return;
      }
      this.pollFailures += 1;
      if (this.pollFailures === 1) this.callbacks.onReconnecting?.(true);
    } finally {
      if (!this.closed) {
        this.timer = setTimeout(() => void this.poll(), this.pollFailures ? MAX_POLL_DELAY : POLL_DELAY);
      }
    }
  }

  private async reopenEventStream(resyncId: string) {
    const session = await this.action<RoomSession>({ action: "resume", resyncId });
    if (this.closed) return;
    this.resyncId = undefined;
    this.iceServers = undefined;
    this.version = session.connectionVersion;
    this.credentials.connectionVersion = this.version;
    this.cursor = 0;
    this.presence = "";
    this.screenApproved = false;
    for (const peer of this.peers.values()) this.closePeer(peer);
    this.notifyRoom(session.snapshot);
    this.publishPresence();
  }

  private publishPresence() {
    if (this.closed || this.publishingPresence || this.snapshot.participants.find((member) => member.id === this.participantId)?.status !== "approved") return;
    const sources = ROOM_SOURCES.filter((source) => Boolean(this.sources[source]));
    const presence = sources.join(",");
    if (presence === this.presence) return;
    const version = this.version;
    const screen = this.sources.screen;
    this.publishingPresence = true;
    let reconcile = false;
    void this.action({ action: "sources", sources }).then(() => {
      if (this.closed || version !== this.version) return;
      this.presenceRevision++;
      this.presence = screen === this.sources.screen ? presence : undefined;
      this.screenApproved = Boolean(screen && screen === this.sources.screen);
      for (const peer of this.peers.values()) this.updateSenders(peer);
      reconcile = true;
    }).catch((error: unknown) => {
      if (this.closed || version !== this.version) return;
      if (error instanceof RoomRequestError && error.status === 423) {
        if (screen !== this.sources.screen) {
          this.presence = undefined;
          reconcile = true;
          return;
        }
        this.setSources({ ...this.sources, screen: null, screenAudio: null });
        if (this.callbacks.onScreenRejected) this.callbacks.onScreenRejected(error);
        else this.report(error);
        reconcile = true;
      } else if (canRetryRoomRequest(error)) this.presence = undefined;
      else this.report(error);
    }).finally(() => {
      this.publishingPresence = false;
      if (reconcile) this.publishPresence();
    });
  }

  get relayConfigured() {
    return this.iceServers?.some(({ urls }) => [urls].flat().some((url) => /^turns?:/i.test(url))) ?? false;
  }

  private reconcilePeers() {
    const self = this.snapshot.participants.find((member) => member.id === this.participantId);
    if (self?.status !== "approved" || !this.iceServers) return;
    const approved = new Map(this.snapshot.participants
      .filter((person) => person.id !== this.participantId && person.status === "approved")
      .map((person) => [person.id, person]));
    for (const peer of this.peers.values()) {
      if (approved.get(peer.id)?.connectionVersion !== peer.version) this.closePeer(peer);
    }
    for (const participant of approved.values()) {
      const peer = this.peers.get(participant.id) ?? this.openPeer(participant);
      peer.supportsRestart = participant.supportsIceRestartRequest === true;
      peer.activeSources = new Set(participant.sources);
      if (peer.retrySourcesAt && Date.now() >= peer.retrySourcesAt) {
        peer.retrySourcesAt = undefined;
        void this.updateSenders(peer);
      }
      this.syncVisibleTracks(peer);
    }
  }

  private openPeer(participant: RoomParticipant): Peer {
    const hostPair = this.role === "host" || participant.role === "host";
    const initiator = hostPair ? this.role === "host" : this.participantId < participant.id;
    const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle", iceServers: this.iceServers });
    const peer: Peer = {
      id: participant.id,
      version: participant.connectionVersion,
      initiator,
      pc,
      transceivers: {},
      cameraStream: new MediaStream(),
      displayStream: new MediaStream(),
      activeSources: new Set(participant.sources),
      visibleTracks: {},
      waitingSince: Date.now(),
      nextIceAttempt: Date.now() + MEDIA_TIMEOUT,
      reception: new Map(),
      supportsRestart: participant.supportsIceRestartRequest === true,
      checkingMedia: false,
      candidates: [],
      signalQueue: Promise.resolve(),
      sourceQueue: Promise.resolve(),
      negotiating: false,
      offerId: 0,
    };
    this.peers.set(participant.id, peer);

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.sendSignal(peer, { kind: "candidate", candidate: candidate.toJSON() });
    };
    pc.ontrack = ({ transceiver, streams }) => {
      const track = transceiver.receiver.track;
      if (streams[0]) receivedStreams.set(track, streams[0]);
      track.onmute = track.onunmute = track.onended = () => this.syncVisibleTracks(peer);
      this.syncVisibleTracks(peer);
    };
    pc.ondatachannel = ({ channel }) => {
      if (this.closed || this.peers.get(peer.id) !== peer || !hostPair || initiator || channel.label !== CHANNEL_LABEL ||
          !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null ||
          peer.channel?.readyState === "open" || peer.channel?.readyState === "connecting") {
        channel.close();
        return;
      }
      this.bindChannel(peer, channel);
    };
    pc.onconnectionstatechange = () => {
      if (this.peers.get(peer.id) !== peer) return;
      this.syncVisibleTracks(peer);
      if (pc.connectionState === "connected") {
        peer.nextIceAttempt = Date.now() + RESTART_DELAY;
        if (hostPair && initiator) this.ensureRecordingChannel(peer);
        this.limitVideoBitrates(peer);
      } else if (pc.connectionState === "disconnected") {
        peer.nextIceAttempt = Date.now() + RESTART_DELAY;
      }
    };

    if (initiator) {
      for (const source of ROOM_SOURCES) {
        peer.transceivers[source] = pc.addTransceiver(this.outgoingTrack(source) ?? SOURCE_KIND[source], {
          direction: "sendrecv",
          streams: [source === "camera" || source === "microphone" ? peer.cameraStream : peer.displayStream],
        });
      }
      if (hostPair) this.ensureRecordingChannel(peer);
      void this.createOffer(peer).catch((error: unknown) => this.report(error));
    }
    return peer;
  }

  private bindChannel(peer: Peer, channel: RTCDataChannel) {
    if (peer.channel && peer.channel !== channel) peer.channel.close();
    channel.binaryType = "arraybuffer";
    peer.channel = channel;
    if (this.role === "guest" && peer.id === this.hostId) {
      channel.addEventListener("message", ({ data }: MessageEvent) => {
        if (this.peers.get(peer.id) !== peer || peer.channel !== channel || typeof data !== "string" || data.length > 4096 || !data.startsWith('{"type":"capture-control",')) return;
        try {
          this.callbacks.onControl?.(JSON.parse(data).data);
        } catch (error) {
          this.report(error);
        }
      }, { signal: this.abort.signal });
    }
    channel.addEventListener("close", () => {
      if (peer.channel !== channel) return;
      peer.channel = undefined;
      if (peer.initiator && this.peers.get(peer.id) === peer && peer.pc.connectionState === "connected") {
        this.ensureRecordingChannel(peer);
      }
    }, { once: true });
    this.callbacks.onChannel?.(peer.id, channel);
  }

  private ensureRecordingChannel(peer: Peer) {
    if (peer.channel?.readyState === "open" || peer.channel?.readyState === "connecting") return;
    this.bindChannel(peer, peer.pc.createDataChannel(CHANNEL_LABEL, { ordered: true }));
  }

  private async createOffer(peer: Peer, restart = false) {
    const { pc } = peer;
    if (peer.negotiating || this.peers.get(peer.id) !== peer || pc.signalingState !== "stable") return;
    peer.negotiating = true;
    try {
      await pc.setLocalDescription(await pc.createOffer(restart ? { iceRestart: true } : undefined));
      if (!pc.localDescription) return;
      const offerId = ++peer.offerId;
      const offer: RoomSignal = { kind: "description", description: pc.localDescription.toJSON(), offerId };
      const deliver = async () => {
        await this.sendSignal(peer, offer);
        if (this.peers.get(peer.id) === peer && peer.offerId === offerId && pc.signalingState === "have-local-offer") {
          peer.offerTimer = setTimeout(() => void deliver(), 12_000);
        }
      };
      clearTimeout(peer.offerTimer);
      void deliver();
    } finally {
      peer.negotiating = false;
    }
  }

  private sendSignal(peer: Peer, signal: RoomSignal) {
    peer.signalQueue = peer.signalQueue.then(async () => {
      await retryRequest(async () => {
        if (this.peers.get(peer.id) !== peer) return;
        await this.action({ action: "signal", to: peer.id, toVersion: peer.version, signal });
      }, this.abort.signal);
    }).catch((error: unknown) => {
      if (error instanceof RoomRequestError && [404, 409].includes(error.status)) return;
      this.report(error);
    });
    return peer.signalQueue;
  }

  private async handleEvent(event: RoomEvent) {
    if (this.closed) return;
    if (event.kind === "control") {
      if (event.from === this.hostId) this.callbacks.onControl?.(event.data);
      return;
    }

    const peer = this.peers.get(event.from);
    if (!peer || peer.version !== event.fromVersion) return;
    const { pc } = peer;
    if (event.signal.kind === "restart") {
      if (peer.initiator && Date.now() >= peer.nextIceAttempt) {
        peer.nextIceAttempt = Date.now() + MEDIA_TIMEOUT;
        await this.createOffer(peer, true);
      }
      return;
    }
    if (event.signal.kind === "candidate") {
      const candidate = event.signal.candidate;
      if (this.candidateMatches(peer, candidate)) await this.addCandidate(peer, candidate);
      else {
        if (peer.candidates.length >= MAX_QUEUED_CANDIDATES) peer.candidates.shift();
        peer.candidates.push(candidate);
      }
      return;
    }

    const { description, offerId } = event.signal;
    if (description.type === "offer" && !peer.initiator) {
      if (offerId !== undefined && offerId < peer.offerId) return;
      if (pc.signalingState === "stable" && pc.remoteDescription?.type === "offer"
        && ((offerId && offerId === peer.offerId) || pc.remoteDescription.sdp === description.sdp) && pc.localDescription?.type === "answer") {
        this.sendSignal(peer, { kind: "description", description: pc.localDescription.toJSON(), offerId });
        return;
      }
      await pc.setRemoteDescription(description);
      const transceivers = pc.getTransceivers();
      for (const [index, source] of ROOM_SOURCES.entries()) {
        const transceiver = transceivers[index];
        if (!transceiver || transceiver.receiver.track.kind !== SOURCE_KIND[source]) {
          throw new Error("This guest sent an unsupported studio connection.");
        }
        peer.transceivers[source] = transceiver;
        transceiver.direction = "sendrecv";
        transceiver.sender.setStreams(source === "camera" || source === "microphone" ? peer.cameraStream : peer.displayStream);
      }
      await this.updateSenders(peer);
      await pc.setLocalDescription(await pc.createAnswer());
      if (offerId !== undefined) peer.offerId = offerId;
      if (pc.localDescription) {
        this.sendSignal(peer, { kind: "description", description: pc.localDescription.toJSON(), offerId });
      }
      this.syncVisibleTracks(peer);
    } else if (description.type === "answer" && peer.initiator && pc.signalingState === "have-local-offer") {
      if (offerId && offerId !== peer.offerId) return;
      await pc.setRemoteDescription(description);
      clearTimeout(peer.offerTimer);
    } else {
      return;
    }

    const candidates = peer.candidates.splice(0);
    for (const candidate of candidates) {
      if (this.candidateMatches(peer, candidate)) await this.addCandidate(peer, candidate);
      else peer.candidates.push(candidate);
    }
  }

  private candidateMatches(peer: Peer, candidate: RTCIceCandidateInit) {
    const description = peer.pc.remoteDescription;
    return Boolean(description && (!candidate.usernameFragment
      || description.sdp.split(/\r?\n/).includes(`a=ice-ufrag:${candidate.usernameFragment}`)));
  }

  private async addCandidate(peer: Peer, candidate: RTCIceCandidateInit) {
    try {
      await peer.pc.addIceCandidate(candidate);
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "OperationError") throw error;
    }
  }

  private updateSenders(peer: Peer) {
    peer.sourceQueue = peer.sourceQueue.then(async () => {
      if (this.peers.get(peer.id) !== peer) return;
      const updates = await Promise.allSettled(ROOM_SOURCES.map(async (source) => {
        const sender = peer.transceivers[source]?.sender;
        const track = this.outgoingTrack(source);
        if (sender && sender.track !== track) await sender.replaceTrack(track);
      }));
      const failed = updates.find((update) => update.status === "rejected");
      if (failed) throw failed.reason;
      peer.retrySourcesAt = undefined;
    }).catch((error: unknown) => {
      if (this.peers.get(peer.id) !== peer) return;
      peer.retrySourcesAt = Date.now() + MAX_POLL_DELAY;
      this.report(error);
    });
    return peer.sourceQueue;
  }

  // A null sender stops RTP. Keep the microphone receiver clocked between real
  // inputs without acquiring a device or recording a silent track.
  private mutedMicrophone() {
    if (!this.silentMic && typeof AudioContext !== "undefined") {
      let context: AudioContext | undefined;
      try {
        context = new AudioContext({ latencyHint: "interactive" });
        const output = context.createMediaStreamDestination();
        output.channelCount = 1;
        const silence = context.createConstantSource();
        silence.offset.value = 0;
        silence.connect(output);
        silence.start();
        this.silentMic = { context, track: output.stream.getAudioTracks()[0] };
        if (context.state === "suspended") void context.resume().catch(() => {});
      } catch {
        // A browser without a usable Web Audio context can still send the real microphone.
        void context?.close().catch(() => {});
      }
    }
    return this.silentMic?.track ?? null;
  }

  private releaseSilentMic() {
    if (!this.silentMic) return;
    this.silentMic.track.stop();
    void this.silentMic.context.close().catch(() => {});
    this.silentMic = undefined;
  }

  private outgoingTrack(source: RoomSource) {
    if ((source === "screen" || source === "screenAudio") && !this.screenApproved) return null;
    return this.sources[source] ?? (source === "microphone" ? this.mutedMicrophone() : null);
  }

  private limitVideoBitrates(peer: Peer) {
    for (const source of ["camera", "screen"] as const) {
      const sender = peer.transceivers[source]?.sender;
      if (!sender) continue;
      const parameters = sender.getParameters();
      if (!parameters.encodings?.length) continue;
      for (const encoding of parameters.encodings) encoding.maxBitrate = VIDEO_BITRATE[source];
      void sender.setParameters(parameters).catch(() => undefined);
    }
  }

  private syncVisibleTracks(peer: Peer) {
    if (this.peers.get(peer.id) !== peer) return;
    const connected = peer.pc.connectionState === "connected";
    const now = Date.now();
    // Bind the negotiated microphone independently of polled UI presence. Its sender supplies silence while muted.
    const microphone = peer.transceivers.microphone?.receiver.track;
    const playbackMic = connected && microphone?.readyState === "live" ? microphone : undefined;
    if (peer.playbackMic !== playbackMic) {
      peer.playbackMic = playbackMic;
      this.callbacks.onMicrophone?.(peer.id, playbackMic ?? null);
    }
    let missing = false;
    for (const source of ROOM_SOURCES) {
      const receiver = peer.transceivers[source]?.receiver;
      const track = receiver?.track;
      let sample = peer.reception.get(source);
      if (!connected || !peer.activeSources.has(source) || !track || track.muted || track.readyState !== "live") {
        peer.reception.delete(source);
        sample = undefined;
      } else if (sample?.receiver !== receiver) {
        sample = { receiver, since: now, lastProgress: now, flowing: false };
        peer.reception.set(source, sample);
      }
      if (peer.activeSources.has(source) && !sample?.flowing) missing = true;
      // Start audio playout as soon as the receiver is usable. Stats independently confirm flow and detect stalls.
      const startingAudio = track?.kind === "audio" && sample && now - sample.since < MEDIA_TIMEOUT;
      const visible = (sample?.flowing || startingAudio) && track ? track : null;
      if (visible === (peer.visibleTracks[source] ?? null)) continue;
      peer.visibleTracks[source] = visible;
      this.callbacks.onTrack?.(peer.id, source, visible);
    }
    if (peer.reception.size && !peer.mediaTimer && !peer.checkingMedia) void this.checkReceivedMedia(peer);
    if ((connected && !missing) || peer.mediaState === "connected") peer.waitingSince = now;
    const timedOut = now - peer.waitingSince >= MEDIA_TIMEOUT
      || [...peer.reception.values()].some((sample) => !sample.flowing && now - sample.lastProgress >= MEDIA_TIMEOUT);
    let state: PeerMediaState;
    if (connected) state = missing ? (timedOut ? "missing-media" : "waiting-media") : "connected";
    else if (timedOut || peer.pc.connectionState === "failed") state = "unavailable";
    else state = peer.pc.connectionState === "disconnected" ? "reconnecting" : "connecting";
    if (state !== peer.mediaState) {
      peer.mediaState = state;
      this.callbacks.onPeerState?.(peer.id, state);
    }
    const stuck = peer.pc.connectionState === "failed" || peer.pc.connectionState === "disconnected"
      || ((peer.pc.connectionState === "new" || peer.pc.connectionState === "connecting") && timedOut);
    if (stuck && peer.pc.signalingState === "stable" && now >= peer.nextIceAttempt) {
      peer.nextIceAttempt = now + MEDIA_TIMEOUT;
      if (peer.initiator) void this.createOffer(peer, Boolean(peer.pc.remoteDescription)).catch((error: unknown) => this.report(error));
      else if (peer.supportsRestart) void this.sendSignal(peer, { kind: "restart" });
    }
  }

  private async checkReceivedMedia(peer: Peer) {
    peer.checkingMedia = true;
    await Promise.allSettled([...peer.reception].map(async ([source, sample]) => {
      const stats = await sample.receiver.getStats();
      if (peer.reception.get(source) !== sample) return;
      let count = 0;
      let lastPacket = 0;
      for (const entry of stats.values()) {
        if (entry.type !== "inbound-rtp") continue;
        count += entry.framesDecoded ?? entry.packetsReceived ?? 0;
        lastPacket = Math.max(lastPacket, entry.lastPacketReceivedTimestamp ?? 0);
      }
      const now = Date.now();
      // Counters are cumulative across replaceTrack and ICE restarts. Require evidence from this activation.
      const advanced = sample.count !== undefined && count > sample.count;
      if (advanced || (source !== "camera" && sample.count === undefined && count > 0 && lastPacket >= sample.since)) {
        sample.flowing = true;
        sample.lastProgress = now;
      } else if ((source === "camera" || source === "microphone") && now - sample.lastProgress >= MEDIA_TIMEOUT) {
        sample.flowing = false;
      }
      // A stationary screen can legitimately send no new frames for a long interval.
      sample.count = count;
    }));
    peer.checkingMedia = false;
    if (this.peers.get(peer.id) !== peer) return;
    peer.mediaTimer = setTimeout(() => {
      peer.mediaTimer = undefined;
      this.syncVisibleTracks(peer);
    }, [...peer.reception.values()].some((sample) => !sample.flowing && Date.now() - sample.since < MEDIA_TIMEOUT) ? 300 : 1500);
    this.syncVisibleTracks(peer);
  }

  private closePeer(peer: Peer) {
    this.peers.delete(peer.id);
    if (peer.playbackMic) this.callbacks.onMicrophone?.(peer.id, null);
    this.callbacks.onPeerState?.(peer.id, null);
    clearTimeout(peer.offerTimer);
    clearTimeout(peer.mediaTimer);
    peer.pc.close();
    if (!this.peers.size) this.releaseSilentMic();
    for (const source of ROOM_SOURCES) {
      if (peer.visibleTracks[source]) this.callbacks.onTrack?.(peer.id, source, null);
    }
  }
}
