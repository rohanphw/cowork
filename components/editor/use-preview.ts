"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { drawComposite, type CompositeTile } from "@/lib/editor/compositor";
import type { OutputAspect } from "@/lib/editor/export-settings";
import { loadSource, syncSources, type MediaSource } from "@/lib/editor/media";
import { openingPreviewTime, type EditorEdit, type EditorTrack } from "@/lib/editor/model";

function sameTiles(previous: CompositeTile[], next: CompositeTile[]) {
  return previous.length === next.length && previous.every((tile, index) => {
    const other = next[index];
    const a = tile.placement, b = other.placement;
    return tile.id === other.id && tile.label === other.label && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  });
}

export function usePreview(tracks: EditorTrack[], edit: EditorEdit, endMs: number, durationMs: number, backgroundImage: ImageBitmap | undefined, aspect: OutputAspect, collectTiles: boolean) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const sources = useRef(new Map<string, MediaSource>());
  const requests = useRef(new Map<string, AbortController>());
  const failed = useRef(new Set<string>());
  const frame = useRef(0);
  const position = useRef(edit.startMs);
  const untouched = useRef(true);
  const isPlaying = useRef(false);
  const controls = useRef({ edit, endMs, durationMs, backgroundImage, collectTiles });
  const [timeMs, setTimeMs] = useState(edit.startMs);
  const [playing, setPlaying] = useState(false);
  const [loadState, setLoadState] = useState({ ready: 0, failed: 0 });
  const [tiles, setTiles] = useState<CompositeTile[]>([]);

  const draw = useCallback(() => {
    const context = canvas.current?.getContext("2d", { alpha: false });
    if (context) {
      const current = controls.current;
      const next = drawComposite(context, sources.current.values(), current.edit, position.current, current.backgroundImage, current.collectTiles);
      if (current.collectTiles) setTiles((previous) => sameTiles(previous, next) ? previous : next);
    }
  }, []);

  const move = useCallback((value: number) => {
    const { edit: current, durationMs: duration } = controls.current;
    untouched.current = false;
    position.current = Math.max(0, Math.min(value, duration > 0 ? duration - 1 : 0));
    syncSources(sources.current.values(), position.current, isPlaying.current, current.volume);
    setTimeMs(position.current);
    draw();
  }, [draw]);

  const pause = useCallback(() => {
    untouched.current = false;
    isPlaying.current = false;
    cancelAnimationFrame(frame.current);
    syncSources(sources.current.values(), position.current, false, controls.current.edit.volume);
    setTimeMs(position.current);
    setPlaying(false);
    draw();
    return position.current;
  }, [draw]);

  const play = useCallback(() => {
    const { edit: current, endMs: end } = controls.current;
    if (!sources.current.size || end <= current.startMs || isPlaying.current) return;
    if (untouched.current || position.current < current.startMs || position.current >= end - 45) position.current = current.startMs;
    untouched.current = false;
    isPlaying.current = true;
    setPlaying(true);
    for (const source of sources.current.values()) source.playBlocked = false;
    syncSources(sources.current.values(), position.current, true, current.volume);
    let lastFrame = performance.now();
    let lastUpdate = 0;
    const tick = (now: number) => {
      const { edit: latest, endMs: finish } = controls.current;
      position.current += now - lastFrame;
      lastFrame = now;
      if (position.current >= finish) {
        position.current = Math.max(latest.startMs, finish - 1);
        pause();
        return;
      }
      syncSources(sources.current.values(), position.current, true, latest.volume);
      draw();
      if (now - lastUpdate >= 48) {
        setTimeMs(position.current);
        lastUpdate = now;
      }
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }, [draw, pause]);

  useEffect(() => {
    controls.current = { edit, endMs, durationMs, backgroundImage, collectTiles };
    syncSources(sources.current.values(), position.current, isPlaying.current, edit.volume);
    draw();
  }, [edit, endMs, durationMs, backgroundImage, aspect, collectTiles, draw]);

  useEffect(() => {
    const map = sources.current;
    const loading = requests.current;
    const errors = failed.current;
    return () => {
      isPlaying.current = false;
      cancelAnimationFrame(frame.current);
      for (const request of loading.values()) request.abort();
      loading.clear();
      for (const source of map.values()) source.dispose();
      map.clear();
      errors.clear();
    };
  }, []);

  useEffect(() => {
    const map = sources.current;
    const loading = requests.current;
    const errors = failed.current;
    const ids = new Set(tracks.map((track) => track.id));
    for (const [id, source] of map) {
      if (!ids.has(id)) {
        source.dispose();
        map.delete(id);
      }
    }
    for (const [id, request] of loading) {
      if (!ids.has(id)) {
        request.abort();
        loading.delete(id);
      }
    }
    for (const id of errors) if (!ids.has(id)) errors.delete(id);
    const updateState = () => setLoadState((previous) => previous.ready === map.size && previous.failed === errors.size ? previous : {
      ready: map.size,
      failed: errors.size,
    });
    for (const track of tracks) {
      if (map.has(track.id) || loading.has(track.id) || errors.has(track.id)) continue;
      const controller = new AbortController();
      loading.set(track.id, controller);
      void loadSource(track, controller.signal).then((source) => {
        if (controller.signal.aborted) {
          source.dispose();
          return;
        }
        source.element.addEventListener("seeked", draw);
        if (source.element instanceof HTMLVideoElement && typeof source.element.requestVideoFrameCallback === "function") {
          // A paused video can report loadeddata or seeked before its pixels
          // are available to drawImage. Redraw when that frame is presented.
          const video = source.element;
          let callback = 0;
          const onFrame = () => {
            video.cancelVideoFrameCallback(callback);
            callback = video.requestVideoFrameCallback(draw);
          };
          video.addEventListener("seeking", onFrame);
          onFrame();
          const dispose = source.dispose;
          source.dispose = () => {
            video.cancelVideoFrameCallback(callback);
            video.removeEventListener("seeking", onFrame);
            video.removeEventListener("seeked", draw);
            dispose();
          };
        }
        map.set(track.id, source);
        if (untouched.current) {
          const { edit: current, endMs: end } = controls.current;
          position.current = openingPreviewTime(tracks, current, end);
          setTimeMs(position.current);
          syncSources(map.values(), position.current, false, current.volume);
        } else {
          syncSources([source], position.current, isPlaying.current, controls.current.edit.volume);
        }
        draw();
      }, () => {
        if (!controller.signal.aborted) errors.add(track.id);
      }).finally(() => {
        if (loading.get(track.id) === controller) {
          loading.delete(track.id);
          updateState();
        }
      });
    }
    updateState();
    draw();
  }, [tracks, draw]);

  return { canvas, timeMs, playing, move, play, pause, tiles, ...loadState };
}
