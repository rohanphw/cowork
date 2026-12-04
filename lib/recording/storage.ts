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

export async function saveProject(project: RecordingProject): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction("projects", "readwrite");
  const done = committed(tx);
  const store = tx.objectStore("projects");
  const existing: RecordingProject | undefined = await getResult(store.get(project.id));
  // A concurrent title edit or final save may still hold a copy from before a guest's acknowledgement.
  store.put({ ...project, ...(existing?.receivedGuestIds && { receivedGuestIds: existing.receivedGuestIds }),
    ...(existing?.captureIncomplete && { captureIncomplete: true }) });
  await done;
  notify(project.id);
}

export async function saveGuestReceipt(projectId: string, peerId: string): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction("projects", "readwrite", { durability: "strict" });
  const done = committed(tx);
  const store = tx.objectStore("projects");
  const project: RecordingProject | undefined = await getResult(store.get(projectId));
  if (!project) throw new Error("The guest recording has no local project.");
  if (!project.receivedGuestIds?.includes(peerId)) {
    store.put({ ...project, receivedGuestIds: [...(project.receivedGuestIds ?? []), peerId] });
  }
  await done;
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

export async function openTrack(identity: TrackIdentity): Promise<RecordingTrack> {
  const db = await openDatabase();
  const tx = db.transaction("tracks", "readwrite");
  const done = committed(tx);
  const store = tx.objectStore("tracks");
  const existing: RecordingTrack | undefined = await getResult(store.get(identity.id));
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
  trackId: string, index: number, data: Blob, durationMs: number,
): Promise<RecordingTrack> {
  const db = await openDatabase();
  const tx = db.transaction(["tracks", "chunks"], "readwrite", { durability: "strict" });
  const done = committed(tx);
  const trackStore = tx.objectStore("tracks");
  const track: RecordingTrack | undefined = await getResult(trackStore.get(trackId));
  if (!track || track.chunkCount < index || (track.complete && index === track.chunkCount)) {
    throw new Error("Recording chunks arrived out of sequence.");
  }
  if (track.chunkCount > index) {
    await done;
    return track;
  }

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

export async function finishTrack(trackId: string, chunkCount: number, durationMs: number): Promise<RecordingTrack> {
  const db = await openDatabase();
  const tx = db.transaction("tracks", "readwrite", { durability: "strict" });
  const done = committed(tx);
  const store = tx.objectStore("tracks");
  const track: RecordingTrack | undefined = await getResult(store.get(trackId));
  if (!track || track.chunkCount !== chunkCount) throw new Error("This track is missing recording chunks.");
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
