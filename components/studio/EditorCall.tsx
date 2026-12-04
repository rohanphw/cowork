import { useState } from "react";
import { ChevronDown, ChevronUp, Mic, MicOff, Video, VideoOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ParticipantTile } from "./ParticipantTile";
import type { StudioModel } from "./useStudio";

export function EditorCall({ model }: { model: StudioModel }) {
  const [expanded, setExpanded] = useState(true);
  const { room, snapshot, local } = model;
  if (!room || !snapshot) return null;
  const people = snapshot.participants.filter((person) => person.status === "approved");
  return <aside className="editor-call" aria-label="Live call">
    <div className="editor-call-bar">
      <Button variant="bare" className="call-fold" aria-expanded={expanded} aria-controls="editor-cameras" onClick={() => setExpanded(!expanded)}>
        <span className="call-light" />{model.reconnecting ? "Reconnecting" : "Live call"}<span className="call-count">{people.length}</span>
        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
      </Button>
      {(["microphone", "camera"] as const).map((device) => {
        const on = Boolean(local.sources[device]);
        const label = device === "camera" ? on ? "Turn call camera off" : "Enable call camera" : on ? "Mute call microphone" : "Enable call microphone";
        const Icon = device === "camera" ? on ? Video : VideoOff : on ? Mic : MicOff;
        return <Button key={device} variant="bare" className="device-button" data-source={device} aria-label={label}
          title={label} aria-pressed={on} disabled={!on && Boolean(local.busy)} onClick={() => void local.toggle(device)}><Icon size={17} /></Button>;
      })}
    </div>
    <div id="editor-cameras" className="editor-call-people" hidden={!expanded}>
      {people.map((person) => <ParticipantTile key={person.id} participant={person} self={person.id === room.participantId}
        sources={person.id === room.participantId ? local.sources : model.remoteSources[person.id]} hideNames={model.stage.hideNames} />)}
    </div>
    {model.error && <p className="studio-error" role="alert">{model.error}</p>}
  </aside>;
}
