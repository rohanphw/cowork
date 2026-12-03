"use client";

import { Slider as SliderPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import styles from "./primitives.module.css";

export function Slider({
  className, value, defaultValue, min = 0, max = 100,
  "aria-label": label, "aria-labelledby": labelledBy, "aria-describedby": describedBy, ...props
}: ComponentProps<typeof SliderPrimitive.Root>) {
  const values = value ?? defaultValue ?? [min];

  return <SliderPrimitive.Root
    data-slot="slider" className={cn(styles.slider, className)}
    value={value} defaultValue={defaultValue} min={min} max={max} {...props}
  >
    <SliderPrimitive.Track data-slot="slider-track" className={styles.sliderTrack}>
      <SliderPrimitive.Range data-slot="slider-range" className={styles.sliderRange} />
    </SliderPrimitive.Track>
    {values.map((_, index) => (
      <SliderPrimitive.Thumb
        key={index} data-slot="slider-thumb" className={styles.sliderThumb}
        aria-label={label} aria-labelledby={labelledBy} aria-describedby={describedBy}
      />
    ))}
  </SliderPrimitive.Root>;
}
