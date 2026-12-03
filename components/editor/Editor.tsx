"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import {
  ArrowDownToLine, ArrowLeft, AudioLines, Camera, Check, ChevronDown, Circle, Clapperboard, Focus,
  Grid2X2, ImageIcon, Mic, Monitor, Move, Pause, Play, Plus, RotateCcw, Scissors, SkipBack, SkipForward,
  Square, SquareStack, Trash2, Volume2, VolumeX,
} from "lucide-react";
import {
  currentCut, defaultBackdrop, defaultTransform, formatTime, initialEdit, isAudio, sourceTransformKey, timelineDuration,
  type BubblePosition, type EditorBackdrop, type EditorCut, type EditorEdit, type EditorLayout, type EditorProject, type EditorTrack, type FramePlacement, type SourceTransform,
} from "@/lib/editor/model";
import { setTilePlacement } from "@/lib/editor/placement";
import { Brand } from "@/components/Brand";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { exportFormats, exportResolutions, exportSize, type ExportFormat, type ExportResolution, type OutputAspect } from "@/lib/editor/export-settings";
import { BackgroundControls, SourceControls } from "./AppearanceControls";
import { PlacementOverlay } from "./PlacementOverlay";
import { RawFilesButton } from "./RawFilesButton";
import { useBackdropImage } from "./use-backdrop-image";
import { usePreview } from "./use-preview";
import styles from "./editor.module.css";

export type { EditorCut, EditorProject, EditorTrack } from "@/lib/editor/model";

type Props = {
  project: EditorProject;
  onBack: () => void;
  backLabel?: string;
  onTitleChange?: (title: string) => void;
  pendingTracks?: number;
  guestCount?: number;
  interrupted?: number;
  loadingTracks?: boolean;
};

const layouts = [
  { id: "auto", name: "Auto", Icon: Clapperboard },
  { id: "grid", name: "Grid", Icon: Grid2X2 },
  { id: "focus", name: "Focus", Icon: Focus },
  { id: "pip", name: "PiP", Icon: SquareStack },
] as const;

const bubblePositions: BubblePosition[] = ["top-left", "top-right", "bottom-left", "bottom-right"];
const trackIcons = { camera: Camera, microphone: Mic, screen: Monitor, "screen-audio": AudioLines };
const trackKinds = { camera: "Camera", microphone: "Microphone", screen: "Screen", "screen-audio": "Screen audio" };
const cameraTones = ["#53cbf5", "#ffc34a", "#aab6ff", "#ef9f7d", "#ece58d"];
const microphoneTones = ["#55deaa", "#f589c8", "#91b7ff", "#d6e78a", "#ffa478"];
const trackTones = { screen: "#ac92ff", "screen-audio": "#f6a892" };
const automaticFocus = "automatic";
const inspectorPanels = [
  { id: "layout", label: "Layout", Icon: Grid2X2 },
  { id: "background", label: "Background", Icon: ImageIcon },
  { id: "sources", label: "Sources", Icon: Camera },
  { id: "audio", label: "Audio", Icon: Volume2 },
] as const;

function readEdit(project: EditorProject): EditorEdit {
  const fallback = initialEdit(project);
  try {
    const saved = localStorage.getItem(`cowork-edit:${project.id}`);
    if (!saved) return fallback;
    const edit = JSON.parse(saved) as EditorEdit;
    return Number.isFinite(edit.startMs) && Array.isArray(edit.cuts) && edit.cuts.length && edit.volume
      ? { ...edit, backdrop: { ...defaultBackdrop, ...edit.backdrop }, transforms: edit.transforms ?? {} } : fallback;
  } catch {
    return fallback;
  }
}

function trackCaption(track: EditorTrack) {
  return track.label.toLowerCase().includes(trackKinds[track.kind].toLowerCase())
    ? track.label : `${track.label} · ${trackKinds[track.kind]}`;
}

