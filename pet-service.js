// Host side of the border-collie pet: a function-plugin (plain `apply(ctx)`), same shape as the
// prompt-polish plugin. NO bare imports of @deepseek-ai/* packages — a linked plugin's real file
// location (D:\obj\dsh-pet) has no node_modules carrying host internals, so those imports fail at
// activation (ERR_MODULE_NOT_FOUND). Instead we register ONE webServer route
// `/border-collie-pet/rpc` and dispatch actions ourselves; the client module calls it with
// fetch() through the DSH origin (cookie-authenticated via the connection trust fence).
// Task signals: ctx.on("agent/status"|"agent/error"|"session/event") — cordis function plugins
// receive the raw ctx, so these subscriptions need no imports either.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as petBridge from "./pet-bridge.js";

const packageDir = dirname(fileURLToPath(import.meta.url));

// Plugin version, read once from package.json and surfaced through the status RPC so the
// settings page can display it without duplicating the number in two places.
let PLUGIN_VERSION = "0.0.0";
try {
  PLUGIN_VERSION = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version || PLUGIN_VERSION;
} catch { /* keep fallback */ }

export const name = "border-collie-pet-host";
/** Service fields: webServer for the RPC route on both DSH lines. connection is needed only
 *  on 0.2.x (its requestRejection is the cookie fence); 0.3.0 removed it in favour of route
 *  auth, so declare it anyway — injecting a service that exists on both lines is harmless. */
export const inject = ["webServer"]; // NOT "connection": on 0.3.0 that service no longer exists, and a declared-but-missing service keeps the whole plugin INACTIVE (cordis _checkImpl). 0.2's requestRejection is reached via ctx at runtime, feature-detected.
export const BUILD = "v4-dshpet-rebrand";

const stateDir = join(packageDir, ".companion");
const stateFile = join(stateDir, "state.json");
const cmdFile = join(stateDir, "cmd.json");
const PIN_FILE = join(stateDir, "pinned.json");
const SETTINGS_FILE = join(stateDir, "settings.json");
// User-selected pet artwork (written via the set-image RPC). When present it replaces the
// bundled border-collie art in BOTH the in-page pet and the desktop companion window.
const CUSTOM_PET_FILE = join(stateDir, "pet-custom.png");
// 上传上限：base64 数据 URL 解码后 8 MiB——足够任何合理图片，同时防止恶意超包。
const CUSTOM_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

const DEFAULT_SETTINGS = {
  size: "large", sound: true, image: "default",
  // Pet mode: "collie" = built-in border collie (in-page + tkinter desktop window);
  // "kurocat" = delegate the pet role to a locally running KuroCat (bridge forwards events).
  petMode: "collie",
  // KuroCat bridge: on by default (zero cost when KuroCat is not running), port 27420.
  petBridge: true, petPort: 27420, petAutostart: false,
  // Per-event bubble behaviour: seconds on screen (0 = until dismissed) + pull DSH forward.
  // thinkingStart (dsh-pet v2.2): the model-generation phase before the first tool call,
  // rendered by the pet's native "thinking" status (chin-rest animation). Persistent like
  // runningStart: it stays until upgraded to working or cleared by an end event.
  notice: {
    thinkingStart: { ttlMs: 0, foreground: false },
    runningStart: { ttlMs: 0, foreground: false },
    runningEnd: { ttlMs: 180_000, foreground: false },
    fail: { ttlMs: 180_000, foreground: false },
    ask: { ttlMs: 180_000, foreground: true },
  },
};
const VALID_SIZES = ["large", "medium", "small"];
const VALID_PET_MODES = ["collie", "kurocat"];
// The four notice kinds the settings page can customize.
// v2.2: thinkingStart joins the set (model-generation phase before the first tool call).
const VALID_NOTICE_KINDS = ["thinkingStart", "runningStart", "runningEnd", "fail", "ask"];
const DEFAULT_NOTICE = {
  thinkingStart: { ttlMs: 0, foreground: false },
  runningStart: { ttlMs: 0, foreground: false },
  runningEnd: { ttlMs: 180_000, foreground: false },
  fail: { ttlMs: 180_000, foreground: false },
  ask: { ttlMs: 180_000, foreground: true },
};

