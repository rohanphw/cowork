"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import { Brand } from "@/components/Brand";
import { deleteProject, getProject, listProjects, listTracks, saveProject } from "@/lib/recording";
import type { EditorCut, EditorTrack } from "@/lib/editor/model";
import { Lobby } from "./Lobby";
import RoomView from "./RoomView";
import { SoloView } from "./SoloView";
import { loadTrack, useProjectTracks, useStudio } from "./useStudio";
import type { LocalProject, StudioMode } from "./session";
import "./studio.css";

const Editor = dynamic(() => import("@/components/editor/Editor"), {
  ssr: false,
  loading: () => <main className="studio-load" aria-busy="true"><Brand /><p><span className="status-dot" /> Opening timeline</p></main>,
});

export default function Studio({ initialMode, initialCode }: { initialMode: StudioMode; initialCode: string }) {
  const [mode, setMode] = useState(initialMode);
  const [editorProject, setEditorProject] = useState<LocalProject | null>(null);
  const [projects, setProjects] = useState<LocalProject[]>();
  const model = useStudio(setEditorProject, mode === "solo");
  const tracks = useProjectTracks(editorProject?.id);

  useEffect(() => {
    if (mode !== "projects" || editorProject || model.roomState !== "idle") return;
    let live = true;
    void listProjects().then(async (available) => {
      const projects = available as LocalProject[];
      const availableHere = await Promise.all(projects.map(async (project) =>
        project.owner !== "guest" || await listTracks(project.id).then((tracks) => tracks.some((track) => track.chunkCount > 0)).catch(() => false)));
      if (live) setProjects(projects.filter((_, index) => availableHere[index]));
    }).catch(() => { if (live) setProjects([]); });
    return () => { live = false; };
  }, [mode, editorProject, model.roomState]);

  const editorTracks = useMemo<EditorTrack[]>(() => (tracks ?? []).filter((track) => track.chunkCount > 0 && (!track.complete || track.durationMs > 0)
    && (track.complete || (editorProject && !editorProject.closed))
    && (!editorProject?.closed || track.offsetMs < editorProject.durationMs)).map((track) => ({
    id: track.id,
    kind: track.kind,
    participantId: track.peerId,
    label: track.label,
    startMs: track.offsetMs,
    durationMs: editorProject?.closed ? Math.min(track.durationMs, editorProject.durationMs - track.offsetMs) : track.durationMs,
    mimeType: track.mimeType,
    load: () => loadTrack(track.id),
  })), [tracks, editorProject]);

  const cuts = useMemo<EditorCut[] | undefined>(() => editorProject?.cuts?.map(({ timeMs, layout, focusPeerId, hideNames }) => {
    const focusTrack = editorTracks.find((track) => track.participantId === focusPeerId && track.kind === "camera" && track.startMs <= timeMs
      && timeMs <= track.startMs + (track.durationMs ?? 0))
      ?? editorTracks.find((track) => track.participantId === focusPeerId && track.kind === "camera");
    return { timeMs, layout, focusTrackId: focusTrack?.id, focusParticipantId: focusPeerId, hideNames };
  }), [editorProject, editorTracks]);

  function removeProject(project: LocalProject) {
    void deleteProject(project.id).then(async () => {
      try { localStorage.removeItem(`cowork-edit:${project.id}`); } catch {}
      setProjects((previous) => previous?.filter(({ id }) => id !== project.id));
      const { deleteEditorBackground } = await import("@/lib/editor/background-storage");
      await deleteEditorBackground(project.id);
    }).catch((cause: Error) => model.setError(cause.message));
  }

  if (editorProject) {
    const currentTake = model.lastProject?.id === editorProject.id;
    return <Editor key={editorProject.id}
      project={{ id: editorProject.id, title: editorProject.title, durationMs: editorProject.durationMs, tracks: editorTracks, cuts }}
      onBack={() => { setEditorProject(null); if (!model.room) setMode("projects"); }}
      onTitleChange={(title) => {
        const renamed = { ...editorProject, title };
        setEditorProject(renamed);
        void saveProject(renamed).catch((cause: Error) => model.setError(cause.message));
      }}
      pendingTracks={currentTake ? model.pending : 0} guestCount={currentTake ? model.guestCount : 0}
      interrupted={currentTake ? model.interrupted : 0} loadingTracks={tracks === undefined}
    />;
  }
  if (model.roomState === "ready") return <RoomView model={model} onOpenEditor={() => {
    const project = model.lastProject;
    if (project) void getProject(project.id).then((saved) => setEditorProject(saved ?? project)).catch((cause: Error) => model.setError(cause.message));
  }} />;
  if (mode === "solo") return <SoloView model={model} onExit={() => { model.local.clear(); model.setError(""); setMode("projects"); }} />;

  return <Lobby mode={mode} changeMode={(next) => { setMode(next); model.setError(""); }} initialCode={initialCode} busy={model.roomState === "connecting"} error={model.error}
    projects={projects} onEnter={model.enter} onOpen={setEditorProject} onDelete={removeProject} />;
}
