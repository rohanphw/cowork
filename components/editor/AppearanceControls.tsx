"use client";

import { useRef } from "react";
import { Blend, FlipHorizontal2, FlipVertical2, ImageIcon, RotateCcw, Square, Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { defaultBackdrop, type EditorBackdrop, type SourceTransform } from "@/lib/editor/model";
import styles from "./editor.module.css";

const backdropModes = [
  { id: "solid", label: "Color", Icon: Square },
  { id: "gradient", label: "Gradient", Icon: Blend },
  { id: "image", label: "Image", Icon: ImageIcon },
] as const;

function Adjust({ label, value, suffix, min, max, step = 1, change, disabled }: {
  label: string;
  value: number;
  suffix: string;
  min: number;
  max: number;
  step?: number;
  disabled: boolean;
  change: (value: number) => void;
}) {
  return <div className={styles.formRow}>
    <span>{label}</span><output>{value}{suffix}</output>
    <Slider className={styles.fieldSlider} aria-label={label} min={min} max={max} step={step} value={[value]} onValueChange={([next]) => change(next)} disabled={disabled} />
  </div>;
}

function ColorWell({ label, color, change }: { label: string; color: string; change: (color: string) => void }) {
  return <Label className={styles.formRow}>
    <span>{label}</span>
    <span className={styles.colorWell}><span>{color.toUpperCase()}</span><Input unstyled type="color" aria-label={label} value={color} onChange={(event) => change(event.target.value)} /></span>
  </Label>;
}

export function BackgroundControls({ backdrop, update, disabled, imageName, busy, error, chooseImage, removeImage }: {
  backdrop: EditorBackdrop;
  update: (changes: Partial<EditorBackdrop>) => void;
  disabled: boolean;
  imageName?: string;
  busy: boolean;
  error: string;
  chooseImage: (file: File) => void;
  removeImage: () => void;
}) {
  const file = useRef<HTMLInputElement>(null);
  const controlsDisabled = disabled || busy;
  return <div className={styles.inspectorBody}>
    <div className={styles.inspectorHeading}>
      <h2>Background</h2>
      <Button variant="bare" type="button" className={styles.resetControl} onClick={() => update(defaultBackdrop)} aria-label="Reset background" title="Reset background" disabled={controlsDisabled}><RotateCcw size={14} /></Button>
    </div>
    <fieldset disabled={controlsDisabled} className={styles.appearanceFields}>
      <div className={styles.backdropModes} aria-label="Background type">
        {backdropModes.map(({ id, label, Icon }) => <Button variant="bare" type="button" key={id} aria-pressed={backdrop.mode === id} onClick={() => update({ mode: id })}><Icon size={16} />{label}</Button>)}
      </div>
      {backdrop.mode === "image" ? <>
        <Input unstyled ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/avif,image/gif,image/bmp" hidden aria-label="Background image file" onChange={(event) => {
          const selected = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (selected) chooseImage(selected);
        }} />
        <div className={styles.imageUpload}>
          <div>{imageName ? <span title={imageName}>{imageName}</span> : <span>Choose a local image</span>}</div>
          <Button variant="bare" type="button" aria-label={imageName ? "Replace background image" : "Upload background image"} title={imageName ? "Replace image" : "Upload image"} onClick={() => file.current?.click()}><Upload size={15} /></Button>
          {imageName && <Button variant="bare" type="button" onClick={removeImage} aria-label="Remove background image" title="Remove image"><Trash2 size={15} /></Button>}
        </div>
        {imageName && <Adjust label="Background blur" value={backdrop.blur} suffix=" px" min={0} max={36} change={(blur) => update({ blur })} disabled={controlsDisabled} />}
      </> : <>
        <ColorWell label={backdrop.mode === "gradient" ? "First color" : "Background color"} color={backdrop.color} change={(color) => update({ color })} />
        {backdrop.mode === "gradient" && <>
          <ColorWell label="Second color" color={backdrop.gradientColor} change={(gradientColor) => update({ gradientColor })} />
          <Adjust label="Gradient angle" value={backdrop.angle} suffix="°" min={0} max={359} change={(angle) => update({ angle })} disabled={controlsDisabled} />
        </>}
      </>}
      {busy && <p className={styles.appearanceFeedback} role="status">Saving image…</p>}
      {error && <p className={styles.appearanceFeedback} role="alert">{error}</p>}
      <Adjust label="Padding" value={backdrop.padding} suffix="%" min={0} max={24} step={.1} change={(padding) => update({ padding })} disabled={controlsDisabled} />
      <Adjust label="Corner radius" value={backdrop.radius} suffix="%" min={0} max={10} step={.1} change={(radius) => update({ radius })} disabled={controlsDisabled} />
      <Adjust label="Shadow" value={backdrop.shadow} suffix="%" min={0} max={100} change={(shadow) => update({ shadow })} disabled={controlsDisabled} />
    </fieldset>
  </div>;
}

