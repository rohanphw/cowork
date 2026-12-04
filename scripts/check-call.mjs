// Run against a disposable local Cowork server. Use --relay to require real TURN.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const origin = new URL(process.env.COWORK_TEST_ORIGIN ?? "http://127.0.0.1:3000");
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname), "Use a local test server.");
const mode = process.argv.includes("--relay") ? "relay" : "direct";
const browser = await chromium.launch({
  channel: process.env.CHROME_BIN ? undefined : "chrome",
  executablePath: process.env.CHROME_BIN,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});
const button = (page, name) => page.getByRole("button", { name, exact: true });
const hosts = [];
const policyViolations = [];

async function participant(path, quality = "720p") {
  const page = await browser.newPage({ permissions: ["camera", "microphone"] });
  await page.exposeFunction("reportPolicyViolation", (violation) => policyViolations.push(violation));
  await page.addInitScript(() => document.addEventListener("securitypolicyviolation", (event) => {
    void window.reportPolicyViolation([location.pathname, event.effectiveDirective, event.blockedURI]);
  }));
  page.on("dialog", (dialog) => dialog.accept());
  await page.addInitScript(({ path, quality }) => {
    localStorage.setItem("cowork.capture-quality", quality);
    const acquire = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.testCaptureTracks = [];
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await acquire(constraints);
      window.testCaptureTracks.push(...stream.getTracks());
      return stream;
    };
    const Peer = window.RTCPeerConnection;
    window.testPeers = [];
    window.RTCPeerConnection = class extends Peer {
      constructor(config) {
        super({ ...config, iceServers: path === "relay" ? config.iceServers : [],
          iceTransportPolicy: path === "direct" ? "all" : "relay" });
        window.testPeers.push(this);
      }
    };
  }, { path, quality });
  return page;
}

async function createHost(name) {
  const page = await participant(mode);
  await page.goto(new URL("/studio", origin).href);
  await page.getByLabel("Your name").fill(name);
  let created;
  await page.route("**/api/rooms", async (route) => {
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    created = await response.json();
    await route.abort("failed");
  }, { times: 1 });
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.url() === new URL("/api/rooms", origin).href && res.ok()),
    button(page, "Create private room").click(),
  ]);
  const session = await response.json();
  assert.equal(session.code, created.code);
  assert.equal(session.participantId, created.participantId);
  hosts.push({ page, session });
  const controls = button(page, "Room Controls");
  await controls.waitFor();
  assert.equal(await controls.getAttribute("aria-expanded"), "true");
  const stage = page.locator(".room-stage");
  const openStage = await stage.boundingBox();
  const sidebar = await page.locator("#room-controls").boundingBox();
  assert.ok(Math.abs(sidebar.height - openStage.height) <= 1);
  await button(page, "Close sidebar").click();
  assert.equal(await controls.getAttribute("aria-expanded"), "false");
  await page.locator("#room-controls").waitFor({ state: "hidden" });
  assert.ok((await stage.boundingBox()).width > openStage.width);
  await controls.click();
  const code = await page.locator(".room-code code").innerText();
  return { page, code };
}

async function admit(host, guest, code, name) {
  await guest.goto(new URL(`/studio?mode=join&code=${code}`, origin).href);
  await guest.getByLabel("Your name").fill(name);
  await button(guest, "Request to join").click();
  await button(host, `Approve ${name}`).click();
  await button(guest, "Enable camera").waitFor();
  assert.equal(await button(guest, "Room Controls").getAttribute("aria-expanded"), "true");
}

async function enableDevices(page) {
  await button(page, "Enable camera").click();
  await button(page, "Enable microphone").click();
  await button(page, "Mute microphone").waitFor();
}

