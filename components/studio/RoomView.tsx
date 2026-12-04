"use client";

import { useRef, useState, type MouseEvent } from "react";
import {
  Check, Clapperboard, Copy, EyeOff, LayoutGrid, LockKeyhole, LogOut, Maximize,
  Monitor, MonitorUp, PictureInPicture2, UsersRound, X,
} from "lucide-react";
import { MAX_PARTICIPANTS } from "@/lib/room/protocol";
import { Brand } from "@/components/Brand";
import { RawFilesButton } from "@/components/editor/RawFilesButton";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import type { PeerMediaState } from "@/lib/room/client";
import type { RoomParticipant } from "@/lib/room/protocol";
import { initials, type Layout } from "./session";
import type { StudioModel } from "./useStudio";
import { ParticipantTile } from "./ParticipantTile";
import { MediaTrack } from "./MediaTrack";
import { ActiveRecordingButtons, CountdownSetting, DeviceControls, RecordingClock, RecordingCountdown } from "./CaptureControls";

const mediaLabels: Record<PeerMediaState, string> = {
  connecting: "Connecting call…", connected: "Call connected", reconnecting: "Call interrupted · reconnecting…",
  unavailable: "Call unavailable", "waiting-media": "Waiting for media…", "missing-media": "Some media hasn’t arrived",
};

const layouts = [
  { value: "auto", label: "Auto", icon: Monitor },
  { value: "grid", label: "Grid", icon: LayoutGrid },
  { value: "focus", label: "Focus", icon: Maximize },
  { value: "pip", label: "Picture-in-picture", icon: PictureInPicture2 },
] satisfies { value: Layout; label: string; icon: typeof Monitor }[];

