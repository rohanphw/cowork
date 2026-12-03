import type { Metadata } from "next";
import type { ReactNode } from "react";
import "@/components/studio/studio.css";

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function ProjectsLayout({ children }: { children: ReactNode }) {
  return children;
}