function sourceTones(tracks: EditorTrack[]) {
  const tones = new Map<string, string>();
  let camera = 0;
  let microphone = 0;
  for (const track of tracks) {
    const key = sourceTransformKey(track);
    if (tones.has(key)) continue;
    const tone = track.kind === "camera" ? cameraTones[camera++ % cameraTones.length]
      : track.kind === "microphone" ? microphoneTones[microphone++ % microphoneTones.length] : trackTones[track.kind];
    tones.set(key, tone);
  }
  return tones;
}

export default function CoworkEditor({ project, onBack, backLabel = "Back to projects", onTitleChange, pendingTracks = 0, guestCount = 0, interrupted = 0, loadingTracks = false }: Props) {
  const duration = timelineDuration(project);
  const [edit, setEdit] = useState(() => readEdit(project));
  const [title, setTitle] = useState(project.title);
  const [panel, setPanel] = useState<typeof inspectorPanels[number]["id"]>("layout");
  const [selectedSource, setSelectedSource] = useState("");
  const [editingPlacement, setEditingPlacement] = useState(false);
  const [selectedPlacement, setSelectedPlacement] = useState<string>();
  const [placementDraft, setPlacementDraft] = useState<{ key: string; cutTime: number; placement: FramePlacement } | null>(null);
  const [resolution, setResolution] = useState<ExportResolution>("1080p");
  const [aspect, setAspect] = useState<OutputAspect>("landscape");
  const [exportOpen, setExportOpen] = useState(false);
  const [selectedFormat, setSelectedFormat] = useState<ExportFormat>("MP4");
  const [formats, setFormats] = useState<ExportFormat[]>();
  const [progress, setProgress] = useState<number | null>(null);
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [storageError, setStorageError] = useState(false);
  const exportRequest = useRef<AbortController | null>(null);
  const latestEdit = useRef(edit);
  const safeEnd = Math.min(edit.endMs ?? duration, duration);
  const backdropImage = useBackdropImage(project.id);
  const previewSize = exportSize("720p", aspect);
  const previewEdit = useMemo(() => placementDraft ? setTilePlacement(edit, placementDraft.cutTime, placementDraft.key, placementDraft.placement) : edit, [edit, placementDraft]);
  const { canvas, timeMs, playing, move, play, pause, ready, failed, tiles } = usePreview(project.tracks, previewEdit, safeEnd, duration, backdropImage.image?.bitmap, aspect, editingPlacement);
  const preparingSources = loadingTracks || ready + failed < project.tracks.length;
  const cut = currentCut(edit.cuts, timeMs);
  const activePlacement = tiles.find(({ key }) => key === selectedPlacement)?.key ?? tiles.at(-1)?.key;
  const visualTracks = project.tracks.filter((track) => !isAudio(track.kind));
  const audioTracks = project.tracks.filter((track) => isAudio(track.kind));
  const tones = useMemo(() => sourceTones(project.tracks), [project.tracks]);
  const sourceChoices = Array.from(new Map(visualTracks.map((track) => [sourceTransformKey(track), trackCaption(track)])), ([id, label]) => ({ id, label }));
  const activeSource = sourceChoices.find(({ id }) => id === selectedSource)?.id ?? sourceChoices[0]?.id;
  const activeTransform = (activeSource && edit.transforms[activeSource]) || defaultTransform;
  const focusTrackId = cut.focusTrackId ?? (cut.focusParticipantId && visualTracks.find((track) =>
    track.kind === "camera" && track.participantId === cut.focusParticipantId && track.startMs <= timeMs
    && timeMs < track.startMs + (track.durationMs ?? Infinity),
  )?.id);
  const hasAudio = audioTracks.length > 0;
  const format = formats?.includes(selectedFormat) ? selectedFormat : formats?.[0];
  const isExporting = progress !== null;
  const missingBackdrop = edit.backdrop.mode === "image" && !backdropImage.image;
  const canExport = project.tracks.length > 0 && ready === project.tracks.length && safeEnd > edit.startMs && !missingBackdrop && !backdropImage.busy;
  const divisions = duration > 6000 ? 6 : duration > 1750 ? 4 : 2;
  const rulerTimes = useMemo(() => duration > 0 ? Array.from({ length: divisions + 1 }, (_, index) => duration * index / divisions) : [0], [divisions, duration]);

  useEffect(() => () => exportRequest.current?.abort(), []);

  useEffect(() => {
    if (!exportOpen) return;
    let active = true;
    void import("@/lib/editor/export-video").then(({ supportedExportFormats }) => {
      if (active) setFormats(supportedExportFormats(hasAudio, resolution));
    });
    return () => { active = false; };
  }, [exportOpen, hasAudio, resolution]);

  function changeEdit(update: (previous: EditorEdit) => EditorEdit) {
    const next = update(latestEdit.current);
    latestEdit.current = next;
    setEdit(next);
    try {
      localStorage.setItem(`cowork-edit:${project.id}`, JSON.stringify(next));
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }

  function changeCut(changes: Partial<EditorCut>) {
    const editAt = Math.max(0, Math.round(timeMs));
    changeEdit((previous) => {
      const exact = previous.cuts.find((entry) => Math.abs(entry.timeMs - editAt) <= 60);
      const time = exact?.timeMs ?? editAt;
      const next = { ...currentCut(previous.cuts, time), ...changes, timeMs: time };
      return { ...previous, cuts: [...previous.cuts.filter((entry) => entry.timeMs !== time), next].sort((a, b) => a.timeMs - b.timeMs) };
    });
  }

  function selectLayout(layout: EditorLayout) {
    pause();
    setPlacementDraft(null);
    changeCut({ layout, placements: undefined });
  }

  function togglePlacement() {
    pause();
    setPlacementDraft(null);
    setSelectedPlacement(undefined);
    setEditingPlacement((active) => !active);
  }

  function togglePlayback() {
    if (playing) {
      pause();
      return;
    }
    setEditingPlacement(false);
    setPlacementDraft(null);
    play();
  }

  function commitPlacement(key: string, placement: FramePlacement | null) {
    setPlacementDraft(null);
    changeEdit((current) => setTilePlacement(current, cut.timeMs, key, placement));
  }

  function setTrim(boundary: "start" | "end") {
    pause();
    changeEdit((previous) => {
      const point = Math.round(timeMs);
      return boundary === "start"
        ? { ...previous, startMs: Math.max(0, Math.min(point, safeEnd - 200)) }
        : { ...previous, endMs: Math.min(duration, Math.max(point, previous.startMs + 200)) };
    });
  }

  function setVolume(trackId: string, value: number) {
    changeEdit((previous) => ({ ...previous, volume: { ...previous.volume, [trackId]: value } }));
  }

  function updateBackdrop(changes: Partial<EditorBackdrop>) {
    changeEdit((previous) => ({ ...previous, backdrop: { ...previous.backdrop, ...changes } }));
  }

  function updateSource(changes: Partial<SourceTransform>) {
    if (!activeSource) return;
    changeEdit((previous) => ({
      ...previous,
      transforms: { ...previous.transforms, [activeSource]: { ...defaultTransform, ...previous.transforms[activeSource], ...changes } },
    }));
  }

  function saveTitle() {
    const next = title.trim() || "Untitled recording";
    setTitle(next);
    if (next !== project.title) onTitleChange?.(next);
  }

  function onEditorKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || isExporting || exportOpen || (event.target instanceof Element && event.target.closest("[role='dialog']"))) return;
    if (event.key === "Escape" && editingPlacement) {
      togglePlacement();
      return;
    }
    if (event.target instanceof Element && event.target.closest("button,input,select,textarea,a,[role='slider'],[role='combobox'],[role='listbox']")) return;
    if (event.code === "Space") {
      event.preventDefault();
      togglePlayback();
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      pause();
      move(timeMs + (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 5000 : 1000));
    }
  }

  async function startExport() {
    if (exportRequest.current || !canExport || !format) return;
    const request = new AbortController();
    exportRequest.current = request;
    pause();
    setPlacementDraft(null);
    setEditingPlacement(false);
    setProgress(0);
    setNotice(null);
    try {
      const { exportVideo } = await import("@/lib/editor/export-video");
      const result = await exportVideo({
        tracks: project.tracks, edit, endMs: safeEnd, resolution, format, aspect, signal: request.signal, backgroundImage: backdropImage.image?.bitmap,
        onProgress: (fraction) => setProgress(Math.floor(fraction * 100)),
      });
      if (request.signal.aborted) {
        await result.release();
        return;
      }
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${(title.trim() || "Cowork recording").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")}.${result.extension}`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => {
        URL.revokeObjectURL(url);
        void result.release();
      }, 120_000);
      setNotice({ type: "success", text: `${result.extension.toUpperCase()} download started.` });
      setExportOpen(false);
    } catch (error) {
      if (!request.signal.aborted) setNotice({ type: "error", text: error instanceof Error ? error.message : "The export couldn’t finish." });
    } finally {
      exportRequest.current = null;
      if (!request.signal.aborted || request.signal.reason === "user-cancelled") setProgress(null);
    }
  }

  function leave() {
    exportRequest.current?.abort();
    saveTitle();
    onBack();
  }

  return (
    <section className={styles.editor} onKeyDown={onEditorKeyDown} tabIndex={0} aria-label="Cowork recording editor">
      <header className={styles.header}>
        <Brand linked={false} />
        <div className={styles.headerDivider} />
        <Button variant="bare" type="button" className={styles.iconButton} onClick={leave} title={backLabel} aria-label={backLabel}><ArrowLeft size={19} /></Button>
        <Input unstyled className={styles.title} value={title} aria-label="Project title" onChange={(event) => setTitle(event.target.value)} onBlur={saveTitle} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} maxLength={100} />
        <div className={styles.headerRight}>
          <span className={styles.saveStatus} data-error={storageError || undefined}><span />{storageError ? "Edits could not be saved" : "Saved on this device"}</span>
          <RawFilesButton projectId={project.id} title={title} pendingTracks={pendingTracks} disabled={isExporting} />
          <Popover open={exportOpen} onOpenChange={(open) => { if (open || !exportRequest.current) setExportOpen(open); }}>
            <PopoverTrigger asChild>
              <Button variant="bare" type="button" className={styles.exportButton} disabled={!canExport} title={missingBackdrop ? "Choose a background image before exporting" : undefined}>
                <ArrowDownToLine size={16} /> Export <ChevronDown size={14} />
              </Button>
            </PopoverTrigger>
            <PopoverContent className={styles.exportPanel} aria-label="Export settings" align="end" sideOffset={11} collisionPadding={12}
              onInteractOutside={(event) => { if (exportRequest.current) event.preventDefault(); }}
              onEscapeKeyDown={(event) => { if (exportRequest.current) event.preventDefault(); }}>
              <div className={styles.popoverHeader}><div><h2>Export video</h2><p>{format ?? "Video"} · {formatTime(safeEnd - edit.startMs)} · 30 fps</p></div><ArrowDownToLine size={20} /></div>
              <fieldset className={styles.exportOptions} disabled={isExporting}>
                <div className={styles.exportOption}><span>Resolution</span>
                  <Select value={resolution} onValueChange={(value) => { setResolution(value as ExportResolution); setNotice(null); }} disabled={isExporting}>
                    <SelectTrigger size="sm" className={styles.fieldSelect} aria-label="Export resolution"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {exportResolutions.map((value) => {
                        const { width, height } = exportSize(value, aspect);
                        return <SelectItem key={value} value={value}>{value} · {width} × {height}</SelectItem>;
                      })}
                    </SelectContent>
                  </Select>
                </div>
                <div className={styles.exportOption}><span>Aspect ratio</span>
                  <Select value={aspect} onValueChange={(value) => { setAspect(value as OutputAspect); setNotice(null); }} disabled={isExporting}>
                    <SelectTrigger size="sm" className={styles.fieldSelect} aria-label="Export aspect ratio"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="landscape">Landscape · 16:9</SelectItem>
                      <SelectItem value="portrait">Portrait · 9:16</SelectItem>
                      <SelectItem value="square">Square · 1:1</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className={styles.exportOption}><span>Format</span>
                  <Select value={format ?? ""} onValueChange={(value) => { setSelectedFormat(value as ExportFormat); setNotice(null); }} disabled={isExporting || !format}>
                    <SelectTrigger size="sm" className={styles.fieldSelect} aria-label="Export format"><SelectValue placeholder={formats ? "Unavailable" : "Checking formats…"} /></SelectTrigger>
                    <SelectContent>{exportFormats.map((value) => <SelectItem key={value} value={value} disabled={!formats?.includes(value)}>{value}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              </fieldset>
              {pendingTracks > 0 && <p className={styles.exportHelp}>Export includes the tracks currently in the timeline.</p>}
              <p className={styles.exportHelp}>{formats?.length === 0 ? "Open this project in desktop Chrome or Edge to export." : "Keep this tab visible while your browser exports."}</p>
              {isExporting ? (
                <><Progress className={styles.progress} aria-label="Export progress" max={100} value={progress} />
                  <div className={styles.exportProgress}><span>{progress < 100 ? `Exporting ${progress}%` : "Finalizing file…"}</span><Button variant="bare" type="button" onClick={() => exportRequest.current?.abort("user-cancelled")}>Cancel</Button></div></>
              ) : <Button variant="bare" type="button" className={styles.exportSubmit} onClick={() => void startExport()} disabled={!format || !canExport}><ArrowDownToLine size={16} /> Download {format ?? "video"}</Button>}
              {notice?.type === "error" && <p className={styles.exportError} role="alert">{notice.text}</p>}
            </PopoverContent>
          </Popover>
        </div>
      </header>

      {(pendingTracks > 0 || preparingSources) && (
        <div className={styles.sourceProgress}>
          <div role="status">
            <strong>{pendingTracks > 0 ? "Receiving guest footage" : "Preparing local tracks"}</strong>
            <span>{pendingTracks > 0
              ? `${guestCount - pendingTracks} of ${guestCount} guest uploads received${interrupted ? ` · ${interrupted} interrupted` : ""}`
              : loadingTracks ? "Reading your recording" : `${ready + failed} of ${project.tracks.length} tracks checked`}</span>
          </div>
          <Progress aria-label={pendingTracks > 0 ? "Guest upload progress" : "Local track loading progress"}
            value={pendingTracks > 0 ? guestCount - pendingTracks : loadingTracks ? null : ready + failed}
            max={pendingTracks > 0 ? guestCount : Math.max(1, project.tracks.length)} />
        </div>
      )}

      <div className={styles.workspace}>
        <div className={styles.monitor}>
          <div className={styles.monitorSurface}>
            <div className={styles.canvasFrame} data-aspect={aspect} style={{ "--preview-ratio": previewSize.width / previewSize.height } as CSSProperties}>
              <canvas width={previewSize.width} height={previewSize.height} ref={canvas} aria-label="Composited video preview" />
              {editingPlacement && ready > 0 && <PlacementOverlay key={cut.timeMs} tiles={tiles} tones={tones} selected={activePlacement} onSelect={setSelectedPlacement}
                onDraft={(draft) => setPlacementDraft(draft && { ...draft, cutTime: cut.timeMs })}
                onCommit={({ key, placement }) => commitPlacement(key, placement)} />}
              {!ready && <div className={styles.emptyPreview}>
                {failed ? <Circle size={27} /> : pendingTracks || preparingSources ? null : <Clapperboard size={27} />}
                <strong>{failed ? "Sources couldn’t open" : pendingTracks || preparingSources ? "Preparing your tracks" : "No tracks yet"}</strong>
                <span>{failed ? "Try opening this project in desktop Chrome or Edge." : pendingTracks ? "Incoming tracks will appear here as they arrive." : project.tracks.length ? "Reading the recording from this browser." : "A recorded source will appear here."}</span>
              </div>}
            </div>
          </div>
          <div className={styles.transport}>
            <div className={styles.timecode}>{formatTime(timeMs, true)} <span>/ {formatTime(duration)}</span></div>
            <div className={styles.transportControls}>
              <Button variant="bare" type="button" className={styles.iconButton} disabled={!ready || isExporting} onClick={() => { pause(); move(edit.startMs); }} title="Jump to start" aria-label="Jump to start"><SkipBack size={18} /></Button>
              <Button variant="bare" type="button" className={styles.play} disabled={!ready || isExporting} onClick={togglePlayback} title={playing ? "Pause (Space)" : "Play (Space)"} aria-label={playing ? "Pause" : "Play"}>{playing ? <Pause size={19} fill="currentColor" /> : <Play size={19} fill="currentColor" />}</Button>
              <Button variant="bare" type="button" className={styles.iconButton} disabled={!ready || isExporting} onClick={() => { pause(); move(safeEnd - 1); }} title="Jump to end" aria-label="Jump to end"><SkipForward size={18} /></Button>
            </div>
            <div className={styles.placementTools}>
              <Button variant="bare" type="button" className={styles.placementToggle} aria-label="Edit placement" aria-pressed={editingPlacement} onClick={togglePlacement} disabled={!visualTracks.length || !ready || isExporting}
                title={editingPlacement ? "Drag a source to move it or a corner to resize" : "Edit placement"}><Move size={15} /><span>Edit placement</span></Button>
              {editingPlacement && <Button variant="bare" type="button" className={styles.placementToggle} aria-label="Reset selected placement" title="Reset selected placement" disabled={!activePlacement || !cut.placements?.[activePlacement]}
                onClick={() => { if (activePlacement) commitPlacement(activePlacement, null); }}><RotateCcw size={15} /></Button>}
            </div>
          </div>
          {editingPlacement && <p className={styles.placementHelp}>Drag to move · Drag a corner to resize.</p>}
        </div>

        <aside className={styles.inspector} aria-label="Editor controls">
          <div className={styles.inspectorNav} role="group" aria-label="Editor panel">
            {inspectorPanels.map(({ id, label, Icon }) => <Button variant="bare" type="button" key={id} aria-pressed={panel === id} onClick={() => setPanel(id)}><Icon size={15} /><span>{label}</span></Button>)}
          </div>
          {panel === "layout" && <div className={styles.inspectorBody}>
            <div className={styles.inspectorHeading}><h2>Layout</h2><span>{formatTime(cut.timeMs, true)}</span></div>
            <div className={styles.layoutOptions} aria-label="Composition layout">
              {layouts.map(({ id, name, Icon }) => <Button variant="bare" type="button" key={id} onClick={() => selectLayout(id)} aria-pressed={cut.layout === id} disabled={!visualTracks.length || isExporting} aria-label={id === "pip" ? "Picture-in-picture" : undefined}><Icon size={20} /><span>{name}</span></Button>)}
            </div>
            <div className={styles.formRow}><span>Focus source</span>
              <Select value={visualTracks.some(({ id }) => id === focusTrackId) ? focusTrackId : automaticFocus} disabled={!visualTracks.length || isExporting} onValueChange={(value) => { pause(); changeCut({ focusTrackId: value === automaticFocus ? undefined : value, focusParticipantId: undefined }); }}>
                <SelectTrigger size="sm" className={styles.fieldSelect} aria-label="Focus source"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={automaticFocus}>Automatic</SelectItem>
                  {visualTracks.map((track) => <SelectItem value={track.id} key={track.id}>{trackCaption(track)}{track.startMs ? ` (${formatTime(track.startMs)})` : ""}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className={styles.formRow}><span>Zoom</span><output>{(cut.zoom ?? 1).toFixed(2)}×</output>
              <Slider className={styles.fieldSlider} min={1} max={2.5} step={.05} value={[cut.zoom ?? 1]} aria-label="Composition zoom" disabled={!visualTracks.length || isExporting} onValueChange={([zoom]) => { pause(); changeCut({ zoom }); }} />
            </div>
            <div className={styles.formRow}><span>Camera placement</span><div className={styles.placements} aria-label="Camera placement">
              {bubblePositions.map((value) => <Button variant="bare" key={value} type="button" aria-label={value} title={value} aria-pressed={(cut.bubblePosition ?? "bottom-right") === value} disabled={!visualTracks.length || isExporting} onClick={() => { pause(); setPlacementDraft(null); changeCut({ bubblePosition: value, placements: undefined }); }}><span className={styles.positionMark} data-position={value} /></Button>)}
            </div></div>
            <div className={styles.cutActions}>
              <Button variant="bare" type="button" disabled={!visualTracks.length || isExporting || Math.abs(cut.timeMs - timeMs) <= 60} onClick={() => { pause(); changeCut({}); }}><Plus size={15} /> Add layout cut</Button>
              <Button variant="bare" type="button" aria-label="Remove current layout cut" title="Remove current layout cut" disabled={cut.timeMs === 0 || isExporting} onClick={() => { pause(); changeEdit((previous) => ({ ...previous, cuts: previous.cuts.filter((entry) => entry.timeMs !== cut.timeMs) })); }}><Trash2 size={15} /></Button>
            </div>
          </div>}
          {panel === "background" && <BackgroundControls
            backdrop={edit.backdrop}
            update={updateBackdrop}
            disabled={isExporting}
            imageName={backdropImage.image?.name}
            busy={backdropImage.busy}
            error={backdropImage.error}
            chooseImage={(file) => { void backdropImage.chooseImage(file); }}
            removeImage={() => { void backdropImage.removeImage().then((removed) => { if (removed) updateBackdrop({ mode: "solid" }); }); }}
          />}
          {panel === "sources" && <SourceControls
            choices={sourceChoices}
            selected={activeSource}
            select={setSelectedSource}
            transform={activeTransform}
            disabled={isExporting}
            update={updateSource}
            reset={() => updateSource(defaultTransform)}
          />}
          {panel === "audio" && <div className={styles.inspectorBody}>
            <div className={styles.inspectorHeading}><h2>Audio mix</h2><span>{audioTracks.length} {audioTracks.length === 1 ? "track" : "tracks"}</span></div>
            {audioTracks.length ? audioTracks.map((track) => {
              const volume = edit.volume[track.id] ?? 1;
              return <div className={styles.audioTrack} key={track.id}>
                <div className={styles.audioTrackName}><Button variant="bare" type="button" onClick={() => setVolume(track.id, volume ? 0 : 1)} aria-label={`${volume ? "Mute" : "Unmute"} ${trackCaption(track)}`} disabled={isExporting}>{volume ? <Volume2 size={16} /> : <VolumeX size={16} />}</Button><span>{trackCaption(track)}</span><output>{Math.round(volume * 100)}%</output></div>
                <Slider className={styles.fieldSlider} min={0} max={1} step={.01} value={[volume]} onValueChange={([next]) => setVolume(track.id, next)} aria-label={`Volume for ${trackCaption(track)}`} disabled={isExporting} />
              </div>;
            }) : <p className={styles.muted}>Microphone and shared audio tracks appear here.</p>}
          </div>}
        </aside>
      </div>

      <div className={styles.timeline} aria-label="Timeline">
        <div className={styles.timelineBar}>
          <h2><AudioLines size={17} /> Timeline</h2>
          <div className={styles.trimTools}>
            <span><Scissors size={14} /> <span className={styles.trimCaption}>Trim</span></span>
            <Button variant="bare" type="button" disabled={duration < 200 || isExporting} onClick={() => setTrim("start")} title="Trim start to playhead">Set in</Button>
            <Button variant="bare" type="button" disabled={duration < 200 || isExporting} onClick={() => setTrim("end")} title="Trim end to playhead">Set out</Button>
            <Button variant="bare" type="button" disabled={(!edit.startMs && edit.endMs === null) || isExporting} onClick={() => changeEdit((previous) => ({ ...previous, startMs: 0, endMs: null }))} title="Reset trim" aria-label="Reset trim"><RotateCcw size={14} /></Button>
          </div>
          <div className={styles.selectionTime}>{formatTime(safeEnd - edit.startMs, true)} selected</div>
        </div>
        <div className={styles.trackScroller}>
          <div className={styles.timelineGrid}>
            <div className={styles.sourceColumn}>
              <div className={styles.sourceTitle}>Sources <span>{project.tracks.length}</span></div>
              {project.tracks.map((track) => {
                const Icon = trackIcons[track.kind];
                return <div className={styles.trackName} key={track.id} title={trackCaption(track)} style={{ "--track-tone": tones.get(sourceTransformKey(track)) } as CSSProperties}><Icon size={15} data-kind={track.kind} /><span>{trackCaption(track)}</span></div>;
              })}
              {!project.tracks.length && <div className={styles.trackName}><Square size={14} /><span>Waiting for sources</span></div>}
            </div>
            <div className={styles.timeColumn} onClick={(event) => {
              if (isExporting || (event.target instanceof HTMLElement && event.target.closest("input,button"))) return;
              const rect = event.currentTarget.getBoundingClientRect();
              pause();
              move((event.clientX - rect.left) / rect.width * duration);
            }}>
              <div className={styles.ruler}>
                {rulerTimes.map((value, index) => <span key={index}>{formatTime(value, duration > 0 && duration < 6000)}</span>)}
                <Input unstyled type="range" min={0} max={Math.max(1, duration)} step={1} value={Math.min(timeMs, duration)} aria-label="Timeline playhead" disabled={!duration || isExporting} onChange={(event) => { pause(); move(Number(event.target.value)); }} />
              </div>
              <div className={styles.lanes} style={{ "--timeline-divisions": divisions } as CSSProperties}>
                {project.tracks.map((track) => {
                  const trackDuration = track.durationMs ?? Math.max(0, duration - track.startMs);
                  const Icon = trackIcons[track.kind];
                  return <div className={styles.lane} key={track.id}><div className={styles.clip} data-kind={track.kind} style={{ "--track-tone": tones.get(sourceTransformKey(track)), "--clip-start": `${duration ? track.startMs / duration * 100 : 0}%`, "--clip-width": `${duration ? trackDuration / duration * 100 : 0}%` } as CSSProperties} title={trackCaption(track)}><Icon size={13} /><span>{trackCaption(track)}</span></div></div>;
                })}
                {!project.tracks.length && <div className={styles.lane} />}
                {duration > 0 && <><span className={styles.trimMask} style={{ left: 0, width: `${edit.startMs / duration * 100}%` }} /><span className={styles.trimMask} style={{ right: 0, width: `${Math.max(0, duration - safeEnd) / duration * 100}%` }} /></>}
              </div>
              {duration > 0 && edit.cuts.filter((entry) => entry.timeMs > 0 && entry.timeMs < duration).map((entry) => <Button variant="bare" key={entry.timeMs} type="button" className={styles.cutMarker} style={{ left: `${entry.timeMs / duration * 100}%` }} title={`Layout cut at ${formatTime(entry.timeMs, true)}`} aria-label={`Go to layout cut at ${formatTime(entry.timeMs, true)}`} disabled={isExporting} onClick={() => { pause(); move(entry.timeMs); }} />)}
              {duration > 0 && <span className={styles.playhead} style={{ left: `${timeMs / duration * 100}%` }} />}
            </div>
          </div>
        </div>
      </div>
      <footer className={styles.footer}>
        <span><Check size={14} /> {ready} local {ready === 1 ? "source" : "sources"}</span>
        {failed > 0 && <span role="status">{failed} {failed === 1 ? "source couldn’t" : "sources couldn’t"} open</span>}
        {notice && <span role="status" data-notice={notice.type}>{notice.text}</span>}
        <span className={styles.footerDetail}><kbd>Space</kbd> Play / pause <kbd>←</kbd><kbd>→</kbd> Seek</span>
      </footer>
    </section>
  );
}
