"use client";

import Link from "next/link";
import { ArrowRight, Clapperboard, HardDrive, Play, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Brand } from "@/components/Brand";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { deleteProject, getTrackBlob, listProjects, listTracks } from "@/lib/recording";
import { formatTime, type LocalProject } from "@/components/studio/session";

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

export function ProjectLibrary() {
  const [projects, setProjects] = useState<LocalProject[]>();
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    void listProjects().then(async (available) => {
      const projects = available as LocalProject[];
      const availableHere = await Promise.all(projects.map(async (project) =>
        project.owner !== "guest" || await listTracks(project.id).then((tracks) => tracks.some((track) => track.chunkCount > 0)).catch(() => false)));
      if (live) setProjects(projects.filter((_, index) => availableHere[index]));
    }).catch(() => { if (live) { setProjects([]); setError("Cowork couldn’t open your saved projects."); } });
    return () => { live = false; };
  }, []);

  function removeProject(project: LocalProject) {
    void deleteProject(project.id).then(async () => {
      try { localStorage.removeItem(`cowork-edit:${project.id}`); } catch {}
      setProjects((previous) => previous?.filter(({ id }) => id !== project.id));
      const { deleteEditorBackground } = await import("@/lib/editor/background-storage");
      await deleteEditorBackground(project.id);
    }).catch((cause: Error) => setError(cause.message));
  }

  return (
    <main className="studio-surface">
      <header className="studio-header lobby-header">
        <Brand />
        <nav aria-label="Studio navigation">
          <Link className="lobby-link" href="/studio?mode=solo">Record solo</Link>
          <Button asChild><Link href="/studio">Start a room</Link></Button>
        </nav>
      </header>
      <section className="library-content" aria-labelledby="library-title">
        <h1 id="library-title">My projects</h1>
        <p>Saved in this browser.</p>
        {projects === undefined ? <p role="status">Loading projects…</p> : projects.length ? (
          <div className="project-list">
            {projects.map((project) => (
              <article className="project-row" key={project.id}>
                <Link className="project-main" href={`/projects/${encodeURIComponent(project.id)}`}>
                  <ProjectPreview project={project} />
                  <strong>{project.title}</strong>
                  <small>{project.closed ? `Recorded ${new Date(project.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })}` : "Recovered draft"}</small>
                </Link>
                <AlertDialog>
                  <AlertDialogTrigger asChild><Button variant="bare" className="project-delete" aria-label={`Delete ${project.title}`}><Trash2 size={15} /></Button></AlertDialogTrigger>
                  <AlertDialogContent className="studio-dialog">
                    <AlertDialogTitle>Delete project?</AlertDialogTitle>
                    <AlertDialogDescription>The recording and edits for {project.title} will be removed from this browser.</AlertDialogDescription>
                    <div className="studio-dialog-actions">
                      <AlertDialogCancel asChild><Button variant="secondary">Keep project</Button></AlertDialogCancel>
                      <AlertDialogAction asChild><Button variant="destructive" onClick={() => removeProject(project)}>Delete project</Button></AlertDialogAction>
                    </div>
                  </AlertDialogContent>
                </AlertDialog>
              </article>
            ))}
          </div>
        ) : (
          <div className="projects-empty"><HardDrive size={25} strokeWidth={1.4} /><p>Your recordings will appear here.</p><Button asChild><Link href="/studio?mode=solo">Record solo <ArrowRight size={15} /></Link></Button></div>
        )}
        {error && <p className="studio-error" role="alert">{error}</p>}
      </section>
    </main>
  );
}
