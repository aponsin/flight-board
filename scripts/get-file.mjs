#!/usr/bin/env node
// #C1438 (agent-fetches-attachment): save one file the owner attached on the board to this Mac, so an agent can use it in a job (11-30: the owner
// attached two MP3s, a voice-over for a site's videos, and no agent could get the bytes: /_blob needs an Access sign-in, media-text removes its copy,
// and a download from the built-in browser pane saved nothing).
//   node scripts/get-file.mjs --config <the board config> --env <the probe's env file> <id> [--out <name>]
//   (--config and --env may instead be the BOARD_CONFIG and BOARD_ENV_FILE environment variables)
// read_inbox names this command (save) on each file the owner added. It asks GET /api/probe/file/<id> with the probe's own Access token, as
// scripts/put-file.mjs does; the board gives only a file the owner attached to a message or reply in the last 30 days, by its id.
//
// Where it writes is narrow on purpose: only into the inbox folder, the folder named inbox beside the board config the OWNER's hooks name (so an
// agent's own config cannot move it), or a folder already inside it. A name may not start with a dot; an existing file or link is never
// replaced (the file is created new, owner-only, mode 600); and the bytes are written only when their sha256 is the one the board stored.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ID, MAX_FILE_BYTES } from "../worker/file-store.mjs";
import { FETCH_TIMEOUT_MS } from "../collector/probe-board.mjs";
import { configAddress, credentials, ownerConfigs, settingsFile } from "./put-file.mjs";

const no = (reason) => ({ ok: false, reason });
// A name the Mac may write: plain letters, digits, spaces and a few marks, never a dot first, at most 200 characters.
const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9 _.,()+@-]{0,199}$/;
export const INBOX = "inbox";

// The inbox folder: <the folder of the owner's board config>/inbox. Any other config names no inbox, so nothing is written.
export function inboxFor(configPath, { realpath = realpathSync, settingsText } = {}) {
  if (!configPath) return no("--config <the board config> is needed: the inbox is the folder named inbox beside it");
  let real; try { real = realpath(configPath); } catch { return no("the board config cannot be read"); }
  let owners = false; try { owners = ownerConfigs(settingsText ?? readSettingsText(), { real: realpath }).has(real); } catch { owners = false; }
  if (!owners) return no(`${configPath} is not a board config the owner's hooks name (the --config of a hook in settings.json), so it names no inbox`);
  return { ok: true, dir: join(dirname(real), INBOX) };
}
const readSettingsText = () => { try { return readFileSync(settingsFile(), "utf8"); } catch { return ""; } };

// Where to write: `out` (a name, or a path) inside the inbox, else the file's own name there. Returns { ok, path } or why not. The inbox
// itself is made (mode 700) when it is not there yet; a folder below it must already exist.
export function targetFor(inbox, out, fileName, { realpath = realpathSync, mkdir = mkdirSync } = {}) {
  const want = out ?? fileName;
  if (typeof want !== "string" || !want || want.includes("\0")) return no("no name to save it under: give --out <name>");
  try { mkdir(inbox, { mode: 0o700 }); } catch (e) { if (e?.code !== "EEXIST") return no(`the inbox ${inbox} cannot be made`); }
  let inboxReal; try { inboxReal = realpath(inbox); } catch { return no(`the inbox ${inbox} cannot be read`); }
  const target = isAbsolute(want) ? resolve(want) : resolve(inbox, want);
  const name = basename(target);
  if (!SAFE_NAME.test(name)) return no(`"${name.slice(0, 60)}" is not a name it writes: letters, digits, spaces and _ . , ( ) + @ -, not starting with a dot`);
  let parentReal; try { parentReal = realpath(dirname(target)); } catch { return no("the folder to save it in does not exist inside the inbox"); }
  const rel = relative(inboxReal, parentReal);
  if (rel.startsWith("..") || isAbsolute(rel)) return no(`outside the inbox (${inbox}): it saves only there`);
  if (rel && rel.split(sep).some((p) => p.startsWith("."))) return no("a folder below the inbox starts with a dot");
  return { ok: true, path: join(parentReal, name) };
}

