import type { BubblePosition, EditorEdit, FramePlacement } from "./model";

export type PlacementAction = "move" | BubblePosition;

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function adjustPlacement(
  rect: FramePlacement,
  action: PlacementAction,
  dx: number,
  dy: number,
  bounds: { width: number; height: number },
  lockAspect: boolean,
): FramePlacement {
  if (action === "move") {
    return { ...rect, x: clamp(rect.x + dx, 0, 1 - rect.width), y: clamp(rect.y + dy, 0, 1 - rect.height) };
  }

  const left = action.endsWith("left");
  const top = action.startsWith("top");
  const anchorX = left ? rect.x + rect.width : rect.x;
  const anchorY = top ? rect.y + rect.height : rect.y;
  const maxWidth = left ? anchorX : 1 - anchorX;
  const maxHeight = top ? anchorY : 1 - anchorY;
  const minWidth = Math.min(rect.width, .06);
  const minHeight = Math.min(rect.height, .06);
  const changeX = left ? -dx : dx;
  const changeY = top ? -dy : dy;
  let width: number;
  let height: number;

  if (lockAspect) {
    const pixelWidth = rect.width * bounds.width;
    const pixelHeight = rect.height * bounds.height;
    const delta = (changeX * bounds.width * pixelWidth + changeY * bounds.height * pixelHeight) / (pixelWidth ** 2 + pixelHeight ** 2);
    const factor = clamp(1 + delta, Math.max(minWidth / rect.width, minHeight / rect.height), Math.min(maxWidth / rect.width, maxHeight / rect.height));
    width = rect.width * factor;
    height = rect.height * factor;
  } else {
    width = clamp(rect.width + changeX, minWidth, maxWidth);
    height = clamp(rect.height + changeY, minHeight, maxHeight);
  }

  return { x: left ? anchorX - width : anchorX, y: top ? anchorY - height : anchorY, width, height };
}

export function setTilePlacement(edit: EditorEdit, cutTime: number, key: string, placement: FramePlacement | null): EditorEdit {
  return { ...edit, cuts: edit.cuts.map((cut) => {
    if (cut.timeMs !== cutTime) return cut;
    const placements = { ...cut.placements };
    if (placement) placements[key] = placement;
    else delete placements[key];
    return { ...cut, placements };
  }) };
}
