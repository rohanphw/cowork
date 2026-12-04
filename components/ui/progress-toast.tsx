"use client";

import { Portal } from "radix-ui";
import { Button } from "./button";
import { Progress } from "./progress";

export function ProgressToast({ title, detail, value, max = 100, cancel }: {
  title: string;
  detail: string;
  value: number | null;
  max?: number;
  cancel?: { label: string; run: () => void };
}) {
  const container = typeof document === "undefined" ? null : document.getElementById("operation-progress");
  if (!container) return null;
  return <Portal.Root container={container} className="progress-toast">
    <strong role="status">{title}</strong>
    <span>{detail}</span>
    <Progress aria-label={title} value={value} max={max} />
    {cancel && <Button size="sm" variant="secondary" onClick={cancel.run}>{cancel.label}</Button>}
  </Portal.Root>;
}
