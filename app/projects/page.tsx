import type { Metadata } from "next";
import { ProjectLibrary } from "@/components/projects/ProjectLibrary";

export const metadata: Metadata = { title: "My projects" };

export default function ProjectsPage() {
  return <ProjectLibrary />;
}