// The file's name from the board's content-disposition (filename*=UTF-8''...), made safe: anything else becomes _.
export function nameFrom(disposition) {
  const m = /filename\*=UTF-8''([^;]+)/i.exec(String(disposition ?? ""));
  let n = ""; try { n = m ? decodeURIComponent(m[1]) : ""; } catch { n = ""; }
  n = n.replace(/[^A-Za-z0-9 _.,()+@-]/g, "_").replace(/^[^A-Za-z0-9_]+/, "").slice(0, 200);
  return n || null;
}

// Fetch it and save it. Returns { ok, path, size, type } or { ok: false, reason } (never the token or a response body).
export async function getFile({ id, envFile, configPath, out, fetchImpl = fetch, settingsText, realpath = realpathSync, mkdir = mkdirSync, open = openSync }) {
  if (typeof id !== "string" || !ID.test(id)) return no("give the file's id (16 to 64 letters, digits, _ or -), as read_inbox names it");
  const inbox = inboxFor(configPath, { realpath, ...(settingsText === undefined ? {} : { settingsText }) });
  if (!inbox.ok) return inbox;
  // Checked before anything is fetched, when the name is given: a refused path costs no download.
  if (out !== undefined) { const t = targetFor(inbox.dir, out, null, { realpath, mkdir }); if (!t.ok) return t; }
  const address = configAddress(configPath, settingsText === undefined ? {} : { settingsText });
  if (!address.ok) return address;
  const c = credentials(envFile, { address });
  if (!c.ok) return c;
  let res;
  try { res = await fetchImpl(`${c.base}/api/probe/file/${id}`, { headers: c.headers, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS * 30) }); }
  catch (e) { return no(`the board could not be reached (${String(e?.name ?? "error").slice(0, 40)})`); }
  if (res.status === 404) return no("the board has no such file for it: only a file the owner attached to a message or reply in the last 30 days");
  if (!res.ok) return no(`the board answered ${res.status}`);
  const lenHeader = res.headers.get("content-length");
  const said = lenHeader === null ? NaN : Number(lenHeader); // no header (chunked) is not "0 bytes"
  if (Number.isFinite(said) && said > MAX_FILE_BYTES) return no(`the board says ${said} bytes, over the ${MAX_FILE_BYTES} byte cap`);
  const sha = String(res.headers.get("x-file-sha256") ?? "");
  if (!/^[0-9a-f]{64}$/.test(sha)) return no("the board sent no sha256 for it");
  let bytes; try { bytes = Buffer.from(await res.arrayBuffer()); } catch { return no("its bytes could not be read"); }
  if (!bytes.length || bytes.length > MAX_FILE_BYTES) return no(`it came as ${bytes.length} bytes`);
  if (Number.isFinite(said) && said !== bytes.length) return no("it came short");
  if (createHash("sha256").update(bytes).digest("hex") !== sha) return no("its sha256 is not the one the board stored, so nothing was saved");
  const t = targetFor(inbox.dir, out, nameFrom(res.headers.get("content-disposition")), { realpath, mkdir });
  if (!t.ok) return t;
  let fd;
  try { fd = open(t.path, "wx", 0o600); } // wx: never an existing file, and never through a link at that name
  catch (e) { return no(e?.code === "EEXIST" ? `${t.path} is already there: give another --out` : `${t.path} cannot be written`); }
  try { let at = 0; while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at); } finally { closeSync(fd); }
  return { ok: true, path: t.path, size: bytes.length, type: String(res.headers.get("content-type") ?? "").split(";")[0] };
}

// settingsText is for the tests only: the command line has no way to name another settings file.
export async function main(argv, { fetchImpl = fetch, out = (l) => console.log(l), err = (l) => console.error(l), exit = (c) => process.exit(c), settingsText } = {}) {
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.some((a) => a === "--base" || a.startsWith("--base="))) { err("GET FAILED: there is no --base: the board's address is storeUrl in the board config (or BOARD_BASE_URL in the env file)"); return exit(1); }
  const flags = new Set(["--env", "--config", "--out"]);
  const id = argv.find((a, i) => !a.startsWith("--") && !flags.has(argv[i - 1]));
  const r = await getFile({ id, envFile: get("--env") ?? process.env.BOARD_ENV_FILE, configPath: get("--config") ?? process.env.BOARD_CONFIG, out: get("--out"), fetchImpl, settingsText });
  if (!r.ok) { err(`GET FAILED: ${r.reason}`); return exit(1); }
  out(`SAVED ${r.path} ${r.type} ${r.size}`);
  return exit(0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main(process.argv.slice(2));
