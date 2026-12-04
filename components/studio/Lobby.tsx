"use client";

import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Brand } from "@/components/Brand";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { normalizeRoomCode } from "@/lib/room/protocol";
import type { StudioMode } from "./session";

export function Lobby({ mode, changeMode, initialCode, busy, error, onEnter }: {
  mode: Exclude<StudioMode, "solo">;
  changeMode: (mode: StudioMode) => void;
  initialCode: string;
  busy: boolean;
  error: string;
  onEnter: (mode: "host" | "join", name: string, code: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [code, setCode] = useState(() => normalizeRoomCode(initialCode).slice(0, 8));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (name.trim() && (mode !== "join" || code.length === 8)) await onEnter(mode, name.trim(), code);
  }

  return (
    <main className="studio-surface">
      <header className="studio-header lobby-header">
        <Brand />
        <Link className="lobby-link" href="/projects">My projects</Link>
      </header>
      <div className="lobby-grid">
        <section className="lobby-content" aria-labelledby="lobby-title">
          <h1 id="lobby-title">{mode === "host" ? "Create a room." : "Join a room."}</h1>
          <p>{mode === "host" ? "Invite your friends to record in a private studio." : "Use the eight-character code from your host."}</p>
          <form className="lobby-form" data-mode={mode} onSubmit={(event) => void submit(event)}>
            {mode === "join" && <Label>Room code<Input name="code" autoComplete="off" autoCapitalize="characters" spellCheck={false} pattern="[A-Z0-9]{8}" required value={code} placeholder="AX7Q4M2K" onChange={(event) => setCode(normalizeRoomCode(event.target.value).replace(/[^A-Z0-9]/g, "").slice(0, 8))} /></Label>}
            <Label>Your name<Input name="name" autoComplete="nickname" spellCheck={false} maxLength={40} required value={name} placeholder="e.g. Alex" onChange={(event) => setName(event.target.value)} /></Label>
            <Button type="submit" disabled={busy || !name.trim() || (mode === "join" && code.length !== 8)}>
              {busy ? "Connecting…" : mode === "host" ? "Create private room" : "Request to join"}<ArrowRight size={17} />
            </Button>
          </form>
          {error && <p className="studio-error" role="alert">{error.split(/(\bMy projects\b)/).map((text, index) =>
            text === "My projects" ? <Link key={index} href="/projects">{text}</Link> : text
          )}</p>}
          <div className="lobby-switch">
            <Button variant="bare" type="button" className="lobby-link" onClick={() => changeMode(mode === "join" ? "host" : "join")} disabled={busy}>
              {mode === "join" ? "Create a room instead" : "Join with a code"}
            </Button>
            <Button variant="bare" type="button" className="lobby-link" onClick={() => changeMode("solo")} disabled={busy}>Record solo</Button>
          </div>
        </section>
      </div>
    </main>
  );
}
