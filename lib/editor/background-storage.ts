export type EditorBackgroundImage = { file: Blob; name: string };

type StoredBackground = EditorBackgroundImage & { projectId: string };
const store = "backgrounds";

function openBackgroundStorage() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("cowork-editor-assets", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(store, { keyPath: "projectId" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  operation: (objectStore: IDBObjectStore) => IDBRequest<T>,
  signal?: AbortSignal,
) {
  const database = await openBackgroundStorage();
  try {
    signal?.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const tx = database.transaction(store, mode);
      const request = operation(tx.objectStore(store));
      const abort = () => { try { tx.abort(); } catch { /* The request may already have committed. */ } };
      signal?.addEventListener("abort", abort, { once: true });
      tx.oncomplete = () => {
        signal?.removeEventListener("abort", abort);
        resolve(request.result);
      };
      tx.onabort = () => {
        signal?.removeEventListener("abort", abort);
        reject(signal?.reason ?? tx.error ?? new Error("Browser storage was interrupted."));
      };
    });
  } finally {
    database.close();
  }
}

export async function getEditorBackground(projectId: string, signal?: AbortSignal): Promise<EditorBackgroundImage | undefined> {
  return withStore("readonly", (assets) => assets.get(projectId), signal);
}

export async function saveEditorBackground(projectId: string, image: EditorBackgroundImage, signal?: AbortSignal): Promise<void> {
  await withStore("readwrite", (assets) => assets.put({ projectId, ...image } satisfies StoredBackground), signal);
}

export async function deleteEditorBackground(projectId: string, signal?: AbortSignal): Promise<void> {
  await withStore("readwrite", (assets) => assets.delete(projectId), signal);
}
