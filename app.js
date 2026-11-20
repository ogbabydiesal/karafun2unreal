// KaraFun -> OSC bridge with a settings window.
//
// KaraFun (desktop, Electron) only talks TLS to its cloud, so packet sniffing
// can't see playback. Instead we attach to KaraFun's main process through the
// Node inspector, wrap the app's internal event bus, and forward the events we
// care about as OSC over UDP (e.g. to Max, which relays to Unreal).
//
// The settings UI is served on http://127.0.0.1:47800 and opened in an Edge
// app window. Settings live in karafun-osc.config.json next to the exe.
//
// Run from source:  node app.js            Build exe:  build.cmd

const dgram = require("node:dgram");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");

const UI_PORT = 47800;
const INSPECTOR_PORT = 9229;
const MARKER = "__KFOSC__";
// KaraFun's PlaybackState enum.
const STATES = { 0: "idle", 1: "loading", 2: "ready", 3: "playing", 4: "paused" };

let sea = null;
try {
  sea = require("node:sea");
} catch {}
const isExe = !!sea?.isSea();
const APP_DIR = isExe ? path.dirname(process.execPath) : __dirname;
const CONFIG_PATH = path.join(APP_DIR, "karafun-osc.config.json");

function loadUi() {
  return isExe ? sea.getAsset("ui.html", "utf8") : fs.readFileSync(path.join(__dirname, "ui.html"), "utf8");
}

// ------------------------------------------------------------- config ----

// Order here is the order shown in the UI.
const MESSAGES = {
  play: { address: "/karafun/play", when: "Playback starts or resumes", args: [] },
  pause: { address: "/karafun/pause", when: "Playback is paused", args: [] },
  next: { address: "/karafun/next", when: "Next is pressed (KaraFun window or phone remote)", args: [] },
  track: { address: "/karafun/track", when: "A new song becomes current (any reason)", args: ["title", "artist", "id"] },
  finished: { address: "/karafun/finished", when: "A song plays all the way to the end", args: [] },
  state: { address: "/karafun/state", when: "Any playback state change", args: ["idle | loading | ready | playing | paused"] },
};

const SAMPLE_ARGS = {
  track: ["Take on Me", "Weezer", "fbb2ad20-9889-4ad6-8905-a880fe7415e8"],
  state: ["playing"],
};

function defaultConfig() {
  const messages = {};
  for (const [key, m] of Object.entries(MESSAGES)) messages[key] = { enabled: true, address: m.address };
  return { host: "127.0.0.1", port: 7400, messages };
}

function sanitizeConfig(input) {
  const def = defaultConfig();
  const out = { host: def.host, port: def.port, messages: {} };
  if (typeof input?.host === "string" && input.host.trim()) out.host = input.host.trim();
  const port = Number(input?.port);
  if (Number.isInteger(port) && port >= 1 && port <= 65535) out.port = port;
  for (const key of Object.keys(MESSAGES)) {
    const m = input?.messages?.[key] ?? {};
    const address = typeof m.address === "string" ? m.address.trim() : "";
    out.messages[key] = {
      enabled: m.enabled !== undefined ? !!m.enabled : true,
      address: /^\/\S*$/.test(address) ? address : def.messages[key].address,
    };
  }
  return out;
}

let config;
try {
  config = sanitizeConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")));
} catch {
  config = defaultConfig();
}

function saveConfig(next) {
  config = sanitizeConfig(next);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  log("info", `Settings saved. Sending to ${config.host}:${config.port}`);
  broadcast("config", config);
}

// ------------------------------------------------- UI state + live feed ----

const status = { karafun: "searching", detail: "Looking for KaraFun…", state: null, track: null };
const recent = []; // last log lines, replayed to new UI windows
const clients = new Set();

function broadcast(type, data) {
  const chunk = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(chunk);
}

function setStatus(patch) {
  Object.assign(status, patch);
  broadcast("status", status);
}

function log(kind, text) {
  const entry = { t: Date.now(), kind, text };
  recent.push(entry);
  if (recent.length > 200) recent.shift();
  console.log(`[${kind}] ${text}`);
  broadcast("log", entry);
}

// ---------------------------------------------------------------- OSC ----

const udp = dgram.createSocket("udp4");

function oscString(s) {
  const b = Buffer.from(String(s) + "\0", "utf8");
  return Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
}

function encodeOsc(address, values) {
  let tags = ",";
  const parts = [];
  for (const v of values) {
    if (typeof v === "number" && Number.isInteger(v)) {
      tags += "i";
      const b = Buffer.alloc(4);
      b.writeInt32BE(v);
      parts.push(b);
    } else if (typeof v === "number") {
      tags += "f";
      const b = Buffer.alloc(4);
      b.writeFloatBE(v);
      parts.push(b);
    } else {
      tags += "s";
      parts.push(oscString(v ?? ""));
    }
  }
  return Buffer.concat([oscString(address), oscString(tags), ...parts]);
}

