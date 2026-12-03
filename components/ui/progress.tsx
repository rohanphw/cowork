"use client";

import { Progress as ProgressPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import styles from "./primitives.module.css";

export function Progress({ className, value, max = 100, ...props }: ComponentProps<typeof ProgressPrimitive.Root>) {
  return <ProgressPrimitive.Root data-slot="progress" className={cn(styles.progress, className)} value={value} max={max} {...props}>
    <ProgressPrimitive.Indicator
      data-slot="progress-indicator"
      className={styles.progressIndicator}
      style={value == null ? undefined : { transform: `translateX(-${100 - value / max * 100}%)` }}
    />
  </ProgressPrimitive.Root>;
}
