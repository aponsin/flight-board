// #C1465: a real browser for the board page's tests, with no dependency. The system's Chrome (or Chromium, or Edge) is started headless and driven over the
// DevTools protocol with the WebSocket node ships (node >= 22). The page is the built page (buildPage with the example config), served from 127.0.0.1 with
// fictional data fed through a stand-in for the `window.claude` the artifact host gives the live page: never the live board, never the store.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTemp } from "../harness.mjs";
import { guardBrowser } from "./browser-guard.mjs";
import { buildPage } from "../../scripts/build-page.mjs";

const TEMPLATE = readFileSync(new URL("../../page/board.template.html", import.meta.url), "utf8");
const CONFIG = JSON.parse(readFileSync(new URL("../../board.config.example.json", import.meta.url), "utf8"));
const CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
];
// BOARD_TEST_BROWSER names the binary when it is somewhere else. null when there is none: the test then says so and skips.
export const findBrowser = (env = process.env) => (env.BOARD_TEST_BROWSER && existsSync(env.BOARD_TEST_BROWSER) ? env.BOARD_TEST_BROWSER : CANDIDATES.find((p) => existsSync(p)) ?? null);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

// The stand-in for window.claude: use("db") gives collections whose onSnapshot the test feeds (window.__feed(name, docs)); everything else is absent.
// The first draw already has the seed (window.__seed is filled before the page's script runs).
const standIn = (seed) => `(()=>{const data=${JSON.stringify(seed)},subs={};
const snap=n=>({docs:(data[n]||[]).map(d=>{const {id,...r}=d;return {id,data:()=>r}})});
const noop=()=>{};
const doc=()=>({get:async()=>({exists:false,data:()=>({})}),onSnapshot:()=>noop,set:async()=>{},update:async()=>{},delete:async()=>{}});
const db={collection:n=>({onSnapshot:(cb)=>{(subs[n]||(subs[n]=[])).push(cb);cb(snap(n));return noop},doc,add:async()=>({id:"x"})}),doc};
window.claude={use:async n=>n==="db"?db:null};
window.__feed=(n,docs)=>{data[n]=docs;(subs[n]||[]).forEach(cb=>cb(snap(n)))};
})();`;

// The built page on 127.0.0.1, an ephemeral port. Closed by close().
function serve(html) {
  const server = createServer((req, res) => {
    if (req.url.split("?")[0] === "/") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); res.end(html); return; }
    res.writeHead(204); res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((r) => server.close(r)) })));
}

// One DevTools connection: send(method, params, sessionId) -> result; events by method.
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("DevTools socket failed")); });
  let n = 0;
  const waiting = new Map(), handlers = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) { const { res, rej } = waiting.get(msg.id); waiting.delete(msg.id); msg.error ? rej(new Error(`${msg.error.message}`)) : res(msg.result); }
    else if (msg.method) handlers.forEach((h) => h(msg));
  };
  return {
    send: (method, params = {}, sessionId) => new Promise((res, rej) => { const id = ++n; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }),
    on: (h) => handlers.push(h),
    close: () => { try { ws.close(); } catch { /* already closed */ } },
  };
}

// Starts the browser. Returns { open({ width, height, seed }) -> page, close() }.
// dir: the browser's profile folder, which a caller that wants to know it (to look for it, or for the process that has it) makes itself; it is removed when the browser stops.
export async function startBrowser({ binary = findBrowser(), portWaitMs = 20000, dir: given = null } = {}) {
  if (!binary) throw new Error("no browser found");
  // The page's web fonts (its FONTS block) are left out of the page served here: the test calls no outside host, and works offline.
  const html = buildPage(TEMPLATE, CONFIG).replace(/<!--FONTS-->[\s\S]*?<!--END_FONTS-->/, "");
  const dir = given ?? mkdtempSync(join(tmpdir(), "rb-"));
  const child = spawn(binary, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking",
    "--remote-debugging-port=0", `--user-data-dir=${dir}`, "about:blank"], { stdio: "ignore" });
  // #C1473: if this test process is killed before stop() runs, a guard of its own stops this browser and removes its folder.
  guardBrowser({ pid: child.pid, dir });
  const exited = new Promise((r) => child.once("exit", r));
  let cdp = null, server = null;
  // Stops everything started so far: the socket, the browser (killed if it will not end), the page server, the profile folder.
  const stop = async () => {
    cdp?.close();
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await Promise.race([exited, sleep(5000).then(() => child.kill("SIGKILL"))]); }
    await exited;
    await server?.close();
    rmTemp(dir);
  };
  // A start that fails once the browser is running (no DevTools port in time, a socket that will not open) stops it and removes its folder, then throws.
  try {
    const portFile = join(dir, "DevToolsActivePort");
    const wsUrl = await until(() => { try { const [port, path] = readFileSync(portFile, "utf8").trim().split("\n"); return port && path ? `ws://127.0.0.1:${port}${path}` : null; } catch { return null; } }, "the browser's DevTools port", portWaitMs);
    cdp = await connect(wsUrl);
    server = await serve(html);
  } catch (e) { await stop(); throw e; }
  const pages = [];
  async function open({ width = 1280, height = 900, seed = {} } = {}) {
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const to = (method, params) => cdp.send(method, params, sessionId);
    const problems = [];
    cdp.on((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === "Runtime.exceptionThrown") problems.push(`exception: ${m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text}`);
      else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") problems.push(`console.error: ${m.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}`);
      else if (m.method === "Log.entryAdded" && m.params.entry.level === "error") problems.push(`log: ${m.params.entry.text} ${m.params.entry.url ?? ""}`);
    });
    await to("Runtime.enable"); await to("Log.enable"); await to("Page.enable");
    await to("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    await to("Page.addScriptToEvaluateOnNewDocument", { source: standIn(seed) });
    await to("Page.navigate", { url: server.url });
    const page = {
      problems,
      // The value of an expression in the page (promises awaited); an exception in it is thrown here.
      async eval(expression) {
        const r = await to("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      },
      waitFor: (expression, what, ms) => until(() => page.eval(expression).catch(() => false), what ?? expression, ms),
      feed: (name, docs) => page.eval(`window.__feed(${JSON.stringify(name)}, ${JSON.stringify(docs)})`),
      // A real mouse click, at `dx` pixels from the left edge of the first element the selector matches, halfway down it.
      async click(selector, dx = 8) {
        const at = await page.eval(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect();return {x:r.left+${dx},y:r.top+r.height/2}})()`);
        if (!at) throw new Error(`nothing matches ${selector}`);
        for (const [type, extra] of [["mouseMoved", {}], ["mousePressed", { button: "left", clickCount: 1 }], ["mouseReleased", { button: "left", clickCount: 1 }]]) await to("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, ...extra });
      },
      async close() { try { await cdp.send("Target.closeTarget", { targetId }); } catch { /* gone */ } },
    };
    await page.waitFor(`document.readyState === "complete" && typeof window.__feed === "function"`, "the page to load");
    pages.push(page);
    return page;
  }
  return {
    open,
    async close() {
      await Promise.all(pages.map((p) => p.close()));
      await stop();
    },
  };
}