// Sends one of the MESSAGES by key, honouring the user's enable/address settings.
function emit(key, values = [], { test = false } = {}) {
  const m = config.messages[key];
  if (!m.enabled && !test) return;
  const text = `${m.address} ${values.map((v) => JSON.stringify(v)).join(" ")}`.trim();
  udp.send(encodeOsc(m.address, values), config.port, config.host, (err) => {
    if (err) log("error", `Could not send ${m.address} to ${config.host}:${config.port}: ${err.message}`);
  });
  log(test ? "test" : "osc", text);
}

// ------------------------------------------------- KaraFun event mapping ----

let lastState = null;
let lastItemId = null;
let lastNextAt = 0;
let lastFinishedAt = 0;

function handleEvent({ name, args }) {
  if (name === "state-changed") {
    const state = STATES[args[0]] ?? String(args[0]);
    if (state === lastState) return;
    lastState = state;
    setStatus({ state });
    emit("state", [state]);
    if (state === "playing") emit("play");
    if (state === "paused") emit("pause");
  } else if (name === "current-item-change") {
    const item = args[0];
    if (!item) {
      lastItemId = null;
      setStatus({ track: null });
      return;
    }
    if (item.id === lastItemId) return;
    lastItemId = item.id;
    const track = { title: item.title ?? "", artist: item.artist ?? "", id: String(item.id ?? "") };
    setStatus({ track });
    emit("track", [track.title, track.artist, track.id]);
  } else if (name === "request" && args[0] === "QueueNext") {
    // Next button in the KaraFun window.
    sendNext();
  } else if (name === "next-requested") {
    // Phone remote's Next, but also KaraFun auto-advancing after a song ends.
    if (Date.now() - lastFinishedAt > 1000) sendNext();
  } else if (name === "item-finished") {
    lastFinishedAt = Date.now();
    emit("finished");
  }
}

function sendNext() {
  // KaraFun relays some events through two buses; drop the echo.
  if (Date.now() - lastNextAt < 500) return;
  lastNextAt = Date.now();
  emit("next");
}

// ------------------------------------------------------- inspector hook ----

// Runs inside KaraFun's main process. Finds the bundled EventEmitter the app's
// buses use and wraps emit() so watched events are echoed to the console,
// which the inspector forwards to us. Idempotent across reconnects.
const HOOK = `(() => {
  const WATCH = new Set(["state-changed", "current-item-change", "item-finished", "next-requested"]);
  const cache = process.mainModule.constructor._cache;
  const mod = Object.values(cache).find(
    (m) => m.exports && m.exports.EventEmitter && m.exports.PlaybackState
  );
  if (!mod) return "bus module not found";
  const proto = mod.exports.EventEmitter.prototype;
  if (!proto.__kfoscOrig) proto.__kfoscOrig = proto.emit;
  const orig = proto.__kfoscOrig;
  const pick = (v) => {
    if (v == null || typeof v !== "object") return v;
    if ("playNow" in v) return { ...v }; // queue event context: flat booleans
    const c = v.content || {};
    const s = c.song || c.playable || c;
    const artist = s.artist ?? s.artists?.[0];
    return {
      id: v.id ?? s.id,
      title: s.title ?? s.name ?? c.title ?? v.title,
      artist: artist?.name ?? artist ?? c.artist ?? v.artist,
    };
  };
  const report = (name, args) => {
    try { console.log(${JSON.stringify(MARKER)} + JSON.stringify({ name, args })); } catch {}
  };
  proto.emit = function (name, ...a) {
    if (WATCH.has(name)) report(name, a.map(pick));
    return orig.apply(this, arguments);
  };

  // UI buttons (e.g. Next) reach the core as bridge requests, not bus events.
  let bridge = mod.exports.CoreSideBridge.prototype;
  while (bridge && !Object.prototype.hasOwnProperty.call(bridge, "handleRequest")) {
    bridge = Object.getPrototypeOf(bridge);
  }
  if (!bridge) return "ok (Next button hook unavailable)";
  if (!bridge.__kfoscOrig) bridge.__kfoscOrig = bridge.handleRequest;
  const origReq = bridge.__kfoscOrig;
  bridge.handleRequest = function (handler, req) {
    if (req && req.type === "QueueNext") report("request", [req.type]);
    return origReq.apply(this, arguments);
  };
  return "ok";
})()`;

function findKaraFunMainPid() {
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "(Get-CimInstance Win32_Process -Filter \"Name='KaraFun.exe'\" | Where-Object { $_.CommandLine -notmatch '--type=' }).ProcessId",
      ],
      { encoding: "utf8", windowsHide: true }
    );
    return Number(out.trim().split(/\s+/)[0]) || null;
  } catch {
    return null;
  }
}