export function SourceControls({ choices, selected, select, transform, disabled, update, reset }: {
  choices: { id: string; label: string }[];
  selected?: string;
  select: (id: string) => void;
  transform: SourceTransform;
  disabled: boolean;
  update: (changes: Partial<SourceTransform>) => void;
  reset: () => void;
}) {
  return <div className={styles.inspectorBody}>
    <div className={styles.inspectorHeading}>
      <h2>Sources</h2>
      {selected && <Button variant="bare" type="button" className={styles.resetControl} onClick={reset} disabled={disabled} aria-label="Reset source framing" title="Reset source framing"><RotateCcw size={14} /></Button>}
    </div>
    {selected ? <fieldset disabled={disabled} className={styles.appearanceFields}>
      <div className={styles.sourceSelect}>
        <span>Video source</span>
        <Select value={selected} onValueChange={select} disabled={disabled}>
          <SelectTrigger size="sm" className={styles.fieldSelect} aria-label="Video source"><SelectValue /></SelectTrigger>
          <SelectContent>
            {choices.map(({ id, label }) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <div className={styles.orientation} aria-label="Source orientation">
        <Button variant="bare" type="button" aria-label="Mirror horizontally" aria-pressed={transform.mirrorX} onClick={() => update({ mirrorX: !transform.mirrorX })}><FlipHorizontal2 size={17} /> Mirror</Button>
        <Button variant="bare" type="button" aria-label="Flip vertically" aria-pressed={transform.flipY} onClick={() => update({ flipY: !transform.flipY })}><FlipVertical2 size={17} /> Flip vertical</Button>
      </div>
      <div className={styles.formRow}><span>Rotate</span>
        <Select value={String(transform.rotation)} onValueChange={(value) => update({ rotation: Number(value) as SourceTransform["rotation"] })} disabled={disabled}>
          <SelectTrigger size="sm" className={styles.fieldSelect} aria-label="Source rotation"><SelectValue /></SelectTrigger>
          <SelectContent>
            {([0, 90, 180, 270] as const).map((degrees) => <SelectItem value={String(degrees)} key={degrees}>{degrees}°</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      <div className={styles.formRow}><span>Fit</span>
        <Select value={transform.fit} onValueChange={(value) => update({ fit: value as SourceTransform["fit"] })} disabled={disabled}>
          <SelectTrigger size="sm" className={styles.fieldSelect} aria-label="Source fit"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="auto">Automatic</SelectItem>
            <SelectItem value="cover">Fill frame</SelectItem>
            <SelectItem value="contain">Fit inside</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <Adjust label="Source zoom" value={transform.zoom} suffix="×" min={1} max={3} step={.05} change={(zoom) => update({ zoom })} disabled={disabled} />
      <Adjust label="Horizontal framing" value={transform.x} suffix="%" min={-100} max={100} change={(x) => update({ x })} disabled={disabled} />
      <Adjust label="Vertical framing" value={transform.y} suffix="%" min={-100} max={100} change={(y) => update({ y })} disabled={disabled} />
    </fieldset> : <p className={styles.muted}>Camera and screen sources appear here.</p>}
  </div>;
}
