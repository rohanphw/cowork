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

export type { RoomCredentials, RoomParticipant, RoomRole, RoomSnapshot, RoomSource } from "./protocol";
export type RoomSources = Partial<Record<RoomSource, MediaStreamTrack | null>>;

export interface RoomCallbacks {
  onRoom?(snapshot: RoomSnapshot): void;
  onTrack?(peerId: string, source: RoomSource, track: MediaStreamTrack | null): void;
  onChannel?(peerId: string, channel: RTCDataChannel): void;
  onControl?(data: unknown, peerId: string): void;
  onConnectionState?(peerId: string, state: RTCPeerConnectionState): void;
  onScreenRejected?(error: Error): void;
  onError?(error: Error): void;
  onClose?(reason: Error): void;
}

type Peer = {
  id: string;
  version: number;
  initiator: boolean;
  pc: RTCPeerConnection;
  channel?: RTCDataChannel;
  transceivers: Partial<Record<RoomSource, RTCRtpTransceiver>>;
  activeSources: Set<RoomSource>;
  visibleTracks: RoomSources;
  candidates: RTCIceCandidateInit[];
  signalQueue: Promise<void>;
  sourceQueue: Promise<void>;
  negotiating: boolean;
  restartTimer?: ReturnType<typeof setTimeout>;
  offerTimer?: ReturnType<typeof setTimeout>;
};

const CHANNEL_LABEL = "cowork-recording";
const POLL_DELAY = 550;
const MAX_POLL_DELAY = 2500;
const RESTART_DELAY = 4500;
const MAX_QUEUED_CANDIDATES = 128;
const VIDEO_BITRATE = { camera: 650_000, screen: 1_500_000 };

class RoomRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function jsonPost(data: Record<string, unknown>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(data),
  };
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, cache: "no-store" });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new RoomRequestError(response.status, data?.error ?? "Could not reach the room. Try again.");
  }
  return data as T;
}

function checkBrowser() {
  if (typeof RTCPeerConnection === "undefined") {
    throw new Error("This browser does not support Cowork rooms.");
  }
}

function path(code: string) {
  return `/api/rooms/${encodeURIComponent(normalizeRoomCode(code))}`;
}

export class RoomConnection {
  readonly code: string;
  readonly role: RoomRole;
  readonly participantId: string;
  readonly hostId: string;
  readonly credentials: RoomCredentials;
  serverTimeOffset = 0;
  snapshot: RoomSnapshot;

  private readonly version: number;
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
  private sources: RoomSources = {};
  private presence = "";
  private screenApproved = false;
  private presenceQueue = Promise.resolve();

  private constructor(session: RoomSession, callbacks: RoomCallbacks, requestedAt: number) {
    this.code = session.code;
    this.role = session.role;
    this.participantId = session.participantId;
    this.hostId = session.hostId;
    this.credentials = { code: session.code, token: session.token };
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
    const session = await api<RoomSession>("/api/rooms", jsonPost({ action: "create", name }));
    return new RoomConnection(session, callbacks, requestedAt);
  }

  static async join(code: string, name: string, callbacks: RoomCallbacks = {}) {
    checkBrowser();
    const requestedAt = Date.now();
    const session = await api<RoomSession>("/api/rooms", jsonPost({ action: "join", code, name }));
    return new RoomConnection(session, callbacks, requestedAt);
  }

  static async resume(credentials: RoomCredentials, callbacks: RoomCallbacks = {}) {
    checkBrowser();
    const requestedAt = Date.now();
    const session = await api<RoomSession>(path(credentials.code), jsonPost(
      { action: "resume" },
      { Authorization: `Bearer ${credentials.token}` },
    ));
    return new RoomConnection(session, callbacks, requestedAt);
  }

  async approve(id: string) {
    await this.action({ action: "approve", id });
    this.refresh();
  }

  async deny(id: string) {
    await this.action({ action: "deny", id });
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
    await this.action({ action: "control", data });
  }

  getChannel(peerId: string) {
    return this.peers.get(peerId)?.channel;
  }

  sendData(peerId: string, data: string | ArrayBuffer) {
    const channel = this.getChannel(peerId);
    if (channel?.readyState !== "open") return false;
    if (typeof data === "string") channel.send(data);
    else channel.send(data);
    return true;
  }

