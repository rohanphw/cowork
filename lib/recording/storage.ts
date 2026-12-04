import type { RecordingProject, RecordingTrack, TrackIdentity } from "./types";

interface StoredChunk {
  trackId: string;
  index: number;
  data: Blob;
}

const listeners = new Set<(projectId: string) => void>();
let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;

  database = new Promise((resolve, reject) => {
    const request = indexedDB.open("cowork-recordings", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("projects", { keyPath: "id" });
      db.createObjectStore("tracks", { keyPath: "id" }).createIndex("projectId", "projectId");
      db.createObjectStore("chunks", { keyPath: ["trackId", "index"] }).createIndex("trackId", "trackId");
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
  });

  database.catch(() => {
    database = undefined;
  });
  return database;
}

function getResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(transaction: IDBTransaction): Promise<void> {
  const result = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("Recording storage was interrupted."));
  });
  // The request can fail before the caller reaches its commit wait.
  void result.catch(() => undefined);
  return result;
}

function notify(projectId: string) {
  for (const listener of listeners) listener(projectId);
}

export function subscribeRecordingChanges(listener: (projectId: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Only the authenticated local resume path may reopen an existing take.
export async function createProject(project: RecordingProject): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction("projects", "readwrite");
  const done = committed(tx);
  tx.objectStore("projects").add(project);
  try {
    await done;
  } catch (error) {
    if (tx.error?.name === "ConstraintError") throw new Error("This take already exists on this device. Start a new take.");
    throw error;
  }
  notify(project.id);
}

export async function saveProject(project: RecordingProject): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction("projects", "readwrite");
  const done = committed(tx);
  const store = tx.objectStore("projects");
  const existing: RecordingProject | undefined = await getResult(store.get(project.id));
  if (!existing || existing.roomSession?.code !== project.roomSession?.code ||
      existing.roomSession?.participantId !== project.roomSession?.participantId) {
    throw new Error("This recording is no longer available in this session.");
  }
  // A concurrent title edit or final save may still hold a copy from before a guest's acknowledgement.
  store.put({ ...project, ...(existing?.receivedGuestIds && { receivedGuestIds: existing.receivedGuestIds }),
    ...(existing?.captureIncomplete && { captureIncomplete: true }) });
  await done;
  notify(project.id);
}

function requireHostProject(project: RecordingProject | undefined, hostId: string): asserts project is RecordingProject {
  if (!project || (project.roomSession && project.roomSession.participantId !== hostId)) {
    throw new Error("This take is no longer available for guest transfers.");
  }
}

export async function saveGuestReceipt({ projectId, peerId, hostId }: GuestWrite): Promise<boolean> {
  const db = await openDatabase();
  const tx = db.transaction(["projects", "tracks"], "readwrite", { durability: "strict" });
  const done = committed(tx);
  const store = tx.objectStore("projects");
  const project: RecordingProject | undefined = await getResult(store.get(projectId));
  requireHostProject(project, hostId);
  const tracks: RecordingTrack[] = await getResult(tx.objectStore("tracks").index("projectId").getAll(projectId));
  if (tracks.some((track) => track.peerId === peerId && (!track.complete || !track.chunkCount))) return false;
  if (!project.receivedGuestIds?.includes(peerId)) {
    store.put({ ...project, receivedGuestIds: [...(project.receivedGuestIds ?? []), peerId] });
  }
  await done;
  return true;
}

export async function getProject(id: string): Promise<RecordingProject | undefined> {
  const db = await openDatabase();
  return getResult(db.transaction("projects").objectStore("projects").get(id));
}

export async function listProjects(): Promise<RecordingProject[]> {
  const db = await openDatabase();
  const projects: RecordingProject[] = await getResult(db.transaction("projects").objectStore("projects").getAll());
  return projects.sort((a, b) => b.createdAt - a.createdAt);
}

export async function listTracks(projectId: string): Promise<RecordingTrack[]> {
  const db = await openDatabase();
  const tracks: RecordingTrack[] = await getResult(
    db.transaction("tracks").objectStore("tracks").index("projectId").getAll(projectId),
  );
  return tracks.sort((a, b) => a.offsetMs - b.offsetMs || a.id.localeCompare(b.id));
}

const GiB = 1024 ** 3;
const guestStorageReserve = GiB / 4;

async function checkGuestBudget(store: IDBObjectStore, identity: TrackIdentity, hostId: string, action: "track" | "chunk", bytes = 0) {
  // Read and enforce totals in the same transaction as the insert, including tracks from earlier connections.
  const tracks: RecordingTrack[] = await getResult(store.index("projectId").getAll(identity.projectId));
  const guests = tracks.filter((track) => track.peerId !== hostId);
  const peer = guests.filter((track) => track.peerId === identity.peerId);
  if (action === "track") {
    if (peer.length >= 128 || guests.length >= 512) throw new Error("Guest track limit reached for this take.");
    return;
  }
  if (peer.reduce((n, t) => n + t.byteLength, bytes) > 16 * GiB ||
      guests.reduce((n, t) => n + t.byteLength, bytes) > 32 * GiB ||
      peer.reduce((n, t) => n + t.chunkCount, 1) > 131_072 ||
      guests.reduce((n, t) => n + t.chunkCount, 1) > 524_288) {
    throw new Error("Guest recording limit reached for this take. The guest can download their originals.");
  }
}