// Python discovery, in priority order. pythonw.exe first (no console flash), then python.exe.
// Candidates cover: DSH's own bundled runtime (our primary case), PATH lookups, and the common
// per-user / system-wide CPython install locations so a fresh machine can still run the window.
const USERPROFILE = process.env.USERPROFILE ?? "";
const PYTHON_CANDIDATES = [
  join(USERPROFILE, ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies", "python", "pythonw.exe"),
  join(USERPROFILE, ".dsh", "dsh-runtimes", "dsh-primary-runtime", "dependencies", "python", "python.exe"),
  join(USERPROFILE, "AppData", "Local", "Programs", "Python", "Python313", "pythonw.exe"),
  join(USERPROFILE, "AppData", "Local", "Programs", "Python", "Python312", "pythonw.exe"),
  join(USERPROFILE, "AppData", "Local", "Programs", "Python", "Python311", "pythonw.exe"),
  join(USERPROFILE, "AppData", "Local", "Programs", "Python", "Python310", "pythonw.exe"),
  "C:\\Python313\\pythonw.exe",
  "C:\\Python312\\pythonw.exe",
  "C:\\Python311\\pythonw.exe",
  "pythonw.exe",
  "python.exe",
];

const COMPANION = join(packageDir, "companion.py");
// Pre-flattened against the #FF00FF key color (Pillow alpha_composite at build time): avoids the
// purple fringe that tkinter's -transparentcolor live blending produces on semi-transparent edges.
const PET_PNG = join(packageDir, "pet-flat.png");
// Vendored pet exe resolution order (RELEASE only — a debug build loads its frontend from
// the devUrl (http://localhost:1420) and shows a WebView "cannot access page" without a
// dev server; release builds embed frontendDist):
// 1. packaged copy shipped with the plugin (pet-exe/DshPet.exe) — present in installs from
//    the plugin market, no Rust toolchain needed;
// 2. local cargo output (pet/src-tauri/target/release/DshPet.exe) — for source checkouts;
// 3. local cargo debug output — development only;
// 4. legacy KuroCat.exe names (pre-rebrand packaged copies and the official build).
const PACKAGED_PET_EXE = join(packageDir, "pet-exe", "DshPet.exe");
const PACKAGED_PET_EXE_LEGACY = join(packageDir, "pet-exe", "KuroCat.exe");
const EMBEDDED_PET_RELEASE_EXE = join(packageDir, "pet", "src-tauri", "target", "release", "DshPet.exe");
const EMBEDDED_PET_RELEASE_EXE_LEGACY = join(packageDir, "pet", "src-tauri", "target", "release", "KuroCat.exe");
const EMBEDDED_PET_DEBUG_EXE = join(packageDir, "pet", "src-tauri", "target", "debug", "DshPet.exe");
const EMBEDDED_PET_DEBUG_EXE_LEGACY = join(packageDir, "pet", "src-tauri", "target", "debug", "KuroCat.exe");
const EMBEDDED_PET_EXE = [
  PACKAGED_PET_EXE,
  EMBEDDED_PET_RELEASE_EXE,
  PACKAGED_PET_EXE_LEGACY,
  EMBEDDED_PET_RELEASE_EXE_LEGACY,
  EMBEDDED_PET_DEBUG_EXE,
  EMBEDDED_PET_DEBUG_EXE_LEGACY,
].find((p) => existsSync(p)) ?? null;
// Vendored engine version for the settings page label (A4): read from the Tauri config of
// the vendored engine once at module load. "5.1.3" — NOT source/pet/package.json, whose
// version tracks the vite frontend app, not the pet engine.
let ENGINE_VERSION = "";
try {
  ENGINE_VERSION = JSON.parse(
    readFileSync(join(packageDir, "pet", "src-tauri", "tauri.conf.json"), "utf8"),
  ).version || "";
} catch { /* stays empty; settings page hides the label */ }
// Win32 helper that brings the DSH main window to the foreground (same enumeration logic
// as companion.py). Fired when a "waiting" event flows to the KuroCat pet, so the user is
// pulled back to the conversation that needs them.
const ACTIVATE_DSH_PS1 = join(packageDir, "activate-dsh.ps1");

let lastActivateAt = 0;
/** Bring DSH to the foreground (throttled to one call per 5s, fire-and-forget). */
function activateDshWindow() {
  const now = Date.now();
  if (now - lastActivateAt < 5000) return;
  lastActivateAt = now;
  try {
    const powershell = PYTHON_CANDIDATES.length >= 0 && (process.env.SystemRoot || "C:\\Windows");
    void powershell;
    spawn("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", ACTIVATE_DSH_PS1,
    ], { detached: true, windowsHide: true, stdio: "ignore" }).unref();
  } catch { /* best effort */ }
}

/** The artwork file to show RIGHT NOW: the user's custom image when settings say so and the
 * file exists, otherwise the bundled (key-color-flattened) border collie. Re-evaluated on every
 * companion launch, so a settings change + re-pin picks up the new art automatically. */
function petArtFile() {
  try {
    if (readSettings().image === "custom" && existsSync(CUSTOM_PET_FILE)) return CUSTOM_PET_FILE;
  } catch { /* ignore */ }
  return PET_PNG;
}

/** Absolute first-hit, then bare names handed to the OS/PATH. Returns null when none exist. */
function resolvePython() {
  for (const p of PYTHON_CANDIDATES) {
    try { if (p && existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

let companion = null;
let pinned = false;
let stateSeq = 0;

let ownerPid = null;

// Session ids currently in the "running" state. The status light is on iff this set is non-empty:
// one agent ending must not turn the light off while other agents are still working.
const runningSet = new Set();
// Safety net: an id that stays "running" far longer than any real task, with no activity,
// is treated as stale and dropped. Protects against a missed agent/disposed event leaving
// the pet permanently stuck on 任务执行中.
const runningSince = new Map();
const STALE_RUNNING_MS = 45 * 60 * 1000;
// Most recent "navigate to this session" request, handed from the desktop window (via cmd.json)
// to the web client (via the take-navigation RPC). Overwrite semantics are fine: latest wins.
let pendingNavigation = null;
// Guard so the pet's /dsh/pending-nav poll never stacks requests.
let navPollInFlight = false;
// Seen session/event types (diagnostics for the "ask never fired" mystery).
const diagTypes = new Map();
// Per-session phase (v2.2 A1): "thinking" between step/start and the first tool/call of the
// step, "working" once tools run. The bridge bubble shows thinking while ANY session is in
// the thinking phase and none is working — the same split upstream KuroCat v5.2.2 (#250)
// introduced, but driven by DSH's own event stream (no hook protocol change needed).
const sessionPhase = new Map(); // id → "thinking" | "working"
// Per-session usage totals (v2.2 A2), accumulated from assistant/message data.usage
// (TokenUsage: input/output/cacheRead/cacheWrite/reasoning). v2.2.1: the completion bubble
// no longer renders them (single-line pill overflow), but accumulation stays — the numbers
// are cheap and may feed the status RPC / state.json consumers later.
const usageBySession = new Map(); // id → {inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens}
function addUsage(id, usage) {
  if (!id || !usage || typeof usage !== "object") return;
  const cur = usageBySession.get(id) || {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
  };
  for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]) {
    const v = usage[k];
    if (Number.isFinite(v) && v > 0) cur[k] += v;
  }
  usageBySession.set(id, cur);
}
function fmtK(n) {
  return n >= 1000 ? (Math.round(n / 100) / 10).toFixed(1) + "k" : String(Math.round(n));
}
/** The phase to show RIGHT NOW across all running sessions: working wins over thinking. */
function currentPhase() {
  let thinking = false;
  for (const phase of sessionPhase.values()) {
    if (phase === "working") return "working";
    if (phase === "thinking") thinking = true;
  }
  return thinking ? "thinking" : null;
}
// Last phase the bridge was told about ("thinking" | "working" | null). Reset on every end
// path so a NEW task always re-sends its initial phase instead of being deduped away.
let lastPhaseSent = null;
// Suppression window: agent/error is followed by agent/status=idle within ~1-2s. The
// idle writes a runningEnd (执行完成) that would overwrite the fail record in state.json —
// the collie window then shows 执行成功 for a FAILED task. Same guard the bridge has.
let lastFailAt = 0;
const FAIL_SUPPRESS_MS = 10_000;

function writeState(patch) {
  try {
    mkdirSync(stateDir, { recursive: true });
    stateSeq += 1;
    // writeState replaces the whole file, so always include the fields the companion needs to
    // persist across unrelated events: owner (orphan guard) and active (status light). Without
    // this, a fail/ask event would silently drop the current light state.
    writeFileSync(stateFile, JSON.stringify({
      active: runningSet.size > 0,
      ...patch,
      ...(ownerPid ? { owner: ownerPid } : {}),
      t: stateSeq,
    }));
    logLine("state", { patch: Object.keys(patch).join(","), t: stateSeq });
  } catch { /* ignore */ }
}

function writeCmd(cmd) {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(cmdFile, JSON.stringify({ ...cmd, t: Date.now() }));
  } catch { /* ignore */ }
}

function writePinnedFile(v) {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(PIN_FILE, JSON.stringify({ pinned: v, t: Date.now() }));
  } catch { /* ignore */ }
}

