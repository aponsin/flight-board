// The file store (#C726 C1, board parity): the old page's attachments and an ask's screenshots, behind the Worker.
// Bytes in R2 (env.FILES, key = id), the list in D1 (migration 0010: files, file_links). A file is written once and never
// changed; its id is random (24 bytes, base64url), so a URL cannot be guessed and can be cached for good.
//
// Who writes: the owner through POST /api/files (the page's assets.upload), an agent through the file_put tool, and (#C1056) a local script with the probe's
// token through POST /api/probe/file (scripts/put-file.mjs: a file on the Mac that no model has to carry as base64). Who reads:
// anyone past the Worker's Access check, at GET /_blob/<id>, served with the type it was stored as, never sniffed, and in a
// sandbox (a stored file can never run as a page of this Worker).
//
// The page's Attach, paste and drop stay off until the answer and message hooks are in: the shim's FILES_ON (compat-shim.mjs)
// is false until then, so no upload is made that a refused answer would leave unlinked.
//
// Hooks for the store and the compatibility view (Boardsmith adds them, one line each):
//   board-store readView      files: await readFiles(db, asks)                 (and in the tag's content)
//   compat-view compatView    applyFiles(collections, view)                    (after waiting and messages are built)
//   compat-write answer       filesRefusal(db, r.files) before answerAsk; linkFiles(db, now, "answer", id, ids) after it
//   compat-write message      the same with "message" and the message's id, for data.assets
//   board-store createAsk     screenshotsRefusal(db, ask.screenshots) next to askRefusal
//   compat-shim               FILES_ON = true, in the same change as the two compat-write hooks
// Everything below that reads only its arguments is pure and tested in Node.

// #C1433: iPhone pictures (HEIC), video (MP4, MOV) and audio (M4A, MP3, WAV) too (the owner's B in the board thread).
export const MEDIA_TYPES = ["video/mp4", "video/quicktime", "audio/mp4", "audio/mpeg", "audio/wav"];
export const FILE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "application/pdf", "text/plain", "text/markdown", "text/csv", "application/json", ...MEDIA_TYPES];
// One file sent as raw bytes (POST /api/files/raw): 90 MB, under the Worker's 100 MB request limit, with no base64 to grow it.
export const MAX_FILE_BYTES = 90 * 1024 * 1024;
// One file sent as base64 inside JSON (POST /api/files, file_put, POST /api/probe/file): 15 MB, as before, since base64 grows it by a third.
export const MAX_JSON_FILE_BYTES = 15 * 1024 * 1024;
// The store's whole size; past it a new upload is refused ("quota"). 8 GB: about 90 full-size videos, under R2's 10 GB free tier.
export const MAX_TOTAL_BYTES = 8 * 1024 ** 3;
export const MAX_FILES_PER_SEND = 10;
// Uploads in 24 hours (#C727): a looping agent or a leaked connector secret cannot fill the store. The owner's own: 1 GB, about eleven
// full-size videos a day. All agents and the probe together: 200 MB, as before (they store pictures, text and a video's frames).
export const MAX_DAY_BYTES_OWNER = 1024 ** 3;
export const MAX_DAY_BYTES_AGENTS = 200 * 1024 * 1024;
// A JSON request body bigger than one file in base64 plus its JSON is refused before it is read (the Worker has 128 MB);
// a raw upload's body is the file itself, so its own cap is MAX_FILE_BYTES.
export const MAX_BODY_BYTES = Math.ceil(MAX_JSON_FILE_BYTES / 3) * 4 + 64 * 1024;
export const RAW_PATH = "/api/files/raw";
// #C1440 (agent-attaches-media): an agent's video or voice-over on the Mac, sent raw with the probe's token by scripts/put-file.mjs.
// Probe only and MEDIA_TYPES only (pictures and text keep the JSON route), so its 90 MB body is the one other raw exception.
export const PROBE_RAW_PATH = "/api/probe/file-raw";
export const bodyCap = (path) => (path === RAW_PATH || path === PROBE_RAW_PATH ? MAX_FILE_BYTES : MAX_BODY_BYTES);
export const ID = /^[A-Za-z0-9_-]{16,64}$/;
const IMAGE = /^image\//;
// What /_blob shows in place (a picture, a player); anything else is a download.
const INLINE = /^(image|audio|video)\//;
export const isMedia = (type) => MEDIA_TYPES.includes(type);