export default function RoomView({ model, onOpenEditor }: {
  model: StudioModel;
  onOpenEditor: () => void;
}) {
  const { room, snapshot, remoteSources, local, takeState, transfer, stage } = model;
  const [title, setTitle] = useState("Untitled recording");
  const [copied, setCopied] = useState<"code" | "invite" | "">("");
  const [name, setName] = useState<string | null>(null);
  const [panelOpen, setPanelOpen] = useState(true);
  const panelToggle = useRef<HTMLButtonElement>(null);
  const [savingName, setSavingName] = useState(false);

  if (!room || !snapshot) return <main className="studio-load" aria-busy="true"><Brand /><p>Connecting to room</p></main>;

  const ownId = room.participantId;
  const self = snapshot.participants.find(({ id }) => id === ownId);
  const approved = snapshot.participants.filter(({ status }) => status === "approved");
  const requests = snapshot.participants.filter(({ status }) => status === "pending");
  const host = room.role === "host";
  const sourcesFor = (participant: RoomParticipant) => participant.id === ownId ? local.sources : remoteSources[participant.id];
  const sharing = approved.find((participant) => sourcesFor(participant)?.screen);
  const sharingTrack = sharing && sourcesFor(sharing)?.screen;
  const screenOccupied = approved.some((participant) => participant.id !== ownId
    && ((participant.online !== false && participant.sources.includes("screen")) || remoteSources[participant.id]?.screen));
  const spotlight = approved.find(({ id }) => id === stage.focusPeerId) ?? approved[0];
  const showScreen = sharingTrack && (stage.layout === "auto" || stage.layout === "pip");
  const stageFormat = showScreen ? stage.layout === "pip" ? "pip" : "screen" : stage.layout === "focus" ? "focus" : "grid";
  const hasSources = approved.some((participant) => Object.values(sourcesFor(participant) ?? {}).some(Boolean));
  const locked = takeState === "arming" || takeState === "finishing";
  const isRecording = takeState === "recording" || takeState === "paused";
  const hasTransfer = takeState === "finished" && (host ? model.pending > 0 : model.guestStatus !== "saved");
  const leaveLabel = host ? "End room for everyone" : "Leave room";
  const leaveDescription = host
    ? isRecording ? "This stops the take and closes the room for everyone. Guests can download footage saved on their devices."
      : hasTransfer ? "This closes the room and interrupts any remaining uploads. Guests can download footage saved on their devices."
        : "Everyone will be disconnected and this room code will close."
    : isRecording ? "Leaving will stop your current recording." : "Some tracks are still transferring. Leaving can interrupt delivery.";

  async function copy(kind: "code" | "invite") {
    if (!room) return;
    try {
      const text = kind === "code" ? room.code : new URL(`/studio?mode=join&code=${room.code}`, window.location.origin).href;
      await navigator.clipboard.writeText(text);
      setCopied(kind);
    } catch {
      model.setError("Clipboard access is unavailable. You can select and copy the room code.");
    }
  }

  function requestLeave(event: MouseEvent<HTMLButtonElement>) {
    if (host || model.hasUnfinished) return;
    event.preventDefault();
    void model.leave();
  }

  if (self?.status !== "approved") return (
    <main className="studio-surface room-waiting">
      <header className="studio-header"><Brand linked={false} /><span className="studio-header-note"><LockKeyhole size={13} /> Private room</span></header>
      <section className="waiting-panel">
        <div className="studio-header-note"><span className="status-dot" /> Room {room.code}</div>
        <h1>{!self ? "Room unavailable." : snapshot.hostOnline === false ? "The host is offline." : "Waiting for the host."}</h1>
        <p>{!self ? "This room has closed or the host removed your access." : snapshot.hostOnline === false ? "Your request is still here. The host can approve it when they reconnect." : "You’ll enter automatically once the host approves your request."}</p>
        {model.reconnecting && <p role="status">Reconnecting to the room…</p>}
        {model.error && <p className="studio-error" role="alert">{model.error}</p>}
        <Button variant="secondary" onClick={() => void model.leave()}><LogOut size={16} /> Leave room</Button>
      </section>
    </main>
  );

  return (
    <AlertDialog>
      <main className="studio-surface room-shell">
        <header className="studio-header room-header">
          <Brand linked={false} />
          <div className="room-session-title">
            {host ? <Input unstyled aria-label="Recording title" value={title} maxLength={80} onChange={(event) => setTitle(event.target.value)} readOnly={locked || isRecording} /> : <span>Room {room.code}</span>}
          </div>
          <RecordingClock clock={model.clock} state={takeState} />
          <Button variant="secondary" size="sm" ref={panelToggle} className="room-controls-toggle" aria-expanded={panelOpen} aria-controls="room-controls"
            aria-label="Room Controls" onClick={() => setPanelOpen((open) => !open)}>
            <UsersRound size={17} aria-hidden="true" /> Room Controls
            {host && requests.length > 0 && <span className="waiting-count" role="status">{requests.length}<span className="waiting-label"> waiting</span></span>}
          </Button>
          <AlertDialogTrigger asChild>
            <Button variant="secondary" size="sm" className="leave-button" onClick={requestLeave} title={leaveLabel} aria-label={leaveLabel}
              disabled={host && (locked || Boolean(model.pendingAction) || model.endingRoom)}>
              <LogOut size={15} /><span>{host ? model.endingRoom ? "Ending…" : "End room" : "Leave"}</span>
            </Button>
          </AlertDialogTrigger>
        </header>
        <section className="room-workspace" data-panel-open={panelOpen} aria-label="Live studio">
          <div className={`room-stage stage-${stageFormat}`} data-participants={approved.length}>
            {takeState === "arming" && <RecordingCountdown key={model.clock.at} startsAt={model.clock.at} />}
            {showScreen && <div className="room-shared"><MediaTrack track={sharingTrack} /><div className="participant-caption"><MonitorUp size={14} /> {stage.hideNames ? "Shared screen" : `${sharing.name}’s screen`}</div></div>}
            <div className="stage-people">
              {(stageFormat === "focus" || stageFormat === "pip" ? (spotlight ? [spotlight] : []) : approved).map((participant) => (
                <ParticipantTile key={participant.id} participant={participant} sources={sourcesFor(participant)} self={participant.id === ownId} hideNames={stage.hideNames} />
              ))}
            </div>
          </div>
          <div className="room-main">
            <div className="studio-controls">
              <DeviceControls local={local} screenOccupied={screenOccupied} qualityLocked={isRecording || locked} />
              {host && (
                <div className="record-actions">
                  {takeState === "finished" && model.lastProject && <Button variant="secondary" onClick={onOpenEditor} aria-label="Open editor" title="Open editor"><Clapperboard size={16} /><span className="take-secondary-label">Open editor</span></Button>}
                  {isRecording ? <ActiveRecordingButtons model={model} />
                    : <Button className="record-button" disabled={locked || model.endingRoom || savingName || Boolean(local.busy) || !hasSources || hasTransfer} title={!hasSources ? "Enable a camera, mic, or screen to start" : hasTransfer ? "Waiting for guest recordings" : undefined} onClick={() => void model.start(title, self.name)}><span className="record-glyph" />{takeState === "arming" ? "Starting…" : takeState === "finishing" ? "Saving…" : "Record"}</Button>}
                </div>
              )}
            </div>
            {model.reconnecting && <p className="studio-header-note" role="status"><span className="status-dot" /> {isRecording ? "Reconnecting. This take stays on this device." : "Reconnecting to the room…"}</p>}
            {model.error && <div className="studio-error room-error" role="alert"><span>{model.error}</span><Button variant="bare" type="button" aria-label="Dismiss message" onClick={() => model.setError("")}><X size={16} /></Button></div>}
            {!host && takeState === "finished" && (
              <div className={`guest-transfer${model.guestStatus === "saved" ? " guest-saved" : ""}`}>
                <div className="guest-transfer-status" role="status">
                  {model.guestStatus === "saved" ? <><Check size={16} /> The host received your tracks. Stay on the call or leave when you’re ready.</>
                    : model.guestStatus === "error" || model.guestStatus === "incomplete" ? <><Clapperboard size={16} /> Recording transfer incomplete. You can download any footage saved on this device.</>
                      : model.guestStatus === "transferring" ? <><span className="status-dot" /> Sending tracks to the host. Keep this tab open.</>
                        : <><span className="status-dot" /> Waiting for a connection to the host.</>}
                </div>
                {model.lastProject && <RawFilesButton projectId={model.lastProject.id} title={model.lastProject.title} pendingTracks={0} />}
              </div>
            )}
          </div>

          <aside inert={!panelOpen} id="room-controls" className="room-sidebar" aria-label="Room controls">
            <div className="room-sidebar-body">
              <section className="side-section invite-section">
                <div className="sidebar-heading">
                  <h2>Room</h2>
                  <Button variant="secondary" size="sm" aria-label="Close sidebar" title="Close sidebar" onClick={() => {
                    setPanelOpen(false);
                    panelToggle.current?.focus();
                  }}><X size={16} /></Button>
                </div>
                <div className="room-code"><code>{room.code}</code><Button variant="bare" type="button" aria-label="Copy room code" title="Copy room code" onClick={() => void copy("code")}>{copied === "code" ? <Check size={15} /> : <Copy size={15} />}</Button></div>
                <Button variant="secondary" size="sm" className="invite-button" onClick={() => void copy("invite")}>{copied === "invite" ? <Check size={14} /> : <Copy size={14} />}{copied === "invite" ? "Invite copied" : "Copy invite link"}</Button>
              </section>
              <section className="side-section">
                <h2>In the room <span className="side-count">{approved.length}/{MAX_PARTICIPANTS}</span></h2>
                <ul className="participant-list">
                  {approved.map((participant) => {
                    const state = model.peerStates[participant.id] ?? "connecting";
                    const media = state === "unavailable" && !room.relayConfigured ? "Call unavailable · no relay configured" : mediaLabels[state];
                    return (
                      <li key={participant.id}>
                        <span className="participant-initial">{initials(participant.name)}</span>
                        <span className="side-person"><strong>{participant.name}{participant.id === ownId ? " (you)" : ""}</strong><small>{participant.role === "host" ? "Host" : transfer[participant.id] === "saved" ? "Tracks saved" : transfer[participant.id] === "transferring" ? "Sending tracks" : transfer[participant.id] === "incomplete" ? "Incomplete transfer" : "Guest"}</small>
                          {participant.id !== ownId && <small role="status">{participant.role === "host" && snapshot.hostOnline === false ? "Host signaling offline · " : ""}{media}</small>}
                        </span>
                        {host && participant.role === "guest" && <Button variant="bare" type="button" className="remove-person" aria-label={`Remove ${participant.name}`} onClick={() => void model.moderate(participant.id, false)}><X size={14} /></Button>}
                      </li>
                    );
                  })}
                </ul>
                {!locked && !isRecording && <form className="room-name-form" onSubmit={async (event) => {
                  event.preventDefault();
                  if (!name?.trim() || savingName) return;
                  setSavingName(true);
                  if (await model.rename(name)) setName(null);
                  setSavingName(false);
                }}>
                  <Label htmlFor="room-display-name">Your display name</Label>
                  <Input id="room-display-name" value={name ?? self.name} onChange={(event) => setName(event.target.value)}
                    maxLength={40} autoComplete="nickname" disabled={savingName} required />
                  <Button variant="outline" size="sm" type="submit" disabled={savingName || !name?.trim() || name.trim() === self.name}>Save</Button>
                </form>}
              </section>
              {host && requests.length > 0 && (
                <section className="side-section requests-section">
                  <h2>Join requests <span className="side-count">{requests.length}</span></h2>
                  {approved.length >= MAX_PARTICIPANTS && <p>All seats are occupied. You can approve a request when a guest leaves.</p>}
                  {requests.map((participant) => (
                    <div className="join-request" key={participant.id}><strong>{participant.name}</strong><Button variant="bare" type="button" title="Decline" aria-label={`Decline ${participant.name}`} onClick={() => void model.moderate(participant.id, false)}><X size={15} /></Button><Button variant="bare" type="button" title="Approve" disabled={approved.length >= MAX_PARTICIPANTS} aria-label={`Approve ${participant.name}`} onClick={() => void model.moderate(participant.id, true)}><Check size={16} /></Button></div>
                  ))}
                </section>
              )}
              {host && (
                <section className="side-section">
                  <CountdownSetting model={model} />
                </section>
              )}
              {host && (
                <section className="side-section layout-section">
                  <h2>Layout</h2>
                  <div className="layout-options">
                    {layouts.map(({ value, label, icon: Icon }) => <Button variant="bare" type="button" key={value} aria-pressed={stage.layout === value} onClick={() => model.chooseLayout(value, stage.focusPeerId)}><Icon size={18} /><span>{label}</span></Button>)}
                  </div>
                  <Button variant="outline" size="sm" className="room-hide-names" aria-pressed={Boolean(stage.hideNames)}
                    onClick={() => model.chooseLayout(stage.layout, stage.focusPeerId, !stage.hideNames)}><EyeOff size={15} /> Hide names</Button>
                  {(stage.layout === "focus" || stage.layout === "pip") && (
                    <div className="spotlight-select">
                      <Label htmlFor="featured-camera">Featured camera</Label>
                      <Select value={spotlight?.id ?? ""} onValueChange={(id) => model.chooseLayout(stage.layout, id)}>
                        <SelectTrigger id="featured-camera" size="sm"><SelectValue placeholder="Choose a guest" /></SelectTrigger>
                        <SelectContent>{approved.map((person) => <SelectItem key={person.id} value={person.id}>{person.name}</SelectItem>)}</SelectContent>
                      </Select>
                    </div>
                  )}
                </section>
              )}
            </div>
          </aside>
        </section>
      </main>
      <AlertDialogContent className="studio-dialog">
        <AlertDialogTitle>{host ? "End the room for everyone?" : "Leave this room?"}</AlertDialogTitle>
        <AlertDialogDescription>{leaveDescription}</AlertDialogDescription>
        <div className="studio-dialog-actions">
          <AlertDialogCancel asChild><Button variant="secondary">Stay in room</Button></AlertDialogCancel>
          <AlertDialogAction asChild><Button variant={host ? "destructive" : "default"} onClick={() => void model.leave()}>{leaveLabel}</Button></AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
