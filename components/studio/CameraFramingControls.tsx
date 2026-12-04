"use client";

import { ArrowUp, FlipHorizontal2, Focus, RotateCcw, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { defaultFraming } from "./camera-framing";
import type { StudioModel } from "./useStudio";
import { MediaTrack } from "./MediaTrack";

const positions = [
  ["top left", -1, -1, -45], ["top", 0, -1, 0], ["top right", 1, -1, 45],
  ["left", -1, 0, -90], ["center", 0, 0, 0], ["right", 1, 0, 90],
  ["bottom left", -1, 1, -135], ["bottom", 0, 1, 180], ["bottom right", 1, 1, 135],
] as const;

export function CameraFramingControls({ local }: { local: StudioModel["local"] }) {
  const { framing, changeFraming } = local;
  const changed = framing.zoom !== 1 || framing.mirror !== defaultFraming.mirror || framing.x !== 0 || framing.y !== 0;
  return <Popover>
    <PopoverTrigger asChild>
      <Button variant="bare" className="camera-settings-trigger" aria-label="Camera framing" title="Camera framing">
        <SlidersHorizontal size={17} />
      </Button>
    </PopoverTrigger>
    <PopoverContent className="camera-framing" side="top" align="start" sideOffset={9} collisionPadding={10} aria-label="Camera framing">
      <header><h2>Camera framing</h2>
        <Button variant="secondary" size="sm" onClick={() => changeFraming(defaultFraming)} disabled={!changed} aria-label="Reset camera framing"><RotateCcw size={13} /> Reset</Button>
      </header>
      {local.sources.camera && <div className="framing-preview"><MediaTrack track={local.sources.camera} /></div>}
      <label className="framing-zoom"><span>Zoom <output>{Number(framing.zoom.toFixed(2))}×</output></span>
        <input aria-label="Camera zoom" type="range" min="1" max="3" step=".05" value={framing.zoom}
          onChange={(event) => changeFraming({ ...framing, zoom: event.target.valueAsNumber })} />
      </label>
      <div className="framing-options">
        <div><span className="framing-label">Alignment</span>
          <div className="framing-grid" role="group" aria-label="Camera alignment">
            {positions.map(([label, x, y, angle]) => <Button variant="bare" key={label} aria-label={`Align ${label}`} title={`Align ${label}`}
              aria-pressed={x === framing.x && y === framing.y} onClick={() => changeFraming({ ...framing, x, y })} disabled={framing.zoom === 1}>
              {x || y ? <ArrowUp size={14} style={{ transform: `rotate(${angle}deg)` }} /> : <Focus size={14} />}
            </Button>)}
          </div>
        </div>
        <div><span className="framing-label">Orientation</span>
          <Button variant="secondary" size="sm" className="framing-mirror" aria-pressed={framing.mirror}
            onClick={() => changeFraming({ ...framing, mirror: !framing.mirror })}><FlipHorizontal2 size={16} /> Mirror</Button>
        </div>
      </div>
      <p>{framing.zoom === 1 ? "Zoom in to adjust alignment. " : ""}Framing applies to your call and recording.</p>
    </PopoverContent>
  </Popover>;
}
