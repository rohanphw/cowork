"use client";

import { useEffect, useRef, useState } from "react";
import { deleteEditorBackground, getEditorBackground, saveEditorBackground } from "@/lib/editor/background-storage";

type LoadedImage = { bitmap: ImageBitmap; name: string };

const supportedTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/avif", "image/gif", "image/bmp"]);
const maxImageBytes = 15 * 1024 * 1024;

export function useBackdropImage(projectId: string) {
  const [image, setImage] = useState<LoadedImage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const operation = useRef<AbortController | null>(null);

  useEffect(() => {
    const request = new AbortController();
    operation.current = request;
    void (async () => {
      try {
        const saved = await getEditorBackground(projectId, request.signal);
        if (!saved || request.signal.aborted) return;
        const bitmap = await createImageBitmap(saved.file);
        if (request.signal.aborted) bitmap.close();
        else setImage({ bitmap, name: saved.name });
      } catch {
        if (!request.signal.aborted) setError("The saved background image couldn’t be opened.");
      }
    })();
    return () => { operation.current?.abort(); };
  }, [projectId]);

  useEffect(() => () => image?.bitmap.close(), [image]);

  async function chooseImage(file: File) {
    if (!supportedTypes.has(file.type) || file.size > maxImageBytes) {
      setError("Choose a PNG, JPEG, WebP, AVIF, GIF or BMP up to 15 MB.");
      return false;
    }
    operation.current?.abort();
    const request = new AbortController();
    operation.current = request;
    setBusy(true);
    setError("");
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(file);
      await saveEditorBackground(projectId, { file, name: file.name }, request.signal);
      request.signal.throwIfAborted();
      setImage({ bitmap, name: file.name });
      return true;
    } catch {
      bitmap?.close();
      if (!request.signal.aborted) setError("This image couldn’t be opened or saved in browser storage.");
      return false;
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  async function removeImage() {
    operation.current?.abort();
    const request = new AbortController();
    operation.current = request;
    setBusy(true);
    setError("");
    try {
      await deleteEditorBackground(projectId, request.signal);
      request.signal.throwIfAborted();
      setImage(undefined);
      return true;
    } catch {
      if (!request.signal.aborted) setError("This image couldn’t be removed from browser storage.");
      return false;
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }

  return { image, chooseImage, removeImage, busy, error };
}
