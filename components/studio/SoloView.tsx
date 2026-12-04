"use client";

import { FolderOpen, MonitorUp, Video, X } from "lucide-react";
import { useState } from "react";
import { Brand } from "@/components/Brand";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MediaTrack } from "./MediaTrack";
import { ActiveRecordingButtons, CountdownSetting, DeviceControls, RecordingClock, RecordingCountdown } from "./CaptureControls";
import type { StudioModel } from "./useStudio";

export function SoloView({ model, onExit }: { model: StudioModel; onExit: () => void }) {
  const [title, setTitle] = useState("Untitled recording");
  const { local, takeState } = model;
  const { camera, microphone, screen } = local.sources;
  const recording = takeState === "recording" || takeState === "paused";
  const arming = takeState === "arming";
  const finishing = takeState === "finishing";
  const taking = recording || arming || finishing;

  return (
    <main className="studio-surface">
      <header className="studio-header room-header solo-header">
        <Brand linked={false} />
        <h1>Solo recording</h1>
        <RecordingClock clock={model.clock} state={takeState} />
        <Button variant="secondary" size="sm" className="leave-button" disabled={taking} onClick={onExit} aria-label="My projects"><FolderOpen size={15} /><span>My projects</span></Button>
      </header>

      <section className="solo-workspace" aria-label="Recording preview">
        <div className="solo-title-row">
          <Label htmlFor="solo-title">Project title</Label>
          <Input id="solo-title" value={title} maxLength={80} onChange={(event) => setTitle(event.target.value)} readOnly={taking} />
          <CountdownSetting model={model} />
        </div>
        <div className={`room-stage solo-stage ${screen && camera ? "stage-pip" : "stage-focus"}`}>
          {arming && <RecordingCountdown key={model.clock.at} startsAt={model.clock.at} />}
          {screen ? <div className="room-shared"><MediaTrack track={screen} /><div className="participant-caption"><MonitorUp size={14} /> Your screen</div></div> : null}
          {camera && <div className="stage-people"><div className="participant-tile participant-self"><MediaTrack track={camera} /><div className="participant-caption">Your camera</div></div></div>}
          {!screen && !camera && (
            <div className="solo-empty">
              <Video size={27} strokeWidth={1.4} />
              <strong>{microphone ? "Microphone ready" : "Choose what to record"}</strong>
              <span>{microphone ? "You can record audio on its own or add a video source." : "Turn on your camera, microphone, or screen share below."}</span>
            </div>
          )}
        </div>
        <div className="studio-controls">
          <DeviceControls local={local} qualityLocked={taking} />
          {recording ? (
            <div className="record-actions"><ActiveRecordingButtons model={model} /></div>
          ) : (
            <Button className="record-button" disabled={taking || Boolean(local.busy) || !(camera || microphone || screen)} onClick={() => void model.start(title, "You")}>
              <span className="record-glyph" />{arming ? "Starting…" : finishing ? "Saving…" : "Record"}
            </Button>
          )}
        </div>
        {model.error && <div className="studio-error room-error" role="alert"><span>{model.error}</span><Button variant="bare" type="button" aria-label="Dismiss message" onClick={() => model.setError("")}><X size={16} /></Button></div>}
      </section>
    </main>
  );
}