function readPinnedFile() {
  try {
    return JSON.parse(readFileSync(PIN_FILE, "utf8")).pinned === true;
  } catch { return false; }
}

/** Validate a user-supplied notice map: only known kinds, integer ms 0..300000
 *  (0 = stay until dismissed) and boolean foreground survive. */
function sanitizeNotice(rawNotice, fallback) {
  const out = {};
  for (const kind of VALID_NOTICE_KINDS) {
    const n = rawNotice[kind];
    if (n && typeof n === "object") {
      const entry = {};
      if (Number.isInteger(n.ttlMs) && n.ttlMs >= 0 && n.ttlMs <= 300_000) entry.ttlMs = n.ttlMs;
      if (typeof n.foreground === "boolean") entry.foreground = n.foreground;
      if (Object.keys(entry).length) out[kind] = entry;
    } else if (fallback && fallback[kind]) {
      out[kind] = fallback[kind];
    }
  }
  return out;
}

/** Read persisted pet settings; fall back to defaults on any corruption. */
function readSettings() {
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
    const size = VALID_SIZES.includes(raw && raw.size) ? raw.size : DEFAULT_SETTINGS.size;
    const sound = typeof (raw && raw.sound) === "boolean" ? raw.sound : DEFAULT_SETTINGS.sound;
    // image: "default" (bundled border collie) or "custom" (user-uploaded pet-custom.png).
    // If "custom" is set but the file is gone, fall back to "default" so nothing breaks.
    let image = raw && raw.image === "custom" ? "custom" : "default";
    if (image === "custom" && !existsSync(CUSTOM_PET_FILE)) image = "default";
    // Legacy-key migration: settings written before the rebrand used kurocat*/kurocat:,
    // and petMode "kurocat"/"kurocat-external". Accept both so upgrades keep user choices.
    const rawBridge = raw && (typeof raw.petBridge === "boolean" ? raw.petBridge
      : (typeof raw.kurocat === "boolean" ? raw.kurocat : undefined));
    const rawPort = raw && (Number.isInteger(raw.petPort) ? raw.petPort : raw.kurocatPort);
    const rawAutostart = raw && (typeof raw.petAutostart === "boolean" ? raw.petAutostart : raw.kurocatAutostart);
    const rawMode = raw && (raw.petMode === "kurocat" || raw.petMode === "kurocat-external" ? "kurocat" : raw.petMode);
    const petMode = rawMode === "kurocat" || rawMode === "cat"
      ? "kurocat" // "cat" is the post-rebrand alias for the embedded pet
      : (VALID_PET_MODES.includes(rawMode) ? rawMode : DEFAULT_SETTINGS.petMode);
    const petBridge = typeof rawBridge === "boolean" ? rawBridge : DEFAULT_SETTINGS.petBridge;
    const petPort = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536
      ? rawPort : DEFAULT_SETTINGS.petPort;
    const petAutostart = typeof rawAutostart === "boolean" ? rawAutostart : DEFAULT_SETTINGS.petAutostart;
    // Per-kind notice behaviour from the settings page: { kind: { ttlMs, foreground } }.
    // Sanitized shallowly: only known kinds, integer ms (0 allowed = stay until dismissed).
    let notice = { ...DEFAULT_SETTINGS.notice };
    if (raw && raw.notice && typeof raw.notice === "object") {
      for (const kind of VALID_NOTICE_KINDS) {
        const n = raw.notice[kind];
        if (!n || typeof n !== "object") continue;
        const entry = {};
        if (Number.isInteger(n.ttlMs) && n.ttlMs >= 0 && n.ttlMs <= 300_000) entry.ttlMs = n.ttlMs;
        if (typeof n.foreground === "boolean") entry.foreground = n.foreground;
        if (Object.keys(entry).length) notice[kind] = entry;
      }
    }
    return { size, sound, image, petMode, petBridge, petPort, petAutostart, notice };
  } catch { return { ...DEFAULT_SETTINGS }; }
}

