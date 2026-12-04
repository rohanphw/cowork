# Cowork

Cowork is a private browser recording studio for product demos, walkthroughs, and introductions. A host can admit up to four guests, share a screen, and record into a local multitrack editor.

## Host your own Cowork

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Frohanphw%2Fcowork&project-name=cowork&repository-name=cowork&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22upstash%22%2C%22productSlug%22%3A%22upstash-kv%22%2C%22protocol%22%3A%22storage%22%7D%5D&env=COWORK_ROOM_STORE_KEY%2CCOWORK_STUN_URLS&envDefaults=%7B%22COWORK_STUN_URLS%22%3A%22stun%3Astun.cloudflare.com%3A3478%22%7D&envLink=https%3A%2F%2Fgithub.com%2Frohanphw%2Fcowork%2Fblob%2Fmaster%2FDEPLOYMENT.md%23environment-variables)

Generate your own room key before deploying. Choose the Upstash **Free** plan if you want a no-cost database. Vercel Hobby is for personal, non-commercial use. See the [deployment guide](DEPLOYMENT.md) for the key command, manual setup, and a room test.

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

Choose **Record solo** to capture your own camera, microphone, or screen without a room. After stopping, choose **Open editor** to edit the saved take or **Record again** to set up another.

Create a room, share its invite code, and approve guests. Each participant turns on the sources they want to record. A room supports one screen share at a time. The host can change the live layout while recording, and those switches become editable cuts.

The sliders button beside **Camera** opens your framing controls. Cameras start mirrored. Zoom in, choose an alignment, or switch mirroring off. Other participants and your saved camera track see the same framing.

Each participant can choose a capture resolution from the toolbar’s camera-icon dropdown before recording. The default requests the best supported capture, with manual choices from 720p to 4K. The dropdown shows the resolution the browser grants for each active video source.

Stopping a room recording ends the host’s screen share. Enabled cameras and microphones stay live for the call. The editor’s live call strip shows participants and lets the host toggle their camera and microphone. The host can open the editor while guest tracks arrive or choose **Record again** to return to setup. Guests can stay on the call or leave once they see **The host received your tracks**. If they disconnect while sending, reopening the invite in the same browser can resume transfer while room credentials are still valid. Guests can download their originals after the take or reopen their local copy from **My projects** in the same browser.

The editor supports timeline seeking, in and out trims, layout cuts, focus and picture-in-picture controls, zoom, and a per-track audio mix. Set a solid, gradient, or local image background and adjust padding, corner radius, shadow, and image blur. Each video source has independent mirror, vertical flip, rotation, fit, zoom, and pan controls. Edits and background images stay in the browser.

Layout changes apply to the current cut. Use **Add layout cut** at the playhead to start a new composition, or **Edit placement** to move and resize a source within the current cut.

Export at 720p, 1080p, 1440p, or 4K in landscape, portrait, or square. Available formats depend on browser encoding support. Keep the export tab visible until it finishes.

Choose **Download raw files** to save a local ZIP with named source recordings, a `filemap.md` with timing and transfer status, and an `AGENTS.md` that describes the files.

Projects reopen from **My projects** at `/projects` on the same browser profile. Cowork requests persistent storage where the browser supports it. Clearing the site’s data removes originals and local edits. Finished videos can be downloaded.

## Hosting and data

Browsers store source recordings and edits in IndexedDB. WebRTC carries the call and transfers guest footage to the host. The Next.js server handles room messages. On Vercel, Upstash holds temporary, encrypted room membership and signaling so multiple server instances can serve the same room. See [hosting and data in the deployment guide](DEPLOYMENT.md#hosting-and-data).

The homepage uses Server Components and locally bundled typography. The studio is a client-only entry point and loads the editor dynamically. The editor loads encoding code on demand. [Server and Client Components](https://nextjs.org/docs/app/getting-started/server-and-client-components) · [Lazy loading](https://nextjs.org/docs/app/guides/lazy-loading) · [Self-hosting Next.js](https://nextjs.org/docs/app/guides/self-hosting)
