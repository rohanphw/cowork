# Deploy Cowork

Cowork runs as one Next.js app. For group recording on Vercel, connect an Upstash Redis database and generate an encryption key. The `.vercel.app` production URL includes HTTPS and works for invites. You can add a custom domain later.

## Deploy with Vercel

1. Generate a unique room-store key. Keep the same value across production deployments so active rooms survive a redeploy.

   ```sh
   openssl rand -hex 32
   ```

2. Use **Deploy with Vercel** in the [README](README.md#host-your-own-cowork). Choose your own Vercel workspace and Git account.
3. Select **Free** for Upstash Redis if you want a no-cost database. Pick a database region close to your Vercel functions. Enter the generated key as `COWORK_ROOM_STORE_KEY` and keep the prefilled STUN URL or enter your own.
4. For calls across restricted networks, configure [the TURN relay](#turn-relay) and redeploy.
5. Open the production URL after deployment and follow [Test your deployment](#test-your-deployment).

Vercel Hobby is free for personal, non-commercial use within its limits. Upstash has a separate Free Redis plan. Check both plan selections before deploying. Managed TURN is optional and may have separate charges. [Vercel Hobby](https://vercel.com/docs/plans/hobby) · [Upstash Redis pricing](https://upstash.com/pricing/redis)

## Import a fork manually

1. Fork this repository and [import it into Vercel](https://vercel.com/new). Use the **Next.js** preset, the repository root, and the default build settings. The project pins Node.js **22.x**.
2. In the project’s **Storage** settings, create or connect [Upstash Redis](https://vercel.com/marketplace/upstash) for **Production**. The Marketplace connection provisions the Redis variables. If you manage Redis in your own Upstash account, enter its REST URL and full-access REST token yourself.
3. In **Settings → Environment Variables**, add `COWORK_ROOM_STORE_KEY` and `COWORK_STUN_URLS` for **Production**. Keep automatic system environment variables enabled so Vercel can supply your site’s domain. Redeploy after saving settings.

## Environment variables

| Variable | Value |
| --- | --- |
| `COWORK_ROOM_STORE_KEY` | Required for Vercel rooms. A 64-character hex key generated once per deployment environment with `openssl rand -hex 32`. |
| `KV_REST_API_URL` and `KV_REST_API_TOKEN` | HTTPS REST URL and full-access token supplied by the Vercel integration. You can instead supply `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` together. |
| `COWORK_STUN_URLS` | Recommended for group rooms over the internet. Use a comma-separated list such as `stun:stun.cloudflare.com:3478`. STUN helps browsers discover a direct connection. [Cloudflare STUN](https://developers.cloudflare.com/realtime/turn/faq/) |
| `COWORK_TURN_URLS` and `COWORK_TURN_SECRET` | Required for networks that need a relay. Use a TURN REST shared secret, such as coturn’s. Supply comma-separated `turn:` or `turns:` URLs and the matching shared secret. Cowork issues time-limited credentials to admitted participants. |
| `COWORK_SITE_URL` | Optional absolute site origin, for example `https://record.example.com`. Cowork otherwise uses Vercel’s production domain for the sitemap and social previews. |

Store credentials in Vercel’s environment settings or in a gitignored `.env.local` for local development. Use a separate Redis database or a separate encryption key for preview rooms so they cannot access production rooms. See [.env.example](.env.example) for example values. Rotating the production room key invalidates active invites.

## TURN relay

Cowork connects directly when possible. Networks that block direct WebRTC need a reachable TURN server. Configure the relay separately from Vercel and Upstash. The Deploy button supplies the STUN default.

For an existing coturn server, enable `use-auth-secret`, configure its `realm`, and set `static-auth-secret` to the same high-entropy secret as `COWORK_TURN_SECRET`. Use its public DNS name in `COWORK_TURN_URLS`. Include a UDP endpoint and a TLS-over-TCP endpoint with a trusted certificate. TCP port 443 can help on networks that restrict outbound ports if your relay listens there. Open the configured listener ports and relay UDP port range, and configure the public address mapping if the relay runs behind NAT. See the [coturn configuration reference](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf).

Public room creation lets visitors obtain relay access for their own calls. Each admitted participant receives one relay identity with the room’s original expiry. Closing the room or removing someone prevents further signaling access. Previously issued TURN credentials can still be used until expiry. On the relay, set per-user and total allocation quotas and a bandwidth budget. Restrict relay egress to public peers, including blocking loopback, private, link-local, multicast and infrastructure addresses on both IP families. [coturn configuration reference](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf)

### Room and recording limits

A room supports one host and four approved guests. Up to eight additional requests can wait for approval. Waiting requests expire after ten minutes or five minutes offline.

The host accepts up to 16 GiB and 128 tracks per guest per take, with a combined limit of 32 GiB and 512 guest tracks. A reconnect uses the same budget. The host declines a guest write if it would leave less than 256 MiB of estimated storage available for local capture. If a transfer stops at a limit, the guest can download their originals from **My projects**. Browser quotas and available disk space can change during a recording.

HTML pages use a fresh script nonce on every response. A self-hosted reverse proxy must preserve the Content Security Policy header and honor the HTML response’s cache controls.

### Local call check

With a disposable local app server running, use `npm run check:call` to exercise three-person calls, lost entry responses, interrupted camera media, one-sided ICE recovery, and host refresh during recording controls. Against a local production build, add `-- --production` to check script nonces and document cache headers. The flow also downloads originals and an edited video under the browser policy. Add `-- --full-room` to fill all five seats and verify all twenty directed media paths. The check also exercises screen sharing with audio, compares guest camera and microphone recording hashes on both devices and checks live audio in the editor. Set `COWORK_TEST_ORIGIN` if the local server uses a port other than 3000. Install desktop Chrome or point `CHROME_BIN` at Chromium.

Set the relay variables on that server and run `npm run check:call -- --relay` to force both participants through TURN. The check verifies the selected relay candidates, received audio packets, decoded video frames, and guest recording delivery. Test each advertised transport separately by giving the local server one relay URL at a time. Then verify the deployed call on separate networks.

## Test your deployment

1. Open the production URL in desktop Chrome or Edge. Start a room with the camera or microphone enabled.
2. Open the invite on a second device on a different network, such as a mobile hotspot. Admit the guest and confirm both participants can see and hear each other.
3. Record a short take and stop as the host. Wait for **The host received your tracks** on the guest’s screen, then play the guest’s track in the host’s editor.

If **Start a room** returns a signaling error, verify the Redis URL and full-access token, the room key, and their **Production** scope, then redeploy. If admission succeeds but the participant shows **Call unavailable**, check the relay credentials, advertised address, listener ports, and relay port range. A successful room poll confirms signaling only.

## Hosting and data

- Recordings and edits live in each browser’s IndexedDB. WebRTC carries the call and transfers guest tracks to the host’s browser. TURN, if configured, forwards encrypted media and data in transit.
- Vercel runs the room API. Redis stores encrypted room membership, admission, and signaling for up to four hours. Ending a room clears membership and signaling, with a short-lived closed-room notice for connected guests. An encrypted creation receipt expires at the original room deadline so retrying a lost response cannot create another room.
- For local development or a single long-lived Next.js server, rooms can use process memory with the Redis variables and room key unset. A process restart expires active invites. Use HTTPS for recording across devices. Behind a reverse proxy, set the trusted client address for room-entry throttling.
