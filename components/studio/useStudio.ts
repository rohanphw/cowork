"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  connectRecordingChannel, createRecorder, getProject, listTracks, saveProject, type TransferStatus,
} from "@/lib/recording";
import { createProject, finishTrack } from "@/lib/recording/storage";
import { canRetryRoomRequest, RoomConnection, roomSessionExpired, type PeerMediaState } from "@/lib/room/client";
import { normalizeRoomCode, ROOM_SOURCES, type RoomSnapshot } from "@/lib/room/protocol";
import { getGuestSession, getSession, matchesSavedRoom, readCommand, removeGuestSession, saveGuestSession, setSession, type CaptureControl, type CaptureTiming, type Layout, type LocalProject, type RoomCommand, type StudioStage, type Session } from "./session";
import { useLocalSources, type Device, type Sources } from "./useLocalSources";

type RemoteSources = Record<string, Sources>;
type RoomState = "idle" | "connecting" | "ready";
type TakeState = "idle" | "arming" | "recording" | "paused" | "finishing" | "save-error" | "finished";
const roomControlLeadMs = 1_250;
const trackKind = { camera: "camera", microphone: "microphone", screen: "screen", screenAudio: "screen-audio" } as const;
const devices = ["camera", "microphone", "screen"] as const;

function captureTiming(project: LocalProject): CaptureTiming {
  return project.capture ?? { at: project.startedAt, elapsedMs: 0, paused: false };
}

function recordedTime(project: LocalProject, now: number) {
  const { at, elapsedMs, paused } = captureTiming(project);
  return elapsedMs + (paused ? 0 : Math.max(0, now - at));
}

