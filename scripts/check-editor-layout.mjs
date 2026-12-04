// Exercise the editor using two distinguishable recordings in a fresh browser profile.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const origin = new URL(process.env.COWORK_TEST_ORIGIN ?? "http://localhost:3000");
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname));
const browser = await chromium.launch({
  channel: process.env.CHROME_BIN ? undefined : "chrome",
  executablePath: process.env.CHROME_BIN,
});
try {
  const page = await browser.newPage();
  await page.goto(new URL("/projects", origin).href);
  const id = await page.evaluate(async () => {
    async function record(color) {
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext("2d");
      const draw = () => {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = "white";
        ctx.fillRect(32, 0, 32, 180);
      };
      draw();
      const stream = canvas.captureStream(20);
      const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
      const chunks = [];
      recorder.ondataavailable = ({ data }) => chunks.push(data);
      const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
      recorder.start();
      const interval = setInterval(draw, 50);
      await new Promise((resolve) => setTimeout(resolve, 2350));
      clearInterval(interval);
      recorder.stop();
      await stopped;
      stream.getTracks().forEach((track) => track.stop());
      return new Blob(chunks, { type: recorder.mimeType });
    }
    const blobs = await Promise.all(["red", "blue"].map(record));
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("cowork-recordings", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const id = crypto.randomUUID();
    const tx = db.transaction(["projects", "tracks", "chunks"], "readwrite");
    tx.objectStore("projects").put({ id, title: "Layout check", createdAt: Date.now(), startedAt: Date.now(), durationMs: 2200, closed: true });
    blobs.forEach((data, index) => {
      const label = index ? "Blue" : "Red";
      const offsetMs = index ? 85 : 3;
      const track = { id: label, peerId: label, label, kind: "camera", projectId: id, offsetMs, durationMs: 2200 - offsetMs, complete: true, chunkCount: 1, byteLength: data.size, mimeType: data.type };
      tx.objectStore("tracks").put(track);
      tx.objectStore("chunks").put({ trackId: track.id, index: 0, data });
    });
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    db.close();
    return id;
  });
  await page.goto(new URL(`/projects/${id}`, origin).href);
  await page.getByText("2 local sources", { exact: true }).waitFor();
  const button = (name) => page.getByRole("button", { name, exact: true });
  const pixel = (x, y) => page.locator("canvas").evaluate((canvas, [x, y]) => {
    const [r, g, b] = canvas.getContext("2d").getImageData(canvas.width * x, canvas.height * y, 1, 1).data;
    return r > b + 80 ? "red" : b > r + 80 ? "blue" : g > 180 ? "white" : "background";
  }, [x, y]);
  const saved = () => page.evaluate((id) => JSON.parse(localStorage.getItem("cowork-edit:" + id)), id);
  await page.waitForFunction(() => {
    const canvas = document.querySelector("canvas");
    const [r, , b] = canvas.getContext("2d").getImageData(canvas.width * .75, canvas.height * .5, 1, 1).data;
    return b > r + 80;
  }, undefined, { timeout: 5000 });
  await button("Focus").click();
  assert.equal(await pixel(.75, .5), "red");
  await button("Grid").click();
  await page.getByRole("combobox", { name: "Focus source" }).click();
  await page.getByRole("option", { name: /Blue/ }).click();
  assert.equal(await button("Focus").getAttribute("aria-pressed"), "true");
  assert.equal(await pixel(.5, .5), "blue");
  assert.equal(await pixel(.16, .5), "white");
  const zoom = page.getByRole("slider", { name: "Composition zoom" });
  await zoom.press("End");
  assert.equal(await pixel(.16, .5), "blue", "Zoom should crop out the white stripe");
  await zoom.press("Home");
  await button("Grid").click();
  assert.equal(await pixel(.25, .5), "red");
  assert.equal(await pixel(.75, .5), "blue");
  await button("top-left").click();
  assert.equal(await button("Picture-in-picture").getAttribute("aria-pressed"), "true");
  assert.equal(await pixel(.12, .13), "red");
  await button("top-right").click();
  assert.equal(await pixel(.87, .13), "red");
  await button("bottom-left").click();
  assert.equal(await pixel(.12, .86), "red");
  await button("bottom-right").click();
  assert.equal(await pixel(.12, .13), "blue");
  assert.equal(await pixel(.87, .86), "red");
  assert.deepEqual((await saved()).cuts.map(cut => cut.timeMs), [0]);
  const playhead = page.getByRole("slider", { name: "Timeline playhead" });
  await playhead.focus();
  await playhead.click({ position: { x: Math.floor((await playhead.boundingBox()).width / 2), y: 3 } });
  await button("Add layout cut").click();
  assert.equal((await saved()).cuts.length, 2);
  await button("Auto").click();
  await page.reload();
  await page.getByText("2 local sources", { exact: true }).waitFor();
  assert.equal(await button("Picture-in-picture").getAttribute("aria-pressed"), "true");
  await playhead.focus();
  await playhead.press("End");
  assert.equal(await button("Auto").getAttribute("aria-pressed"), "true");
  await button("Export").click();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: /^Download (MP4|WebM)$/ }).click(),
  ]);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const exported = await page.evaluate(async (encoded) => {
    const blob = new Blob([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))]);
    const url = URL.createObjectURL(blob);
    const video = document.createElement("video");
    try {
      const loaded = new Promise((resolve, reject) => { video.onloadeddata = resolve; video.onerror = reject; });
      video.src = url;
      await loaded;
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 90;
      const ctx = canvas.getContext("2d");
      const colors = [];
      for (const seconds of [.5, 1.8]) {
        const seeked = new Promise((resolve) => { video.onseeked = resolve; });
        video.currentTime = seconds;
        await seeked;
        ctx.drawImage(video, 0, 0, 160, 90);
        const [r, , b] = ctx.getImageData(40, 45, 1, 1).data;
        colors.push(r > b + 80 ? "red" : b > r + 80 ? "blue" : "other");
      }
      return colors;
    } finally { URL.revokeObjectURL(url); }
  }, Buffer.concat(chunks).toString("base64"));
  assert.deepEqual(exported, ["blue", "red"], "Export should switch from blue-primary PiP to a two-camera grid at the saved cut");
  // An edit one millisecond before the next cut still belongs to the earlier cut.
  await page.getByRole("button", { name: /^Go to layout cut/ }).click();
  await playhead.focus();
  await playhead.press("ArrowLeft");
  await button("Focus").click();
  assert.deepEqual((await saved()).cuts.map(cut => cut.layout), ["focus", "auto"]);
  await playhead.focus();
  await playhead.press("End");
  await button("Remove current layout cut").click();
  assert.equal((await saved()).cuts.length, 1);
  console.log("Verified multi-camera layout, focus, zoom, PiP corners, cut boundaries, saved edits and decoded export frames.");
} finally {
  await browser.close();
}
