import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ChevronLeft, GripVertical, Mic, MicOff, PanelLeftOpen, Video, VideoOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ParticipantTile } from "./ParticipantTile";
import type { StudioModel } from "./useStudio";

export function EditorCall({ model }: { model: StudioModel }) {
  const [expanded, setExpanded] = useState(true);
  const dock = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const hide = useRef<HTMLButtonElement>(null);
  const show = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const drag = useRef<{ id: number; dx: number; dy: number; startX: number; startY: number } | null>(null);
  const dragged = useRef(false);
  const { room, snapshot, local } = model;

  useLayoutEffect(() => {
    if (moveFocus.current) (expanded ? hide : show).current?.focus({ preventScroll: true });
  }, [expanded]);

  function togglePanel() {
    moveFocus.current = true;
    setExpanded(!expanded);
  }

  function move(x: number, y: number) {
    const rect = (expanded ? panel : show).current?.getBoundingClientRect();
    if (!rect || !dock.current) return;
    if (expanded) dock.current.style.setProperty("--call-x", Math.max(8, Math.min(x, document.documentElement.clientWidth - rect.width - 8)) + "px");
    dock.current.style.setProperty("--call-y", Math.max(8, Math.min(y, window.innerHeight - rect.height - 8)) + "px");
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>) {
    const rect = (expanded ? panel : show).current?.getBoundingClientRect();
    if (!rect || !event.isPrimary || event.button !== 0) return;
    drag.current = { id: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top, startX: event.clientX, startY: event.clientY };
    dragged.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
    panel.current?.setAttribute("data-dragging", "");
  }

  function pointerMove(event: PointerEvent<HTMLButtonElement>) {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    if (!dragged.current && Math.hypot(event.clientX - start.startX, event.clientY - start.startY) < 5) return;
    dragged.current = true;
    move(event.clientX - start.dx, event.clientY - start.dy);
  }

  function endDrag() {
    drag.current = null;
    panel.current?.removeAttribute("data-dragging");
  }

  function moveWithKeys(event: KeyboardEvent<HTMLButtonElement>) {
    const rect = (expanded ? panel : show).current?.getBoundingClientRect();
    const keys = expanded ? ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"] : ["ArrowUp", "ArrowDown"];
    if (!rect || !keys.includes(event.key)) return;
    event.preventDefault();
    const step = 24;
    move(rect.left + (event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0),
      rect.top + (event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0));
  }

  if (!room || !snapshot) return null;
  const people = snapshot.participants.filter((person) => person.status === "approved");
  const status = model.reconnecting ? "Reconnecting" : "Live call";
  return <div ref={dock} className="editor-call-dock" data-reconnecting={model.reconnecting || undefined}>
    <aside ref={panel} id="editor-call-panel" className="editor-call" aria-label="Live call" inert={!expanded}>
      <div id="editor-cameras" className="editor-call-people">
        {people.map((person) => <ParticipantTile key={person.id} participant={person} self={person.id === room.participantId}
          sources={person.id === room.participantId ? local.sources : model.remoteSources[person.id]} hideNames={model.stage.hideNames} />)}
      </div>
      <div className="editor-call-bar">
        <button type="button" className="call-grip" aria-label={`Move call panel. ${status}, ${people.length} in call`}
          title={`${status} · ${people.length} in call. Drag or use arrow keys to move`} onKeyDown={moveWithKeys}
          onPointerDown={startDrag} onPointerMove={pointerMove} onLostPointerCapture={endDrag}>
          <GripVertical size={13} /><span className="call-light" />{model.reconnecting ? status : people.length}
        </button>
        {(["microphone", "camera"] as const).map((device) => {
          const on = Boolean(local.sources[device]);
          const label = device === "camera" ? on ? "Turn call camera off" : "Enable call camera" : on ? "Mute call microphone" : "Enable call microphone";
          const Icon = device === "camera" ? on ? Video : VideoOff : on ? Mic : MicOff;
          return <Button key={device} variant="bare" className="device-button" data-source={device} aria-label={label}
            title={label} aria-pressed={on} disabled={!on && Boolean(local.busy)} onClick={() => void local.toggle(device)}><Icon size={16} /></Button>;
        })}
        <button ref={hide} type="button" className="call-hide" aria-label="Hide call panel" title="Hide call panel"
          aria-controls="editor-call-panel" aria-expanded={expanded} onClick={togglePanel}><ChevronLeft size={17} /></button>
      </div>
      {model.error && <p className="studio-error" role="alert">{model.error}</p>}
    </aside>
    <button ref={show} type="button" className="call-edge-tab" hidden={expanded} aria-label={`Show call panel. ${status}, ${people.length} in call`}
      title="Show call panel · drag or use up/down arrows to move" aria-controls="editor-call-panel" aria-expanded={expanded}
      onPointerDown={startDrag} onPointerMove={pointerMove} onLostPointerCapture={endDrag} onKeyDown={moveWithKeys}
      onClick={(event) => { if (!event.detail || !dragged.current) togglePanel(); }}>
      <span className="call-light" /><PanelLeftOpen size={17} />
    </button>
  </div>;
}