export function useStudio(onEdit: (project: LocalProject) => void, solo: boolean, inviteCode: string) {
  const mounted = useRef(true);
  const captureIntent = useRef<CaptureControl | undefined>(undefined);
  const restoringDevices = useRef<Device[] | undefined>(undefined);
  const activeRoom = useRef<RoomConnection | null>(null);
  const channels = useRef(new Map<string, RTCDataChannel>());
  const bindings = useRef(new Map<string, { channel: RTCDataChannel; binding: ReturnType<typeof connectRecordingChannel> }>());
  const activeProject = useRef<LocalProject | null>(null);
  const recorder = useRef<ReturnType<typeof createRecorder> | null>(null);
  const startTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduled = useRef<{ command: CaptureControl; at: number; timer: ReturnType<typeof setTimeout>; apply: () => void } | null>(null);
  const savingTracks = useRef<Promise<void>>(Promise.resolve());
  const captureLabel = useRef("");
  const sourcesRef = useRef<Sources>({});
  const stageRef = useRef<StudioStage>({ layout: "auto" });
  const finishing = useRef<Promise<void> | null>(null);
  const pendingSave = useRef<{ durationMs: number; showResult: boolean } | null>(null);
  const leaving = useRef(false);
  const connections = useRef(new Map<string, number>());
  const [room, setRoom] = useState<RoomConnection | null>(null);
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [roomState, setRoomState] = useState<RoomState>("idle");
  const [reconnecting, setReconnecting] = useState(false);
  const [countdownSeconds, setCountdownSeconds] = useState<3 | 5 | 10>(3);
  const [takeState, setTakeState] = useState<TakeState>("idle");
  const [error, setError] = useState("");
  const [peerStates, setPeerStates] = useState<Record<string, PeerMediaState>>({});
  const [remoteSources, setRemoteSources] = useState<RemoteSources>({});
  const [microphones, setMicrophones] = useState<Record<string, MediaStreamTrack>>({});
  const [transfer, setTransfer] = useState<Record<string, TransferStatus>>({});
  const [expected, setExpected] = useState<string[]>([]);
  const [stage, setStage] = useState<StudioStage>({ layout: "auto" });
  const [clock, setClock] = useState({ at: 0, elapsedMs: 0 });
  const [pendingAction, setPendingAction] = useState<"pause" | "resume" | "stop">();
  const [lastProject, setLastProject] = useState<LocalProject | null>(null);
  const [chooseNextTake, setChooseNextTake] = useState(false);
  const [endingRoom, setEndingRoom] = useState(false);

  const local = useLocalSources((sources) => {
    if (restoringDevices.current) {
      restoringDevices.current = restoringDevices.current.filter((device) => !sourcesRef.current[device] || Boolean(sources[device]));
    }
    sourcesRef.current = sources;
    const current = activeRoom.current;
    if (current) {
      current.setSources(sources);
      persistSession(current, activeProject.current?.id);
    }
    for (const source of ROOM_SOURCES) recorder.current?.setSource(trackKind[source], sources[source] ?? null);
  }, setError);

  function resetBindings() {
    for (const { binding } of bindings.current.values()) binding.dispose();
    bindings.current.clear();
  }

  function bindChannel(peerId: string, channel: RTCDataChannel) {
    const current = activeRoom.current;
    const project = activeProject.current;
    if (!current || !project || bindings.current.get(peerId)?.channel === channel) return;
    bindings.current.get(peerId)?.binding.dispose();
    const binding = connectRecordingChannel({
      channel,
      projectId: project.id,
      localPeerId: current.participantId,
      remotePeerId: peerId,
      role: current.role,
      onStatus(status) {
        if (activeProject.current?.id !== project.id) return;
        setTransfer((previous) => previous[peerId] === "saved" && (current.role === "host" || status === "disconnected")
          ? previous
          : { ...previous, [peerId]: status });
      },
      onError(err) { setError(err.message); },
    });
    bindings.current.set(peerId, { channel, binding });
    if (current.role === "guest" && project.closed) binding.finish();
  }

  function attachProject(project: LocalProject, current: RoomConnection | null) {
    resetBindings();
    activeProject.current = project;
    savingTracks.current = Promise.resolve();
    setTransfer(Object.fromEntries((project.receivedGuestIds ?? []).map((id) => [id, "saved" as const])));
    if (!current) return;
    persistSession(current, project.id);
    for (const [peerId, channel] of channels.current) {
      if (channel.readyState !== "closed") bindChannel(peerId, channel);
    }
  }

  function persistSession(current: RoomConnection, projectId?: string) {
    const session = { credentials: current.credentials, projectId, stage: stageRef.current,
      captureIncomplete: activeProject.current?.id === projectId ? activeProject.current?.captureIncomplete : undefined,
      intent: captureIntent.current?.id === projectId ? captureIntent.current : undefined, devices: restoringDevices.current ?? devices.filter((device) => sourcesRef.current[device]) };
    setSession(session);
    if (current.role === "guest") saveGuestSession(session, current.snapshot.expiresAt);
  }

  function rememberStage(layout: Layout, focusPeerId?: string, hideNames = false) {
    const next = { layout, focusPeerId, hideNames };
    stageRef.current = next;
    setStage(next);
  }

  function captureFailed(project: LocalProject, cause: Error) {
    if (!project.captureIncomplete) {
      project.captureIncomplete = true;
      if (activeRoom.current && activeProject.current === project) persistSession(activeRoom.current, project.id);
      void saveProject(project).catch(() => { /* Retried with the final project save. */ });
    }
    setError(cause.message);
  }

  function scheduleRecorder(project: LocalProject, current: RoomConnection | null) {
    const clockOffsetMs = current?.serverTimeOffset ?? 0;
    const timing = captureTiming(project);
    const localStart = timing.at - clockOffsetMs;
    setClock({ at: localStart, elapsedMs: timing.elapsedMs });
    if (timing.paused) {
      setTakeState("paused");
      return;
    }
    function startSegment() {
      startTimer.current = null;
      const capture = createRecorder({
        project, peerId: current?.participantId ?? "solo", label: captureLabel.current, clockOffsetMs,
        startedAt: timing.at, offsetMs: timing.elapsedMs, cameraSettings: local.cameraSettings,
        onError: (err) => captureFailed(project, err),
      });
      recorder.current = capture;
      for (const source of ROOM_SOURCES) capture.setSource(trackKind[source], sourcesRef.current[source] ?? null);
      setTakeState("recording");
    }
    const delay = localStart - Date.now();
    if (delay > 0) {
      setTakeState("arming");
      startTimer.current = setTimeout(startSegment, delay);
    } else {
      startSegment();
    }
  }

  function sealRecording(durationMs: number) {
    if (startTimer.current) {
      clearTimeout(startTimer.current);
      startTimer.current = null;
    }
    const capture = recorder.current;
    recorder.current = null;
    if (capture) {
      savingTracks.current = Promise.all([savingTracks.current, capture.stop(durationMs)]).then(() => undefined);
    }
    return savingTracks.current;
  }

  async function startTake(current: RoomConnection | null, command: Extract<RoomCommand, { type: "start" }>, label: string) {
    if (pendingSave.current) return;
    if (activeProject.current && activeProject.current.startedAt > command.startedAt) return;
    if (activeProject.current?.id === command.id) {
      if (command.capture) scheduleControl({ type: "capture", id: command.id, capture: command.capture }, current);
      return;
    }
    const project: LocalProject = {
      id: command.id,
      title: command.title,
      createdAt: Date.now(),
      startedAt: command.startedAt,
      durationMs: 0,
      closed: false,
      capture: command.capture,
      roomSession: current ? { code: current.code, participantId: current.participantId } : undefined,
      owner: current?.role ?? "host",
      cuts: current?.role === "host" ? [{ timeMs: 0, ...stageRef.current }] : undefined,
      guestIds: current?.role === "host"
        ? current.snapshot.participants.filter((member) => member.role === "guest" && member.status === "approved").map(({ id }) => id)
        : undefined,
    };
    await createProject(project);
    if (!mounted.current || activeRoom.current !== current) return;
    captureLabel.current = label;
    attachProject(project, current);
    setExpected(project.guestIds ?? []);
    if (activeProject.current === project && !project.closed && !pendingSave.current && !finishing.current && !recorder.current && !startTimer.current) scheduleRecorder(project, current);
  }

  function finishTake(durationMs: number, showResult: boolean) {
    if (finishing.current) return finishing.current;
    const project = activeProject.current;
    if (!project || project.closed) return;
    const retry = pendingSave.current;
    if (retry) ({ durationMs, showResult } = retry);
    pendingSave.current = { durationMs, showResult };
    finishing.current = (async () => {
      setClock({ at: Date.now(), elapsedMs: durationMs });
      setTakeState("finishing");
      try {
        if (!retry) {
          const sealed = sealRecording(durationMs);
          if (!activeRoom.current) {
            restoringDevices.current = undefined;
            local.clear();
          } else if (project.owner === "host") {
            local.stopScreen();
          }
          await sealed.catch((cause) => captureFailed(project, cause instanceof Error ? cause : new Error("Some footage could not be saved.")));
        }
        const closed: LocalProject = { ...project, durationMs: Math.max(1, durationMs), closed: true };
        await saveProject(closed);
        pendingSave.current = null;
        if (retry) setError("");
        activeProject.current = closed;
        setLastProject(closed);
        if (closed.owner === "guest") {
          for (const { binding } of bindings.current.values()) binding.finish();
        }
        setTakeState("finished");
        if (showResult) {
          if (activeRoom.current || solo) setChooseNextTake(true);
          else onEdit(closed);
        }
      } catch (cause) {
        setTakeState("save-error");
        setError(cause instanceof Error ? cause.message : "Cowork couldn’t save this take.");
      } finally {
        finishing.current = null;
      }
    })();
    return finishing.current;
  }

  function retrySave() {
    const pending = pendingSave.current;
    if (pending) void finishTake(pending.durationMs, pending.showResult);
  }

  function clearScheduled() {
    if (scheduled.current) clearTimeout(scheduled.current.timer);
    scheduled.current = null;
    setPendingAction(undefined);
  }

  function scheduleControl(command: CaptureControl, current: RoomConnection | null) {
    const project = activeProject.current;
    if (!project || project.id !== command.id || project.closed || pendingSave.current || finishing.current) return;
    if (command.type === "capture" && command.capture.at <= captureTiming(project).at) return;
    const offset = current?.serverTimeOffset ?? 0;
    const at = command.type === "capture" ? command.capture.at : command.at ?? Date.now() + offset;
    const previous = scheduled.current;
    if (previous?.command.id === command.id) {
      if (previous.command.type === "stop" || previous.at >= at) return;
      previous.apply();
    } else if (previous) {
      clearScheduled();
    }

    captureIntent.current = command;
    if (current) persistSession(current, project.id);
    const apply = () => {
      clearScheduled();
      if (activeProject.current !== project || project.closed || pendingSave.current || finishing.current) return;
      if (command.type === "stop") {
        void finishTake(command.durationMs, current?.role !== "guest");
        return;
      }
      project.capture = command.capture;
      if (command.capture.paused || recorder.current || startTimer.current) void sealRecording(command.capture.elapsedMs);
      scheduleRecorder(project, current);
      void saveProject(project).catch((cause: Error) => setError(cause.message));
    };

    const delay = at - offset - Date.now();
    if (delay <= 0) {
      apply();
      return;
    }
    if (current?.role === "host") {
      setPendingAction(command.type === "stop" ? "stop" : command.capture.paused ? "pause" : "resume");
    }
    scheduled.current = { command, at, timer: setTimeout(apply, delay), apply };
  }

  async function announceTake(current: RoomConnection, project: LocalProject) {
    if (project.closed) {
      await current.sendControl({ type: "stop", id: project.id, durationMs: project.durationMs });
      return;
    }
    const pending = scheduled.current?.command ?? captureIntent.current;
    await current.sendControl({ type: "start", id: project.id, title: project.title, startedAt: project.startedAt, capture: project.capture });
    if (pending?.id === project.id) await current.sendControl(pending);
  }

  function callbacks(label = ""): Parameters<typeof RoomConnection.create>[1] {
    let controls = Promise.resolve();
    let queuedControls = 0;
    return {
      onRoom(next) {
        setSnapshot(next);
        const current = activeRoom.current;
        const project = activeProject.current;
        const approved = next.participants.filter((p) => p.status === "approved");
        const changed = approved.filter((p) => connections.current.get(p.id) !== p.connectionVersion);
        connections.current = new Map(approved.map((p) => [p.id, p.connectionVersion]));
        if (!current || !changed.length) return;
        if (changed.some((p) => p.id === current.participantId)) persistSession(current, project?.id);
        if (current.role !== "host" || !approved.some((p) => p.role === "guest")) return;
        // Approval may have committed even when the host never received its HTTP response.
        if (project && !project.closed) {
          const added = approved.filter((p) => p.role === "guest" && !project.guestIds?.includes(p.id));
          if (added.length) {
            project.guestIds = [...(project.guestIds ?? []), ...added.map((p) => p.id)];
            setExpected(project.guestIds);
            void saveProject(project).catch((cause: Error) => setError(cause.message));
          }
        }
        void current.sendControl({ type: "layout", ...stageRef.current }).then(() => {
          if (activeRoom.current === current && activeProject.current) return announceTake(current, activeProject.current);
        }).catch((cause: Error) => setError(cause.message));
      },
      onPeerState(peerId, state) {
        if (!mounted.current) return;
        if (state === null) {
          channels.current.delete(peerId);
          bindings.current.get(peerId)?.binding.dispose();
          bindings.current.delete(peerId);
          if (activeProject.current?.guestIds?.includes(peerId))
            setTransfer((previous) => previous[peerId] === "saved" ? previous : { ...previous, [peerId]: "disconnected" });
        }
        setPeerStates((previous) => {
          const next = { ...previous };
          if (state) next[peerId] = state;
          else delete next[peerId];
          return next;
        });
      },
      onMicrophone(peerId, track) {
        setMicrophones((previous) => {
          const next = { ...previous };
          if (track) next[peerId] = track;
          else delete next[peerId];
          return next;
        });
      },
      onTrack(peerId, source, track) {
        setRemoteSources((previous) => {
          const tracks = { ...previous[peerId] };
          if (track) tracks[source] = track;
          else delete tracks[source];
          if (Object.keys(tracks).length) return { ...previous, [peerId]: tracks };
          const remaining = { ...previous };
          delete remaining[peerId];
          return remaining;
        });
      },
      onChannel(peerId, channel) {
        channels.current.set(peerId, channel);
        bindChannel(peerId, channel);
      },
      onControl(data) {
        const command = readCommand(data);
        const current = activeRoom.current;
        if (!command || !current || current.role !== "guest") return;
        if (queuedControls >= 32) {
          setError("Too many recording controls arrived. Reopen the invite to resynchronize.");
          return;
        }
        queuedControls++;
        controls = controls.then(async () => {
          if (activeRoom.current !== current) return;
          if (command.type === "layout") rememberStage(command.layout, command.focusPeerId, command.hideNames);
          else if (command.type === "start") {
            const name = current.snapshot.participants.find(({ id }) => id === current.participantId)?.name ?? (label || "Guest");
            await startTake(current, command, name);
          } else scheduleControl(command, current);
        }).catch((cause) => setError(cause instanceof Error ? cause.message : "Couldn’t update the local take."))
          .finally(() => { queuedControls--; });
      },
      onError(cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      },
      onReconnecting: setReconnecting,
      onScreenRejected(cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        if (sourcesRef.current.screen) void local.toggle("screen");
      },
      onClose(cause) {
        if (!mounted.current) return;
        const current = activeRoom.current;
        if (!current) return;
        const pendingStop = scheduled.current?.command;
        clearScheduled();
        activeRoom.current = null;
        const project = activeProject.current;
        const duration = pendingStop?.type === "stop" ? pendingStop.durationMs
          : project ? recordedTime(project, Date.now() + current.serverTimeOffset) : 0;
        const saving = project && !project.closed ? finishTake(duration, current.role === "host") : undefined;
        local.clear();
        resetBindings();
        channels.current.clear();
        connections.current.clear();
        setSession();
        setRoom(null);
        setSnapshot(null);
        setRemoteSources({});
        setMicrophones({});
        setRoomState(saving ? "connecting" : "idle");
        void Promise.resolve(saving).then(() => {
          if (!mounted.current || activeRoom.current) return;
          if (!pendingSave.current) activeProject.current = null;
          setRoomState("idle");
        });
        setReconnecting(false);
        setExpected([]);
        setTransfer({});
        setError(cause.message === "The host ended this room." && project
          ? "The host ended this room. You can find your saved footage in My projects."
          : cause.message);
      },
    };
  }

  function dismissTakeChoice() {
    setChooseNextTake(false);
    captureIntent.current = undefined;
    if (activeRoom.current) persistSession(activeRoom.current, activeProject.current?.id);
  }

  function adopt(connection: RoomConnection) {
    restoringDevices.current = undefined;
    captureIntent.current = undefined;
    activeRoom.current = connection;
    rememberStage("auto");
    setSnapshot(connection.snapshot);
    const url = new URL(window.location.href);
    if (url.searchParams.has("code") && (url.searchParams.get("code") !== connection.code || connection.role === "host")) {
      url.searchParams.set("mode", connection.role === "host" ? "host" : "join");
      if (connection.role === "guest") url.searchParams.set("code", connection.code);
      else url.searchParams.delete("code");
      window.history.replaceState(window.history.state, "", url);
    }
    setChooseNextTake(false);
    setRoom(connection);
    setRoomState("ready");
    setReconnecting(false);
    setTakeState("idle");
    setLastProject(null);
    connection.setSources(sourcesRef.current);
  }

  async function restoreProject(project: LocalProject, connection: RoomConnection, saved: Session) {
    if (saved.captureIncomplete) project.captureIncomplete = true;
    attachProject(project, connection);
    const lastCut = project.cuts?.at(-1);
    if (!saved.stage && lastCut) rememberStage(lastCut.layout, lastCut.focusPeerId, lastCut.hideNames);
    setExpected(project.guestIds ?? []);
    if (project.closed) {
      setTakeState("finished");
      setLastProject(project);
      if (connection.role === "host" && saved.intent?.type === "stop" && saved.intent.id === project.id) setChooseNextTake(true);
    } else {
      try {
        const saved = (await listTracks(project.id)).filter((track) => track.peerId === connection.participantId);
        if (saved.some((track) => track.chunkCount === 0)) captureFailed(project, new Error("An earlier source has no saved media."));
        // A refreshed document starts new recorders. Seal only its own earlier, committed chunks.
        await Promise.all(saved.filter((track) => !track.complete && track.chunkCount > 0)
          .map((track) => finishTrack(track.id, track.chunkCount, track.durationMs)));
      } catch {
        captureFailed(project, new Error("Some earlier tracks couldn’t be recovered. You can still download the saved originals from My projects."));
      }
      if (activeProject.current !== project || activeRoom.current !== connection || finishing.current) return;
      captureLabel.current = connection.snapshot.participants.find((member) => member.id === connection.participantId)?.name ?? "Participant";
      if (saved.intent?.id === project.id) scheduleControl(saved.intent, connection);
      if (!project.closed && !pendingSave.current && !finishing.current && !recorder.current && !startTimer.current) scheduleRecorder(project, connection);
    }
  }

  async function resumeSession(saved: Session, name?: string) {
    const project = saved.projectId ? await getProject(saved.projectId) : undefined;
    if (!mounted.current) return;
    const connection = await RoomConnection.resume(saved.credentials, callbacks(name));
    if (!mounted.current) { connection.close(); return; }
    if (project && !matchesSavedRoom(project, connection)) {
      connection.close();
      throw new Error("This saved take belongs to a different room session.");
    }
    adopt(connection);
    // Preserve the intended devices while recovery or a permission prompt is pending.
    const stopping = connection.role === "host" && saved.intent?.type === "stop" && saved.intent.id === project?.id;
    restoringDevices.current = stopping ? saved.devices?.filter((device) => device !== "screen") : saved.devices;
    captureIntent.current = saved.intent;
    if (saved.stage) rememberStage(saved.stage.layout, saved.stage.focusPeerId, saved.stage.hideNames);
    persistSession(connection, project?.id);
    try {
      if (project) await restoreProject(project, connection, saved);
      if (activeRoom.current !== connection) return;
      if (connection.snapshot.participants.find((person) => person.id === connection.participantId)?.status !== "approved") return;
      if (!saved.devices && project && !project.closed) setError("Reconnected to this take. Turn on the devices you want to keep recording.");
      if (!stopping && saved.devices?.includes("screen")) setError("Reconnected. Share your screen again to resume screen sharing.");
      for (const device of ["camera", "microphone"] as const) {
        if (activeRoom.current !== connection) return;
        if (restoringDevices.current?.includes(device)) await local.enable(device);
      }
    } finally {
      if (activeRoom.current === connection) {
        restoringDevices.current = undefined;
        persistSession(connection, activeProject.current?.id);
      }
    }
  }

  async function enter(mode: "host" | "join", name: string, code: string) {
    setError("");
    setRoomState("connecting");
    void navigator.storage?.persist?.().catch(() => undefined);
    try {
      if (mode === "join") {
        const previous = getGuestSession(code);
        if (previous) {
          try {
            await resumeSession(previous, name);
            return;
          } catch (cause) {
            if (!roomSessionExpired(cause)) throw cause;
            removeGuestSession(previous.credentials);
          }
        }
      }
      const connection = mode === "host"
        ? await RoomConnection.create(name, callbacks(name))
        : await RoomConnection.join(code, name, callbacks(name));
      if (!mounted.current) { connection.close(); return; }
      adopt(connection);
      persistSession(connection);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Cowork couldn’t connect to the room.");
      setRoomState("idle");
    }
  }

  const restore = useEffectEvent(async () => {
    if (solo) return;
    const session = getSession();
    if (!session || (inviteCode && normalizeRoomCode(inviteCode) !== session.credentials.code)) return;
    setRoomState("connecting");
    try {
      await resumeSession(session);
    } catch (cause) {
      if (canRetryRoomRequest(cause)) setError("Couldn’t reconnect to your room. Reload to try again, or open your saved footage in My projects.");
      else {
        if (roomSessionExpired(cause)) setSession();
        setError(cause instanceof Error ? cause.message : "Couldn’t reopen the room.");
      }
      setRoomState("idle");
    }
  });

  useEffect(() => {
    mounted.current = true;
    const task = setTimeout(() => { void restore(); }, 0);
    const bindingMap = bindings.current;
    return () => {
      mounted.current = false;
      clearTimeout(task);
      if (startTimer.current) clearTimeout(startTimer.current);
      if (scheduled.current) clearTimeout(scheduled.current.timer);
      void recorder.current?.stop();
      for (const { binding } of bindingMap.values()) binding.dispose();
      bindingMap.clear();
      activeRoom.current?.close();
      activeRoom.current = null;
    };
  }, []);

  async function start(title: string, label: string) {
    const current = solo ? null : activeRoom.current;
    if (pendingSave.current || (!solo && current?.role !== "host")) return;
    setError("");
    setTakeState("arming");
    if (solo) void navigator.storage?.persist?.().catch(() => undefined);
    const localStart = Date.now() + countdownSeconds * 1000;
    setClock({ at: localStart, elapsedMs: 0 });
    const command = {
      type: "start",
      id: crypto.randomUUID(),
      startedAt: localStart + (current?.serverTimeOffset ?? 0),
      title: title.trim().slice(0, 80) || "Untitled recording",
    } as const;
    try {
      await startTake(current, command, label);
    } catch (cause) {
      if (startTimer.current) clearTimeout(startTimer.current);
      startTimer.current = null;
      void recorder.current?.stop();
      recorder.current = null;
      activeProject.current = null;
      if (current) persistSession(current);
      resetBindings();
      setTakeState("idle");
      setError(cause instanceof Error ? cause.message : "Cowork couldn’t start recording.");
      return;
    }
    try {
      await current?.sendControl(command, true);
    } catch {
      if (activeProject.current?.id === command.id && activeRoom.current === current) {
        setError("Your take is recording on this device. Cowork couldn’t confirm the start with your guests.");
      }
    }
  }

  async function stop(immediate = false, openEditor = true) {
    const current = solo ? null : activeRoom.current;
    const project = activeProject.current;
    if ((!solo && current?.role !== "host") || !project || project.closed || pendingSave.current || finishing.current || scheduled.current) return;
    const at = Date.now() + (current?.serverTimeOffset ?? 0) + (current && !immediate ? roomControlLeadMs : 0);
    const durationMs = Math.max(1, recordedTime(project, at));
    const command = { type: "stop", id: project.id, durationMs, at } as const;
    if (!immediate) scheduleControl(command, current);
    const notify = current?.sendControl(command, true)
      .catch((cause: Error) => setError(cause.message));
    if (immediate) await Promise.all([notify, finishTake(durationMs, openEditor)]);
    else await notify;
  }

  function togglePause() {
    const current = solo ? null : activeRoom.current;
    const project = activeProject.current;
    if ((!solo && current?.role !== "host") || !project || project.closed || pendingSave.current || finishing.current || scheduled.current) return;
    const at = Math.max(captureTiming(project).at + 1, Date.now() + (current?.serverTimeOffset ?? 0) + (current ? roomControlLeadMs : 0));
    const capture = { at, elapsedMs: recordedTime(project, at), paused: !captureTiming(project).paused };
    const command = { type: "capture", id: project.id, capture } as const;
    scheduleControl(command, current);
    void current?.sendControl(command, true).catch((cause: Error) => setError(cause.message));
  }

  function chooseLayout(layout: Layout, focusPeerId?: string, hideNames = stageRef.current.hideNames) {
    const current = activeRoom.current;
    if (!current || current.role !== "host") return;
    rememberStage(layout, focusPeerId, hideNames);
    persistSession(current, activeProject.current?.id);
    const project = activeProject.current;
    if (project && !project.closed) {
      const timeMs = Math.round(recordedTime(project, Date.now() + current.serverTimeOffset));
      const cuts = (project.cuts ?? []).filter((cut) => cut.timeMs !== timeMs);
      project.cuts = [...cuts, { timeMs, layout, focusPeerId, hideNames }];
      void saveProject(project).catch((err: Error) => setError(err.message));
    }
    void current.sendControl({ type: "layout", layout, focusPeerId, hideNames }).catch((err: Error) => setError(err.message));
  }

  async function rename(name: string) {
    const current = activeRoom.current;
    const project = activeProject.current;
    if (!current || (project && !project.closed)) return false;
    setError("");
    try {
      await current.rename(name);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t update your name.");
      return false;
    }
  }

  async function moderate(peerId: string, approve: boolean) {
    const current = activeRoom.current;
    if (!current) return;
    try {
      if (approve) {
        await current.approve(peerId);
      } else {
        await current.deny(peerId);
        const project = activeProject.current;
        if (project?.guestIds?.includes(peerId)) {
          project.guestIds = project.guestIds.filter((id) => id !== peerId);
          setExpected(project.guestIds);
          await saveProject(project);
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t update room access.");
    }
  }

  async function leave() {
    const current = activeRoom.current;
    if (!current || leaving.current) return;
    const host = current.role === "host";
    const project = activeProject.current;
    leaving.current = true;
    if (host) setEndingRoom(true);
    try {
      if (project && !project.closed) {
        const duration = recordedTime(project, Date.now() + current.serverTimeOffset);
        clearScheduled();
        if (host) await stop(true, false);
        else await finishTake(duration, false);
        if (!activeProject.current?.closed) return;
      }
      const finished = host && project && !project.closed ? activeProject.current : null;
      if (host) {
        await current.endRoom();
      } else if (activeProject.current && guestStatus !== "saved") {
        current.close();
      } else {
        removeGuestSession(current.credentials);
        await current.leave().catch(() => current.close());
      }
      resetBindings();
      channels.current.clear();
      connections.current.clear();
      activeRoom.current = null;
      activeProject.current = null;
      setSession();
      local.clear();
      setRoom(null);
      setSnapshot(null);
      setRemoteSources({});
      setMicrophones({});
      setRoomState("idle");
      setReconnecting(false);
      setTakeState("idle");
      setExpected([]);
      setTransfer({});
      setLastProject(null);
      setError("");
      rememberStage("auto");
      if (finished) onEdit(finished);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Cowork couldn’t end the room. Try again.");
    } finally {
      leaving.current = false;
      if (host) setEndingRoom(false);
    }
  }

  const pending = expected.filter((id) => transfer[id] !== "saved").length;
  const interrupted = expected.filter((id) => ["disconnected", "incomplete", "error"].includes(transfer[id])).length;
  const guestStatus = room ? transfer[room.hostId] : undefined;
  const hasUnfinished = takeState === "arming" || takeState === "recording" || takeState === "paused" || takeState === "finishing" || takeState === "save-error"
    || (takeState === "finished" && (room?.role === "host" ? pending > 0 : room?.role === "guest" && guestStatus !== "saved"));
  useEffect(() => {
    if (!hasUnfinished) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasUnfinished]);

  return {
    local, room, snapshot, roomState, reconnecting, peerStates, countdownSeconds, setCountdownSeconds, takeState, error, setError, remoteSources, microphones, retrySave, transfer, stage, clock, pendingAction,
    lastProject, pending, guestCount: expected.length, interrupted, guestStatus, hasUnfinished, endingRoom,
    chooseNextTake, dismissTakeChoice, enter, start, stop, togglePause, chooseLayout, rename, moderate, leave,
  };
}

export type StudioModel = ReturnType<typeof useStudio>;
