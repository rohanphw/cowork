"use client";

import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import styles from "./primitives.module.css";

const buttonVariants = cva(styles.button, {
  variants: {
    variant: {
      default: styles.primary,
      destructive: styles.destructive,
      secondary: styles.secondary,
      outline: styles.outline,
      ghost: styles.ghost,
      bare: styles.bare,
    },
    size: {
      default: styles.regular,
      sm: styles.small,
      icon: styles.icon,
    },
  },
  defaultVariants: { variant: "default", size: "default" },
});

export function Button({ className, variant, size, asChild = false, type = "button", ...props }: ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "button";

  return <Comp
    data-slot="button"
    data-variant={variant ?? "default"}
    className={cn(buttonVariants({ variant, size }), className)}
    {...(asChild ? {} : { type })}
    {...props}
  />;
}
