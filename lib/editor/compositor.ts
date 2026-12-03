import { currentCut, defaultBackdrop, defaultTransform, sourceTransformKey, type EditorBackdrop, type EditorEdit, type FramePlacement, type SourceTransform } from "./model";
import { sourceTime, type MediaSource } from "./media";

type Rect = { x: number; y: number; width: number; height: number };
type VideoSource = MediaSource & { element: HTMLVideoElement };
export type CompositeTile = { id: string; key: string; label: string; placement: FramePlacement };
const backgroundLayers = new WeakMap<CanvasRenderingContext2D, { image: ImageBitmap; blur: number; canvas: HTMLCanvasElement }>();

function drawBackdrop(ctx: CanvasRenderingContext2D, backdrop: EditorBackdrop, image?: ImageBitmap) {
  const { width, height } = ctx.canvas;
  ctx.fillStyle = backdrop.color;
  if (backdrop.mode === "gradient") {
    const angle = backdrop.angle * Math.PI / 180;
    const x = Math.sin(angle), y = -Math.cos(angle);
    const half = (Math.abs(x) * width + Math.abs(y) * height) / 2;
    const gradient = ctx.createLinearGradient(width / 2 - x * half, height / 2 - y * half, width / 2 + x * half, height / 2 + y * half);
    gradient.addColorStop(0, backdrop.color);
    gradient.addColorStop(1, backdrop.gradientColor);
    ctx.fillStyle = gradient;
  }
  ctx.fillRect(0, 0, width, height);
  if (backdrop.mode !== "image" || !image?.width || !image.height) {
    backgroundLayers.delete(ctx);
    return;
  }

  const blur = backdrop.blur * height / 720;
  const existing = backgroundLayers.get(ctx);
  if (existing?.image === image && existing.blur === blur && existing.canvas.width === width && existing.canvas.height === height) {
    ctx.drawImage(existing.canvas, 0, 0);
    return;
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const layer = canvas.getContext("2d");
  if (!layer) return;

  const overscan = blur * 3;
  const scale = Math.max((width + overscan * 2) / image.width, (height + overscan * 2) / image.height);
  const imageWidth = image.width * scale;
  const imageHeight = image.height * scale;
  if (blur) layer.filter = `blur(${blur}px)`;
  layer.drawImage(image, (width - imageWidth) / 2, (height - imageHeight) / 2, imageWidth, imageHeight);
  backgroundLayers.set(ctx, { image, blur, canvas });
  ctx.drawImage(canvas, 0, 0);
}

function drawFootage(ctx: CanvasRenderingContext2D, source: VideoSource, rect: Rect, transform: SourceTransform, sceneZoom: number) {
  const { element, track } = source;
  if (element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !element.videoWidth || !element.videoHeight) return;
  const { x, y, width, height } = rect;
  const quarterTurn = transform.rotation === 90 || transform.rotation === 270;
  const rotatedWidth = quarterTurn ? element.videoHeight : element.videoWidth;
  const rotatedHeight = quarterTurn ? element.videoWidth : element.videoHeight;
  const contain = transform.fit === "contain" || (transform.fit === "auto" && track.kind === "screen");
  const scale = (contain ? Math.min : Math.max)(width / rotatedWidth, height / rotatedHeight) * transform.zoom * sceneZoom;
  const drawWidth = element.videoWidth * scale;
  const drawHeight = element.videoHeight * scale;
  const panX = Math.max(0, rotatedWidth * scale - width) * transform.x / 200;
  const panY = Math.max(0, rotatedHeight * scale - height) * transform.y / 200;

  ctx.save();
  ctx.translate(x + width / 2 - panX, y + height / 2 - panY);
  ctx.scale(transform.mirrorX ? -1 : 1, transform.flipY ? -1 : 1);
  ctx.rotate(transform.rotation * Math.PI / 180);
  ctx.drawImage(element, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
  ctx.restore();
}

function drawTile(
  ctx: CanvasRenderingContext2D,
  source: VideoSource,
  rect: Rect,
  backdrop: EditorBackdrop,
  transform: SourceTransform,
  sceneZoom = 1,
  label = false,
) {
  const { x, y, width, height } = rect;
  const unit = ctx.canvas.height / 720;
  const radius = Math.min(backdrop.radius / 100 * ctx.canvas.height, width / 2, height / 2);
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fillStyle = "#111110";
  if (backdrop.shadow) {
    const amount = backdrop.shadow / 100;
    ctx.shadowColor = `rgba(0,0,0,${amount * .8})`;
    ctx.shadowBlur = (8 + 24 * amount) * unit;
    ctx.shadowOffsetY = 12 * amount * unit;
  }
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.clip();
  drawFootage(ctx, source, rect, transform, sceneZoom);

  if (label && source.track.kind !== "screen") {
    const font = Math.max(11, Math.round(ctx.canvas.width / 102));
    const gap = Math.round(font * .60);
    ctx.font = `500 ${font}px "DM Sans Variable", system-ui, sans-serif`;
    ctx.textBaseline = "middle";
    const text = source.track.label;
    const box = Math.min(width - gap * 2, ctx.measureText(text).width + gap * 2);
    if (box > gap * 2 && height > font + gap * 3) {
      const top = y + height - font - gap * 3;
      ctx.fillStyle = "rgba(15, 15, 14, .84)";
      ctx.beginPath();
      ctx.roundRect(x + gap, top, box, font + gap * 2, gap * .6);
      ctx.fill();
      ctx.fillStyle = "#f0eee9";
      ctx.fillText(text, x + gap * 2, top + (font + gap * 2) / 2, box - gap * 2);
    }
  }
  ctx.restore();

  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.strokeStyle = "rgba(235, 230, 222, .18)";
  ctx.lineWidth = Math.max(1, ctx.canvas.width / 1400);
  ctx.stroke();
}

export function drawComposite(
  ctx: CanvasRenderingContext2D,
  sources: Iterable<MediaSource>,
  edit: Pick<EditorEdit, "cuts" | "backdrop" | "transforms">,
  timeMs: number,
  backgroundImage?: ImageBitmap,
  collectTiles = false,
): CompositeTile[] {
  const { width, height } = ctx.canvas;
  const backdrop = edit.backdrop ?? defaultBackdrop;
  drawBackdrop(ctx, backdrop, backgroundImage);

  const visible = Array.from(sources).filter((source): source is VideoSource =>
    source.element instanceof HTMLVideoElement && sourceTime(source, timeMs) !== null,
  ).sort((a, b) => a.track.startMs - b.track.startMs || a.track.id.localeCompare(b.track.id));
  const tiles: CompositeTile[] = [];
  if (!visible.length) return tiles;

  const cut = currentCut(edit.cuts, timeMs);
  const screen = visible.find((source) => source.track.kind === "screen");
  const primary = visible.find((source) => source.track.id === cut.focusTrackId)
    ?? (cut.focusParticipantId ? visible.find((source) => source.track.kind === "camera" && source.track.participantId === cut.focusParticipantId) : undefined)
    ?? screen ?? visible[0];
  const layout = cut.layout === "auto" ? (screen ? "pip" : "grid") : cut.layout;
  const inset = Math.round(Math.min(width, height) * backdrop.padding / 100);
  const gap = Math.round(width * .012);
  const frame: Rect = { x: inset, y: inset, width: width - 2 * inset, height: height - 2 * inset };
  const zoom = cut.zoom ?? 1;
  const composeTile = (source: VideoSource, preset: Rect, sceneZoom = 1, label = false) => {
    const key = sourceTransformKey(source.track);
    const placement = cut.placements?.[key];
    const rect = placement
      ? { x: placement.x * width, y: placement.y * height, width: placement.width * width, height: placement.height * height }
      : preset;
    drawTile(ctx, source, rect, backdrop, edit.transforms?.[key] ?? defaultTransform, sceneZoom, label && !cut.hideNames);
    if (collectTiles) tiles.push({ id: source.track.id, key, label: source.track.label, placement: placement ?? {
      x: rect.x / width, y: rect.y / height, width: rect.width / width, height: rect.height / height,
    } });
  };

  if (layout === "focus" || visible.length === 1) {
    composeTile(primary, frame, zoom);
    return tiles;
  }
  if (layout === "grid") {
    const columns = visible.length <= 4 ? 2 : 3;
    const rows = Math.ceil(visible.length / columns);
    const tileWidth = (frame.width - gap * (columns - 1)) / columns;
    const tileHeight = (frame.height - gap * (rows - 1)) / rows;
    visible.forEach((source, index) => {
      const row = Math.floor(index / columns);
      const column = index % columns;
      const inRow = Math.min(columns, visible.length - row * columns);
      const rect = {
        x: frame.x + (columns - inRow) * (tileWidth + gap) / 2 + column * (tileWidth + gap),
        y: frame.y + row * (tileHeight + gap),
        width: tileWidth,
        height: tileHeight,
      };
      composeTile(source, rect, source === primary ? zoom : 1, true);
    });
    return tiles;
  }

  composeTile(primary, frame, zoom);
  const secondary = visible.filter((source) => source !== primary).slice(0, 5);
  const bubbleWidth = Math.min(frame.width * .20, (frame.width - gap * (secondary.length + 1)) / secondary.length);
  const bubbleHeight = bubbleWidth * 9 / 16;
  const position = cut.bubblePosition ?? "bottom-right";
  const atLeft = position.endsWith("left");
  const atTop = position.startsWith("top");
  secondary.forEach((source, index) => {
    composeTile(source, {
      x: atLeft ? frame.x + gap + index * (bubbleWidth + gap) : frame.x + frame.width - (index + 1) * (bubbleWidth + gap),
      y: atTop ? frame.y + gap : frame.y + frame.height - bubbleHeight - gap,
      width: bubbleWidth,
      height: bubbleHeight,
    }, 1, true);
  });
  return tiles;
}
