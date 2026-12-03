"use client";

import { ArrowRight, Clapperboard, HardDrive, Play, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Brand } from "@/components/Brand";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { getTrackBlob, listTracks } from "@/lib/recording";
import { normalizeRoomCode } from "@/lib/room/protocol";
import { formatTime, type LocalProject, type StudioMode } from "./session";

function ProjectPreview({ project }: { project: LocalProject }) {
  const container = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState<string>();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    let active = true;
    let objectUrl: string | undefined;

    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      void (async () => {
        const tracks = await listTracks(project.id);
        const published = tracks.filter((track) => track.chunkCount > 0 && (track.complete || !project.closed));
        const track = published.find(({ kind }) => kind === "screen") ?? published.find(({ kind }) => kind === "camera");
        if (!track || !active) return;
        const blob = await getTrackBlob(track.id);
        if (!blob.size || !active) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })().catch(() => undefined);
    }, { rootMargin: "100px" });
    observer.observe(element);
    return () => {
      active = false;
      observer.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [project.closed, project.id]);

  const time = formatTime(project.durationMs);
  return (
    <span className="project-preview" ref={container} aria-hidden="true">
      <Clapperboard size={34} strokeWidth={1.2} />
      {url && <video
        className={ready ? "project-video-ready" : undefined} src={url} preload="metadata" muted playsInline
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          if (video.duration > .3) video.currentTime = .2;
        }}
        onLoadedData={() => setReady(true)}
        onError={() => setReady(false)}
      />}
      <span className="project-play"><Play size={18} fill="currentColor" /></span>
      {project.closed && <span className="project-duration">{project.durationMs < 3_600_000 ? time.slice(3) : time}</span>}
    </span>
  );
}

export function Lobby({ mode, changeMode, initialCode, busy, error, projects, onEnter, onOpen, onDelete }: {
  mode: Exclude<StudioMode, "solo">;
  changeMode: (mode: StudioMode) => void;
  initialCode: string;
  busy: boolean;
  error: string;
  projects: LocalProject[] | undefined;
  onEnter: (mode: "host" | "join", name: string, code: string) => Promise<void>;
  onOpen: (project: LocalProject) => void;
  onDelete: (project: LocalProject) => void;
}) {
  const [name, setName] = useState("");
  const [code, setCode] = useState(() => normalizeRoomCode(initialCode).slice(0, 8));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode !== "projects" && name.trim() && (mode !== "join" || code.length === 8)) await onEnter(mode, name.trim(), code);
  }

  return (
    <main className="studio-surface">
      <header className="studio-header lobby-header">
        <Brand />
        {mode === "projects" ? (
          <nav aria-label="Studio navigation">
            <Button variant="bare" type="button" className="lobby-link" onClick={() => changeMode("solo")} disabled={busy}>Record solo</Button>
            <Button onClick={() => changeMode("host")} disabled={busy}>Start a room</Button>
          </nav>
        ) : (
          <Button variant="bare" type="button" className="lobby-link" onClick={() => changeMode("projects")} disabled={busy}>My projects</Button>
        )}
      </header>
      {mode === "projects" ? (
        <section className="library-content" aria-labelledby="library-title">
          <h1 id="library-title">My projects</h1>
          <p>Saved in this browser.</p>
          {projects === undefined ? <p role="status">Loading projects…</p> : projects.length ? (
            <div className="project-list">
              {projects.map((project) => (
                <article className="project-row" key={project.id}>
                  <Button variant="bare" className="project-main" type="button" onClick={() => onOpen(project)}>
                    <ProjectPreview project={project} />
                    <strong>{project.title}</strong>
                    <small>{project.closed ? `Recorded ${new Date(project.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}` : "Recovered draft"}</small>
                  </Button>
                  <AlertDialog>
                    <AlertDialogTrigger asChild><Button variant="bare" className="project-delete" aria-label={`Delete ${project.title}`}><Trash2 size={15} /></Button></AlertDialogTrigger>
                    <AlertDialogContent className="studio-dialog">
                      <AlertDialogTitle>Delete project?</AlertDialogTitle>
                      <AlertDialogDescription>The recording and edits for {project.title} will be removed from this browser.</AlertDialogDescription>
                      <div className="studio-dialog-actions">
                        <AlertDialogCancel asChild><Button variant="secondary">Keep project</Button></AlertDialogCancel>
                        <AlertDialogAction asChild><Button variant="destructive" onClick={() => onDelete(project)}>Delete project</Button></AlertDialogAction>
                      </div>
                    </AlertDialogContent>
                  </AlertDialog>
                </article>
              ))}
            </div>
          ) : (
            <div className="projects-empty"><HardDrive size={25} strokeWidth={1.4} /><p>Your recordings will appear here.</p><Button onClick={() => changeMode("solo")}>Record solo <ArrowRight size={15} /></Button></div>
          )}
          {error && <p className="studio-error" role="alert">{error}</p>}
        </section>
      ) : (
        <div className="lobby-grid">
          <section className="lobby-content" aria-labelledby="lobby-title">
            <h1 id="lobby-title">{mode === "host" ? "Create a room." : "Join a room."}</h1>
            <p>{mode === "host" ? "Invite your friends to record in a private studio." : "Use the eight-character code from your host."}</p>
            <form className="lobby-form" onSubmit={(event) => void submit(event)}>
              {mode === "join" && <Label>Room code<Input name="code" autoComplete="off" autoCapitalize="characters" spellCheck={false} pattern="[A-Z0-9]{8}" required value={code} placeholder="AX7Q4M2K" onChange={(event) => setCode(normalizeRoomCode(event.target.value).replace(/[^A-Z0-9]/g, "").slice(0, 8))} /></Label>}
              <Label>Your name<Input name="name" autoComplete="nickname" spellCheck={false} maxLength={40} required value={name} placeholder="e.g. Alex" onChange={(event) => setName(event.target.value)} /></Label>
              <Button type="submit" disabled={busy || !name.trim() || (mode === "join" && code.length !== 8)}>
                {busy ? "Connecting…" : mode === "host" ? "Create private room" : "Request to join"}<ArrowRight size={17} />
              </Button>
            </form>
            {error && <p className="studio-error" role="alert">{error}</p>}
            <div className="lobby-switch">
              <Button variant="bare" type="button" className="lobby-link" onClick={() => changeMode(mode === "join" ? "host" : "join")} disabled={busy}>
                {mode === "join" ? "Create a room instead" : "Join with a code"}
              </Button>
              <Button variant="bare" type="button" className="lobby-link" onClick={() => changeMode("solo")} disabled={busy}>Record solo</Button>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}