  setSources(sources: RoomSources) {
    const updated: RoomSources = {};
    for (const source of ROOM_SOURCES) {
      const track = sources[source];
      if (track?.kind !== SOURCE_KIND[source] || track.readyState !== "live") continue;
      if (track !== this.sources[source]) {
        track.addEventListener("ended", () => {
          if (this.sources[source] === track) this.setSources({ ...this.sources, [source]: null });
        }, { once: true, signal: this.abort.signal });
      }
      updated[source] = track;
    }
    if (!updated.screen) delete updated.screenAudio;
    this.sources = updated;
    for (const peer of this.peers.values()) this.updateSenders(peer);
    this.publishPresence();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.abort.abort();
    for (const peer of this.peers.values()) this.closePeer(peer);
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
    const fingerprint = JSON.stringify(snapshot.participants);
    if (fingerprint === this.fingerprint) return;
    this.fingerprint = fingerprint;
    this.callbacks.onRoom?.(snapshot);
    this.publishPresence();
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
      const params = new URLSearchParams({ after: String(this.cursor), ice: this.iceServers ? "0" : "1" });
      const reply = await api<RoomPoll>(`${path(this.code)}?${params}`, {
        signal: this.abort.signal,
        headers: this.headers(),
      });
      if (this.closed) return;
      this.pollFailures = 0;
      this.updateClock(reply.snapshot.serverTime, requestedAt);
      if (reply.iceServers) this.iceServers = reply.iceServers;
      this.notifyRoom(reply.snapshot);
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
      if (error instanceof RoomRequestError && [401, 403, 404, 409].includes(error.status)) {
        this.report(error);
        this.close();
        this.callbacks.onClose?.(error);
        return;
      }
      this.pollFailures += 1;
      if (this.pollFailures === 3) this.report(new Error("Trying to reconnect to the room."));
    } finally {
      if (!this.closed) {
        this.timer = setTimeout(() => void this.poll(), this.pollFailures ? MAX_POLL_DELAY : POLL_DELAY);
      }
    }
  }

  private publishPresence() {
    if (this.snapshot.participants.find((member) => member.id === this.participantId)?.status !== "approved") return;
    this.presenceQueue = this.presenceQueue.then(async () => {
      if (this.closed) return;
      const sources = ROOM_SOURCES.filter((source) => Boolean(this.sources[source]));
      const presence = sources.join(",");
      if (presence === this.presence) return;
      try {
        await this.action({ action: "sources", sources });
        this.presence = presence;
        this.screenApproved = sources.includes("screen");
        for (const peer of this.peers.values()) this.updateSenders(peer);
      } catch (error: unknown) {
        if (!(error instanceof RoomRequestError) || error.status !== 423) throw error;
        this.setSources({ ...this.sources, screen: null, screenAudio: null });
        if (this.callbacks.onScreenRejected) this.callbacks.onScreenRejected(error);
        else this.report(error);
      }
    }).catch((error: unknown) => this.report(error));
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
      peer.activeSources = new Set(participant.sources);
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
      activeSources: new Set(participant.sources),
      visibleTracks: {},
      candidates: [],
      signalQueue: Promise.resolve(),
      sourceQueue: Promise.resolve(),
      negotiating: false,
    };
    this.peers.set(participant.id, peer);

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.sendSignal(peer, { kind: "candidate", candidate: candidate.toJSON() });
    };
    pc.ontrack = ({ transceiver }) => {
      const track = transceiver.receiver.track;
      track.onended = () => this.syncVisibleTracks(peer);
      this.syncVisibleTracks(peer);
    };
    pc.ondatachannel = ({ channel }) => {
      if (hostPair && channel.label === CHANNEL_LABEL) this.bindChannel(peer, channel);
      else channel.close();
    };
    pc.onconnectionstatechange = () => {
      if (this.peers.get(peer.id) !== peer) return;
      this.callbacks.onConnectionState?.(peer.id, pc.connectionState);
      if (pc.connectionState === "connected") {
        clearTimeout(peer.restartTimer);
        peer.restartTimer = undefined;
        if (hostPair && initiator) this.ensureRecordingChannel(peer);
        this.limitVideoBitrates(peer);
      } else if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
        this.scheduleRestart(peer);
      }
    };

    if (initiator) {
      for (const source of ROOM_SOURCES) {
        peer.transceivers[source] = pc.addTransceiver(this.outgoingTrack(source) ?? SOURCE_KIND[source], {
          direction: "sendrecv",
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
        if (peer.channel !== channel || typeof data !== "string" || !data.startsWith('{"type":"capture-control",')) return;
        try {
          this.callbacks.onControl?.(JSON.parse(data).data, peer.id);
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

  private scheduleRestart(peer: Peer) {
    if (!peer.initiator || peer.restartTimer || this.peers.get(peer.id) !== peer) return;
    peer.restartTimer = setTimeout(() => {
      peer.restartTimer = undefined;
      const state = peer.pc.connectionState;
      if (state !== "failed" && state !== "disconnected") return;
      void this.createOffer(peer, true)
        .catch((error: unknown) => this.report(error))
        .finally(() => {
          if (peer.pc.connectionState === "failed" || peer.pc.connectionState === "disconnected") {
            this.scheduleRestart(peer);
          }
        });
    }, RESTART_DELAY);
  }

  private async createOffer(peer: Peer, restart = false) {
    const { pc } = peer;
    if (peer.negotiating || this.peers.get(peer.id) !== peer || pc.signalingState !== "stable") return;
    peer.negotiating = true;
    try {
      await pc.setLocalDescription(await pc.createOffer(restart ? { iceRestart: true } : undefined));
      if (!pc.localDescription) return;
      this.sendSignal(peer, { kind: "description", description: pc.localDescription.toJSON() });
      clearTimeout(peer.offerTimer);
      peer.offerTimer = setTimeout(() => {
        if (this.peers.get(peer.id) !== peer || pc.signalingState !== "have-local-offer") return;
        void pc.setLocalDescription({ type: "rollback" }).then(() => this.createOffer(peer, restart))
          .catch((error: unknown) => this.report(error));
      }, 12_000);
    } finally {
      peer.negotiating = false;
    }
  }

  private sendSignal(peer: Peer, signal: RoomSignal) {
    peer.signalQueue = peer.signalQueue.then(async () => {
      if (this.peers.get(peer.id) !== peer) return;
      await this.action({ action: "signal", to: peer.id, toVersion: peer.version, signal });
    }).catch((error: unknown) => {
      if (error instanceof RoomRequestError && [404, 409].includes(error.status)) return;
      this.report(error);
    });
  }

  private async handleEvent(event: RoomEvent) {
    if (event.kind === "control") {
      if (event.from === this.hostId) this.callbacks.onControl?.(event.data, event.from);
      return;
    }

    const peer = this.peers.get(event.from);
    if (!peer || peer.version !== event.fromVersion) return;
    const { pc } = peer;
    if (event.signal.kind === "candidate") {
      const candidate = event.signal.candidate;
      if (this.candidateMatches(peer, candidate)) await this.addCandidate(peer, candidate);
      else if (peer.candidates.length < MAX_QUEUED_CANDIDATES) peer.candidates.push(candidate);
      return;
    }

    const description = event.signal.description;
    if (description.type === "offer" && !peer.initiator) {
      await pc.setRemoteDescription(description);
      const transceivers = pc.getTransceivers();
      for (const [index, source] of ROOM_SOURCES.entries()) {
        const transceiver = transceivers[index];
        if (!transceiver || transceiver.receiver.track.kind !== SOURCE_KIND[source]) {
          throw new Error("This guest sent an unsupported studio connection.");
        }
        peer.transceivers[source] = transceiver;
        transceiver.direction = "sendrecv";
      }
      await this.updateSenders(peer);
      await pc.setLocalDescription(await pc.createAnswer());
      if (pc.localDescription) {
        this.sendSignal(peer, { kind: "description", description: pc.localDescription.toJSON() });
      }
      this.syncVisibleTracks(peer);
    } else if (description.type === "answer" && peer.initiator && pc.signalingState === "have-local-offer") {
      await pc.setRemoteDescription(description);
      clearTimeout(peer.offerTimer);
    } else {
      return;
    }

    const candidates = peer.candidates.splice(0);
    for (const candidate of candidates) {
      if (this.candidateMatches(peer, candidate)) await this.addCandidate(peer, candidate);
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
      await Promise.all(ROOM_SOURCES.map(async (source) => {
        const sender = peer.transceivers[source]?.sender;
        const track = this.outgoingTrack(source);
        if (sender && sender.track !== track) await sender.replaceTrack(track);
      }));
    }).catch((error: unknown) => this.report(error));
    return peer.sourceQueue;
  }

  private outgoingTrack(source: RoomSource) {
    if ((source === "screen" || source === "screenAudio") && !this.screenApproved) return null;
    return this.sources[source] ?? null;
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
    for (const source of ROOM_SOURCES) {
      const track = peer.transceivers[source]?.receiver.track;
      const visible = peer.activeSources.has(source) && track?.readyState === "live" ? track : null;
      if (visible === (peer.visibleTracks[source] ?? null)) continue;
      peer.visibleTracks[source] = visible;
      this.callbacks.onTrack?.(peer.id, source, visible);
    }
  }

  private closePeer(peer: Peer) {
    this.peers.delete(peer.id);
    clearTimeout(peer.offerTimer);
    clearTimeout(peer.restartTimer);
    peer.pc.close();
    for (const source of ROOM_SOURCES) {
      if (peer.visibleTracks[source]) this.callbacks.onTrack?.(peer.id, source, null);
    }
    this.callbacks.onConnectionState?.(peer.id, "closed");
  }
}
