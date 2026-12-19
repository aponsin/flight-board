// #C1474 (the owner, #T2340: everything that is ready is offered to him for install): the pure rules of the install ask the PROGRAM posts. Imports nothing, so the Worker, the
// collector and Security's signing tool read one reading of the sign line.
//
// A pack is signed by Security as a note on the pack's pin commit, in its own ref (refs/notes/pack, never refs/notes/security: that one holds the SECURE note the landing needs):
//   SAFE pack=pc155 pin=<40> from=<40> deploy=<64> tree=<64> run=<64> steps=<64> hooks=<64|none> land=<64|none> probes=<64|none>
//   signed-by: Security
// Exactly these fields in this order and nothing else on the line. A later line `UNSAFE pack=pc155 pin=<40>` (also followed by signed-by: Security) withdraws it; the newest block for a
// pack wins. A sign is a record on this Mac, not proof of who wrote it: any agent here can write a git note. What stops a wrong install is the line the owner pastes, which runs a file
// only when its sha-256 matches the hash written in the line itself. The collector hashes the files on disk again before it offers anything; the Worker cannot see git, the steps file or the
// disk, so it trusts the collector for those checks and checks only the shape and the order here (DATA.md, the pack offer).
export const PACK_NOTE_REF = "refs/notes/pack";
export const PROGRAM = "Program"; // the name the page shows for the asks the program makes; reserved: no role may ask, post or write as it
const H40 = "[0-9a-f]{40}", H64 = "[0-9a-f]{64}", OPT = `(?:${H64}|none)`;
export const SIGN_FIELDS = ["pack", "pin", "from", "deploy", "tree", "run", "steps", "hooks", "land", "probes"];
const SAFE = new RegExp(`^SAFE pack=(pc\\d{1,6}) pin=(${H40}) from=(${H40}) deploy=(${H64}) tree=(${H64}) run=(${H64}) steps=(${H64}) hooks=(${OPT}) land=(${OPT}) probes=(${OPT})$`);
const UNSAFE = new RegExp(`^UNSAFE pack=(pc\\d{1,6}) pin=(${H40})$`);

// The fields of one SAFE line, or null when anything differs: a field wrong, missing, extra, out of order, upper case, or the line followed by more on the same line.
export function parseSafe(line) {
  const m = SAFE.exec(String(line ?? ""));
  return m ? Object.fromEntries(SIGN_FIELDS.map((k, i) => [k, m[i + 1]])) : null;
}
export const parseUnsafe = (line) => { const m = UNSAFE.exec(String(line ?? "")); return m ? { pack: m[1], pin: m[2] } : null; };
export const safeLine = (f) => `SAFE ${SIGN_FIELDS.map((k) => `${k}=${f[k]}`).join(" ")}`;

// What a pack's note says about pack `pack` at `pin`: { state: "safe", sign } | { state: "withdrawn" } | { state: "none" }. The note is blocks separated by a blank line, read newest last.
// A block is exactly the tool's two lines: a sign line (SAFE ... or UNSAFE pack=... pin=...) and `signed-by: Security`. Such a block for THIS pack and pin decides (a later one beats an earlier one);
// such a block for ANOTHER pack or pin says nothing about this one (pc22 never withdraws pc2; a rebuilt pack at the same tip has two). Anything else is not a sign: an unknown word, another spelling,
// lower case, extra spaces, a reason, free text, a missing or other signer, a wrong field, a third line. It counts AGAINST the pack (withdrawn), never toward SAFE. An empty note is no note.
export function signOf(noteText, pack, pin) {
  let out = { state: "none" };
  for (const block of String(noteText ?? "").split(/\r?\n[ \t\r]*\r?\n/)) {
    if (block.trim() === "") continue;
    const lines = block.replace(/^[\r\n]+|[\r\n]+$/g, "").split("\n");
    const tool = lines.length === 2 && lines[1] === "signed-by: Security" ? lines[0] : null;
    const s = tool === null ? null : parseSafe(tool);
    const u = tool === null || s ? null : parseUnsafe(tool);
    if (s) { if (s.pack === pack && s.pin === pin) out = { state: "safe", sign: s }; continue; }
    if (u) { if (u.pack === pack && u.pin === pin) out = { state: "withdrawn" }; continue; }
    out = { state: "withdrawn" };
  }
  return out;
}

// ---- the offer: what the collector sends the Worker ----
const FOLDER = /^~\/[A-Za-z0-9._][A-Za-z0-9._/-]{0,78}$/;
const NUMS = (a) => Array.isArray(a) && a.length >= 1 && a.length <= 40 && a.every((n) => Number.isInteger(n) && n >= 1 && n <= 9999999) && new Set(a).size === a.length;
const OFFER_KEYS = ["kind", "folder", "installed", "cards", "kept", "restart", ...SIGN_FIELDS];
// kept: the numbers of the packs whose deploy step ran here (their .done marker): the ask of such a pack is never called off by a later pack, because a step it carried (hooks, landing, probes) may not have run yet.
const KEPT = (a, n) => Array.isArray(a) && a.length <= 20 && a.every((k) => Number.isInteger(k) && k >= 0 && k < n) && new Set(a).size === a.length;
const WITHDRAW_KEYS = ["kind", "pack", "pin", "why"];
export const WITHDRAW_WHY = { sign: "Security withdrew its sign of this pack.", changed: "A file of this pack changed after Security signed it.", replaced: "A newer pack was installed here by hand: this one is not to be installed." };
export const packNumber = (pack) => Number(/^pc(\d{1,6})$/.exec(String(pack))?.[1]);

