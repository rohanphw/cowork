import { Mic, MicOff, UserRound } from "lucide-react";
import type { RoomParticipant } from "@/lib/room/protocol";
import { initials } from "./session";
import type { Sources } from "./useLocalSources";
import { MediaTrack } from "./MediaTrack";

export function ParticipantTile({ participant, sources, self, hideNames }: {
  participant: RoomParticipant; sources?: Sources; self: boolean; hideNames?: boolean;
}) {
  return (
    <div className={`participant-tile${self ? " participant-self" : ""}`}>
      {sources?.camera ? <MediaTrack track={sources.camera} /> : <div className="participant-placeholder"><span>{hideNames ? <UserRound size="45%" aria-hidden="true" /> : initials(participant.name)}</span></div>}
      <div className="participant-caption">{!hideNames && <span>{participant.name}{self ? " (you)" : ""}</span>}{sources?.microphone ? <Mic size={13} /> : <MicOff size={13} />}</div>
    </div>
  );
}
