import type { Metadata } from "next";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { Brand } from "@/components/Brand";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  openGraph: {
    type: "website",
    url: "/",
    siteName: "Cowork",
    images: [{
      url: "/cowork-og.jpg",
      type: "image/jpeg",
      width: 1200,
      height: 630,
      alt: "Cowork. Record together. A recording studio in your browser. A timeline shows colorful screen, camera, and microphone tracks.",
    }],
  },
  twitter: { card: "summary_large_image" },
};

function RoomPreview() {
  return (
    <section className="room-preview" aria-labelledby="preview-title">
      <header className="preview-bar">
        <h2 id="preview-title">Room preview</h2>
        <fieldset className="preview-switch" aria-label="Preview layout">
          <label><input type="radio" name="preview-layout" value="grid" defaultChecked />Grid</label>
          <label><input type="radio" name="preview-layout" value="focus" />Focus</label>
        </fieldset>
      </header>
      <div className="preview-seats">
        <div className="preview-seat host-seat">
          <div className="preview-flower" aria-hidden="true">
            {Array.from({ length: 6 }, (_, i) => <i key={i} style={{ transform: `rotate(${i * 30}deg)` }} />)}
          </div>
          <span>Host</span>
        </div>
        <div className="preview-seat guest-seat">
          <div className="preview-fan" aria-hidden="true">
            {Array.from({ length: 9 }, (_, i) => <i key={i} style={{ transform: `rotate(${(i - 4) * 15}deg)` }} />)}
          </div>
          <span>Guest</span>
        </div>
      </div>
      <div className="preview-status">
        Microphone
        <div className="preview-level" aria-hidden="true">
          {Array.from({ length: 42 }, (_, i) => <i key={i} style={{ height: `${Math.round(18 + 76 * Math.abs(Math.sin(i * .83) * Math.cos(i * .18)))}%` }} />)}
        </div>
        <span>Local recording</span>
      </div>
    </section>
  );
}

export default function Home() {
  return (
    <div className="landing">
      <header className="landing-header">
        <Brand />
        <nav aria-label="Main navigation">
          <a href="#how-it-works">How it works</a>
          <a href="#self-host">Self-host</a>
          <Link href="/projects">My projects <ArrowUpRight size={14} aria-hidden="true" /></Link>
        </nav>
      </header>
      <main>
        <section className="landing-hero" aria-labelledby="hero-title">
          <h1 id="hero-title">Record <em>together.</em></h1>
          <div className="hero-intro">
            <p>A browser studio for demos, walkthroughs, and videos you make with friends.</p>
            <div className="hero-actions">
              <Button asChild><Link href="/studio">Start a room <ArrowUpRight size={16} aria-hidden="true" /></Link></Button>
              <Button asChild variant="secondary"><Link href="/studio?mode=solo">Record solo</Link></Button>
              <Button asChild variant="secondary"><Link href="/studio?mode=join">Join with a code</Link></Button>
            </div>
          </div>
        </section>
        <RoomPreview />
        <section className="landing-info" id="how-it-works" aria-labelledby="how-title">
          <h2 id="how-title">How Cowork <em>works</em></h2>
          <p>
            WebRTC connects everyone on the call. Each browser records its camera, mic, and shared screen as separate tracks
            and saves them on that device. As you record, guests send their tracks to the host’s browser, where the host can
            edit and export the video.
          </p>
        </section>
        <section className="landing-info" id="self-host" aria-labelledby="self-host-title">
          <h2 id="self-host-title">Host your own <em>Cowork instance</em></h2>
          <p>
            Our <a href="https://github.com/rohanphw/cowork#host-your-own-cowork">setup guide</a> walks you through hosting Cowork on your own domain.
            Before your first recording, you can have your agent review the <a href="https://github.com/rohanphw/cowork">source code on GitHub</a>.
          </p>
        </section>
      </main>
      <footer className="landing-footer">
        <Brand />
        <Link href="/projects">My projects</Link>
      </footer>
    </div>
  );
}