/** Merge a partial patch, validate values, persist, and log. Returns the effective settings. */
function writeSettings(patch) {
  const current = readSettings();
  const next = {
    size: patch && VALID_SIZES.includes(patch.size) ? patch.size : current.size,
    sound: patch && typeof patch.sound === "boolean" ? patch.sound : current.sound,
    image: patch && (patch.image === "custom" || patch.image === "default")
      ? (patch.image === "custom" && !existsSync(CUSTOM_PET_FILE) ? "default" : patch.image)
      : current.image,
    petMode: patch && VALID_PET_MODES.includes(patch.petMode) ? patch.petMode : current.petMode,
    petBridge: patch && typeof patch.petBridge === "boolean" ? patch.petBridge : current.petBridge,
    petPort: patch && Number.isInteger(patch.petPort) && patch.petPort > 0 && patch.petPort < 65536
      ? patch.petPort : current.petPort,
    petAutostart: patch && typeof patch.petAutostart === "boolean"
      ? patch.petAutostart : current.petAutostart,
    notice: patch && patch.notice && typeof patch.notice === "object"
      ? sanitizeNotice(patch.notice, current.notice) : current.notice,
  };
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(SETTINGS_FILE, JSON.stringify(next));
    logLine("settings", { size: next.size, sound: next.sound, image: next.image, petMode: next.petMode, petBridge: next.petBridge, petPort: next.petPort, notice: JSON.stringify(next.notice) });
  } catch { /* ignore */ }
  // Keep the bridge in sync with persisted settings (enabled flag, port, autostart).
  petBridge.configure({
    petBridge: next.petBridge,
    petPort: next.petPort,
    petAutostart: next.petAutostart,
    notice: next.notice,
    dataDir: stateDir,
    onLog: logLine,
    embeddedExe: existsSync(EMBEDDED_PET_EXE) ? EMBEDDED_PET_EXE : null,
  });
  // Pet-mode switch: kurocat starts/attaches the pet; collie only stops a pet WE
  // spawned (an adopted/standalone instance is left running — the user owns it).
  if (patch && patch.petMode === "kurocat") {
    if (pinned) setPinned(false);
    petBridge.startSidecar().then((r) => logLine("pet-sidecar", { ok: r.ok, adopted: !!r.adopted, reason: r.reason || "" })).catch(() => {});
  } else if (patch && patch.petMode === "collie") {
    petBridge.stopSidecar();
  }
  // Legacy port migration: settings written by 0.6.x carry 27420 (official range); the
  // embedded build lives on 27430+. Rewrite once so the bridge knocks on the right door.
  if (next.petMode === "kurocat" && next.petPort === 27420 && existsSync(EMBEDDED_PET_EXE)) {
    return writeSettings({ petPort: 27430 });
  }
  return next;
}

// ---- custom pet image ------------------------------------------------------

/** Persist a user-selected image as the pet artwork. Accepts a data URL
 * (data:image/png;base64,... style, as produced by the settings page's FileReader) or a bare
 * base64 string. The bytes are COPIED into .companion/pet-custom.png inside the plugin
 * directory — the original file the user picked is never referenced afterwards, so deleting
 * or moving it can never break the pet. Both surfaces (in-page <img> and the tkinter desktop
 * window) read this copied file. Non-PNG input is rejected with an explicit error instead of
 * silently breaking the pinned window. */
function setCustomImage(dataUrl) {
  const text = String(dataUrl || "");
  const match = /^data:image\/([a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(text.trim());
  let mime;
  let base64;
  if (match) {
    mime = match[1].toLowerCase();
    base64 = match[2];
  } else if (/^[A-Za-z0-9+/=\s]+$/.test(text.trim()) && text.trim().length > 0) {
    mime = "png";
    base64 = text.trim();
  } else {
    return { ok: false, error: "image must be a base64 data URL" };
  }
  // The desktop companion window (tkinter.PhotoImage) can only decode PNG (and GIF), so the
  // settings page converts whatever the user picked to PNG before uploading; reject anything
  // else here so a JPEG can never leave the pinned window silently broken.
  if (!["png", "x-png", "apng"].includes(mime)) {
    return { ok: false, error: "only PNG images are supported (the page converts before upload)" };
  }
  let buffer;
  try { buffer = Buffer.from(base64.replace(/\s+/g, ""), "base64"); } catch {
    return { ok: false, error: "invalid base64 image data" };
  }
  if (buffer.length === 0) return { ok: false, error: "image data is empty" };
  if (buffer.length > CUSTOM_IMAGE_MAX_BYTES) {
    return { ok: false, error: "image too large (max 8 MiB)" };
  }
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(CUSTOM_PET_FILE, buffer);
    const settings = writeSettings({ image: "custom" });
    logLine("set-image", { bytes: buffer.length });
    return { ok: true, image: settings.image };
  } catch (e) {
    return { ok: false, error: "failed to save image" };
  }
}

/** Remove the custom artwork and fall back to the bundled border collie. */
function resetCustomImage() {
  try {
    if (existsSync(CUSTOM_PET_FILE)) unlinkSync(CUSTOM_PET_FILE);
  } catch { /* ignore */ }
  const settings = writeSettings({ image: "default" });
  logLine("reset-image", {});
  return { ok: true, image: settings.image };
}

function startCompanion() {
  if (companion && companion.exitCode === null && !companion.killed) return true;
  const python = resolvePython();
  if (!python) return false;
  try {
    mkdirSync(stateDir, { recursive: true });
    stateSeq = 0;
    // owner pid is passed to the companion as a launch argument: the companion remembers the
    // pid of the host that spawned IT, so it can tell whether its own host died. The owner
    // field written to state.json is overwritten by any newer host, so it cannot be trusted
    // for the orphan check (a stale window would read the new host's live pid and stay alive).
    ownerPid = process.pid;
    writeFileSync(stateFile, JSON.stringify({ t: 0, owner: ownerPid }));
    // Clear any stale command (e.g. a leftover quit from a previous run) BEFORE spawning:
    // the companion reads cmd.json on its first poll and would exit immediately otherwise.
    try { writeFileSync(cmdFile, ""); } catch { /* ignore */ }
    companion = spawn(python, [COMPANION, stateFile, cmdFile, petArtFile(), String(ownerPid)], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    companion.unref();
    return true;
  } catch {
    companion = null;
    return false;
  }
}

function stopCompanion() {
  writeCmd({ kind: "quit" });
  companion = null;
}

function setPinned(v) {
  pinned = v;
  writePinnedFile(v);
  if (v) {
    const python = resolvePython();
    if (!python) {
      pinned = false;
      writePinnedFile(false);
      logLine("pin-failed", { reason: "no-python" });
      return {
        ok: false,
        error: "desktop window needs Python 3 (tkinter). Install Python, or keep using the in-page pet.",
      };
    }
    const ok = startCompanion();
    if (!ok) {
      pinned = false;
      writePinnedFile(false);
      logLine("pin-failed", { reason: "spawn-failed" });
      return { ok: false, error: "companion launch failed" };
    }
    writeState({ t: 0 });
  } else {
    stopCompanion();
  }
  return { ok: true, pinned };
}

// ---- webServer route -------------------------------------------------------

const RPC_PATH = "/border-collie-pet/rpc";

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function readBoundedBody(req, max = 12 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) { failed = true; req.destroy(); resolve(null); return; }
      chunks.push(c);
    });
    req.on("end", () => { if (!failed) resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", () => resolve(null));
  });
}

