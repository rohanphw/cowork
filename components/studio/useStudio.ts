"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  connectRecordingChannel, createRecorder, getProject, getTrackBlob, listTracks, saveProject, subscribeRecordingChanges,
  type RecordingTrack, type TransferStatus,
} from "@/lib/recording";
import { RoomConnection } from "@/lib/room/client";
import { ROOM_SOURCES, type RoomSnapshot } from "@/lib/room/protocol";
import { getGuestSession, getSession, readCommand, removeGuestSession, saveGuestSession, setSession, type Layout, type LocalProject, type RoomCommand } from "./session";
import { useLocalSources, type Sources } from "./useLocalSources";

type RemoteSources = Record<string, Sources>;
type RoomState = "idle" | "connecting" | "ready";
type TakeState = "idle" | "arming" | "recording" | "finishing" | "finished";
const trackKind = { camera: "camera", microphone: "microphone", screen: "screen", screenAudio: "screen-audio" } as const;

export function useStudio(onEdit: (project: LocalProject) => void, solo: boolean) {
  const activeRoom = useRef<RoomConnection | null>(null);
  const channels = useRef(new Map<string, RTCDataChannel>());
  const bindings = useRef(new Map<string, { channel: RTCDataChannel; binding: ReturnType<typeof connectRecordingChannel> }>());
  const activeProject = useRef<LocalProject | null>(null);
  const recorder = useRef<ReturnType<typeof createRecorder> | null>(null);
  const startTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sourcesRef = useRef<Sources>({});
  const stageRef = useRef<{ layout: Layout; focusPeerId?: string }>({ layout: "auto" });
  const finishing = useRef(false);
  const connections = useRef(new Map<string, number>());
  const [room, setRoom] = useState<RoomConnection | null>(null);
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [roomState, setRoomState] = useState<RoomState>("idle");
  const [takeState, setTakeState] = useState<TakeState>("idle");
  const [error, setError] = useState("");
  const [remoteSources, setRemoteSources] = useState<RemoteSources>({});
  const [transfer, setTransfer] = useState<Record<string, TransferStatus>>({});
  const [expected, setExpected] = useState<string[]>([]);
  const [stage, setStage] = useState<{ layout: Layout; focusPeerId?: string }>({ layout: "auto" });
  const [startedLocal, setStartedLocal] = useState(0);
  const [lastProject, setLastProject] = useState<LocalProject | null>(null);

  const local = useLocalSources((sources) => {
    sourcesRef.current = sources;
    activeRoom.current?.setSources(sources);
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
        setTransfer((previous) => previous[peerId] === "saved" && status === "disconnected"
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
    setTransfer({});
    if (!current) return;
    persistSession(current, project.id);
    for (const [peerId, channel] of channels.current) {
      if (channel.readyState !== "closed") bindChannel(peerId, channel);
    }
  }

  function persistSession(current: RoomConnection, projectId?: string) {
    const session = { credentials: current.credentials, projectId };
    setSession(session);
    if (current.role === "guest") saveGuestSession(session, current.snapshot.expiresAt);
  }

  function rememberStage(layout: Layout, focusPeerId?: string) {
    const next = { layout, focusPeerId };
    stageRef.current = next;
    setStage(next);
  }

  function scheduleRecorder(project: LocalProject, current: RoomConnection | null, label: string) {
    const clockOffsetMs = current?.serverTimeOffset ?? 0;
    const localStart = project.startedAt - clockOffsetMs;
    setStartedLocal(localStart);
    setTakeState("arming");
    startTimer.current = setTimeout(() => {
      startTimer.current = null;
      const capture = createRecorder({ project, peerId: current?.participantId ?? "solo", label, clockOffsetMs, onError: (err) => setError(err.message) });
      recorder.current = capture;
      for (const source of ROOM_SOURCES) capture.setSource(trackKind[source], sourcesRef.current[source] ?? null);
      setTakeState("recording");
    }, Math.max(0, localStart - Date.now()));
  }

  async function startTake(current: RoomConnection | null, command: Extract<RoomCommand, { type: "start" }>, label: string) {
    if (activeProject.current?.id === command.id) return;
    const project: LocalProject = {
      id: command.id,
      title: command.title,
      createdAt: Date.now(),
      startedAt: command.startedAt,
      durationMs: 0,
      closed: false,
      owner: current?.role ?? "host",
      cuts: current?.role === "host" ? [{ timeMs: 0, ...stageRef.current }] : undefined,
      guestIds: current?.role === "host"
        ? current.snapshot.participants.filter((member) => member.role === "guest" && member.status === "approved").map(({ id }) => id)
        : undefined,
    };
    attachProject(project, current);
    setExpected(project.guestIds ?? []);
    try {
      await saveProject(project);
    } catch (cause) {
      activeProject.current = null;
      resetBindings();
      if (current) persistSession(current);
      throw cause;
    }
    if (!project.closed && activeProject.current?.id === project.id) scheduleRecorder(project, current, label);
  }

  async function finishTake(durationMs: number, openEditor: boolean) {
    const project = activeProject.current;
    if (!project || project.closed || finishing.current) return;
    finishing.current = true;
    setTakeState("finishing");
    try {
      if (startTimer.current) {
        clearTimeout(startTimer.current);
        startTimer.current = null;
      }
      const capture = recorder.current;
      recorder.current = null;
      await capture?.stop();
      const closed: LocalProject = { ...project, durationMs: Math.max(1, durationMs), closed: true };
      await saveProject(closed);
      activeProject.current = closed;
      setLastProject(closed);
      if (closed.owner === "guest") {
        for (const { binding } of bindings.current.values()) binding.finish();
      }
      setTakeState("finished");
      local.clear();
      if (openEditor) onEdit(closed);
    } catch (cause) {
      setTakeState("recording");
      setError(cause instanceof Error ? cause.message : "Cowork couldn’t save this take.");
    } finally {
      finishing.current = false;
    }
  }

  function callbacks(label = ""): Parameters<typeof RoomConnection.create>[1] {
    return {
      onRoom(next) {
        setSnapshot(next);
        const current = activeRoom.current;
        const project = activeProject.current;
        for (const participant of next.participants) {
          const previous = connections.current.get(participant.id);
          connections.current.set(participant.id, participant.connectionVersion);
          if (current?.role !== "host" || previous === undefined || previous === participant.connectionVersion || !project?.guestIds?.includes(participant.id)) continue;
          const command = project.closed
            ? { type: "stop", id: project.id, durationMs: project.durationMs }
            : { type: "start", id: project.id, title: project.title, startedAt: project.startedAt };
          void current.sendControl(command).catch((cause: Error) => setError(cause.message));
        }
      },
      onTrack(peerId, source, track) {
        setRemoteSources((previous) => {
          const tracks = { ...previous[peerId] };
          if (track) tracks[source] = track;
          else delete tracks[source];
          return { ...previous, [peerId]: tracks };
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
        if (command.type === "layout") rememberStage(command.layout, command.focusPeerId);
        else if (command.type === "start") {
          void startTake(current, command, label || "Guest").catch((cause) => setError(cause instanceof Error ? cause.message : "Couldn’t start the local take."));
        } else if (activeProject.current?.id === command.id) void finishTake(command.durationMs, false);
      },
      onError(cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      },
      onScreenRejected(cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        if (sourcesRef.current.screen) void local.toggle("screen");
      },
      onClose(cause) {
        const current = activeRoom.current;
        if (!current) return;
        activeRoom.current = null;
        const project = activeProject.current;
        if (project && !project.closed) {
          void finishTake(Date.now() + current.serverTimeOffset - project.startedAt, current.role === "host");
        } else {
          local.clear();
          activeProject.current = null;
        }
        resetBindings();
        channels.current.clear();
        connections.current.clear();
        setSession();
        setRoom(null);
        setSnapshot(null);
        setRemoteSources({});
        setRoomState("idle");
        setExpected([]);
        setTransfer({});
        setError(cause.message);
      },
    };
  }

  function adopt(connection: RoomConnection) {
    activeRoom.current = connection;
    setRoom(connection);
    setRoomState("ready");
    connection.setSources(sourcesRef.current);
  }

  function restoreProject(project: LocalProject, connection: RoomConnection) {
    attachProject(project, connection);
    if (project.closed) {
      setTakeState("finished");
      setLastProject(project);
      setExpected(project.guestIds ?? []);
    } else {
      const name = connection.snapshot.participants.find((member) => member.id === connection.participantId)?.name ?? "Participant";
      scheduleRecorder(project, connection, name);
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
            const project = previous.projectId ? await getProject(previous.projectId) as LocalProject | undefined : undefined;
            const connection = await RoomConnection.resume(previous.credentials, callbacks(name));
            adopt(connection);
            persistSession(connection, project?.id);
            if (project) restoreProject(project, connection);
            return;
          } catch {
            removeGuestSession(code);
          }
        }
      }
      const connection = mode === "host"
        ? await RoomConnection.create(name, callbacks(name))
        : await RoomConnection.join(code, name, callbacks(name));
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
    if (!session) return;
    setRoomState("connecting");
    try {
      const project = session.projectId ? await getProject(session.projectId) as LocalProject | undefined : undefined;
      const connection = await RoomConnection.resume(session.credentials, callbacks());
      adopt(connection);
      persistSession(connection, project?.id);
      if (project) restoreProject(project, connection);
    } catch {
      setSession();
      setRoomState("idle");
    }
  });

  useEffect(() => {
    const task = setTimeout(() => { void restore(); }, 0);
    const bindingMap = bindings.current;
    return () => {
      clearTimeout(task);
      if (startTimer.current) clearTimeout(startTimer.current);
      void recorder.current?.stop();
      for (const { binding } of bindingMap.values()) binding.dispose();
      bindingMap.clear();
      activeRoom.current?.close();
      activeRoom.current = null;
    };
  }, []);

  async function start(title: string, label: string) {
    const current = solo ? null : activeRoom.current;
    if (!solo && current?.role !== "host") return;
    setError("");
    setTakeState("arming");
    if (solo) void navigator.storage?.persist?.().catch(() => undefined);
    try {
      const command = {
        type: "start",
        id: crypto.randomUUID(),
        startedAt: Date.now() + (current ? current.serverTimeOffset + 1_500 : 0),
        title: title.trim().slice(0, 80) || "Untitled recording",
      } as const;
      await startTake(current, command, label);
      await current?.sendControl(command);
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
    }
  }

  async function stop() {
    const current = solo ? null : activeRoom.current;
    const project = activeProject.current;
    if ((!solo && current?.role !== "host") || !project || project.closed || finishing.current) return;
    const durationMs = Math.max(1, Date.now() + (current?.serverTimeOffset ?? 0) - project.startedAt);
    const notify = current?.sendControl({ type: "stop", id: project.id, durationMs })
      .catch((cause: Error) => setError(cause.message));
    await Promise.all([notify, finishTake(durationMs, true)]);
  }

  function chooseLayout(layout: Layout, focusPeerId?: string) {
    const current = activeRoom.current;
    if (!current || current.role !== "host") return;
    rememberStage(layout, focusPeerId);
    const project = activeProject.current;
    if (project && !project.closed) {
      const timeMs = Math.max(0, Date.now() + current.serverTimeOffset - project.startedAt);
      const cuts = (project.cuts ?? []).filter((cut) => cut.timeMs !== timeMs);
      project.cuts = [...cuts, { timeMs, layout, focusPeerId }];
      void saveProject(project).catch((err: Error) => setError(err.message));
    }
    void current.sendControl({ type: "layout", layout, focusPeerId }).catch((err: Error) => setError(err.message));
  }

  async function moderate(peerId: string, approve: boolean) {
    const current = activeRoom.current;
    if (!current) return;
    try {
      if (approve) {
        await current.approve(peerId);
        const project = activeProject.current;
        if (project && !project.closed) {
          project.guestIds = [...new Set([...(project.guestIds ?? []), peerId])];
          setExpected(project.guestIds);
          await saveProject(project);
          await current.sendControl({ type: "start", id: project.id, title: project.title, startedAt: project.startedAt });
        }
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
    if (!current) return;
    if (activeProject.current && !activeProject.current.closed) {
      const duration = Date.now() + current.serverTimeOffset - activeProject.current.startedAt;
      if (current.role === "host") await stop();
      else await finishTake(duration, false);
    }
    resetBindings();
    channels.current.clear();
    connections.current.clear();
    if (current.role === "guest" && activeProject.current && guestStatus !== "saved") {
      current.close();
    } else {
      if (current.role === "guest") removeGuestSession(current.code);
      await current.leave().catch(() => current.close());
    }
    activeRoom.current = null;
    activeProject.current = null;
    setSession();
    local.clear();
    setRoom(null);
    setSnapshot(null);
    setRemoteSources({});
    setRoomState("idle");
    setTakeState("idle");
    setExpected([]);
    setTransfer({});
    setLastProject(null);
    setError("");
    rememberStage("auto");
  }

  const pending = expected.filter((id) => transfer[id] !== "saved").length;
  const guestStatus = room ? transfer[room.hostId] : undefined;
  const hasUnfinished = takeState === "arming" || takeState === "recording" || takeState === "finishing"
    || (takeState === "finished" && (room?.role === "host" ? pending > 0 : room?.role === "guest" && guestStatus !== "saved"));
  useEffect(() => {
    if (!hasUnfinished) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasUnfinished]);

  return {
    local, room, snapshot, roomState, takeState, error, setError, remoteSources, transfer, stage, startedLocal,
    lastProject, pending, guestStatus, hasUnfinished, enter, start, stop, chooseLayout, moderate, leave,
  };
}

export function useProjectTracks(projectId: string | undefined) {
  const [state, setState] = useState<{ projectId?: string; tracks: RecordingTrack[] }>({ tracks: [] });
  useEffect(() => {
    if (!projectId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    function update() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!projectId) return;
        void listTracks(projectId).then((tracks) => {
          if (live) setState({ projectId, tracks });
        }).catch(() => {
          if (live) setState({ projectId, tracks: [] });
        });
      }, 75);
    }
    const unsubscribe = subscribeRecordingChanges((id) => { if (id === projectId) update(); });
    update();
    return () => { live = false; clearTimeout(timer); unsubscribe(); };
  }, [projectId]);
  return state.projectId === projectId ? state.tracks : [];
}

export async function loadTrack(id: string): Promise<Blob> {
  const blob = await getTrackBlob(id);
  if (!blob || blob.size === 0) throw new Error("This track has no saved footage.");
  return blob;
}

export type StudioModel = ReturnType<typeof useStudio>;
