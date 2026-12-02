import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEFAULT_CALLBACK_HOST = "platform.sensenova.cn";

function candidates() {
  const env = process.env.MAGPIE_SENSENOVA_BROWSER;
  const out = env ? [env] : [];
  const pf = process.env.ProgramFiles;
  const pf86 = process.env["ProgramFiles(x86)"];
  const local = process.env.LOCALAPPDATA;
  if (process.platform === "win32") {
    if (pf86) out.push(join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"));
    if (pf) out.push(join(pf, "Microsoft", "Edge", "Application", "msedge.exe"));
    if (pf86) out.push(join(pf86, "Google", "Chrome", "Application", "chrome.exe"));
    if (pf) out.push(join(pf, "Google", "Chrome", "Application", "chrome.exe"));
    if (local) out.push(join(local, "Google", "Chrome", "Application", "chrome.exe"));
    if (local) out.push(join(local, "Microsoft", "Edge", "Application", "msedge.exe"));
  } else if (process.platform === "darwin") {
    out.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    out.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    out.push("/Applications/Chromium.app/Contents/MacOS/Chromium");
  } else {
    out.push("/usr/bin/microsoft-edge", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  return out;
}

export function browserCandidates(explicit) {
  if (explicit && typeof explicit === "string") {
    if (existsSync(explicit)) return [explicit];
    throw new Error(`browser not found: ${explicit}`);
  }
  const seen = new Set();
  const out = [];
  for (const p of candidates()) {
    if (p && existsSync(p) && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  if (!out.length) throw new Error("Edge or Chrome not found; set MAGPIE_SENSENOVA_BROWSER");
  return out;
}

export const findBrowser = (explicit) => browserCandidates(explicit)[0];

function browserEnv() {
  const env = { ...process.env };
  for (const key of ["__COMPAT_LAYER", "COMPAT_LAYER", "CHROME_HEADLESS", "ELECTRON_RUN_AS_NODE"]) delete env[key];
  return env;
}

const escapeHtml = (text) =>
  String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function htmlPage(title, body, ok) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>:root{color-scheme:dark light}body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.7 system-ui,"Segoe UI","Microsoft YaHei",sans-serif;background:#0f1115;color:#e8e8ea}main{text-align:center;padding:0 32px;max-width:420px}.badge{width:64px;height:64px;margin:0 auto 18px;border-radius:50%;display:grid;place-items:center;font-size:32px;background:${ok ? "rgba(52,199,123,.15)" : "rgba(255,92,92,.15)"}}h1{font-size:19px;margin:0 0 8px;font-weight:600}p{margin:0;color:#9aa0a6;font-size:13.5px}</style>
</head><body><main><div class="badge">${ok ? "✅" : "⚠️"}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></main></body></html>`;
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Set();
    this.closers = new Set();
    ws.onmessage = (e) => this.dispatch(e);
    ws.onclose = () => {
      for (const fn of this.closers) {
        try {
          fn();
        } catch {}
      }
    };
  }

  static async connect(port, { timeoutMs = 20_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let page = null;
    while (Date.now() < deadline && !page) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
        const list = await res.json();
        page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      } catch {}
      if (!page) await sleep(100);
    }
    if (!page) throw new Error("browser debug port has no page target");

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket timeout")), 10_000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("CDP WebSocket failed"));
      };
    });
    return new Cdp(ws);
  }

  dispatch(e) {
    let msg = null;
    try {
      msg = JSON.parse(typeof e.data === "string" ? e.data : "");
    } catch {
      return;
    }
    if (msg?.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else resolve(msg.result);
      return;
    }
    if (msg?.method) {
      for (const fn of this.handlers) {
        try {
          fn(msg);
        } catch {}
      }
    }
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  on(fn) {
    this.handlers.add(fn);
  }

  onClose(fn) {
    this.closers.add(fn);
  }

  // Do not call ws.close(): Bun 1.3.1 on Windows crashes when the CDP socket
  // closes right before the browser process is killed.
  detach() {
    this.handlers.clear();
    this.closers.clear();
    this.pending.clear();
    this.ws = null;
  }
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    } else {
      child.kill("SIGKILL");
    }
  } catch {}
}

async function removeProfile(dir) {
  for (let i = 0; i < 12; i++) {
    if (process.platform === "win32") {
      if (/[&^|<>"]/.test(dir)) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 500 });
          return true;
        } catch {}
      } else {
        const r = spawnSync("cmd", ["/c", "rmdir", "/s", "/q", dir], { stdio: "ignore", windowsHide: true });
        if (r.status === 0) return true;
      }
    } else {
      try {
        rmSync(dir, { recursive: true, force: true });
        return true;
      } catch {}
    }
    await sleep(500);
  }
  return !existsSync(dir);
}

async function waitForDebugPort(portFile, child, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  while (Date.now() < deadline) {
    try {
      const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {}
    if (exited) throw new Error("browser exited immediately after launch");
    await sleep(120);
  }
  throw new Error("browser did not write a debug port; run Magpie without compatibility mode");
}

export async function startLoginCapture({
  authorizeUrl,
  expectedState = "",
  callbackHost = DEFAULT_CALLBACK_HOST,
  timeoutMs = 8 * 60 * 1000,
  headless = false,
  browserPath,
  log = () => {},
}) {
  const exes = browserCandidates(browserPath);
  let child = null;
  let profileDir = "";
  let portFile = "";
  let cdp = null;

  for (let idx = 0; idx < exes.length; idx++) {
    const exe = exes[idx];
    profileDir = mkdtempSync(join(tmpdir(), "magpie-sensenova-login-"));
    portFile = join(profileDir, "DevToolsActivePort");
    const args = [
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-default-apps",
      "--no-service-autorun",
      "--disable-breakpad",
      "--no-pings",
      "--window-size=480,800",
      "about:blank",
    ];
    if (headless) args.unshift("--headless=new");

    log(`opening sign-in window: ${exe}`);
    child = spawn(exe, args, { stdio: "ignore", env: browserEnv() });

    try {
      const port = await waitForDebugPort(portFile, child, 25_000);
      cdp = await Cdp.connect(port);
      break;
    } catch (e) {
      killTree(child);
      await sleep(300);
      await removeProfile(profileDir);
      if (idx < exes.length - 1) continue;
      throw e;
    }
  }

  let settled = false;
  let cleaned = false;
  let timer = null;
  let readyResolve = null;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (timer) clearTimeout(timer);
    cdp?.detach();
    killTree(child);
    await sleep(600);
    if (!(await removeProfile(profileDir))) log(`temporary profile not removed: ${profileDir}`);
  };

  const result = new Promise((resolve, reject) => {
    const ok = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      void cleanup().finally(() => reject(error instanceof Error ? error : new Error(String(error))));
    };

    (async () => {
      try {
        await cdp.send("Page.enable");
        await cdp.send("Fetch.enable", {
          patterns: [{ urlPattern: `*${callbackHost}*`, requestStage: "Request" }],
        });
        cdp.on((evt) => {
          if (evt.method !== "Fetch.requestPaused") return;
          void onPaused(evt.params, { cdp, expectedState, callbackHost, ok, fail, log });
        });
        cdp.onClose(() => fail(new Error("sign-in window closed")));
        child.once("exit", () => fail(new Error("sign-in window closed")));
        timer = setTimeout(() => fail(new Error("sign-in timed out")), timeoutMs);
        cdp.send("Page.navigate", { url: authorizeUrl }).catch((e) => log(`navigate: ${e?.message ?? e}`));
      } catch (e) {
        fail(e);
      } finally {
        readyResolve(cdp);
      }
    })();
  });
  result.catch(() => {});

  return { result, close: cleanup, navigate: async (url) => (await ready)?.send("Page.navigate", { url }) };
}

async function onPaused(params, { cdp, expectedState, callbackHost, ok, fail, log }) {
  const { requestId, request } = params;
  const url = request?.url ?? "";
  let parsed = null;
  try {
    parsed = new URL(url);
  } catch {}

  const code = parsed?.searchParams.get("code") ?? "";
  const error = parsed?.searchParams.get("error") ?? "";
  const state = parsed?.searchParams.get("state") ?? "";

  if (!parsed || parsed.hostname !== callbackHost || (!code && !error)) {
    void cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
    return;
  }
  if (expectedState && state !== expectedState) {
    void cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
    return;
  }
  if (error) {
    const detail = parsed.searchParams.get("error_description") || error;
    await fulfillPage(cdp, requestId, htmlPage("Sign-in failed", detail, false));
    fail(new Error(`platform refused sign-in: ${detail}`));
    return;
  }

  await fulfillPage(cdp, requestId, htmlPage("Signed in", "You can close this window.", true));
  log("authorization code captured");
  ok({ code, state, redirectUrl: parsed.toString() });
}

async function fulfillPage(cdp, requestId, html) {
  try {
    await cdp.send("Fetch.fulfillRequest", {
      requestId,
      responseCode: 200,
      responseHeaders: [{ name: "content-type", value: "text/html; charset=utf-8" }],
      body: Buffer.from(html, "utf8").toString("base64"),
    });
  } catch {}
}