/** Function-plugin entry: register the RPC route + task-signal listeners. */
export function apply(ctx) {
  logLine("apply-ran", { build: BUILD });

  // Sync the KuroCat bridge with persisted settings on every activation (port, enabled,
  // autostart). Pet lifecycle per the v2.0 requirements:
  // - The pet may run STANDALONE: if an instance already answers on our port, we adopt it
  //   and start tracking DSH state into it (no second process is ever spawned).
  // - If not running and petMode=petBridge: autostart setting decides whether we launch it.
  // - On DSH exit we do NOT kill it: the web client asks the user (kurocat-exit-choice).
  let kuroMode = false;
  {
    const s = readSettings();
    kuroMode = s.petMode === "kurocat";
    petBridge.configure({
      petBridge: s.petBridge,
      petPort: s.petPort,
      petAutostart: s.petAutostart,
    notice: s.notice,
      dataDir: stateDir,
      onLog: logLine,
      // Vendored exe preferred; bridge falls back to the official install when absent.
      embeddedExe: existsSync(EMBEDDED_PET_EXE) ? EMBEDDED_PET_EXE : null,
    });
    // Attach to a running instance OR auto-start per settings; either way tracking begins.
    if (kuroMode) {
      petBridge.startSidecar().then((r) => logLine("pet-sidecar", { ok: r.ok, adopted: !!r.adopted, reason: r.reason || "" }))
        .catch(() => {});
    }
  }

  // Restore pin state from the previous run: if the user had pinned the pet, relaunch the
  // companion window when DSH starts (and again after every DSH restart). Skipped in kurocat
  // mode — the collie desktop window must stay closed there. Also writes pinned.json=false so
  // the flag cannot silently resurrect the window on the NEXT restart either.
  if (kuroMode) {
    if (readPinnedFile()) {
      setPinned(false);
      logLine("auto-pin-suppressed-kurocat", {});
    }
  } else if (readPinnedFile()) {
    const result = setPinned(true);
    if (result.ok) logLine("auto-pin-restored", {});
  }

  // Task signals → companion window (only meaningful while pinned) + KuroCat bridge (when
  // enabled and running). Track running sessions per-agent so the status light stays on while
  // ANY agent is working, and emit a completion bubble on EVERY agent end (even while others
  // keep running). writeState replaces the whole file each call, so `active` and `runningEnd`
  // must be written in the SAME call — two calls would overwrite each other.
  // Bridge gate is read once per activation: KuroCat forwarding follows its own setting and
  // is deliberately decoupled from `pinned` — when the user delegates the pet role to
  // KuroCat, events must flow without pinning the tkinter collie window.
  const bridgeOn = readSettings().petBridge === true;

  // Task signals → companion window (only meaningful while pinned) + KuroCat bridge (when
  // enabled and running). Track running sessions per-agent so the status light stays on while
  // ANY agent is working, and emit a completion bubble on EVERY agent end (even while others
  // keep running). writeState replaces the whole file each call, so `active` and `runningEnd`
  // must be written in the SAME call — two calls would overwrite each other.
  // IMPORTANT: agent/session events are dispatched through a scope carrier, and cordis
  // filters listeners by scope:
  //   hook.global || !filter || filter.call(thisArg, hook.ctx)
  // Our plugin is mounted at the host root, outside any agent's scope, so EVERY agent- and
  // session-scoped subscription MUST pass { global: true } or it silently never fires.
  // (That omission is why the pet never saw agent/status and the heartbeat never ran.)
  ctx.on("agent/status", ({ agent, status }) => {
    const id = agent && agent.id;
    if (status === "running") {
      // v2.2 A1: the FIRST session of a burst starts in the thinking phase (the model is
      // generating before its first tool call); a session joining an already-working burst
      // goes straight to working so the bubble never downgrades.
      const first = runningSet.size === 0;
      if (id) {
        runningSet.add(id); runningSince.set(id, Date.now());
        sessionPhase.set(id, first ? "thinking" : "working");
      }
      if (bridgeOn) {
        const phase = currentPhase();
        if (phase && phase !== lastPhaseSent) {
          lastPhaseSent = phase;
          petBridge.bridgeEvent(phase === "thinking" ? "thinkingStart" : "runningStart", { sessionId: id });
        }
      }
      if (!pinned) return;
      writeState({ active: true });
    } else {
      if (id) { runningSet.delete(id); runningSince.delete(id); sessionPhase.delete(id); }
      const suppress = lastFailAt && Date.now() - lastFailAt < FAIL_SUPPRESS_MS;
      // v2.2.1: the completion bubble is a plain fixed label again, so nothing renders the
      // totals — just drop this session's bookkeeping (the map must not leak across tasks).
      if (id) usageBySession.delete(id);
      if (bridgeOn && runningSet.size === 0) {
        lastPhaseSent = null;
        // v2.2.1: plain "执行完成" again — the usage suffix ("入 X · 出 Y · 缓存 Z tok")
        // overflowed the pet's single-line pill and was clipped mid-suffix. The totals
        // still live in state.json / the status RPC for anyone who wants them.
        if (!suppress) petBridge.bridgeEvent("runningEnd", { sessionId: id, text: "执行完成" });
      } else if (bridgeOn && runningSet.size > 0) {
        // Other sessions still run: re-assert their phase if the ended one was the only
        // worker (e.g. a thinking-only session remains → bubble flips back to 思考中).
        const phase = currentPhase();
        if (phase && phase !== lastPhaseSent) {
          lastPhaseSent = phase;
          petBridge.bridgeEvent(phase === "thinking" ? "thinkingStart" : "runningStart", { sessionId: id });
        }
      }
      if (!pinned) return;
      if (!suppress) writeState({ active: runningSet.size > 0, runningEnd: { id } });
    }
  }, { global: true });
  // An agent can finish WITHOUT ever emitting agent/status=idle (disposal path). Without
  // this, its id stays in runningSet forever: the heartbeat keeps re-sending "working" and
  // the pet is stuck showing 任务执行中 even though every DSH task has finished.
  ctx.on("agent/disposed", ({ agent }) => {
    const id = agent && agent.id;
    if (!id || !runningSet.has(id)) return;
    runningSet.delete(id);
    runningSince.delete(id);
    sessionPhase.delete(id);
    usageBySession.delete(id);
    if (runningSet.size === 0) lastPhaseSent = null;
    if (bridgeOn && runningSet.size === 0) petBridge.bridgeEvent("runningEnd", { sessionId: id });
    if (pinned) writeState({ active: runningSet.size > 0, runningEnd: { id } });
  }, { global: true });
  // Sessions also end independently of agents; clear anything still attributed to one so a
  // disposed-session edge case cannot leave the pet stuck either.
  ctx.on("session/disposed", (session) => {
    const id = session && session.id;
    if (!id || !runningSet.has(id)) return;
    runningSet.delete(id);
    runningSince.delete(id);
    sessionPhase.delete(id);
    usageBySession.delete(id);
    if (runningSet.size === 0) lastPhaseSent = null;
    if (bridgeOn && runningSet.size === 0) petBridge.bridgeEvent("runningEnd", { sessionId: id });
  }, { global: true });
  ctx.on("agent/error", ({ agent, error }) => {
    lastFailAt = Date.now();
    const message = String((error && error.message) || "执行出错").slice(0, 60);
    if (bridgeOn) petBridge.bridgeEvent("fail", { message, sessionId: agent && agent.id });
    if (!pinned) return;
    writeState({ fail: { id: agent && agent.id, message } });
  }, { global: true });
  ctx.on("session/event", (session, event) => {
    // Diagnostic: record every event type once per kind so "ask never fired" can be
    // distinguished from "ask fired but with a different type name". Ring-buffered.
    diagTypes.set(String(event.type), (diagTypes.get(String(event.type)) ?? 0) + 1);
    if (diagTypes.size <= 24) {
      logLine("session-event", { type: String(event.type), total: diagTypes.size });
    }
    // v2.2 A2: accumulate provider usage per session (TokenUsage on assistant/message).
    if (event.type === "assistant/message") {
      addUsage(session && session.id, event.data && event.data.usage);
    }
    // v2.2 A1: step/start = the model is generating (no tools yet) → thinking phase.
    if (event.type === "step/start" && runningSet.has(session && session.id)) {
      sessionPhase.set(session.id, "thinking");
      if (bridgeOn && lastPhaseSent !== "thinking" && currentPhase() === "thinking") {
        lastPhaseSent = "thinking";
        petBridge.bridgeEvent("thinkingStart", { sessionId: session.id });
      }
    }
    // Any tool call means real work → working phase (overrides thinking). Fires for every
    // tool, not just ask_user_question; the bridge dedupes via lastPhaseSent.
    if (event.type === "tool/call" && runningSet.has(session && session.id)) {
      sessionPhase.set(session.id, "working");
      if (bridgeOn && lastPhaseSent !== "working") {
        lastPhaseSent = "working";
        petBridge.bridgeEvent("runningStart", { sessionId: session.id });
      }
    }
    const isAsk = (event.type === "tool/call" && event.data && event.data.name === "ask_user_question")
      || event.type === "approval/asked";
    if (bridgeOn && isAsk) {
      petBridge.bridgeEvent("ask", { sessionId: session && session.id });
      // Pull the user back: DSH main window to the front + queue navigation to the exact
      // conversation (the client's take-navigation poll delivers it to openSession).
      activateDshWindow();
      if (session && session.id) {
        pendingNavigation = { sessionId: String(session.id), t: Date.now() };
      }
    }
    if (!pinned) return;
    if (event.type === "tool/call" && event.data && event.data.name === "ask_user_question") {
      writeState({ ask: { id: session.id } });
    } else if (event.type === "approval/asked") {
      writeState({ ask: { id: session.id, tool: String((event.data && event.data.toolName) || "") } });
    } else if (event.type === "approval/decided") {
      writeState({ askDone: { id: session.id } });
    }
  }, { global: true });

  // Pick up "navigate to session" commands written by the desktop window into cmd.json.
  // (The companion writes quit there too; we only react to kind === "navigate" and leave other
  // commands alone.) Take-and-clear so a command is delivered exactly once.
  const cmdTimer = setInterval(() => {
    try {
      if (!existsSync(cmdFile)) return;
      const cmd = JSON.parse(readFileSync(cmdFile, "utf8") || "{}");
      if (cmd && cmd.kind === "navigate" && cmd.sessionId) {
        pendingNavigation = { sessionId: String(cmd.sessionId), t: cmd.t || Date.now() };
        writeFileSync(cmdFile, "", "utf8");
        logLine("nav-queued", { sessionId: pendingNavigation.sessionId });
      }
    } catch { /* ignore transient read/write races */ }
  }, 800);
  ctx.effect(() => () => clearInterval(cmdTimer));

  // Bubble clicks inside the pet: the pet records the session id on its own loopback server
  // (it cannot call our RPC route — that sits behind DSH's cookie fence). Poll it and feed
  // the existing pendingNavigation slot, which the web client already drains every second
  // via take-navigation → openSession.
  const navPollTimer = setInterval(() => {
    if (!navPollInFlight) {
      navPollInFlight = true;
      petBridge.takePendingNavigation()
        .then((sessionId) => {
          if (!sessionId) return;
          pendingNavigation = { sessionId, t: Date.now() };
          // NOTE: the pet already brought DSH to the foreground itself, in-process, at the
          // moment of the click (see activate_dsh_window in the Rust side). We deliberately
          // do NOT try to do it from here: Windows' foreground lock refuses a hand-off from a
          // process that does not currently own the foreground, so an external helper is
          // silently ignored.
          logLine("nav-from-pet", { sessionId });
        })
        .catch(() => { /* transient */ })
        .finally(() => { navPollInFlight = false; });
    }
  }, 1000);
  ctx.effect(() => () => clearInterval(navPollTimer));

  // Persistent "working" bubble heartbeat. While at least one DSH agent is running, re-send
  // the working status to the pet every 3s. Rationale: the pet keeps the working bubble on
  // screen permanently, but when a NEWER notice (done/error/waiting) replaces it and the user
  // dismisses that notice, the pet must restore "任务执行中" if — and only if — DSH still has
  // a running task. The pet cannot know that on its own (the done event cleared its local
  // flag), so this heartbeat is the authority: it fires only while runningSet is non-empty.
  // Cheap: one loopback POST every 3s, only while a task runs.
  const workingHeartbeat = setInterval(() => {
    // Safety net: drop entries that have been "running" longer than any plausible task.
    // A missed agent/disposed would otherwise strand the pet on 任务执行中 forever.
    const now = Date.now();
    let dropped = false;
    for (const [id, since] of runningSince) {
      if (now - since > STALE_RUNNING_MS) {
        runningSet.delete(id);
        runningSince.delete(id);
        sessionPhase.delete(id);
        usageBySession.delete(id);
        dropped = true;
      }
    }
    if (dropped) {
      logLine("running-set-pruned", { remaining: runningSet.size });
      if (runningSet.size === 0) {
        lastPhaseSent = null;
        petBridge.bridgeEvent("runningEnd");
        return;
      }
    }
    if (!petBridge.isRunning()) return;
    // v2.2 A1: re-assert whichever phase is live so dismissal-recovery restores the RIGHT
    // bubble (思考中 vs 任务执行中), not always the working one.
    const phase = currentPhase();
    if (!phase) return;
    lastPhaseSent = phase;
    // v2.2 A3: concurrent sessions are counted in the bubble text so "one task" no longer
    // hides the others (upstream #123's idea, folded into our existing single-bubble UI).
    const n = runningSet.size;
    const base = phase === "thinking" ? "思考中…" : "任务执行中…";
    petBridge.bridgeEvent(phase === "thinking" ? "thinkingStart" : "runningStart",
      { text: n > 1 ? n + " 个任务运行中 · " + base : base });
  }, 3_000);
  ctx.effect(() => () => clearInterval(workingHeartbeat));

  // RPC route. 0.3.0 moved the trust fence into the webserver itself: routes declare
  // auth: "required" and the connection layer supplies a peer via webserver/authorize —
  // the old ctx.connection.requestRejection hook no longer exists (removed in 0.3.0;
  // calling it was throwing and surfacing as "切换失败: internal error"). auth: "required"
  // keeps the browser-cookie fence: unauthenticated callers (external processes) get 503.
  ctx.effect(() => ctx.webServer.register({
    kind: "exact",
    path: RPC_PATH,
    auth: "required", // 0.3.0+: the webserver enforces the browser-cookie fence itself
    handler: (req, res) => (async () => {
      // 0.2.x fence: requestRejection lived on the connection service. Feature-detected so
      // this single build runs on both DSH lines — on 0.3.0 the method is gone and the
      // route-level auth above takes over instead.
      // 0.2 fence, capability-probed: reading ctx.connection on 0.3.0 throws (the service
      // is absent AND undeclared), so never touch it with a bare property read.
      let legacyRejection;
      try {
        const conn = ctx.connection;
        if (conn && typeof conn.requestRejection === "function") {
          legacyRejection = conn.requestRejection(req);
        }
      } catch { /* 0.3.0: no connection service — route auth above already fenced */ }
      if (legacyRejection !== undefined) { res.statusCode = legacyRejection; res.end(); return; }
      if (req.method !== "POST") {
        res.statusCode = 405;
        res.setHeader("allow", "POST");
        res.end();
        return;
      }
      const essence = String(req.headers["content-type"]).split(";", 1)[0].trim().toLowerCase();
      if (essence !== "application/json") {
        sendJson(res, 415, { ok: false, error: "content-type must be application/json" });
        return;
      }
      const text = await readBoundedBody(req);
      if (text === null) {
        sendJson(res, 400, { ok: false, error: "request body unreadable" });
        return;
      }
      let body;
      try { body = JSON.parse(text); } catch {
        sendJson(res, 400, { ok: false, error: "body must be JSON" });
        return;
      }
      const action = body && body.action;
      if (action === "pin") {
        const want = body.value === true;
        if (want === pinned) { sendJson(res, 200, { ok: true, pinned }); return; }
        sendJson(res, 200, setPinned(want));
        return;
      }
      if (action === "status") {
        const s = readSettings();
        sendJson(res, 200, {
          ok: true, pinned, companion: !!(companion && companion.exitCode === null),
          size: s.size, sound: s.sound, image: s.image,
          petMode: s.petMode, petBridge: s.petBridge, petPort: s.petPort,
          petAutostart: s.petAutostart,
          // Plugin version from package.json, shown in the settings page header.
          version: PLUGIN_VERSION,
          // Vendored pet engine version (from pet/src-tauri/tauri.conf.json), shown as a
          // second badge in pet mode "kurocat" (A4 provenance label).
          engineVersion: ENGINE_VERSION,
          // Per-event bubble behaviour for the settings page table.
          notice: s.notice,
          // True when a user-uploaded artwork exists and can be restored via settings.image.
          hasCustomImage: existsSync(CUSTOM_PET_FILE),
          // The settings UI and the pin tooltip explain a failed launch with this flag.
          python: !!resolvePython(),
          platform: process.platform,
        });
        return;
      }
      if (action === "pet-status") {
        // Probe the pet's /health and report bridge state for the settings page. The
        // kurocat-status configure call needs the same embedded-exe preference as apply().
        const s = readSettings();
        petBridge.configure({
          petBridge: s.petBridge, petPort: s.petPort, petAutostart: s.petAutostart,
    notice: s.notice,
          dataDir: stateDir,
          onLog: logLine,
          embeddedExe: existsSync(EMBEDDED_PET_EXE) ? EMBEDDED_PET_EXE : null,
        });
        const st = await petBridge.status();
        // Exit-choice is surfaced so the client knows whether to prompt at DSH exit.
        sendJson(res, 200, { ok: true, ...st, exitChoice: petBridge.getExitChoice() });
        return;
      }
      if (action === "pet-start") {
        // Start-or-adopt: never spawns a second instance when one already answers.
        const r = await petBridge.startSidecar();
        sendJson(res, 200, r);
        return;
      }
      if (action === "pet-stop") {
        // Explicit user action only (settings page). DSH exit uses the choice flow below.
        petBridge.stopSidecar();
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === "pet-exit-choice") {
        // The client asks the user "close the pet too?" at DSH exit and reports the answer.
        // Once remembered, later exits apply it without prompting again. A cleared/null
        // choice re-enables prompting (the settings page offers "ask every time").
        const choice = body && body.choice;
        if (choice === "close" || choice === "keep" || choice === null) {
          petBridge.rememberExitChoice(choice);
          if (choice === "close") petBridge.stopSidecar();
          sendJson(res, 200, { ok: true, choice: petBridge.getExitChoice() });
        } else {
          sendJson(res, 200, { ok: true, choice: petBridge.getExitChoice() });
        }
        return;
      }
      if (action === "settings") {
        const value = body && body.value;
        if (!value || typeof value !== "object") {
          sendJson(res, 400, { ok: false, error: "value must be an object" });
          return;
        }
        if (Object.prototype.hasOwnProperty.call(value, "size") && !VALID_SIZES.includes(value.size)) {
          sendJson(res, 400, { ok: false, error: "bad size" });
          return;
        }
        if (Object.prototype.hasOwnProperty.call(value, "sound") && typeof value.sound !== "boolean") {
          sendJson(res, 400, { ok: false, error: "bad sound" });
          return;
        }
        if (Object.prototype.hasOwnProperty.call(value, "image")
          && !["default", "custom"].includes(value.image)) {
          sendJson(res, 400, { ok: false, error: "bad image" });
          return;
        }
        if (Object.prototype.hasOwnProperty.call(value, "petMode")
          && !VALID_PET_MODES.includes(value.petMode)) {
          sendJson(res, 400, { ok: false, error: "bad petMode" });
          return;
        }
        if (Object.prototype.hasOwnProperty.call(value, "petPort")
          && !(Number.isInteger(value.petPort) && value.petPort > 0 && value.petPort < 65536)) {
          sendJson(res, 400, { ok: false, error: "bad petPort" });
          return;
        }
        if (Object.prototype.hasOwnProperty.call(value, "notice")
          && (typeof value.notice !== "object" || value.notice === null)) {
          sendJson(res, 400, { ok: false, error: "bad notice" });
          return;
        }
        // Side effects now live inside writeSettings (so they also fire on apply-time
        // migrations); the RPC just returns the effective settings.
        sendJson(res, 200, { ok: true, ...writeSettings(value) });
        return;
      }
      if (action === "set-image") {
        // Upload a user-selected pet artwork (PNG data URL) and switch settings.image to it.
        const value = body && body.value;
        if (!value || typeof value !== "string") {
          sendJson(res, 400, { ok: false, error: "value must be a data URL string" });
          return;
        }
        sendJson(res, 200, setCustomImage(value));
        return;
      }
      if (action === "reset-image") {
        sendJson(res, 200, resetCustomImage());
        return;
      }
      if (action === "get-image") {
        if (!existsSync(CUSTOM_PET_FILE)) {
          sendJson(res, 200, { ok: true, image: null });
          return;
        }
        try {
          const data = readFileSync(CUSTOM_PET_FILE).toString("base64");
          sendJson(res, 200, { ok: true, image: "data:image/png;base64," + data });
        } catch {
          sendJson(res, 200, { ok: true, image: null });
        }
        return;
      }
      if (action === "test") {
        if (!pinned) { sendJson(res, 200, { ok: false, error: "not pinned" }); return; }
        writeState({ test: { kind: String((body && body.kind) || "done") } });
        sendJson(res, 200, { ok: true });
        return;
      }
      if (action === "sound-test") {
        // Play a bubble tone without needing a task event, so the settings page can offer a
        // "试听" button. Routed through the companion so it uses the exact same code path
        // (and the same winsound tones) as a real bubble.
        const kind = String((body && body.kind) || "done");
        if (!["done", "fail", "ask"].includes(kind)) {
          sendJson(res, 400, { ok: false, error: "bad kind" });
          return;
        }
        if (!pinned) { sendJson(res, 200, { ok: false, error: "not pinned" }); return; }
        writeState({ test: { kind } });
        sendJson(res, 200, { ok: true, kind });
        return;
      }
      if (action === "take-navigation") {
        // The web client polls this; a queued request is handed over once, then cleared.
        const nav = pendingNavigation;
        pendingNavigation = null;
        if (nav) logLine("nav-taken", { sessionId: nav.sessionId });
        sendJson(res, 200, { ok: true, sessionId: nav ? nav.sessionId : null });
        return;
      }
      sendJson(res, 404, { ok: false, error: "unknown action" });
    })().catch((error) => {
      // Surface the real reason: this 500 is what the settings page shows as
      // "切换失败: internal error"; the bare message hid the actual throw.
      logLine("rpc-error", { error: String((error && error.stack) || error) });
      sendJson(res, 500, { ok: false, error: String((error && error.message) || "internal error") });
    }),
  }), "border-collie-pet-route");
}

/** Append one diagnostic line next to the companion state (never throws). */
function logLine(kind, fields) {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "host.log"), JSON.stringify({ kind, ...fields, t: Date.now() }) + "\n", { flag: "a" });
  } catch { /* ignore */ }
}
