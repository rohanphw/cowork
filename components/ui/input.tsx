import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import styles from "./primitives.module.css";

export function Input({ className, unstyled = false, ...props }: ComponentProps<"input"> & { unstyled?: boolean }) {
  return <input data-slot="input" className={cn(!unstyled && styles.input, className)} {...props} />;
}
