"use client";

import { useEffect, useState } from "react";
import { Mic, MicOff, MonitorUp, Pause, Play, Square, Video, VideoOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CameraFramingControls } from "./CameraFramingControls";
import { formatTime } from "./session";
import { captureProfiles } from "./useLocalSources";
import type { StudioModel } from "./useStudio";

export function RecordingClock({ clock, state }: Pick<StudioModel, "clock"> & { state: StudioModel["takeState"] }) {
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (state !== "recording") return;
    const interval = setInterval(() => setNow(Date.now()), 175);
    return () => clearInterval(interval);
  }, [state]);
  const elapsedMs = state === "recording" ? clock.elapsedMs + Math.max(0, now - clock.at) : clock.elapsedMs;
  const label = { recording: "REC", paused: "PAUSED", arming: "STARTING", finishing: "SAVING", "save-error": "SAVE FAILED", idle: "STANDBY", finished: "STANDBY" }[state];
  return <div className={`room-clock clock-${state}`}><span />{label}<time>{state === "idle" || state === "finished" ? "00:00:00" : formatTime(elapsedMs)}</time></div>;
}

export function ActiveRecordingButtons({ model }: { model: StudioModel }) {
  const paused = model.takeState === "paused";
  const { pendingAction } = model;
  return <>
    <Button variant="secondary" size="sm" disabled={Boolean(pendingAction)} aria-label={paused ? "Resume" : "Pause"} title={paused ? "Resume" : "Pause"} onClick={model.togglePause}>
      {paused ? <Play size={14} /> : <Pause size={14} />}
      <span className="take-secondary-label">{pendingAction === "pause" ? "Pausing…" : pendingAction === "resume" ? "Resuming…" : paused ? "Resume" : "Pause"}</span>
    </Button>
    <Button size="sm" className="button-stop" aria-label="Stop recording" disabled={Boolean(pendingAction)} onClick={() => void model.stop()}>
      <Square size={13} fill="currentColor" /> <span>{pendingAction === "stop" ? "Stopping…" : <>Stop<span className="take-long-label"> recording</span></>}</span>
    </Button>
  </>;
}

export function DeviceControls({ local, screenOccupied = false, qualityLocked = false }: {
  local: StudioModel["local"];
  screenOccupied?: boolean;
  qualityLocked?: boolean;
}) {
  const resolutions = (["camera", "screen"] as const).flatMap((source) => {
    const settings = source === "camera" ? local.cameraSettings() : local.sources[source]?.getSettings();
    if (!settings?.width || !settings.height) return [];
    const label = source === "camera" ? "Camera" : "Screen";
    return [`${label} ${settings.width}×${settings.height}`];
  });
  const compactQuality = local.quality.id === "auto" ? "Auto" : local.quality.id === "2160p" ? "4K" : local.quality.id;
  return (
    <div className="device-controls">
      <Button variant="bare" type="button" className="device-button" data-source="microphone" title={local.sources.microphone ? "Mute microphone" : "Enable microphone"} aria-label={local.sources.microphone ? "Mute microphone" : "Enable microphone"} aria-pressed={Boolean(local.sources.microphone)} disabled={!local.sources.microphone && Boolean(local.busy)} onClick={() => void local.toggle("microphone")}>{local.sources.microphone ? <Mic size={21} /> : <MicOff size={21} />}<span>Mic</span></Button>
      <div className="camera-buttons">
        <Button variant="bare" type="button" className="device-button" data-source="camera" title={local.sources.camera ? "Turn camera off" : "Enable camera"} aria-label={local.sources.camera ? "Turn camera off" : "Enable camera"} aria-pressed={Boolean(local.sources.camera)} disabled={!local.sources.camera && Boolean(local.busy)} onClick={() => void local.toggle("camera")}>{local.sources.camera ? <Video size={21} /> : <VideoOff size={21} />}<span>Camera</span></Button>
        <CameraFramingControls local={local} />
      </div>
      <Button variant="bare" type="button" className="device-button" data-source="screen" aria-label={local.sources.screen ? "Stop sharing screen" : "Share screen"} aria-pressed={Boolean(local.sources.screen)} disabled={!local.sources.screen && (Boolean(local.busy) || screenOccupied)} title={screenOccupied ? "Someone is already sharing a screen" : local.sources.screen ? "Stop sharing screen" : "Share screen"} onClick={() => void local.toggle("screen")}><MonitorUp size={21} /><span>Share</span></Button>
      <div className="capture-quality">
        <Label htmlFor="capture-quality">Capture quality</Label>
        <Select value={local.quality.id} disabled={qualityLocked || Boolean(local.busy)} onValueChange={(value) => void local.chooseQuality(value)}>
          <SelectTrigger id="capture-quality" aria-label="Capture quality" title={`Capture quality · ${local.quality.label}`} size="sm" aria-describedby={resolutions.length ? "capture-resolution" : undefined}><SelectValue /><span className="quality-compact" aria-hidden="true"><small>Quality</small>{compactQuality}</span></SelectTrigger>
          <SelectContent><div className="quality-menu-heading">Capture quality{resolutions.length > 0 && <small>{resolutions.join(" · ")}</small>}</div>{captureProfiles.map(({ id, label }) => <SelectItem key={id} value={id}>{label}</SelectItem>)}</SelectContent>
        </Select>
        {resolutions.length > 0 && <small id="capture-resolution">{resolutions.join(" · ")}</small>}
      </div>
    </div>
  );
}
