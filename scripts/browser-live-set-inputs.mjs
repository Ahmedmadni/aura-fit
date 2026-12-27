import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DevTools } from "./android-devtools.mjs";

// Isolated local-only Chromium regression: actual timer, UI events, local history.
const base = process.env.AURA_BASE_URL ?? "http://127.0.0.1:4173";
const port = Number(process.env.AURA_LIVE_INPUT_CDP_PORT ?? 9224);
const chromePath = process.env.CHROME_PATH || process.env.CHROME_BIN ||
  ["google-chrome", "chromium", "chromium-browser"].map(name => spawnSync("which", [name], { encoding: "utf8" })).find(r => r.status === 0)?.stdout.trim();
assert.ok(chromePath, "Chromium not found");
const temp = await mkdtemp(path.join(os.tmpdir(), "aura-live-set-inputs-"));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const chrome = spawn(chromePath, [
  "--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
  "--disable-background-networking", "--disable-extensions", "--no-first-run",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
  "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=" + port,
  "--user-data-dir=" + temp, "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let stderr = "";
chrome.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-3000); });
let dev;
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    if (chrome.exitCode !== null) throw Error("Chromium exited: " + stderr);
    await sleep(100);
  }
  throw Error("Timed out: " + label);
}
try {
  const page = await until(async () => {
    try { return (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json()).find(p => p.type === "page"); }
    catch { return false; }
  }, "CDP endpoint", 45000);
  dev = new DevTools(page.webSocketDebuggerUrl);
  await dev.open();
  await dev.call("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await dev.call("Page.navigate", { url: base + "/" });
  await until(() => dev.js("location.origin === " + JSON.stringify(new URL(base).origin) + " && document.readyState === 'complete'"), "local home");
  const now = new Date().toISOString();
  const plan = { id: "plan-ci-live-set", title: "Synthetic timer test", createdAt: now, updatedAt: now,
    slots: [{ id: "dumbbell-bench-press", sets: 1, reps: "8", rest: 0 }] };
  const profile = { name: "Synthetic", level: "intermediate", goals: ["general-fitness"], equipment: ["none", "mat", "dumbbells", "bench"],
    injuries: [], daysPerWeek: 3, sessionMinutes: 30, sleepQuality: 4, fatigue: 2 };
  await dev.js(`localStorage.clear(); localStorage.setItem("kp.profile", ${JSON.stringify(JSON.stringify(profile))});
    localStorage.setItem("kp.customPlans", ${JSON.stringify(JSON.stringify([plan]))}); true`);
  await dev.call("Page.navigate", { url: base + "/workout?custom=" + plan.id });
  await until(() => dev.js(`Boolean(document.querySelector('[aria-label="زيادة الحمل"]')) &&
    Boolean(document.querySelector('[aria-label="زيادة RIR"]')) &&
    Boolean(JSON.parse(localStorage.getItem("aura.workout-session.v1") || "null")?.workoutId?.includes("plan-ci-live-set"))`), "running synthetic workout", 30000);
  async function click(label) {
    const point = await dev.js(`(() => { const button = document.querySelector('[aria-label="' + ${JSON.stringify(label)} + '"]');
      if (!button) return null; button.scrollIntoView({block:"center",behavior:"instant"});
      const r=button.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
    assert.ok(point, "Control missing: " + label);
    await dev.call("Input.dispatchMouseEvent", { type:"mousePressed", button:"left", clickCount:1, ...point });
    await dev.call("Input.dispatchMouseEvent", { type:"mouseReleased", button:"left", clickCount:1, ...point });
    await sleep(150);
  }
  const values = () => dev.js(`(() => {
    const read = label => Number(document.querySelector('[aria-label="' + label + '"]').parentElement.querySelector("output").textContent);
    return { load:read("زيادة الحمل"), rir:read("زيادة RIR"), reps:read("إضافة تكرار") };
  })()`);
  // Wait for an actual ticking timer, then change load and RIR only.
  await sleep(1200);
  await click("زيادة الحمل");
  await click("زيادة الحمل");
  await click("زيادة RIR");
  await click("زيادة RIR");
  const latest = await values();
  assert.ok(latest.load > 0 && latest.rir > 0 && latest.reps === 8, JSON.stringify(latest));
  await until(() => dev.js("document.body.innerText.includes('أحسنت') && JSON.parse(localStorage.getItem('kp.history') || '[]').length === 1"), "real timer completion", 90000);
  const history = await dev.js("JSON.parse(localStorage.getItem('kp.history'))");
  const exercise = history[0].exercises[0];
  const actual = { load: exercise.setLoadsKg?.[0], rir: exercise.setRir?.[0], reps: exercise.setReps?.[0] };
  console.log("Live set input evidence", JSON.stringify({ latest, actual, historyCount:history.length }));
  assert.deepEqual(actual, latest, "Automatic completion must record the latest committed set inputs");
  assert.equal(exercise.setRpe?.[0], 10 - latest.rir);
  assert.equal(exercise.completed, true);
  console.log("Live set inputs browser PASS");
} finally {
  dev?.close();
  chrome.kill("SIGTERM");
  await sleep(250);
  await rm(temp, {recursive:true,force:true});
}
