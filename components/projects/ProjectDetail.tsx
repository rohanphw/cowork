"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Brand } from "@/components/Brand";
import LocalProjectEditor from "@/components/editor/LocalProjectEditor";
import type { LocalProject } from "@/components/studio/session";
import { Button } from "@/components/ui/button";
import { getProject } from "@/lib/recording";

export function ProjectDetail({ id }: { id: string }) {
  const router = useRouter();
  const [project, setProject] = useState<LocalProject | null>();
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    void getProject(id).then((saved) => {
      if (active) setProject(saved ?? null);
    }).catch(() => {
      if (active) { setError(true); setProject(null); }
    });
    return () => { active = false; };
  }, [id]);

  if (project === undefined) return <main className="studio-load" aria-busy="true"><Brand /><p><span className="status-dot" /> Opening project</p></main>;
  if (project) return <LocalProjectEditor project={project} onBack={() => router.push("/projects")} />;

  return <main className="studio-surface">
    <header className="studio-header"><Brand /></header>
    <section className="lobby-grid lobby-content">
      <h1>{error ? "Couldn’t open project." : "Project unavailable."}</h1>
      <p>{error ? "Reload this page to try again." : "Open this link in the browser profile where you recorded it."}</p>
      <Button asChild variant="outline"><Link href="/projects">Back to projects</Link></Button>
    </section>
  </main>;
}
