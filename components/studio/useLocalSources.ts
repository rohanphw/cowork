"use client";

import { useEffect, useRef, useState } from "react";
import type { RoomSource } from "@/lib/room/protocol";

import { frameCamera, framingKey, readFraming, type CameraFraming } from "./camera-framing";

export type Sources = Partial<Record<RoomSource, MediaStreamTrack>>;
export type Device = "camera" | "microphone" | "screen";

export const captureProfiles = [
  { id: "auto", label: "Best available", width: 3840, height: 2160 },
  { id: "720p", label: "720p", width: 1280, height: 720 },
  { id: "1080p", label: "1080p", width: 1920, height: 1080 },
  { id: "1440p", label: "1440p", width: 2560, height: 1440 },
  { id: "2160p", label: "4K (2160p)", width: 3840, height: 2160 },
] as const;
type CaptureProfile = (typeof captureProfiles)[number];
const qualityKey = "cowork.capture-quality";

function storedProfile() {
  try {
    const id = localStorage.getItem(qualityKey);
    return captureProfiles.find((profile) => profile.id === id) ?? captureProfiles[0];
  } catch {
    return captureProfiles[0];
  }
}

function videoConstraints(profile: CaptureProfile, device: "camera" | "screen", track?: MediaStreamTrack): MediaTrackConstraints {
  const frameRate = { ideal: 30 };
  if (device === "screen" && profile.id === "auto") return { frameRate };
  const settings = track?.getSettings();
  const portrait = (settings?.height ?? 0) > (settings?.width ?? 0);
  const width = portrait ? profile.height : profile.width;
  const height = portrait ? profile.width : profile.height;
  return profile.id === "auto"
    ? { width: { ideal: width }, height: { ideal: height }, frameRate }
    : { width: { ideal: width, max: width }, height: { ideal: height, max: height }, frameRate };
}