// null, or { rule, detail } for an offer the Worker will not take. `kind` is "offer" or "withdraw". Details never echo a value the caller wrote: a field is named, never printed.
export function packOfferRefusal(o, { on }) {
  const refuse = (rule, detail) => ({ rule, detail });
  if (!o || typeof o !== "object" || Array.isArray(o)) return refuse("pack-offer-shape", "an object");
  if (o.kind === "withdraw") {
    const extra = Object.keys(o).filter((k) => !WITHDRAW_KEYS.includes(k));
    if (extra.length) return refuse("pack-offer-shape", `a withdrawal has ${WITHDRAW_KEYS.join(", ")} and nothing else`);
    if (!/^pc\d{1,6}$/.test(o.pack ?? "") || !new RegExp(`^${H40}$`).test(o.pin ?? "")) return refuse("pack-offer-shape", "pack is pc<n>, pin is 40 lower-case hex");
    if (o.why !== undefined && !Object.hasOwn(WITHDRAW_WHY, o.why)) return refuse("pack-offer-shape", "why is sign, changed or replaced");
    return null;
  }
  // The setting gates what is OFFERED. A withdrawal (above) always goes through: switching the program off must never leave an ask open that Security has withdrawn.
  if (!on) return refuse("pack-offer-off", "the pack offer is switched off (the packOfferOn setting is 0)");
  if (o.kind !== "offer") return refuse("pack-offer-shape", "kind is offer or withdraw");
  const extra = Object.keys(o).filter((k) => !OFFER_KEYS.includes(k));
  if (extra.length) return refuse("pack-offer-shape", `an offer has ${OFFER_KEYS.join(", ")} and nothing else`);
  const sign = parseSafe(safeLine(Object.fromEntries(SIGN_FIELDS.map((k) => [k, o[k]]))));
  if (!sign) return refuse("pack-offer-shape", `${SIGN_FIELDS.join(", ")} must be exactly the fields of Security's sign line, each in its own shape`);
  if (!FOLDER.test(o.folder ?? "") || o.folder.includes("..")) return refuse("pack-offer-shape", "folder is a path under ~/ made of letters, digits and . _ / -");
  if (!new RegExp(`^${H40}$`).test(o.installed ?? "")) return refuse("pack-offer-shape", "installed is the 40-hex pin that is installed now");
  if (o.installed !== o.from) return refuse("pack-offer-not-from-installed", "the pack must be built from the pin that is installed now (from), so nothing an earlier pack carried is skipped");
  if (o.pin === o.from) return refuse("pack-offer-shape", "pin and from are the same commit: nothing to install");
  if (!NUMS(o.cards)) return refuse("pack-offer-shape", "cards is 1 to 40 different #C numbers");
  if (typeof o.restart !== "boolean") return refuse("pack-offer-shape", "restart is true or false");
  if (!KEPT(o.kept, packNumber(o.pack))) return refuse("pack-offer-shape", "kept is up to 20 different pack numbers below this pack's");
  return null;
}

// What the owner reads: the title (only #C numbers and the pack number are ever printed; card ids and group names are words an agent chose) and the lines he pastes.
export const installTitle = (o) => `Install pack ${o.pack} (${o.cards.length <= 6 ? [...o.cards].sort((a, b) => a - b).map((n) => `#C${n}`).join(", ") : `${o.cards.length} cards`})`;
const step = (folder, file, hash, run) => `if [ "$(shasum -a 256 ${folder}/${file} | cut -c1-64)" = ${hash} ]; then ${run}; else echo 'CHECK FAILED: ${file} is not the signed file. Paste this line to Manager.'; fi`;
// #C1477 (Checker 2's F15): the two lines that say whether the app must be restarted. Whether it must can change while the same pack is offered (he runs an earlier pack's hooks line, so the commit the hooks run
// moves), so the comparison that decides "this is the same pack" leaves exactly these lines out (commandsCore): a change in them corrects the open ask once, it is not another pack.
export const RESTART_YES = "echo 'Now quit the app and open it again: hooks load when a session starts.'";
export const RESTART_NO = "echo 'No restart needed: this pack changes no file a session has loaded. Ignore the last words of the hooks line above if they tell you to restart.'";
export const commandsCore = (commands) => (Array.isArray(commands) ? commands.filter((c) => c !== RESTART_YES && c !== RESTART_NO) : commands);
export function installCommands(o) {
  const f = o.folder, n = o.pack;
  const out = [step(f, "board-deploy.mjs", o.run, `node ${f}/board-deploy.mjs ${n} ${o.deploy} ${o.tree}`)];
  // The steps the one command leaves by hand, in the order the steps file gives them (hooks, then the landing job, then the probe jobs), each only with its own signed hash.
  // The hooks step prints its own restart words; they are true only when a hook file changed (restart), otherwise the line after it says so.
  if (o.hooks !== "none") out.push(step(f, `board-store-hooks-${n}.mjs`, o.hooks, `node ${f}/board-store-hooks-${n}.mjs`), o.restart ? RESTART_YES : RESTART_NO);
  if (o.land !== "none") out.push(step(f, `board-store-land-${n}.mjs`, o.land, `node ${f}/board-store-land-${n}.mjs`));
  if (o.probes !== "none") out.push(step(f, `board-store-probes-${n}.mjs`, o.probes, `node ${f}/board-store-probes-${n}.mjs`));
  return out;
}
