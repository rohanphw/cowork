"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Mic, MicOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MediaTrack } from "./CaptureControls";
import LocalProjectEditor from "@/components/editor/LocalProjectEditor";
import { getProject } from "@/lib/recording";
import { Lobby } from "./Lobby";
import RoomView from "./RoomView";
import { SoloView } from "./SoloView";
import { useStudio } from "./useStudio";
import type { LocalProject, StudioMode } from "./session";
import "./studio.css";

export default function Studio({ initialMode, initialCode }: { initialMode: StudioMode; initialCode: string }) {
  const router = useRouter();
  const [mode, setMode] = useState(initialMode);
  const [editorProject, setEditorProject] = useState<LocalProject | null>(null);
  const model = useStudio(setEditorProject, mode === "solo", initialMode === "join" ? initialCode : "");

  const callAudio = model.room && <div className="call-audio">
    {Object.entries(model.remoteSources).map(([peerId, tracks]) => <div key={peerId} className="remote-audio">
      {tracks.microphone && <MediaTrack track={tracks.microphone} audio />}
      {tracks.screenAudio && <MediaTrack track={tracks.screenAudio} audio />}
    </div>)}
  </div>;

  if (editorProject) {
    const currentTake = model.lastProject?.id === editorProject.id;
    const micOn = Boolean(model.local.sources.microphone);
    const micLabel = micOn ? "Mute call microphone" : "Enable call microphone";
    return <>
      {callAudio}
      <LocalProjectEditor key={editorProject.id} project={editorProject}
        onBack={() => { if (model.room) setEditorProject(null); else router.push("/projects"); }}
        backLabel={model.room ? "Back to room" : undefined}
        callControl={model.room && <Button variant="bare" size="sm" aria-label={micLabel} title={micLabel}
          aria-pressed={micOn} disabled={!micOn && Boolean(model.local.busy)} onClick={() => void model.local.toggle("microphone")}>
          {micOn ? <Mic size={16} /> : <MicOff size={16} />}
        </Button>}
        pendingTracks={currentTake ? model.pending : 0} guestCount={currentTake ? model.guestCount : 0}
        interrupted={currentTake ? model.interrupted : 0} />
    </>;
  }
  if (model.roomState === "ready") return <>
    {callAudio}
    <RoomView model={model} onOpenEditor={() => {
      const project = model.lastProject;
      if (project) void getProject(project.id).then((saved) => setEditorProject(saved ?? project)).catch((cause: Error) => model.setError(cause.message));
    }} />
  </>;
  if (mode === "solo") return <SoloView model={model} onExit={() => { model.local.clear(); router.push("/projects"); }} />;

  return <Lobby mode={mode} changeMode={(next) => { setMode(next); model.setError(""); }} initialCode={initialCode}
    busy={model.roomState === "connecting"} error={model.error} onEnter={model.enter} />;
}
