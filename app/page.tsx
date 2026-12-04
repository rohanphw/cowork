import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Camera, Mic, MonitorUp } from "lucide-react";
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

const sources = [
  { id: "screen", name: "Screen", icon: MonitorUp, detail: "Keep the shared screen as its own video track." },
  { id: "camera", name: "Camera", icon: Camera, detail: "Switch between presenters after the take." },
  { id: "microphone", name: "Microphone", icon: Mic, detail: "Adjust each person’s volume separately." },
];

export default function Home() {
  return (
    <main className="landing">
      <header className="landing-header landing-width">
        <Brand />
        <nav aria-label="Main navigation">
          <a className="nav-how" href="#how-it-works">How it works</a>
          <Link href="/projects">My projects</Link>
        </nav>
      </header>
      <section className="landing-hero landing-width" aria-labelledby="hero-title">
        <div className="landing-intro">
          <h1 id="hero-title">Record <em>together.</em></h1>
          <p>A browser studio for demos, walkthroughs, and videos you make with friends.</p>
          <p className="landing-source">
            <a href="https://github.com/rohanphw/cowork#host-your-own-cowork">Host your own instance</a>
            {", or ask your agent to review the "}
            <a href="https://github.com/rohanphw/cowork">code on GitHub</a> before you record.
          </p>
        </div>
        <div className="hero-actions">
          <Button asChild><Link href="/studio">Start a room <ArrowRight size={18} /></Link></Button>
          <Button asChild variant="outline"><Link href="/studio?mode=solo">Record solo <ArrowRight size={16} /></Link></Button>
          <div className="hero-join">
            <Button asChild variant="outline"><Link href="/studio?mode=join">Join with a code <ArrowRight size={16} /></Link></Button>
          </div>
          <p>Free to use. Your footage stays on your devices.</p>
        </div>
      </section>
      <section className="landing-workflow landing-width" id="how-it-works" aria-labelledby="workflow-title">
        <div className="landing-workflow-intro">
          <h2 id="workflow-title">Separate tracks.<br />One editor.</h2>
          <p>Record on your own or invite up to four friends. Edit your take and export the finished video from your browser.</p>
        </div>
        <ul className="source-list">
          {sources.map(({ id, name, icon: Icon, detail }) => (
            <li key={id} data-source={id}><Icon size={19} strokeWidth={1.6} /><div><h3>{name}</h3><p>{detail}</p></div></li>
          ))}
        </ul>
      </section>
      <footer className="landing-footer landing-width"><Brand /><Link href="/projects">My projects</Link></footer>
    </main>
  );
}