const refusal = (rule, detail) => ({ rule, detail: String(detail ?? "").slice(0, 200) });
const startsWith = (b, sig, at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

const HEIC_BRANDS = ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"];
const MP4_BRANDS = ["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash"];
const M4A_BRANDS = ["M4A ", "M4B ", "mp42", "isom", "iso2"];
const ftyp = (b, brands) => startsWith(b, ascii("ftyp"), 4) && brands.some((x) => startsWith(b, ascii(x), 8));

// The first bytes must say what the type says: a file named .png that is really HTML is refused, not stored.
export function sniffRefusal(type, b) {
  const ok = {
    "image/png": () => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    "image/jpeg": () => startsWith(b, [0xff, 0xd8, 0xff]),
    "image/gif": () => startsWith(b, ascii("GIF87a")) || startsWith(b, ascii("GIF89a")),
    "image/webp": () => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8),
    "application/pdf": () => startsWith(b, ascii("%PDF-")),
    // #C1433. HEIC, MP4, MOV and M4A are ISO media files: "ftyp" at byte 4, then a brand that says which.
    "image/heic": () => ftyp(b, HEIC_BRANDS),
    "video/mp4": () => ftyp(b, MP4_BRANDS),
    // A MOV says "qt  "; an old one opens with a plain atom instead of ftyp.
    "video/quicktime": () => ftyp(b, ["qt  "]) || ["moov", "mdat", "wide", "free", "skip", "pnot"].some((a) => startsWith(b, ascii(a), 4)),
    "audio/mp4": () => ftyp(b, M4A_BRANDS),
    // An MP3 opens with its ID3 tag or with a frame's sync bits (eleven ones); a JPEG's FF D8 does not have them.
    "audio/mpeg": () => startsWith(b, ascii("ID3")) || (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
    "audio/wav": () => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WAVE"), 8),
  }[type];
  if (ok) return ok() ? null : refusal("file-content", `the bytes are not ${type}`);
  // Text kinds: valid UTF-8 with no NUL byte. They are served as text with nosniff and a sandbox, so markup in them stays text.
  if (b.includes(0)) return refusal("file-content", `a ${type} file has a NUL byte`);
  try { new TextDecoder("utf-8", { fatal: true }).decode(b); } catch { return refusal("file-content", `a ${type} file is not UTF-8 text`); }
  return null;
}

// A file's name as stored: no control characters, no bidi controls (a name can't read reversed: Checker's LOW on #C726), no path,
// at most 200 characters.
// Cut by code point and with lone surrogates dropped, so the name is always well-formed text (encodeURIComponent never throws on it).
export function cleanName(name) {
  const s = String(name ?? "").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "").replace(/[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g, "").split(/[\\/]/).pop().trim();
  return Array.from(s).slice(0, 200).join("").trim() || "file";
}

export function decodeBase64(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function newFileId() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_");
}

const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");

// Store one file. `data` is base64 text (the JSON routes and the tool), at most MAX_JSON_FILE_BYTES; `raw` is the bytes
// themselves (#C1433: POST /api/files/raw), at most MAX_FILE_BYTES. Refusals are logged through `refuse`
// (the store's own, passed in so this module does not import the store) and returned; nothing is half-stored.
export async function putFile({ db, bucket, now, who, refuse }, { name, type, data, raw } = {}) {
  const no = (r) => refuse(db, now, r, null, who);
  if (!bucket) return no(refusal("file-store-off", "this Worker has no file store bound"));
  if (!FILE_TYPES.includes(type)) return no(refusal("file-type", String(type).slice(0, 60)));
  const isRaw = raw instanceof Uint8Array;
  let bytes = raw;
  if (!isRaw) {
    // A base64 text more than a third over the limit is refused before it is decoded.
    if (typeof data !== "string" || data.length > Math.ceil(MAX_JSON_FILE_BYTES / 3) * 4 + 4) return no(refusal("file-too-large", `over ${MAX_JSON_FILE_BYTES} bytes as base64: send it raw`));
    bytes = decodeBase64(data);
    if (!bytes) return no(refusal("file-shape", "data is base64"));
  }
  if (!bytes.length) return no(refusal("file-empty", cleanName(name)));
  if (bytes.length > (isRaw ? MAX_FILE_BYTES : MAX_JSON_FILE_BYTES)) return no(refusal("file-too-large", `${bytes.length} bytes`));
  const bad = sniffRefusal(type, bytes);
  if (bad) return no(bad);
  const total = (await db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM files").first()).n;
  if (total + bytes.length > MAX_TOTAL_BYTES) return no(refusal("file-quota", "the board's file store is full"));
  // Two daily caps (Security's LOW on #C726): the owner's own, and one for all the agents together, so a leaked connector secret
  // can't multiply the cap by naming each role in turn.
  const owner = who === "owner";
  const mine = (await db.prepare(`SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE added_by ${owner ? "=" : "<>"} 'owner' AND added_at > ?`).bind(now - 864e5).first()).n;
  if (mine + bytes.length > (owner ? MAX_DAY_BYTES_OWNER : MAX_DAY_BYTES_AGENTS)) return no(refusal("file-quota-daily", `${owner ? "the owner" : "the agents together"} stored ${mine} bytes in the last 24 hours`));
  const id = newFileId(), file = cleanName(name);
  const sha256 = hex(await crypto.subtle.digest("SHA-256", bytes));
  await bucket.put(id, bytes, { httpMetadata: { contentType: type } });
  try {
    await db.prepare("INSERT INTO files (id, name, type, size, sha256, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(id, file, type, bytes.length, sha256, String(who), now).run();
  } catch (e) {
    await bucket.delete(id).catch(() => {});
    throw e;
  }
  return { ok: true, id, name: file, contentType: type, sizeBytes: bytes.length };
}

// A Range header's one span over a file of `size` bytes (#C1433: Safari plays a video only from a server that answers ranges):
// { offset, length }, null when there is no header or it asks for several spans (the whole file is sent), or "unsatisfiable".
export function parseRange(header, size) {
  if (header == null || header === "") return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let start, end;
  if (m[1] === "") { const n = Number(m[2]); if (n === 0) return "unsatisfiable"; start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return "unsatisfiable"; // end is at most size - 1, so a start at or past the end is here too
  return { offset: start, length: end - start + 1 };
}

// GET /_blob/<id>: the stored bytes with their stored type. Pictures, audio and video show in place; any other kind is a download.
// The sandbox and default-src 'none' mean a file opened on its own can run nothing and load nothing.
export async function fileResponse(db, bucket, id, range = null) {
  const none = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  if (!ID.test(id ?? "") || !bucket) return none();
  const meta = await db.prepare("SELECT id, name, type, size FROM files WHERE id = ?").bind(id).first();
  if (!meta) return none();
  const span = parseRange(range, meta.size);
  if (span === "unsatisfiable") return new Response(null, { status: 416, headers: { "content-range": `bytes */${meta.size}`, "cache-control": "no-store" } });
  const obj = await bucket.get(id, span ? { range: span } : undefined);
  if (!obj) return none();
  const ascii = meta.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const disposition = `${INLINE.test(meta.type) ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(meta.name)}`;
  return new Response(obj.body, {
    status: span ? 206 : 200,
    headers: {
      "content-type": meta.type.startsWith("text/") ? `${meta.type}; charset=utf-8` : meta.type,
      "content-length": String(span ? span.length : meta.size),
      ...(span ? { "content-range": `bytes ${span.offset}-${span.offset + span.length - 1}/${meta.size}` } : {}),
      "accept-ranges": "bytes",
      "content-disposition": disposition,
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "referrer-policy": "no-referrer",
      "cache-control": "private, max-age=31536000, immutable",
    },
  });
}

// The old page's file list on an answer or a message: [{id, name, type, size}], at most ten, every id a stored file.
// Returns { ids } or { refused }. Only the ids are kept: name, type and size are the store's, never the page's.
export async function filesRefusal(db, files) {
  if (files === undefined) return { ids: [] };
  if (!Array.isArray(files) || files.length > MAX_FILES_PER_SEND) return { refused: refusal("files-shape", `a list of at most ${MAX_FILES_PER_SEND}`) };
  const ids = files.map((f) => (f && typeof f === "object" ? f.id : f));
  if (!ids.every((id) => typeof id === "string" && ID.test(id)) || new Set(ids).size !== ids.length) return { refused: refusal("files-shape", "each file is a stored file's id, once") };
  for (const id of ids) if (!(await db.prepare("SELECT 1 AS x FROM files WHERE id = ?").bind(id).first())) return { refused: refusal("file-unknown", id) };
  return { ids };
}

// #C1433: what agents can read of a voice note, a video or an iPhone picture. The Mac (scripts/media-text.mjs, with the probe's own
// token) turns each one the owner sent into a transcript (whisper.cpp), a few still frames (ffmpeg) or, for HEIC, one JPEG copy
// (sips), and gives them back here; read_inbox and the view carry them beside the file. Stored in file_derived (migration 0042):
// the transcript's text in the row itself, each frame a stored JPEG. "failed" says why nothing came, so it is not tried again.
export const DERIVE_TYPES = [...MEDIA_TYPES, "image/heic"];
export const TRANSCRIPT_MAX = 60000;
export const FRAMES_MAX = 6;
export const FRAME_MAX_BYTES = 2 * 1024 * 1024;
const DERIVE_DAYS = 7;
const inList = (xs) => xs.map((x) => `'${x}'`).join(", ");
// The probe may read a file's bytes only while it waits for this: a voice note, video or HEIC picture the owner sent with a reply
// or a message in the last week, with nothing derived from it yet. Never any other file.
const PENDING = `f.type IN (${inList(DERIVE_TYPES)}) AND f.added_by = 'owner' AND f.added_at > ? AND EXISTS (SELECT 1 FROM file_links l WHERE l.file_id = f.id) AND NOT EXISTS (SELECT 1 FROM file_derived d WHERE d.source_id = f.id)`;
export async function pendingMedia(db, now, limit = 5) {
  return (await db.prepare(`SELECT f.id, f.name, f.type, f.size FROM files f WHERE ${PENDING} ORDER BY f.added_at, f.id LIMIT ?`).bind(now - DERIVE_DAYS * 864e5, limit).all()).results;
}
export async function isPendingMedia(db, now, id) {
  if (!ID.test(id ?? "")) return null;
  return await db.prepare(`SELECT f.id, f.name, f.type, f.size FROM files f WHERE f.id = ? AND ${PENDING}`).bind(id, now - DERIVE_DAYS * 864e5).first();
}

// #C1438 (agent-fetches-attachment: on 11-30 the owner attached two MP3s for a site's videos and no agent could get the bytes): the probe may
// read a file to save it on the Mac (scripts/get-file.mjs) only when the owner added it, attached it to a message or a reply, in the last
// SAVE_DAYS days, asked for by its id. Never an agent's file, a file nothing links to, or an older one; the probe still cannot list files.
const SAVE_DAYS = 30;
export const SAVE_COMMAND = "node scripts/get-file.mjs --config <the board config> --env <the probe's env file>";
export async function ownerAttachment(db, now, id) {
  if (!ID.test(id ?? "")) return null;
  return await db.prepare("SELECT f.id, f.name, f.type, f.size, f.sha256 FROM files f WHERE f.id = ? AND f.added_by = 'owner' AND f.added_at > ? AND EXISTS (SELECT 1 FROM file_links l WHERE l.file_id = f.id)").bind(id, now - SAVE_DAYS * 864e5).first();
}

// The Mac's result for one pending file: { transcript?: text, frames?: [base64 JPEG], failed?: why }. Frames are stored with
// putFile's own rules (type sniffed, the agents' daily cap); the rows go in one batch, so a file is derived whole or not at all.
export async function putDerived(ctx, id, body) {
  const { db, now, who, refuse } = ctx;
  const no = (r) => refuse(db, now, r, null, who);
  const src = await isPendingMedia(db, now, id);
  if (!src) return no(refusal("media-not-pending", String(id).slice(0, 64)));
  const b = body && typeof body === "object" ? body : {};
  const failed = typeof b.failed === "string" ? b.failed.trim().slice(0, 200) : "";
  const transcript = typeof b.transcript === "string" ? b.transcript.trim() : "";
  const frames = b.frames === undefined ? [] : b.frames;
  if (!Array.isArray(frames) || frames.length > FRAMES_MAX || !frames.every((x) => typeof x === "string")) return no(refusal("media-shape", `frames: a list of at most ${FRAMES_MAX} base64 JPEGs`));
  if (transcript.length > TRANSCRIPT_MAX) return no(refusal("media-shape", `a transcript of at most ${TRANSCRIPT_MAX} characters`));
  if (!failed && !transcript && !frames.length) return no(refusal("media-shape", "a transcript, frames, or failed: why"));
  // #C1437 (Checker 2's M14): the decoded size, to the byte, so a still one byte over 2 MB is refused here and not only at putFile's 15 MB.
  const decoded = (x) => Math.floor((x.length * 3) / 4) - (x.endsWith("==") ? 2 : x.endsWith("=") ? 1 : 0);
  if (frames.some((x) => decoded(x) > FRAME_MAX_BYTES)) return no(refusal("file-too-large", `a frame over ${FRAME_MAX_BYTES} bytes`));
  const base = src.name.replace(/\.[A-Za-z0-9]{1,5}$/, "");
  const ids = [];
  // #C1437 (Security's INFO 4 on #C1433): frames stored for a result that is then not kept (a later frame refused, or a second run for
  // the same file losing the race on file_derived's key) are removed again, so no stored still is left that nothing links to.
  const drop = async () => { for (const f of ids) { await ctx.bucket.delete(f).catch(() => {}); await db.prepare("DELETE FROM files WHERE id = ?").bind(f).run(); } };
  for (const [n, data] of frames.entries()) {
    const r = await putFile(ctx, { name: `${base} frame ${n + 1}.jpg`, type: "image/jpeg", data });
    if (!r.ok) { await drop(); return r; }
    ids.push(r.id);
  }
  const row = (kind, pos, fileId, text) => db.prepare("INSERT INTO file_derived (source_id, kind, pos, file_id, text, at) VALUES (?, ?, ?, ?, ?, ?)").bind(id, kind, pos, fileId, text, now);
  try {
    await db.batch([
      ...(failed ? [row("failed", 0, null, failed)] : []),
      ...(transcript ? [row("transcript", 0, null, transcript)] : []),
      ...ids.map((f, n) => row("frame", n, f, null)),
    ]);
  } catch (e) {
    await drop();
    if (await db.prepare("SELECT 1 AS x FROM file_derived WHERE source_id = ?").bind(id).first()) return no(refusal("media-not-pending", String(id).slice(0, 64)));
    throw e;
  }
  return { ok: true, id, frames: ids, transcript: transcript.length, ...(failed ? { failed } : {}) };
}

// What was derived from these files: Map id -> { transcript?, frames: [{ id, fetch }], failed? }; a voice note, video or HEIC
// picture with no row yet reads { pending: true }. Chunks of 90 ids stay under D1's 100 binds.
export async function derivedFor(db, files) {
  const out = new Map();
  const want = files.filter((f) => DERIVE_TYPES.includes(f.type)).map((f) => f.id);
  for (const id of want) out.set(id, { pending: true });
  for (let i = 0; i < want.length; i += 90) {
    const part = want.slice(i, i + 90);
    const rows = (await db.prepare(`SELECT source_id, kind, pos, file_id, text FROM file_derived WHERE source_id IN (${part.map(() => "?").join(", ")}) ORDER BY source_id, kind, pos`).bind(...part).all()).results;
    for (const r of rows) {
      const d = out.get(r.source_id);
      delete d.pending;
      if (r.kind === "transcript") d.transcript = r.text;
      else if (r.kind === "failed") d.failed = r.text;
      else (d.frames ??= []).push({ id: r.file_id, fetch: `/_blob/${r.file_id}` });
    }
  }
  return out;
}

export async function linkFiles(db, now, kind, refId, ids) {
  if (!ids?.length) return;
  await db.batch(ids.map((id, pos) => db.prepare("INSERT OR IGNORE INTO file_links (file_id, ref_kind, ref_id, pos, at) VALUES (?, ?, ?, ?, ?)").bind(id, kind, refId, pos, now)));
}

// An ask's screenshots: each a stored image's id, then optionally the option it shows and a label:
//   "<id>", "<id> label", "<id> A: label"   (A to D: the Decision option the picture sits beside)
export function parseShot(s) {
  const m = /^\s*([A-Za-z0-9_-]{16,64})(?:\s+(?:([A-D]):\s*)?(.*))?$/s.exec(String(s ?? ""));
  return m ? { id: m[1], option: m[2] ?? "", label: (m[3] ?? "").trim().slice(0, 200) } : null;
}
export async function screenshotsRefusal(db, list) {
  if (list === undefined) return null;
  if (!Array.isArray(list) || list.length > 8) return refusal("screenshots-shape", "a list of at most 8");
  for (const s of list) {
    const p = parseShot(s);
    if (!p) return refusal("screenshots-shape", `"<file id>", "<file id> label" or "<file id> A: label", not ${String(s).slice(0, 40)}`);
    const f = await db.prepare("SELECT type FROM files WHERE id = ?").bind(p.id).first();
    if (!f) return refusal("file-unknown", p.id);
    if (!IMAGE.test(f.type)) return refusal("screenshots-shape", `${p.id} is ${f.type}, not an image`);
  }
  return null;
}

// What the view needs: every link with its file, and the stored images the asks' screenshots name.
export async function readFiles(db, asks = [], messages = []) {
  const links = (await db.prepare("SELECT l.ref_kind, l.ref_id, l.pos, f.id, f.name, f.type, f.size FROM file_links l JOIN files f ON f.id = l.file_id ORDER BY l.ref_kind, l.ref_id, l.pos").all()).results;
  const want = new Set();
  for (const a of asks) { let b; try { b = JSON.parse(a.body); } catch { continue; } for (const s of Array.isArray(b?.screenshots) ? b.screenshots : []) { const p = parseShot(s); if (p) want.add(p.id); } }
  // #C936: the pictures an agent's message carries (messages.screenshots, a JSON list) are read the same way.
  for (const m of messages) { let l; try { l = JSON.parse(m.screenshots); } catch { continue; } for (const s of Array.isArray(l) ? l : []) { const p = parseShot(s); if (p) want.add(p.id); } }
  const images = [];
  const ids = [...want];
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    images.push(...(await db.prepare(`SELECT id, name, type, size FROM files WHERE type LIKE 'image/%' AND id IN (${part.map(() => "?").join(", ")})`).bind(...part).all()).results);
  }
  // #C1433: a voice note's or a video's transcript rides on its link, so the page can show it under the player.
  const derived = await derivedFor(db, links);
  for (const l of links) { const t = derived.get(l.id)?.transcript; if (t) l.transcript = t; }
  return { links, images };
}

// Pure: the old page's fields from the view's files. waiting[].response.files, waiting[].images, messages[].assets.
export function applyFiles(collections, view) {
  const files = view?.files;
  if (!files) return collections;
  const byRef = {};
  for (const l of files.links ?? []) (byRef[`${l.ref_kind}:${l.ref_id}`] ??= []).push({ id: l.id, name: l.name, type: l.type, size: l.size, ...(l.transcript ? { transcript: l.transcript } : {}) });
  const images = new Set((files.images ?? []).map((f) => f.id));
  const asks = Object.fromEntries((view.asks ?? []).map((a) => [a.id, a]));
  for (const w of collections.waiting ?? []) {
    const sent = byRef[`answer:${w.id}`];
    if (sent && w.response) w.response.files = sent;
    let body;
    try { body = JSON.parse(asks[w.id]?.body ?? "{}"); } catch { body = {}; }
    const shots = (Array.isArray(body.screenshots) ? body.screenshots : []).map(parseShot).filter((p) => p && images.has(p.id));
    if (shots.length) w.images = shots.map((p) => ({ url: `/_blob/${p.id}`, label: p.label, ...(p.option ? { option: p.option } : {}) }));
  }
  for (const m of collections.messages ?? []) {
    const sent = byRef[`message:${m.id}`]; if (sent) m.assets = sent;
    // #C936: an agent's message with screenshots: the same images list an ask has ({ url, label, option? }), only stored images.
    if (m.screenshots !== undefined) {
      const shots = (Array.isArray(m.screenshots) ? m.screenshots : []).map(parseShot).filter((p) => p && images.has(p.id));
      if (shots.length) m.images = shots.map((p) => ({ url: `/_blob/${p.id}`, label: p.label, ...(p.option ? { option: p.option } : {}) }));
      delete m.screenshots;
    }
  }
  return collections;
}
