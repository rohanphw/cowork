"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Brand } from "@/components/Brand";
import type { LocalProject } from "@/components/studio/session";
import { getTrackBlob, listTracks, saveProject, subscribeRecordingChanges, type RecordingTrack } from "@/lib/recording";
import type { EditorCut, EditorTrack } from "@/lib/editor/model";

const Editor = dynamic(() => import("@/components/editor/Editor"), {
  ssr: false,
  loading: () => <main className="studio-load" aria-busy="true"><Brand /><p><span className="status-dot" /> Opening timeline</p></main>,
});

export default function LocalProjectEditor({ project, onBack, backLabel, callControl, pendingTracks, guestCount, interrupted }: {
  project: LocalProject;
  onBack: () => void;
  backLabel?: string;
  callControl?: ReactNode;
  pendingTracks?: number;
  guestCount?: number;
  interrupted?: number;
}) {
  const [title, setTitle] = useState(project.title);
  const [error, setError] = useState("");
  const tracks = useProjectTracks(project.id);
  const editorTracks = useMemo<EditorTrack[]>(() => (tracks ?? []).filter((track) => track.chunkCount > 0 && (!track.complete || track.durationMs > 0)
    && (track.complete || !project.closed)
    && (!project.closed || track.offsetMs < project.durationMs)).map((track) => ({
    id: track.id,
    kind: track.kind,
    participantId: track.peerId,
    label: track.label,
    startMs: track.offsetMs,
    durationMs: project.closed ? Math.min(track.durationMs, project.durationMs - track.offsetMs) : track.durationMs,
    mimeType: track.mimeType,
    load: () => loadTrack(track.id),
  })), [tracks, project]);

  const cuts = useMemo<EditorCut[] | undefined>(() => project.cuts?.map(({ timeMs, layout, focusPeerId, hideNames }) => {
    const focusTrack = editorTracks.find((track) => track.participantId === focusPeerId && track.kind === "camera" && track.startMs <= timeMs
      && timeMs <= track.startMs + (track.durationMs ?? 0))
      ?? editorTracks.find((track) => track.participantId === focusPeerId && track.kind === "camera");
    return { timeMs, layout, focusTrackId: focusTrack?.id, focusParticipantId: focusPeerId, hideNames };
  }), [project, editorTracks]);

  function rename(title: string) {
    setTitle(title);
    setError("");
    void saveProject({ ...project, title }).catch((cause: Error) => setError(cause.message));
  }

  return <>
    {error && <p className="studio-error" role="alert">{error}</p>}
    <Editor
      project={{ id: project.id, title, durationMs: project.durationMs, tracks: editorTracks, cuts }}
      onBack={onBack} backLabel={backLabel} callControl={callControl} onTitleChange={rename}
      pendingTracks={pendingTracks} guestCount={guestCount} interrupted={interrupted} loadingTracks={tracks === undefined}
    />
  </>;
}

function useProjectTracks(projectId: string) {
  const [state, setState] = useState<{ projectId?: string; tracks: RecordingTrack[] }>({ tracks: [] });
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    function update() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        void listTracks(projectId).then((tracks) => {
          if (live) setState({ projectId, tracks });
        }).catch(() => {
          if (live) setState({ projectId, tracks: [] });
        });
      }, 75);
    }
    const unsubscribe = subscribeRecordingChanges((id) => { if (id === projectId) update(); });
    update();
    return () => { live = false; clearTimeout(timer); unsubscribe(); };
  }, [projectId]);
  return state.projectId === projectId ? state.tracks : undefined;
}
async function loadTrack(id: string): Promise<Blob> {
  const blob = await getTrackBlob(id);
  if (!blob || blob.size === 0) throw new Error("This track has no saved footage.");
  return blob;
}
