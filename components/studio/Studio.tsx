"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Mic, MicOff } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { MediaTrack } from "./MediaTrack";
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
    {model.snapshot?.participants.map(({ id: peerId }) => <div key={peerId} className="remote-audio">
      {model.microphones[peerId] && <MediaTrack track={model.microphones[peerId]} audio />}
      {model.remoteSources[peerId]?.screenAudio && <MediaTrack track={model.remoteSources[peerId]?.screenAudio} audio />}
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
  const incompleteGuest = Object.values(model.transfer).includes("incomplete");
  const incomplete = model.lastProject?.captureIncomplete || incompleteGuest;
  const choice = model.takeState === "save-error" ? <AlertDialog open>
    <AlertDialogContent className="studio-dialog">
      <AlertDialogTitle>Recording stopped. Save failed.</AlertDialogTitle>
      <AlertDialogDescription>{model.error} Keep this tab open and retry to finish saving this take.</AlertDialogDescription>
      <Button onClick={model.retrySave}>Retry save</Button>
    </AlertDialogContent>
  </AlertDialog> : model.chooseNextTake && model.lastProject && <AlertDialog open onOpenChange={(open) => { if (!open) model.dismissTakeChoice(); }}>
    <AlertDialogContent className="studio-dialog">
      <AlertDialogTitle>{incomplete ? "Recording incomplete" : model.pending ? "Recording stopped" : "Recording saved"}</AlertDialogTitle>
      <AlertDialogDescription>{model.lastProject.captureIncomplete ? "Some local footage could not be saved. You can review any saved tracks in the editor." : incompleteGuest ? "Some guest footage could not be delivered. You can review the tracks received so far in the editor." : model.pending ? "Guest tracks are still arriving. Keep this room open to receive them." : "Open this take in the editor or set up your next recording."}</AlertDialogDescription>
      <div className="studio-dialog-actions">
        <AlertDialogCancel asChild><Button variant="secondary">Record again</Button></AlertDialogCancel>
        <AlertDialogAction asChild><Button onClick={() => setEditorProject(model.lastProject)}>Open editor</Button></AlertDialogAction>
      </div>
    </AlertDialogContent>
  </AlertDialog>;
  if (model.roomState === "ready") return <>
    {callAudio}
    <RoomView model={model} onOpenEditor={() => {
      const project = model.lastProject;
      if (project) void getProject(project.id).then((saved) => setEditorProject(saved ?? project)).catch((cause: Error) => model.setError(cause.message));
    }} />
    {choice}
  </>;
  if (mode === "solo") return <><SoloView model={model} onExit={() => { model.local.clear(); router.push("/projects"); }} />{choice}</>;

  return <><Lobby mode={mode} changeMode={(next) => { setMode(next); model.setError(""); }} initialCode={initialCode}
    busy={model.roomState === "connecting"} error={model.error} onEnter={model.enter} />{choice}</>;
}
