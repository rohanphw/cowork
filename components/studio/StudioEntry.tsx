"use client";

import dynamic from "next/dynamic";
import { Brand } from "@/components/Brand";
import type { StudioMode } from "./session";

const Studio = dynamic(() => import("./Studio"), {
  ssr: false,
  loading: () => (
    <main className="studio-load" aria-busy="true">
      <Brand />
      <p><span className="status-dot" /> Opening studio</p>
    </main>
  ),
});

export default function StudioEntry({ initialMode, initialCode }: {
  initialMode: StudioMode;
  initialCode: string;
}) {
  return <Studio initialMode={initialMode} initialCode={initialCode} />;
}
