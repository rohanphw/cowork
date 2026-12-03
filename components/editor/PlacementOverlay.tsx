"use client";

import { useRef, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { Button } from "@/components/ui/button";
import type { CompositeTile } from "@/lib/editor/compositor";
import type { BubblePosition, FramePlacement } from "@/lib/editor/model";
import { adjustPlacement, type PlacementAction } from "@/lib/editor/placement";
import styles from "./editor.module.css";

const corners: BubblePosition[] = ["top-left", "top-right", "bottom-left", "bottom-right"];

type Draft = { key: string; placement: FramePlacement };
type PointerEdit = {
  pointerId: number;
  key: string;
  action: PlacementAction;
  start: { x: number; y: number };
  bounds: DOMRect;
  original: FramePlacement;
  active: boolean;
};

export function PlacementOverlay({ tiles, tones, selected, onSelect, onDraft, onCommit }: {
  tiles: CompositeTile[];
  tones: ReadonlyMap<string, string>;
  selected?: string;
  onSelect: (key: string) => void;
  onDraft: (draft: Draft | null) => void;
  onCommit: (draft: Draft) => void;
}) {
  const canvasOverlay = useRef<HTMLDivElement>(null);
  const pointerEdit = useRef<PointerEdit | null>(null);

  function pointerDown(event: PointerEvent<HTMLButtonElement>, tile: CompositeTile, action: PlacementAction) {
    const bounds = canvasOverlay.current?.getBoundingClientRect();
    if (event.button !== 0 || !bounds?.width || !bounds.height || pointerEdit.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    onSelect(tile.key);
    pointerEdit.current = {
      pointerId: event.pointerId, key: tile.key, action, bounds, original: tile.placement,
      start: { x: event.clientX, y: event.clientY }, active: false,
    };
  }

  function calculate(event: PointerEvent<HTMLButtonElement>, pointer: PointerEdit) {
    return adjustPlacement(pointer.original, pointer.action,
      (event.clientX - pointer.start.x) / pointer.bounds.width,
      (event.clientY - pointer.start.y) / pointer.bounds.height,
      pointer.bounds, !event.shiftKey,
    );
  }

  function pointerMove(event: PointerEvent<HTMLButtonElement>) {
    const pointer = pointerEdit.current;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    if (!pointer.active && Math.hypot(event.clientX - pointer.start.x, event.clientY - pointer.start.y) < 3) return;
    pointer.active = true;
    onDraft({ key: pointer.key, placement: calculate(event, pointer) });
  }

  function pointerUp(event: PointerEvent<HTMLButtonElement>) {
    const pointer = pointerEdit.current;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    pointerEdit.current = null;
    if (pointer.active) onCommit({ key: pointer.key, placement: calculate(event, pointer) });
  }

  function cancelPointer(event: PointerEvent<HTMLButtonElement>) {
    if (pointerEdit.current?.pointerId !== event.pointerId) return;
    pointerEdit.current = null;
    onDraft(null);
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>, tile: CompositeTile, action: PlacementAction) {
    const bounds = canvasOverlay.current?.getBoundingClientRect();
    const horizontal = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    const vertical = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (!bounds?.width || !bounds.height || (!horizontal && !vertical)) return;
    event.preventDefault();
    const step = action === "move" && event.shiftKey ? .03 : .01;
    onCommit({ key: tile.key, placement: adjustPlacement(tile.placement, action, horizontal * step, vertical * step, bounds, !event.shiftKey) });
  }

  return <div className={styles.placementOverlay} ref={canvasOverlay} role="group" aria-label="Preview source placement">
    {tiles.map((tile) => {
      const { x, y, width, height } = tile.placement;
      const active = selected === tile.key;
      return <div className={styles.placementTile} key={tile.id} data-selected={active} style={{
        left: `${x * 100}%`, top: `${y * 100}%`, width: `${width * 100}%`, height: `${height * 100}%`, "--track-tone": tones.get(tile.key),
      } as CSSProperties}>
        <Button variant="bare" type="button" className={styles.placementMove} aria-label={`Move ${tile.label}`} aria-pressed={active}
          onFocus={() => onSelect(tile.key)} onClick={() => onSelect(tile.key)} onKeyDown={(event) => keyDown(event, tile, "move")}
          onPointerDown={(event) => pointerDown(event, tile, "move")} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={cancelPointer} onLostPointerCapture={cancelPointer} />
        {active && corners.map((corner) => <Button variant="bare" type="button" key={corner} data-corner={corner} className={styles.placementHandle}
          aria-label={`Resize ${tile.label} from ${corner.replace("-", " ")}`} title="Drag to resize, or hold Shift to resize freely"
          onKeyDown={(event) => keyDown(event, tile, corner)} onPointerDown={(event) => pointerDown(event, tile, corner)}
          onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={cancelPointer} onLostPointerCapture={cancelPointer} />)}
      </div>;
    })}
  </div>;
}
