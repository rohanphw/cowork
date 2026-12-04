"use client";

import { useEffect, useRef, useState } from "react";
import { Mic } from "lucide-react";
import { playbackStream } from "@/lib/room/client";
import { Button } from "@/components/ui/button";

export function MediaTrack({ track, audio = false }: { track: MediaStreamTrack; audio?: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [blockedTrack, setBlockedTrack] = useState("");
  useEffect(() => {
    const element = audio ? audioRef.current : videoRef.current;
    if (!element) return;
    let live = true;
    element.srcObject = playbackStream(track);
    void element.play().catch(() => {
      if (live && audio) setBlockedTrack(track.id);
    });
    return () => { live = false; element.srcObject = null; };
  }, [track, audio]);
  if (!audio) return <video ref={videoRef} autoPlay playsInline muted aria-hidden="true" />;
  return <><audio ref={audioRef} autoPlay />{blockedTrack === track.id && (
    <Button variant="bare" type="button" className="enable-audio" onClick={() => {
      void audioRef.current?.play().then(() => setBlockedTrack("")).catch(() => undefined);
    }}><Mic size={14} /> Enable audio</Button>
  )}</>;
}