export async function openTrack(identity: TrackIdentity, hostId?: string): Promise<RecordingTrack> {
  const db = await openDatabase();
  const tx = db.transaction(hostId ? ["projects", "tracks"] : "tracks", "readwrite");
  const done = committed(tx);
  const store = tx.objectStore("tracks");
  const existing: RecordingTrack | undefined = await getResult(store.get(identity.id));
  if (hostId) {
    const project: RecordingProject | undefined = await getResult(tx.objectStore("projects").get(identity.projectId));
    requireHostProject(project, hostId);
    if (!existing && project.receivedGuestIds?.includes(identity.peerId)) throw new Error("This guest recording has already been delivered.");
  }
  if (existing) {
    await done;
    if (
      existing.projectId !== identity.projectId || existing.peerId !== identity.peerId ||
      existing.kind !== identity.kind || existing.mimeType !== identity.mimeType ||
      existing.offsetMs !== identity.offsetMs
    ) {
      throw new Error("This track belongs to a different recording.");
    }
    return existing;
  }

  if (hostId) await checkGuestBudget(store, identity, hostId, "track");
  const track: RecordingTrack = { ...identity, durationMs: 0, chunkCount: 0, byteLength: 0, complete: false };
  store.add(track);
  await done;
  return track;
}

export async function readChunk(trackId: string, index: number): Promise<Blob | undefined> {
  const db = await openDatabase();
  const chunk: StoredChunk | undefined = await getResult(
    db.transaction("chunks").objectStore("chunks").get([trackId, index]),
  );
  return chunk?.data;
}

export async function writeChunk(
  trackId: string, index: number, data: Blob, durationMs: number, guest?: GuestWrite,
): Promise<RecordingTrack> {
  const db = await openDatabase();
  const tx = db.transaction(["tracks", "chunks"], "readwrite", { durability: "strict" });
  const done = committed(tx);
  const trackStore = tx.objectStore("tracks");
  const track: RecordingTrack | undefined = await getResult(trackStore.get(trackId));
  if (guest) requireGuestTrack(track, guest);
  if (!track || track.chunkCount < index || (track.complete && index === track.chunkCount)) {
    throw new Error("Recording chunks arrived out of sequence.");
  }
  if (track.chunkCount > index) {
    await done;
    return track;
  }

  if (guest) await checkGuestBudget(trackStore, track, guest.hostId, "chunk", data.size);
  tx.objectStore("chunks").add({ trackId, index, data } satisfies StoredChunk);
  const updated: RecordingTrack = {
    ...track,
    chunkCount: track.chunkCount + 1,
    byteLength: track.byteLength + data.size,
    durationMs: Math.max(track.durationMs, durationMs),
  };
  trackStore.put(updated);
  await done;
  notify(track.projectId);
  return updated;
}

type GuestWrite = { hostId: string; projectId: string; peerId: string };

function requireGuestTrack(track: RecordingTrack | undefined, guest: GuestWrite) {
  if (!track || track.projectId !== guest.projectId || track.peerId !== guest.peerId || track.peerId === guest.hostId) {
    throw new Error("This track belongs to a different recording or participant.");
  }
}

export async function writeGuestChunk(guest: GuestWrite, trackId: string, index: number, data: Blob, durationMs: number) {
  // Serialize guest quota checks across this origin's tabs. Local capture never waits on this lock.
  if (!navigator.locks || !navigator.storage?.estimate) {
    throw new Error("This browser cannot check space for guest recordings. The guest can download their originals.");
  }
  return navigator.locks.request("cowork-guest-storage", async () => {
    const estimate = await navigator.storage.estimate();
    if (estimate.quota === undefined || estimate.usage === undefined ||
        estimate.quota - estimate.usage - data.size < guestStorageReserve) {
      throw new Error("Guest transfer stopped to preserve local recording space. The guest can download their originals.");
    }
    return writeChunk(trackId, index, data, durationMs, guest);
  });
}

export async function finishTrack(trackId: string, chunkCount: number, durationMs: number, guest?: GuestWrite): Promise<RecordingTrack> {
  const db = await openDatabase();
  const tx = db.transaction("tracks", "readwrite", { durability: "strict" });
  const done = committed(tx);
  const store = tx.objectStore("tracks");
  const track: RecordingTrack | undefined = await getResult(store.get(trackId));
  if (guest) requireGuestTrack(track, guest);
  if (!track || track.chunkCount !== chunkCount) throw new Error("This track is missing recording chunks.");
  if (guest && track.complete) {
    if (track.durationMs !== durationMs) throw new Error("This guest recording is already finalized.");
    return track;
  }
  const updated: RecordingTrack = { ...track, durationMs, complete: true };
  store.put(updated);
  await done;
  notify(track.projectId);
  return updated;
}

export async function getTrackBlob(trackId: string): Promise<Blob> {
  const db = await openDatabase();
  const tx = db.transaction(["tracks", "chunks"]);
  const [track, chunks]: [RecordingTrack | undefined, StoredChunk[]] = await Promise.all([
    getResult(tx.objectStore("tracks").get(trackId)),
    getResult(tx.objectStore("chunks").index("trackId").getAll(trackId)),
  ]);
  if (!track || chunks.length === 0) throw new Error("No recording media is saved for this track.");
  return new Blob(chunks.sort((a, b) => a.index - b.index).map(({ data }) => data), { type: track.mimeType });
}

export async function deleteProject(projectId: string): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(["projects", "tracks", "chunks"], "readwrite");
  const done = committed(tx);
  const tracks = tx.objectStore("tracks");
  const ids = await getResult(tracks.index("projectId").getAllKeys(projectId));
  for (const trackId of ids) {
    tracks.delete(trackId);
    tx.objectStore("chunks").delete(IDBKeyRange.bound([trackId, 0], [trackId, Number.MAX_SAFE_INTEGER]));
  }
  tx.objectStore("projects").delete(projectId);
  await done;
  notify(projectId);
}
