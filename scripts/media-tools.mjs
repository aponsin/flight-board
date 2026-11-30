// #C1433 / #C1434: what the Mac uses to make a voice note's words, a video's stills and a HEIC picture's JPEG, and whether it can
// make them now. Imports nothing of the board, so scripts/media-text.mjs and the probe's dispatch job (collector/media-kick.mjs) read
// the same paths without importing each other.
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

export const TOOLS = { ffmpeg: "/opt/homebrew/bin/ffmpeg", ffprobe: "/opt/homebrew/bin/ffprobe", whisper: "/opt/homebrew/bin/whisper-cli", sips: "/usr/bin/sips" };
// The model the owner's install step puts here (ggml-small: about 490 MB, many languages, quick on Apple silicon).
export const MODEL = join(userInfo().homedir, ".flight-board", "whisper", "ggml-small.bin");
export const kindOf = (type) => (type === "image/heic" ? "picture" : /^video\//.test(type) ? "video" : /^audio\//.test(type) ? "audio" : null);

// Whether this Mac can make something of a file of `type` now: a HEIC picture needs sips (every Mac has it); a voice note or video
// needs ffmpeg, whisper-cli and its model (the owner's install step). Returns null when it can, else why it waits.
export function waitsFor(type, { exists = existsSync, tools = TOOLS, model = MODEL } = {}) {
  const kind = kindOf(type);
  if (!kind) return "not a voice note, video or HEIC picture";
  if (kind === "picture") return exists(tools.sips) ? null : `no sips at ${tools.sips}`;
  if (!exists(tools.whisper)) return "whisper.cpp is not installed (the owner's install step)";
  if (!exists(model)) return `no whisper model at ${model}`;
  if (!exists(tools.ffmpeg)) return `no ffmpeg at ${tools.ffmpeg}`;
  return null;
}