async function verifyMedia(page, count = 1) {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const flowing = await page.evaluate(async ({ mode, count }) => {
      const peers = window.testPeers.filter((p) => p.connectionState === "connected");
      if (peers.length !== count) return false;
      const sample = async (peer) => {
        const stats = await peer.getStats();
        const entries = [...stats.values()];
        const transport = entries.find((s) => s.type === "transport" && s.selectedCandidatePairId);
        const pair = stats.get(transport?.selectedCandidatePairId);
        const inbound = entries.filter((s) => s.type === "inbound-rtp");
        return {
          candidate: stats.get(pair?.localCandidateId)?.candidateType,
          audio: inbound.reduce((sum, s) => sum + (s.kind === "audio" ? s.packetsReceived ?? 0 : 0), 0),
          video: inbound.reduce((sum, s) => sum + (s.kind === "video" ? s.framesDecoded ?? 0 : 0), 0),
        };
      };
      const before = await Promise.all(peers.map(sample));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const after = await Promise.all(peers.map(sample));
      if (!after.every((s, i) => s.candidate === (mode === "relay" ? "relay" : "host")
        && s.audio > before[i].audio && s.video > before[i].video)) return false;
      return [...document.querySelectorAll(".participant-tile:not(.participant-self) video")].filter((el) => el.videoWidth > 0).length === count
        && [...document.querySelectorAll("audio")].filter((el) => el.srcObject && !el.paused).length === count;
    }, { mode, count });
    if (flowing) return;
    await delay(250);
  }
  const states = await page.evaluate(() => window.testPeers.map((p) => p.connectionState));
  throw new Error(`Timed out checking ${count} ${mode} media connections. Peer states: ${states.join(", ")}`);
}

async function waitForMicrophone(page, matches, message, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const stats = await page.evaluate(async () => {
      const audio = document.querySelector("audio");
      const pc = window.testPeers.find((p) => p.connectionState === "connected");
      const receiver = pc?.getReceivers().find((r) => r.track === audio?.srcObject?.getAudioTracks()[0]);
      if (!receiver || audio.paused) return null;
      return [...(await receiver.getStats()).values()].find((s) => s.type === "inbound-rtp") ?? null;
    });
    if (stats && matches(stats)) return stats;
    await delay(100);
  }
  throw new Error(message);
}

async function prepareFirstSyllable(host, guest) {
  // Establish that the silent RTP clock is ticking before the first device acquisition.
  let firstPacketCount;
  await waitForMicrophone(host, (stats) => {
    firstPacketCount ??= stats.packetsReceived;
    return stats.packetsReceived > firstPacketCount && stats.totalAudioEnergy / stats.totalSamplesDuration < 1e-7;
  }, "The muted guest must deliver silent microphone packets before unmute.");
  assert.ok(await guest.evaluate(() => window.testCaptureTracks.every((track) => track.kind !== "audio")));
  await host.evaluate(() => {
    const stream = document.querySelector("audio").srcObject;
    const recorder = new MediaRecorder(new MediaStream(stream.getAudioTracks()));
    const parts = [];
    recorder.ondataavailable = ({ data }) => parts.push(data);
    window.syllableBlob = new Promise((resolve) => { recorder.onstop = () => resolve(new Blob(parts)); });
    recorder.start();
    window.syllableRecorder = recorder;
  });
  await guest.evaluate(async () => {
    const ctx = new AudioContext();
    await ctx.resume();
    window.syllableContext = ctx;
    const acquire = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = (constraints) => {
      if (!constraints.audio) return acquire.call(navigator.mediaDevices, constraints);
      navigator.mediaDevices.getUserMedia = acquire;
      const output = ctx.createMediaStreamDestination();
      const tone = ctx.createOscillator();
      tone.connect(output);
      tone.start(ctx.currentTime + .04);
      tone.stop(ctx.currentTime + .24);
      return Promise.resolve(output.stream);
    };
  });
}

async function checkFirstSyllable(host) {
  // The fixture emits exactly one 200 ms tone. A later sound cannot satisfy this check.
  const heardMs = await host.evaluate(async () => {
    window.syllableRecorder.stop();
    const blob = await window.syllableBlob;
    const ctx = new OfflineAudioContext(1, 48_000, 48_000);
    const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
    const samples = audio.getChannelData(0);
    const step = Math.round(audio.sampleRate / 100);
    let heard = 0;
    for (let i = 0; i + step <= samples.length; i += step) {
      let energy = 0;
      for (let j = 0; j < step; j++) energy += samples[i + j] ** 2;
      if (energy / step > .0025) heard += 10;
    }
    return heard;
  });
  assert.ok(heardMs >= 160, `Only ${heardMs} ms of the first 200 ms guest syllable reached the host.`);
}

