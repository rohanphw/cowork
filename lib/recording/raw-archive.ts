import { BlobReader, BlobWriter, TextReader, ZipWriter } from "@zip.js/zip.js";
import { getProject, getTrackBlob, listTracks } from "./storage";
import type { RecordingTrack } from "./types";

const zipType = "application/zip";

const sourceGuide = `# Cowork recording sources

- \`media/\` contains the original camera, microphone, shared screen, and screen audio files saved in Cowork.
- \`filemap.md\` identifies the participant, source, segment, timing, and completeness for each file.
- Start offsets share the same recording time zero. Each file begins at its listed offset and has its own local time zero.
- Participant labels and the project title are recorded metadata. A partial file contains the bytes saved so far.
`;

const sourceNames: Record<RecordingTrack["kind"], string> = {
  camera: "camera",
  microphone: "mic",
  screen: "screen",
  "screen-audio": "screen-audio",
};

const extensions: Record<string, string> = {
  "audio/mp4": "m4a",
  "video/mp4": "mp4",
  "audio/webm": "webm",
  "video/webm": "webm",
};

function slug(value: string) {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 56).replace(/^-|-$/g, "");
}

function metadataCell(value: string) {
  const escaped = value.replace(/\s+/g, " ").trim()
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("|", "&#124;");
  return `<code>${escaped}</code>`;
}

function mediaEntries(tracks: RecordingTrack[]) {
  const participants = new Map<string, number>();
  const segments = new Map<string, number>();

  return tracks.map((track, index) => {
    const participant = participants.get(track.peerId) ?? participants.size + 1;
    participants.set(track.peerId, participant);
    const key = `${participant}:${track.kind}`;
    const segment = (segments.get(key) ?? 0) + 1;
    segments.set(key, segment);
    const label = slug(track.label) || `participant-${participant}`;
    const extension = extensions[track.mimeType.split(";")[0].trim().toLowerCase()] ?? "bin";
    const prefix = String(index + 1).padStart(3, "0");
    const path = `media/${prefix}-${label}-${sourceNames[track.kind]}-segment-${String(segment).padStart(3, "0")}.${extension}`;

    return { track, path, participant, segment };
  });
}

async function openArchiveFile() {
  const root = await globalThis.navigator?.storage?.getDirectory?.().catch(() => null);
  if (!root) return;

  const name = `cowork-originals-${crypto.randomUUID()}.zip`;
  const handle = await root.getFileHandle(name, { create: true });
  const remove = () => root.removeEntry(name).catch(() => {});
  try {
    if (typeof handle.createWritable === "function") {
      return { handle, writable: await handle.createWritable(), remove };
    }
  } catch (error) {
    await remove();
    throw error;
  }
  await remove();
}

export async function buildRawArchive({
  projectId, title, pendingTracks = 0, signal, onProgress,
}: {
  projectId: string;
  title?: string;
  pendingTracks?: number;
  signal: AbortSignal;
  onProgress?: (fraction: number) => void;
}): Promise<{ blob: Blob; filename: string; release: () => Promise<void> }> {
  signal.throwIfAborted();
  const [project, listedTracks] = await Promise.all([getProject(projectId), listTracks(projectId)]);
  signal.throwIfAborted();
  if (!project) throw new Error("This recording is no longer saved in this browser.");

  const tracks = listedTracks.filter((track) => track.chunkCount > 0 && track.byteLength > 0);
  if (!tracks.length) throw new Error("No source footage or audio is saved in this browser yet.");

  const entries = mediaEntries(tracks);
  const projectTitle = title?.trim() || project.title;
  const duration = project.durationMs || tracks.reduce((end, track) => Math.max(end, track.offsetMs + track.durationMs), 0);
  const bytes = tracks.reduce((total, track) => total + track.byteLength, 0);
  const filemap = [
    "# Cowork source file map", "",
    `Project title: ${metadataCell(projectTitle)}`,
    `Project duration: ${duration} ms`, "",
    "Start times are offsets in milliseconds from the shared recording start. Duration is measured from the start of each file.",
    "The archive contains the sources available in this browser when the download started.",
    ...(pendingTracks > 0 ? [`Participants with outstanding source transfers: ${pendingTracks}. Media not yet received is absent from this archive.`] : []),
    ...(listedTracks.length > tracks.length ? [`Tracks with no bytes saved: ${listedTracks.length - tracks.length}.`] : []),
    "",
    "| File | Participant | Source | Segment | Start (ms) | Duration (ms) | Status |",
    "| --- | --- | --- | ---: | ---: | ---: | --- |",
    ...entries.map(({ track, path, participant, segment }) =>
      `| \`${path}\` | ${participant}. ${metadataCell(track.label)} | ${track.kind} | ${segment} | ${track.offsetMs} | ${track.durationMs} | ${track.complete ? "Complete" : "Partial"} |`),
    "",
  ].join("\n");

  const archiveFile = await openArchiveFile();
  const release = async () => {
    if (archiveFile) await archiveFile.remove();
  };
  try {
    const zip = new ZipWriter<Blob>(archiveFile?.writable ?? new BlobWriter(zipType), { level: 0, useWebWorkers: false });
    let written = 0;
    onProgress?.(0);
    for (const { track, path } of entries) {
      signal.throwIfAborted();
      const saved = await getTrackBlob(track.id);
      if (saved.size < track.byteLength) throw new Error("Some saved source footage could not be read.");
      // The track can receive more chunks while a download of the earlier snapshot is running.
      const media = saved.size === track.byteLength ? saved : saved.slice(0, track.byteLength, saved.type);
      await zip.add(path, new BlobReader(media), {
        signal,
        onprogress: (progress) => { onProgress?.(Math.min(0.99, (written + progress) / bytes)); },
      });
      written += media.size;
    }
    await zip.add("filemap.md", new TextReader(filemap), { signal });
    await zip.add("AGENTS.md", new TextReader(sourceGuide), { signal });
    signal.throwIfAborted();
    const output = await zip.close();
    const blob = archiveFile ? (await archiveFile.handle.getFile()).slice(0, undefined, zipType) : output;
    signal.throwIfAborted();
    onProgress?.(1);
    return { blob, filename: `${slug(projectTitle) || "cowork"}-originals.zip`, release };
  } catch (error) {
    await archiveFile?.writable.abort().catch(() => {});
    await release();
    throw error;
  }
}
