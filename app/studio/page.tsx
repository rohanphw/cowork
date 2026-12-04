import type { Metadata } from "next";
import { redirect } from "next/navigation";
import StudioEntry from "@/components/studio/StudioEntry";

export const metadata: Metadata = { title: "Studio" };

export default async function StudioPage({ searchParams }: {
  searchParams: Promise<{ mode?: string | string[]; code?: string | string[] }>;
}) {
  const params = await searchParams;
  if (params.mode === "projects") redirect("/projects");
  const mode = params.mode === "join" || params.mode === "solo" ? params.mode : "host";
  const code = (typeof params.code === "string" ? params.code : "").replace(/[^a-z0-9]/gi, "").slice(0, 12).toUpperCase();
  return <StudioEntry key={`${mode}:${code}`} initialMode={mode} initialCode={code} />;
}
