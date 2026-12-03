export const exportResolutions = ["720p", "1080p", "1440p", "4K"] as const;
export const exportFormats = ["MP4", "WebM"] as const;
export type ExportResolution = typeof exportResolutions[number];
export type ExportFormat = typeof exportFormats[number];
export type OutputAspect = "landscape" | "portrait" | "square";

const profiles = {
  "720p": { width: 1280, height: 720, bitrate: 4_000_000 },
  "1080p": { width: 1920, height: 1080, bitrate: 8_000_000 },
  "1440p": { width: 2560, height: 1440, bitrate: 17_000_000 },
  "4K": { width: 3840, height: 2160, bitrate: 42_000_000 },
} satisfies Record<ExportResolution, { width: number; height: number; bitrate: number }>;

export function exportSize(resolution: ExportResolution, aspect: OutputAspect) {
  const { width, height, bitrate } = profiles[resolution];
  if (aspect === "portrait") return { width: height, height: width, bitrate };
  if (aspect === "square") return { width: height, height, bitrate: Math.round(bitrate * height / width) };
  return profiles[resolution];
}