async function recordingDigests(page) {
  return page.evaluate(async () => {
    const read = (req) => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const db = await read(indexedDB.open("cowork-recordings", 1));
    try {
      const { projectId } = JSON.parse(sessionStorage.getItem("cowork.room"));
      const tracks = await read(db.transaction("tracks").objectStore("tracks").index("projectId").getAll(projectId));
      return Promise.all(tracks.filter((t) => t.chunkCount).map(async (track) => {
        const chunks = await read(db.transaction("chunks").objectStore("chunks").index("trackId").getAll(track.id));
        const blob = new Blob(chunks.sort((a, b) => a.index - b.index).map((c) => c.data));
        const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
        return { id: track.id, kind: track.kind, complete: track.complete, bytes: blob.size,
          digest: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("") };
      }));
    } finally { db.close(); }
  });
}

try {
  if (process.argv.includes("--production")) {
    const nonces = new Set();
    for (const path of ["/", "/studio", "/studio", "/projects", "/projects/test", "/missing-page", "/api/missing/document", "/robots-txt"]) {
      const response = await fetch(new URL(path, origin));
      const policy = response.headers.get("content-security-policy");
      const nonce = policy?.match(/script-src 'nonce-([^']+)' 'strict-dynamic'/)?.[1];
      assert.ok(nonce && !nonces.has(nonce), `Missing or reused script nonce on ${path}`);
      nonces.add(nonce);
      assert.doesNotMatch(policy.split("script-src ")[1].split(";")[0], /unsafe-|https?:/);
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
      const scripts = [...(await response.text()).matchAll(/<script\b[^>]*>/gi)];
      assert.ok(scripts.length && scripts.every(([tag]) => tag.includes(`nonce="${nonce}"`)), path);
    }
  }

  const { page: host, code } = await createHost("Test host");
  const guest = await participant(mode);
  await guest.route("**/api/rooms", async (route) => {
    assert.equal((await route.fetch()).status(), 201);
    await route.abort("failed");
  }, { times: 1 });
  await admit(host, guest, code, "Test guest");
  await Promise.all([enableDevices(host), button(guest, "Enable camera").click()]);
  await host.waitForFunction(() => document.querySelector(".participant-tile:not(.participant-self) video")?.videoWidth > 0);
  await prepareFirstSyllable(host, guest);
  const pollHeld = Promise.withResolvers();
  const releasePoll = Promise.withResolvers();
  const roomPoll = `**/api/rooms/${code}*`;
  await host.route(roomPoll, async (route) => {
    if (route.request().method() === "GET") {
      pollHeld.resolve();
      await releasePoll.promise;
    }
    await route.continue();
  });
  try {
    await Promise.race([pollHeld.promise, delay(10_000).then(() => { throw new Error("Host poll never started"); })]);
    await button(guest, "Enable microphone").click();
    // The old playout path waited for this very poll to announce the new microphone.
    await waitForMicrophone(host, (s) => s.totalAudioEnergy > .002, "No guest audio while the host poll was held.", 5000);
    await delay(400);
    await checkFirstSyllable(host);
  } finally {
    releasePoll.resolve();
    await host.unrouteAll({ behavior: "wait" });
  }
  await button(guest, "Mute microphone").click();
  await guest.evaluate(() => window.syllableContext.close());
  await button(guest, "Enable microphone").click();
  await Promise.all([verifyMedia(host), verifyMedia(guest)]);
  assert.equal(await host.locator(".join-request").count(), 0);

  for (const page of [host, guest]) {
    assert.ok(await page.evaluate(() => {
      const microphone = document.querySelector("audio")?.srcObject;
      const camera = document.querySelector(".participant-tile:not(.participant-self) video")?.srcObject;
      return microphone && camera === microphone && camera.getAudioTracks().length === 1 && camera.getVideoTracks().length === 1;
    }), "Remote camera and microphone must use the same negotiated stream in both directions.");
    await button(page, "Camera framing").click();
    const zoom = page.getByRole("slider", { name: "Camera zoom" });
    await zoom.press("ArrowRight");
    await button(page, "Align bottom left").click();
    assert.equal(await button(page, "Mirror").getAttribute("aria-pressed"), "true");
    await button(page, "Mirror").click();
    assert.equal(await button(page, "Mirror").getAttribute("aria-pressed"), "false");
    await button(page, "Reset camera framing").click();
    assert.equal(await button(page, "Mirror").getAttribute("aria-pressed"), "true");
    await zoom.press("Escape");
  }
  await Promise.all([verifyMedia(host), verifyMedia(guest)]);

  // Supply synthetic display tracks without capturing the test machine's desktop.
  await guest.evaluate(() => {
    navigator.mediaDevices.getDisplayMedia = () => navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  });
  await button(guest, "Share screen").click();
  await host.waitForFunction(() => document.querySelector(".room-shared video")?.videoWidth > 0
    && [...document.querySelectorAll("audio")].filter((el) => el.srcObject && !el.paused).length === 2);
  assert.ok(await button(host, "Share screen").isDisabled());
  await button(guest, "Stop sharing screen").click();
  await host.waitForFunction(() => !document.querySelector(".room-shared video")
    && document.querySelectorAll("audio").length === 1);
  await verifyMedia(host);

  // Stop outbound camera RTP without changing membership, device presence, audio, or ICE.
  await guest.evaluate(async () => {
    const peer = window.testPeers.find((p) => p.connectionState === "connected");
    const sender = peer.getSenders().find((s) => s.track?.kind === "video");
    window.heldCamera = { sender, track: sender.track };
    await sender.replaceTrack(null);
  });
  await host.getByText("Some media hasn’t arrived", { exact: true }).waitFor({ timeout: 35_000 });
  assert.equal(await host.locator(".participant-tile:not(.participant-self) video").count(), 0);
  assert.ok(await host.evaluate(() => !document.querySelector("audio").paused));
  await guest.evaluate(() => window.heldCamera.sender.replaceTrack(window.heldCamera.track));
  await verifyMedia(host);

  let resumeId;
  await guest.route(`**/api/rooms/${code}`, async (route) => {
    if (resumeId || route.request().postDataJSON()?.action !== "resume") return route.continue();
    const result = await route.fetch();
    assert.equal(result.status(), 200);
    resumeId = route.request().postDataJSON().resumeId;
    await route.abort("failed");
  });
  await guest.reload();
  await button(guest, "Turn camera off").waitFor();
  await button(guest, "Mute microphone").waitFor();
  await Promise.all([verifyMedia(host), verifyMedia(guest)]);

  assert.ok(resumeId);
  await guest.unroute(`**/api/rooms/${code}`);
  // Report a disconnected answerer while the offerer still sees a connected transport.
  const previousIce = await host.evaluate(() => window.testPeers.find((p) => p.connectionState === "connected")
    .localDescription.sdp.match(/a=ice-ufrag:([^\r\n]+)/)[1]);
  await guest.evaluate(() => {
    const peer = window.testPeers.find((p) => p.connectionState === "connected");
    Object.defineProperty(peer, "connectionState", { configurable: true, get: () => "disconnected" });
    peer.dispatchEvent(new Event("connectionstatechange"));
  });
  await host.waitForFunction((old) => window.testPeers.some((p) => p.connectionState === "connected"
    && p.localDescription && !p.localDescription.sdp.includes(`a=ice-ufrag:${old}\r\n`)), previousIce, { timeout: 35_000 });
  await guest.evaluate(() => {
    const peer = window.testPeers.find((p) => Object.hasOwn(p, "connectionState"));
    delete peer.connectionState;
    peer.dispatchEvent(new Event("connectionstatechange"));
  });
  await Promise.all([verifyMedia(host), verifyMedia(guest)]);

  const names = process.argv.includes("--full-room") ? ["Second guest", "Third guest", "Fourth guest"] : ["Second guest"];
  const members = [host, guest];
  for (const name of names) {
    const member = await participant(mode);
    await admit(host, member, code, name);
    await enableDevices(member);
    members.push(member);
  }
  await Promise.all(members.map((page) => verifyMedia(page, members.length - 1)));
  console.log(`Verified ${members.length} participants with live audio and video in both directions.`);
  for (const name of names) await button(host, `Remove ${name}`).click();
  await Promise.all([verifyMedia(host), verifyMedia(guest)]);

  const blocked = await participant("blocked");
  await admit(host, blocked, code, "Blocked guest");
  await blocked.getByText(/Call unavailable/).first().waitFor({ timeout: 30_000 });
  assert.equal(await blocked.locator(".participant-tile:not(.participant-self) video, audio").count(), 0);
  await button(host, "Remove Blocked guest").click();
  await host.waitForFunction(() => document.querySelector(".side-count")?.textContent === "2/5");

  const countdown = host.getByRole("combobox", { name: "Recording countdown" });
  assert.match(await countdown.innerText(), /3 seconds/);
  await countdown.click();
  await host.getByRole("option", { name: "5 seconds" }).click();
  const requestedAt = Date.now();
  await button(host, "Record").click();
  assert.equal(await host.locator(".recording-countdown strong").innerText(), "5");
  await Promise.all([host, guest].map(async (page) => {
    await page.locator(".recording-countdown strong", { hasText: "1" }).waitFor();
    assert.equal(await page.locator(".room-clock time").innerText(), "00:00:00");
    await page.locator(".clock-recording").waitFor();
    assert.ok(Date.now() - requestedAt >= 4_900, "Capture began before the five-second countdown finished.");
    assert.equal(await page.locator(".recording-countdown").count(), 0);
  }));
  await button(host, "Stop recording").waitFor();
  await guest.waitForFunction(() => {
    const clock = document.querySelector(".clock-recording time")?.textContent;
    return clock && clock !== "00:00:00";
  });
  await button(host, "Pause").click();
  await host.reload();
  await button(host, "Resume").waitFor();
  await guest.locator(".clock-paused").waitFor();
  await button(host, "Resume").click();
  await guest.locator(".clock-recording").waitFor();
  await Promise.all([verifyMedia(host), verifyMedia(guest)]);
  await host.evaluate(() => {
    window.roomAudio = document.querySelector("audio");
    navigator.mediaDevices.getDisplayMedia = async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      window.testScreenTracks = stream.getTracks();
      return stream;
    };
  });
  await button(host, "Share screen").click();
  await guest.waitForFunction(() => document.querySelector(".room-shared video")?.videoWidth > 0);
  // Fail the first project-close write after media has already been sealed.
  await host.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    window.closeAttempts = [];
    IDBObjectStore.prototype.put = function (row, ...rest) {
      if (this.name === "projects" && row.closed) {
        window.closeAttempts.push(row.durationMs);
        if (window.closeAttempts.length === 1) throw new DOMException("Final save interrupted", "QuotaExceededError");
      }
      return put.call(this, row, ...rest);
    };
  });
  await button(host, "Stop recording").click();
  await button(host, "Retry save").waitFor();
  const cutoff = await host.locator(".clock-save-error time").innerText();
  const captureCount = await host.evaluate(() => window.testCaptureTracks.length);
  await delay(1200);
  assert.equal(await host.locator(".clock-save-error time").innerText(), cutoff);
  assert.ok(await host.evaluate(() => window.testScreenTracks.length === 2 && window.testScreenTracks.every((t) => t.readyState === "ended")));
  await button(host, "Retry save").click();
  await host.evaluate(() => {
    window.observedProgress = [];
    const stack = document.querySelector("#operation-progress");
    new MutationObserver(() => {
      for (const bar of stack.querySelectorAll('[role="progressbar"]')) {
        const name = bar.getAttribute("aria-label");
        if (window.observedProgress.includes(name)) continue;
        const bounds = stack.getBoundingClientRect();
        if (getComputedStyle(stack).position === "fixed" && Math.abs(innerWidth - bounds.right) <= 24
          && Math.abs(innerHeight - bounds.bottom) <= 24 && !stack.querySelector('[aria-label*="Dismiss"]')) {
          window.observedProgress.push(name);
        }
      }
    }).observe(stack, { childList: true, subtree: true });
  });
  await host.getByRole("alertdialog").getByRole("button", { name: "Open editor" }).click();
  await button(host, "Back to room").waitFor();
  const attempts = await host.evaluate(() => window.closeAttempts);
  assert.ok(attempts.length >= 2 && attempts.every((duration) => duration === attempts[0]));
  assert.equal(await host.evaluate(() => window.testCaptureTracks.length), captureCount);
  assert.ok(await host.evaluate(() => ["audio", "video"].every((kind) =>
    window.testCaptureTracks.some((t) => !window.testScreenTracks.includes(t) && t.kind === kind && t.readyState === "live"))));
  await guest.getByText(/The host received your tracks/).waitFor();
  const [originals, received] = await Promise.all([recordingDigests(guest), recordingDigests(host)]);
  assert.deepEqual(new Set(originals.map((t) => t.kind)), new Set(["camera", "microphone"]));
  for (const track of originals) {
    assert.ok(track.complete && track.bytes > 0);
    assert.deepEqual(received.find((t) => t.id === track.id), track);
  }
  const guestTrackIds = new Set(originals.map((track) => track.id));
  const hostTracks = received.filter((track) => !guestTrackIds.has(track.id));
  assert.deepEqual(new Set(hostTracks.map((track) => track.kind)), new Set(["camera", "microphone", "screen", "screen-audio"]));
  assert.ok(hostTracks.every((track) => track.bytes > 0 && track.complete));
  assert.ok(await host.evaluate(() => window.roomAudio?.srcObject && !window.roomAudio.paused
    && window.roomAudio === document.querySelector("audio")));
  await button(host, "Mute call microphone").waitFor();
  await guest.waitForFunction(() => !document.querySelector(".room-shared video"));
  await Promise.all([verifyMedia(host), verifyMedia(guest)]);
  const panel = host.getByRole("complementary", { name: "Live call" });
  const grip = host.getByRole("button", { name: /^Move call panel/ });
  const handle = await grip.boundingBox();
  const initial = await panel.boundingBox();
  await host.mouse.move(handle.x + 10, handle.y + 10);
  await host.mouse.down();
  await host.mouse.move(handle.x + 190, handle.y + 90, { steps: 6 });
  await host.mouse.up();
  const moved = await panel.boundingBox();
  assert.ok(moved.x - initial.x > 170 && moved.y - initial.y > 70);
  await button(host, "Hide call panel").click();
  const tab = host.getByRole("button", { name: /^Show call panel/ });
  assert.equal((await tab.boundingBox()).x, 0);
  assert.ok(await tab.evaluate((el) => el === document.activeElement));
  await host.locator("#editor-call-panel").waitFor({ state: "hidden" });
  assert.ok(await host.evaluate(() => window.roomAudio === document.querySelector("audio") && !window.roomAudio.paused));
  const edge = await tab.boundingBox();
  await host.mouse.move(edge.x + 12, edge.y + 12);
  await host.mouse.down();
  await host.mouse.move(edge.x + 72, edge.y + 62, { steps: 6 });
  await host.mouse.up();
  assert.equal((await tab.boundingBox()).x, 0);
  assert.ok(Math.abs((await tab.boundingBox()).y - edge.y - 50) < 1);
  await tab.click();
  await host.waitForFunction(({ x, y }) => {
    const rect = document.querySelector("#editor-call-panel").getBoundingClientRect();
    return Math.abs(rect.x - x) < 1 && Math.abs(rect.y - y) < 1;
  }, { x: moved.x, y: moved.y + 50 });
  assert.equal(await host.locator("#editor-cameras video").count(), 2);
  await button(host, "Turn call camera off").click();
  await guest.waitForFunction(() => !document.querySelector(".participant-tile:not(.participant-self) video"));
  await button(host, "Enable call camera").click();
  await Promise.all([verifyMedia(host), verifyMedia(guest)]);
  await button(host, "Mute call microphone").click();
  await button(host, "Enable call microphone").waitFor();
  // A temporary sender failure must recover without another device toggle.
  await host.evaluate(() => {
    const peer = window.testPeers.find((p) => p.connectionState === "connected");
    const { sender } = peer.getTransceivers().find((t) => t.receiver.track.kind === "audio");
    const replaceTrack = sender.replaceTrack.bind(sender);
    let attempts = 0;
    sender.replaceTrack = (track) => {
      if (track && ++attempts <= 2) return Promise.reject(new DOMException("Device is switching", "InvalidStateError"));
      return replaceTrack(track);
    };
  });
  const muted = await waitForMicrophone(guest, () => true, "Missing host microphone receiver.");
  await button(host, "Enable call microphone").click();
  await waitForMicrophone(guest, (s) => s.totalAudioEnergy - muted.totalAudioEnergy >= .002,
    "The re-enabled editor microphone must deliver fresh audio.", 15_000);
  await Promise.all([verifyMedia(host), verifyMedia(guest)]);
  assert.deepEqual(await recordingDigests(host), received);

  await button(host, "Export").click();
  await host.getByRole("button", { name: /^Download (MP4|WebM)$/i }).click();
  const exporting = host.getByRole("progressbar", { name: "Exporting video" });
  await exporting.waitFor();
  await host.keyboard.press("Escape");
  await host.getByLabel("Project title").click();
  assert.ok(await exporting.isVisible(), "Export progress must stay visible after Escape and outside clicks.");
  await button(host, "Cancel export").click();
  await exporting.waitFor({ state: "detached" });

  for (const kind of ["originals", "video"]) {
    if (kind === "video") await button(host, "Export").click();
    const [download] = await Promise.all([
      host.waitForEvent("download", { timeout: 90_000 }),
      (kind === "originals" ? button(host, "Download raw files") : host.getByRole("button", { name: /^Download (MP4|WebM)$/i })).click(),
    ]);
    assert.equal(await download.failure(), null);
    assert.match(download.suggestedFilename(), kind === "originals" ? /\.zip$/i : /\.(mp4|webm)$/i);
    const stream = await download.createReadStream();
    let size = 0;
    for await (const bytes of stream) size += bytes.length;
    assert.ok(size > 0);
  }
  for (const task of ["Preparing local tracks", "Packaging raw files", "Exporting video"]) {
    assert.ok(await host.evaluate((name) => window.observedProgress.includes(name), task), `Missing progress toast: ${task}`);
  }
  await host.locator('#operation-progress [role="progressbar"]').waitFor({ state: "detached" });
  await button(host, "Back to room").click();
  await button(host, "Turn camera off").click();
  await button(host, "Record").click();
  await guest.locator(".clock-recording").waitFor();
  await button(host, "Stop recording").click();
  await host.reload();
  await host.getByRole("alertdialog").getByRole("button", { name: "Record again" }).click();
  await button(host, "Enable camera").waitFor();
  await button(host, "Mute microphone").waitFor();
  await button(host, "Share screen").waitFor();
  await guest.getByText(/The host received your tracks/).waitFor();

  await button(guest, "Leave room").click();
  await host.waitForFunction(() => document.querySelector(".side-count")?.textContent === "1/5");
  await button(host, "Mute microphone").waitFor();
  assert.ok(await button(host, "Record").isEnabled(), "A completed guest leaving must release the host for the next take.");
  await host.reload();
  await button(host, "Mute microphone").waitFor();
  assert.ok(await button(host, "Record").isEnabled(), "The guest receipt must survive a host refresh.");
  await button(host, "Record").click();
  await host.locator(".clock-recording").waitFor();
  await button(host, "Stop recording").click();
  await button(host, "Record again").click();

  console.log("Verified stop, save retry, matching guest files, guest departure, and a new take after host refresh.");
  const other = await createHost("Other host");
  await guest.goto(new URL(`/studio?mode=join&code=${other.code}`, origin).href);
  assert.equal(await guest.getByLabel("Room code").inputValue(), other.code);
  await admit(other.page, guest, other.code, "Guest with storage failure");
  await Promise.all([button(other.page, "Enable microphone").click(), button(guest, "Enable microphone").click()]);
  async function rejectChunks(page) {
    await page.evaluate(() => {
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        if (this.name === "chunks") throw new DOMException("Chunk storage full", "QuotaExceededError");
        return add.apply(this, args);
      };
    });
  }
  await rejectChunks(guest);
  await button(other.page, "Record").click();
  await guest.getByRole("alert").filter({ hasText: "Chunk storage full" }).waitFor();
  await button(other.page, "Stop recording").click();
  await button(other.page, "Record again").click();
  await guest.getByText(/Recording transfer incomplete/).waitFor();
  assert.equal(await guest.getByText(/The host received your tracks/).count(), 0);
  await other.page.getByText("Incomplete transfer", { exact: true }).waitFor();

  const solo = await participant(mode, "2160p");
  await solo.addInitScript(() => localStorage.setItem("cowork.camera-framing", JSON.stringify({ zoom: 1, x: 0, y: 0, mirror: false })));
  await solo.goto(new URL("/studio?mode=solo", origin).href);
  await solo.evaluate(() => {
    const acquire = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints) => {
      if (constraints.video) window.initialCameraConstraints = constraints.video;
      return acquire(constraints);
    };
    const Recorder = window.MediaRecorder;
    window.cameraRates = [];
    window.cameraChunks = [];
    window.MediaRecorder = class extends Recorder {
      constructor(stream, options) {
        super(stream, options);
        if (stream.getVideoTracks().length) {
          const index = window.cameraRates.length;
          window.cameraRates.push(options.videoBitsPerSecond);
          this.addEventListener("dataavailable", ({ data }) => {
            if (data.size) window.cameraChunks[index] = true;
          });
        }
      }
    };
  });
  await button(solo, "Enable camera").click();
  await button(solo, "Turn camera off").waitFor();
  const cameraMode = () => solo.evaluate(() => {
    const track = document.querySelector(".solo-stage video").srcObject.getVideoTracks()[0];
    const { width, height } = track.getSettings();
    return { id: track.id, width, height, target: track.getConstraints().width?.ideal };
  });
  const coldMode = await cameraMode();
  assert.equal(await solo.evaluate(() => window.initialCameraConstraints.width), undefined,
    "Open the native camera before negotiating 4K.");
  assert.equal(coldMode.target, 3840);
  const quality = solo.getByRole("combobox", { name: "Capture quality" });
  for (const label of ["1080p", "4K (2160p)"]) {
    await quality.click();
    await solo.getByRole("option", { name: label, exact: true }).click();
    await solo.waitForFunction(() => !document.querySelector('[aria-label="Capture quality"]').disabled);
  }
  assert.deepEqual(await cameraMode(), coldMode, "Cold-start 4K must match switching back to 4K on the same camera.");
  await button(solo, "Record").click();
  await solo.waitForFunction(() => document.querySelector(".clock-recording time")?.textContent === "00:00:01");
  await button(solo, "Camera framing").click();
  await button(solo, "Mirror").click();
  await solo.getByRole("slider", { name: "Camera zoom" }).press("Escape");
  const rates = await solo.evaluate(() => {
    const { width, height, frameRate } = window.testCaptureTracks.find((t) => t.kind === "video").getSettings();
    return { width, height, frameRate, used: window.cameraRates };
  });
  const target = Math.round(5_500_000 * rates.width * rates.height / (1920 * 1080) * rates.frameRate / 30);
  assert.ok(target > 5_500_000, "The test camera must exceed the default encoding rate.");
  assert.deepEqual(rates.used, [target, target]);
  await solo.waitForFunction(() => window.cameraChunks[0] && window.cameraChunks[1]);
  await button(solo, "Stop recording").click();
  await solo.getByRole("heading", { name: "Recording saved" }).waitFor();
  await button(solo, "Record again").click();

  await button(solo, "Enable microphone").click();
  await rejectChunks(solo);
  await button(solo, "Record").click();
  await solo.getByRole("alert").filter({ hasText: "Chunk storage full" }).waitFor();
  await button(solo, "Stop recording").click();
  await solo.getByRole("heading", { name: "Recording incomplete" }).waitFor();
  assert.equal(await solo.getByRole("heading", { name: "Recording saved" }).count(), 0);
  assert.deepEqual(policyViolations, []);
  console.log(`Passed ${mode} mesh calls, entry retries, stalled media, one-sided ICE restart, pause/stop across host refresh, guest delivery and departure, capture failures, final-save retry, 4K framing bitrate, editor call continuity, camera and microphone toggles, and invite checks.`);
} finally {
  try {
    for (const { page, session } of hosts) {
      const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem("cowork.room") ?? "null")?.credentials);
      await page.request.post(new URL(`/api/rooms/${session.code}`, origin).href, {
        headers: { Authorization: `Bearer ${session.token}`, "X-Cowork-Connection": String(saved?.connectionVersion ?? session.connectionVersion) },
        data: { action: "end" }, failOnStatusCode: true,
      });
    }
  } finally {
    await browser.close();
  }
}
