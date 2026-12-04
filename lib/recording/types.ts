export type TrackKind = "camera" | "microphone" | "screen" | "screen-audio";

export interface RecordingProject {
  id: string;
  title: string;
  createdAt: number;
  startedAt: number;
  durationMs: number;
  closed: boolean;
  captureIncomplete?: boolean;
  receivedGuestIds?: string[];
  roomSession?: { code: string; participantId: string };
}

export interface RecordingTrack {
  id: string;
  projectId: string;
  peerId: string;
  label: string;
  kind: TrackKind;
  mimeType: string;
  offsetMs: number;
  durationMs: number;
  chunkCount: number;
  byteLength: number;
  complete: boolean;
}

export type TrackIdentity = Pick<
  RecordingTrack,
  "id" | "projectId" | "peerId" | "label" | "kind" | "mimeType" | "offsetMs"
>;
