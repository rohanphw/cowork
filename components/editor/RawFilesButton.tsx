"use client";

import { Archive, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import styles from "./raw-files.module.css";

export function RawFilesButton({ projectId, title, pendingTracks, disabled }: {
  projectId: string;
  title: string;
  pendingTracks: number;
  disabled?: boolean;
}) {
  const operation = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);

  useEffect(() => () => {
    operation.current?.abort();
    operation.current = null;
  }, []);

  async function download() {
    if (operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setNotice(null);
    setProgress(0);
    try {
      const { buildRawArchive } = await import("@/lib/recording/raw-archive");
      const archive = await buildRawArchive({
        projectId,
        title,
        pendingTracks,
        signal: controller.signal,
        onProgress: (fraction) => {
          if (!controller.signal.aborted) setProgress(Math.round(fraction * 100));
        },
      });
      if (controller.signal.aborted) {
        await archive.release();
        return;
      }
      const url = URL.createObjectURL(archive.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = archive.filename;
      document.body.append(link);
      try {
        link.click();
      } finally {
        link.remove();
        window.setTimeout(() => {
          URL.revokeObjectURL(url);
          void archive.release().catch(() => undefined);
        }, 30_000);
      }
      setNotice({ text: pendingTracks ? "Download started with the sources available here." : "Download started." });
    } catch (error) {
      if (!controller.signal.aborted) setNotice({ text: error instanceof Error ? error.message : "Couldn’t package the originals.", error: true });
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        setProgress(null);
      }
    }
  }

  return (
    <div className={styles.rawFiles}>
      <Button variant="outline" size="sm" disabled={disabled || progress !== null} onClick={() => void download()}
        aria-label="Download originals" title="Download named source recordings, filemap.md, and AGENTS.md">
        <Archive size={16} aria-hidden="true" /><span className={styles.label}>Download originals</span>
      </Button>
      {progress !== null && (
        <div className={styles.notice}>
          <p role="status">Packaging originals <span>{progress}%</span></p>
          <Progress value={progress} aria-label="Packaging originals" />
          <Button variant="ghost" size="sm" onClick={() => operation.current?.abort()}>Cancel</Button>
        </div>
      )}
      {notice && (
        <div className={styles.notice} data-error={notice.error || undefined}>
          <p role={notice.error ? "alert" : "status"}>{notice.text}</p>
          <Button variant="bare" className={styles.dismiss} aria-label="Dismiss archive message" onClick={() => setNotice(null)}><X size={14} /></Button>
        </div>
      )}
    </div>
  );
}
