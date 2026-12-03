# Cowork

Cowork is a private browser recording studio for product demos, walkthroughs, and introductions. A host can admit up to four guests, share a screen, and record into a local multitrack editor.

## Run locally

Use Node.js 22 LTS, at least 22.13, and desktop Chrome or Edge.

```sh
npm ci
npm run dev
```

Open [localhost:3000](http://localhost:3000). To try a room on one computer, use separate browser profiles for the host and guest. A single browser profile shares its local projects across tabs. Other devices need an HTTPS origin for camera, mic, and screen permissions.

```sh
npm run lint
npm run typecheck
npm run build
npm start
```

## Record and edit

Choose **Record solo** to capture your own camera, microphone, or screen without a room. Stop opens the take in the same local editor.

Create a room, share its invite code, and approve guests. Each participant turns on the sources they want to record. A room supports one screen share at a time. The host can change the live layout while recording, and those switches become editable cuts.

Each participant can choose **Capture quality** before recording. The default requests the best supported capture, with manual choices from 720p to 4K. The studio displays the resolution the browser grants for each active video source.

Stop opens the host’s editor while any remaining tracks arrive. Guests can close the room once they see **Safe to close**. If they disconnect while sending, reopening the invite in the same browser can resume transfer while room credentials are still valid.

The editor supports timeline seeking, in and out trims, layout cuts, focus and picture-in-picture controls, zoom, and a per-track audio mix. Set a solid, gradient, or local image background and adjust padding, corner radius, shadow, and image blur. Each video source has independent mirror, vertical flip, rotation, fit, zoom, and pan controls. Edits and background images stay in the browser.

Use **Edit placement** to move and resize a camera or screen on the preview. Placement is saved for the current layout cut.

Export at 720p, 1080p, 1440p, or 4K in landscape, portrait, or square. Available formats depend on browser encoding support. Keep the export tab visible until it finishes.

Choose **Download originals** to save a local ZIP with named source recordings, a `filemap.md` with timing and transfer status, and an `AGENTS.md` that describes the files.

Projects reopen from **My projects** on the same browser profile. Cowork requests persistent storage where the browser supports it. Clearing the site’s data removes originals and local edits. Finished videos can be downloaded.

## Hosting and data

Run one long-lived Next.js Node instance behind HTTPS. Route Handlers keep room membership, admission, and signaling in process memory. Rooms expire after four hours and active invites expire when the process restarts. Function instances with separate memory require a different room-state design.

WebRTC carries the live call and sends recorded chunks to the host. Each browser saves source chunks locally in IndexedDB. A guest receives delivery confirmation after the host commits every chunk. The Next.js server handles room messages only. Hosting and relay logs should be configured for no user-data retention, and the reverse proxy should set a trusted client address for join throttling.

For internet rooms, configure a STUN server for discovery and provision a TURN relay for networks that block direct connections. The default configuration uses local ICE candidates. Configure `COWORK_STUN_URLS`, `COWORK_TURN_URLS`, and `COWORK_TURN_SECRET` as shown in [.env.example](.env.example). Cowork generates time-limited TURN credentials for admitted participants. The relay forwards encrypted traffic in transit.

The homepage uses Server Components and locally bundled typography. The studio is a client-only entry point and loads the editor dynamically. The editor loads encoding code on demand. [Server and Client Components](https://nextjs.org/docs/app/getting-started/server-and-client-components) · [Lazy loading](https://nextjs.org/docs/app/guides/lazy-loading) · [Self-hosting Next.js](https://nextjs.org/docs/app/guides/self-hosting)
