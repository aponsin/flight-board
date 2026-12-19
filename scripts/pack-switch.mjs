#!/usr/bin/env node
// #C1476: the switch for the pack offer (#C1474). The owner pastes ONE signed line to turn it on, another to turn it off; he never edits a file.
//   node pack-switch.mjs on  --config <board.config.json>   sets ops.packOfferOn to 1
//   node pack-switch.mjs off --config <board.config.json>   sets ops.packOfferOn to 0
// It changes that one key and nothing else, keeps a backup of the file first (board.config.json.before-packoffer-<time>), prints what it did, and does nothing at all when the key already has the value.
// It refuses, changing nothing, when it cannot be sure it will change only that key: the file does not read as JSON, is not laid out the way JSON.stringify writes it (two spaces, one trailing newline),
// or `ops` is something other than an object. --config is required: the line the owner pastes names his own file.
import { realpathSync, copyFileSync, readFileSync, renameSync, statSync, writeFileSync, chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const KEY = "packOfferOn";
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

// Returns { ok, changed, message, backup? }. Never throws for a file it should refuse: ok is false and the file is as it was.
export function packSwitch({ action, configPath, now = Date.now() }) {
  const refuse = (why) => ({ ok: false, changed: false, message: `Nothing changed: ${why}` });
  if (action !== "on" && action !== "off") return refuse("say on or off");
  const want = action === "on" ? 1 : 0;
  let text;
  try { text = readFileSync(configPath, "utf8"); } catch { return refuse(`${configPath} could not be read`); }
  let cfg;
  try { cfg = JSON.parse(text); } catch { return refuse(`${configPath} is not valid JSON`); }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return refuse("the config is not an object");
  if (JSON.stringify(cfg, null, 2) + "\n" !== text) return refuse("the config is not laid out the way this tool would write it (two-space JSON and one final newline), so it cannot promise to change only one setting");
  if (cfg.ops !== undefined && (cfg.ops === null || typeof cfg.ops !== "object" || Array.isArray(cfg.ops))) return refuse("ops in the config is not an object");
  const now1 = cfg.ops?.[KEY];
  if (now1 === want) return { ok: true, changed: false, message: `Already ${action}: ${KEY} is ${want} in ${configPath}. Nothing changed.` };
  const next = { ...cfg, ops: { ...(cfg.ops ?? {}), [KEY]: want } };
  const out = JSON.stringify(next, null, 2) + "\n";
  // Only the one key may differ: the new file read back, with that key put as it was, must be exactly the old file.
  const back = JSON.parse(out);
  if (now1 === undefined) { delete back.ops[KEY]; if (cfg.ops === undefined) delete back.ops; } else back.ops[KEY] = now1;
  if (JSON.stringify(back, null, 2) + "\n" !== text) return refuse("the new file would differ in more than one setting");
  const backup = `${configPath}.before-packoffer-${stamp(now)}`;
  const tmp = `${configPath}.tmp-${process.pid}`;
  try {
    copyFileSync(configPath, backup);
    writeFileSync(tmp, out, { mode: statSync(configPath).mode & 0o777 });
    chmodSync(tmp, statSync(configPath).mode & 0o777);
    renameSync(tmp, configPath);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to remove */ }
    return refuse(`the file could not be written (${e?.code ?? "error"}); the config is as it was`);
  }
  return { ok: true, changed: true, backup, message: `Pack offer ${action === "on" ? "ON" : "OFF"}: set ${KEY} from ${now1 === undefined ? "its default (0)" : now1} to ${want} in ${configPath}. Nothing else in the file changed. Backup of the old file: ${backup}${action === "on" ? "" : ". Asks already open stay until answered; no new pack is offered."}` };
}

export function main(argv, { log = console.log, now = Date.now() } = {}) {
  const action = argv[0], i = argv.indexOf("--config");
  const configPath = i >= 0 ? argv[i + 1] : undefined;
  if (!configPath) { log("Nothing changed: say which file with --config <path to board.config.json>."); return 64; }
  const r = packSwitch({ action, configPath, now });
  log(r.message);
  return r.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exit(main(process.argv.slice(2)));