export function useLocalSources(onChange: (sources: Sources) => void, onError: (message: string) => void) {
  const [sources, setSources] = useState<Sources>({});
  const [busy, setBusy] = useState<Device | "quality" | null>(null);
  const [quality, setQuality] = useState(storedProfile);
  const live = useRef<Sources>({});
  const generation = useRef(0);
  const acquiring = useRef(false);
  const screenGeneration = useRef(0);

  const [framing, setFraming] = useState(readFraming);
  const framingRef = useRef(framing);
  const cameraInput = useRef<MediaStreamTrack | undefined>(undefined);
  const framed = useRef<ReturnType<typeof frameCamera> | undefined>(undefined);

  function cameraOutput(input: MediaStreamTrack) {
    const settings = framingRef.current;
    if (!framed.current && (settings.zoom !== 1 || settings.mirror)) {
      framed.current = frameCamera(input, () => framingRef.current, () => {
        if (cameraInput.current !== input) return;
        disable("camera");
        onError("Camera framing stopped. Switch off Mirror and set zoom to 1× to try again.");
      });
    }
    return framed.current?.track ?? input;
  }

  function changeFraming(next: CameraFraming) {
    framingRef.current = next;
    setFraming(next);
    try { localStorage.setItem(framingKey, JSON.stringify(next)); } catch {}
    const input = cameraInput.current;
    if (!input) return;
    try {
      const camera = cameraOutput(input);
      if (camera !== live.current.camera) publish({ ...live.current, camera });
    } catch {
      disable("camera");
      onError("Camera framing is unavailable. Switch off Mirror and set zoom to 1× to use your camera.");
    }
  }

  function publish(next: Sources) {
    live.current = next;
    setSources(next);
    onChange(next);
  }

  function disable(device: Device, expected?: MediaStreamTrack) {
    const track = live.current[device];
    if (expected && (device === "camera" ? cameraInput.current : track) !== expected) return;
    if (device === "camera") {
      framed.current?.stop();
      framed.current = undefined;
      cameraInput.current?.stop();
      cameraInput.current = undefined;
    }
    const next = { ...live.current };
    delete next[device];
    if (device === "screen") {
      next.screenAudio?.stop();
      delete next.screenAudio;
    }
    track?.stop();
    publish(next);
  }

  function stopScreen() {
    screenGeneration.current++;
    if (live.current.screen) disable("screen");
  }

  function clear() {
    generation.current++;
    acquiring.current = false;
    setBusy(null);
    framed.current?.stop();
    framed.current = undefined;
    cameraInput.current?.stop();
    cameraInput.current = undefined;
    Object.values(live.current).forEach((track) => track.stop());
    publish({});
  }

  async function chooseQuality(id: string) {
    const profile = captureProfiles.find((entry) => entry.id === id);
    if (!profile || profile.id === quality.id || acquiring.current) return;
    setQuality(profile);
    try { localStorage.setItem(qualityKey, profile.id); } catch {}

    const camera = cameraInput.current;
    const screen = live.current.screen;
    if (!camera && !screen) return;
    const requestGeneration = generation.current;
    acquiring.current = true;
    setBusy("quality");
    try {
      const results = await Promise.allSettled([
        camera?.applyConstraints(videoConstraints(profile, "camera", camera)),
        screen?.applyConstraints(videoConstraints(profile, "screen", screen)),
      ]);
      if (requestGeneration !== generation.current) return;
      publish({ ...live.current });
      if (results.some(({ status }) => status === "rejected")) {
        onError("A source kept its available resolution. Open the resolution menu to see the current size.");
      }
    } finally {
      if (requestGeneration === generation.current) {
        acquiring.current = false;
        setBusy(null);
      }
    }
  }

  async function enable(device: Device) {
    if (live.current[device] || acquiring.current) return;
    if (!navigator.mediaDevices || (device === "screen" && !navigator.mediaDevices.getDisplayMedia)) {
      onError(device === "screen"
        ? "Screen sharing requires a supported desktop browser over HTTPS."
        : "Camera and microphone access requires HTTPS or localhost.");
      return;
    }

    acquiring.current = true;
    const requestGeneration = generation.current;
    const screenRequest = screenGeneration.current;
    const cancelled = () => requestGeneration !== generation.current || (device === "screen" && screenRequest !== screenGeneration.current);
    // Negotiate 4K on the live track, just as we do when switching back to 4K.
    const negotiateCamera = device === "camera" && (quality.id === "2160p" || quality.id === "auto");
    const initialCamera = negotiateCamera
      ? { frameRate: { ideal: 30 }, resizeMode: { ideal: "none" } }
      : videoConstraints(quality, "camera");
    setBusy(device);
    try {
      const stream = device === "screen"
        ? await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: true })
        : await navigator.mediaDevices.getUserMedia({
          video: device === "camera" ? initialCamera : false,
          audio: device === "microphone" ? { echoCancellation: true, noiseSuppression: true } : false,
        }).catch((cause: unknown) => {
          if (device !== "camera" || negotiateCamera || requestGeneration !== generation.current
            || !(cause instanceof Error) || cause.name !== "OverconstrainedError") throw cause;
          return navigator.mediaDevices.getUserMedia({ video: videoConstraints(captureProfiles[0], "camera"), audio: false });
        });
      if (cancelled()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const track = device === "microphone" ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
      if (!track) {
        stream.getTracks().forEach((source) => source.stop());
        throw new Error("The selected device supplied no track.");
      }
      if (negotiateCamera || (device === "screen" && quality.id !== "auto")) {
        await track.applyConstraints(videoConstraints(quality, device, track)).catch(async (cause: unknown) => {
          if (cancelled()) return;
          if (device === "camera" && quality.id === "2160p" && cause instanceof Error && cause.name === "OverconstrainedError") {
            await track.applyConstraints(videoConstraints(captureProfiles[0], device, track)).catch(() => {});
          }
          if (!cancelled()) onError(device === "camera"
            ? "The camera kept its available resolution. Open the resolution menu to see the current size."
            : "The shared screen kept its available resolution.");
        });
        if (cancelled()) {
          stream.getTracks().forEach((source) => source.stop());
          return;
        }
      }
      if (device === "camera") cameraInput.current = track;
      const next = { ...live.current, [device]: device === "camera" ? cameraOutput(track) : track };
      const screenAudio = device === "screen" ? stream.getAudioTracks()[0] : undefined;
      if (screenAudio) {
        next.screenAudio = screenAudio;
        screenAudio.addEventListener("ended", () => {
          if (live.current.screenAudio !== screenAudio) return;
          const updated = { ...live.current };
          delete updated.screenAudio;
          publish(updated);
        }, { once: true });
      }
      track.addEventListener("ended", () => disable(device, track), { once: true });
      publish(next);
    } catch (error) {
      if (cancelled()) return;
      if (device === "camera") disable("camera");
      const label = device === "screen" ? "screen share" : device;
      onError(error instanceof DOMException && error.name === "NotAllowedError"
        ? `Access to your ${label} was declined.`
        : `Couldn’t start your ${label}. ${error instanceof Error ? error.message : ""}`.trim());
    } finally {
      if (requestGeneration === generation.current) {
        acquiring.current = false;
        setBusy(null);
      }
    }
  }

  async function toggle(device: Device) {
    if (live.current[device]) disable(device);
    else await enable(device);
  }

  useEffect(() => () => {
    generation.current++;
    framed.current?.stop();
    framed.current = undefined;
    cameraInput.current?.stop();
    cameraInput.current = undefined;
    Object.values(live.current).forEach((track) => track.stop());
    live.current = {};
  }, []);

  function cameraSettings() { return cameraInput.current?.getSettings(); }

  return { sources, busy, quality, cameraSettings, framing, changeFraming, chooseQuality, enable, toggle, stopScreen, clear };
}