async function getInspectorUrl() {
  try {
    const list = await (await fetch(`http://127.0.0.1:${INSPECTOR_PORT}/json/list`)).json();
    return list[0]?.webSocketDebuggerUrl ?? null;
  } catch {
    return null;
  }
}

async function connect() {
  let url = await getInspectorUrl();
  if (!url) {
    const pid = findKaraFunMainPid();
    if (!pid) throw new Error("KaraFun is not running");
    process._debugProcess(pid); // turns on the inspector in the running app
    await new Promise((r) => setTimeout(r, 1000));
    url = await getInspectorUrl();
    if (!url) throw new Error("Could not attach to KaraFun");
  }

  const ws = new WebSocket(url);
  let nextId = 1;
  let live = false;
  const pending = new Map();
  const call = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      return;
    }
    // Runtime.enable replays earlier console output; only act on live events.
    if (msg.method === "Runtime.consoleAPICalled" && live) {
      const first = msg.params.args?.[0]?.value;
      if (typeof first === "string" && first.startsWith(MARKER)) {
        handleEvent(JSON.parse(first.slice(MARKER.length)));
      }
    }
  };

  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("Could not connect to KaraFun"));
  });

  await call("Runtime.enable");
  live = true;
  const res = await call("Runtime.evaluate", { expression: HOOK, returnByValue: true });
  const result = res.result?.result?.value;
  if (typeof result !== "string" || !result.startsWith("ok")) {
    ws.close();
    throw new Error(`Hook failed (KaraFun may have updated): ${result ?? JSON.stringify(res.result)}`);
  }
  setStatus({ karafun: "connected", detail: result === "ok" ? "Connected to KaraFun" : `Connected, ${result.slice(4, -1)}` });
  log("info", "Connected to KaraFun");

  await new Promise((resolve) => (ws.onclose = resolve));
  setStatus({ karafun: "searching", detail: "KaraFun closed. Waiting for it to start…", state: null, track: null });
  log("info", "Disconnected from KaraFun");
  lastState = lastItemId = null;
}

async function karafunLoop() {
  let lastError = null;
  for (;;) {
    try {
      await connect();
      lastError = null;
    } catch (e) {
      if (e.message !== lastError) {
        lastError = e.message;
        setStatus({ karafun: "searching", detail: `${e.message}. Retrying…` });
        log("info", e.message);
      }
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

// ---------------------------------------------------------- UI server ----

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 1e5) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function sendJson(res, code, data) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  // Only the local settings window may talk to us.
  const host = req.headers.host ?? "";
  if (host !== `127.0.0.1:${UI_PORT}` && host !== `localhost:${UI_PORT}`) {
    res.writeHead(403).end();
    return;
  }
  try {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(loadUi());
    } else if (req.method === "GET" && req.url === "/api/state") {
      sendJson(res, 200, { config, defaults: defaultConfig(), messages: MESSAGES, status, recent });
    } else if (req.method === "POST" && req.url === "/api/config") {
      saveConfig(await readJson(req));
      sendJson(res, 200, config);
    } else if (req.method === "POST" && req.url === "/api/test") {
      const { key } = await readJson(req);
      if (!MESSAGES[key]) return sendJson(res, 400, { error: "unknown message" });
      emit(key, SAMPLE_ARGS[key] ?? [], { test: true });
      sendJson(res, 200, { ok: true });
    } else if (req.method === "GET" && req.url === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": hi\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
    } else {
      res.writeHead(404).end();
    }
  } catch (e) {
    sendJson(res, 400, { error: e.message });
  }
});

function openWindow() {
  const url = `http://127.0.0.1:${UI_PORT}/`;
  const edge = [
    process.env["ProgramFiles(x86)"] + "\\Microsoft\\Edge\\Application\\msedge.exe",
    process.env.ProgramFiles + "\\Microsoft\\Edge\\Application\\msedge.exe",
  ].find((p) => fs.existsSync(p));
  if (edge) {
    spawn(edge, [`--app=${url}`, "--window-size=900,820"], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  }
}

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    // Already running: just bring up its window.
    console.log("KaraFun OSC is already running; opening its window.");
    openWindow();
    setTimeout(() => process.exit(0), 500);
  } else {
    throw e;
  }
});

server.listen(UI_PORT, "127.0.0.1", () => {
  process.title = "KaraFun OSC";
  console.log("KaraFun OSC is running. Keep this window open; close it to stop.");
  console.log(`Settings: http://127.0.0.1:${UI_PORT}/   Config file: ${CONFIG_PATH}`);
  log("info", `Sending OSC to ${config.host}:${config.port}`);
  if (!process.argv.includes("--no-window")) openWindow();
  karafunLoop();
});
