// #C1474 (the owner, #T2340): a pack that is built and signed is offered to the owner for install by the program, with no word from Manager or Boardsmith. This is the collector's side: it reads the
// owner's pack folder and the repository, makes every check the Worker cannot (it sees no disk and no git), and only then posts the offer to /api/probe/pack-offer (probe credential, probeFetch).
// Nothing here runs anything on the owner's machine: the ask only holds the line he pastes, which runs a file only when its sha-256 matches the hash in the line.
//
//   waiting pack      the newest board-store-deploy-pc<n>.mjs that has no .done marker holding its pin (collector/pair-wait.mjs waitingPair)
//   installed pin     the pin of the newest pack that has its .done marker: what the owner's machine carries now
//   the sign          Security's note on the pin in refs/notes/pack (the collector's notes fetch puts it at refs/notes/flight-board/pack), read by worker/pack-offer.mjs signOf
// It offers only when ALL hold: the sign names this pack and pin and says SAFE (a later UNSAFE withdraws it and the open ask is called off); the sign's `from` is the installed pin; each file in
// the folder hashes (again, now) to the hash the sign carries, and a hooks, landing or probe file exists exactly when the sign gives its hash; the pin is on origin's main; every commit from..pin is
// signed SECURE by Security (a line note counts, as the landing counts it); and the commits name at least one #C number. A card id, a group name or a commit message is never sent: only numbers.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { signOf, packNumber, packOfferRefusal } from "../worker/pack-offer.mjs";
import { gatherFacts, roleUnsigned } from "../scripts/self-deploy-gate.mjs";
import { waitingPair } from "./pair-wait.mjs";

export const PACK_NOTES = "flight-board/pack", SECURITY_NOTES = "flight-board/security"; // where the collector's notes fetch keeps refs/notes/pack and refs/notes/security
const FULL = /^[0-9a-f]{40}$/;
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// The pin of the newest pack whose deploy step ran here (its .done holds its pin), or null.
export function installedPin(folder) {
  let names;
  try { names = readdirSync(folder); } catch { return null; }
  const ns = names.map((f) => /^board-store-deploy-pc(\d{1,6})\.mjs$/.exec(f)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => b - a);
  for (const n of ns) {
    try {
      const pin = /const SIGNED = "([0-9a-f]{40})"/.exec(readFileSync(join(folder, `board-store-deploy-pc${n}.mjs`), "utf8"))?.[1];
      if (pin && names.includes(`board-store-deploy-pc${n}.done`) && readFileSync(join(folder, `board-store-deploy-pc${n}.done`), "utf8").trim() === pin) return pin;
    } catch { /* not readable: not installed */ }
  }
  return null;
}

// The files a pack has in the folder and their hashes now: { deploy, tree, run, steps, hooks, land, probes } (a 64-hex, or "none" for the three optional steps that have no file).
export function packHashes(folder, pack) {
  const one = (f) => { try { return sha256(readFileSync(join(folder, f))); } catch { return null; } };
  const opt = (f) => (existsSync(join(folder, f)) ? one(f) : "none");
  return { deploy: one(`board-store-deploy-${pack}.mjs`), tree: one(`board-store-tree-${pack}.mjs`), run: one("board-deploy.mjs"), steps: one(`board-store-${pack}-steps.md`),
    hooks: opt(`board-store-hooks-${pack}.mjs`), land: opt(`board-store-land-${pack}.mjs`), probes: opt(`board-store-probes-${pack}.mjs`) };
}

// The #C numbers the commits name, from the subjects only (nothing else of a commit is read).
export const cardNumbers = (subjects) => [...new Set(subjects.flatMap((s) => [...String(s).matchAll(/#C(\d{1,7})\b/g)].map((m) => Number(m[1]))))].filter((n) => n >= 1).sort((a, b) => a - b);

// What to do now: { act: "offer", offer } | { act: "withdraw", withdraw } | { act: "none", why }. `git(args)` returns trimmed stdout or null on a failure; the folder is the owner's pack folder as a ~ path.
export function packOfferPlan({ folder, folderShown, git }) {
  const none = (why) => ({ act: "none", why });
  const waiting = waitingPair(folder);
  if (!waiting) return none("no pack waits for the install");
  const pack = `pc${waiting.n}`, pin = waiting.sha, installed = installedPin(folder);
  if (!installed) return none("no pack has been installed here yet: the first install is by hand");
  const note = git(["notes", `--ref=${PACK_NOTES}`, "show", pin]);
  const s = signOf(note ?? "", pack, pin);
  if (s.state === "withdrawn") return { act: "withdraw", withdraw: { kind: "withdraw", pack, pin } };
  if (s.state !== "safe") return none(`${pack} is not signed by Security yet`);
  const sign = s.sign, hashes = packHashes(folder, pack);
  // A file changed after the sign: nothing is offered and the open ask for this pack is called off.
  const changed = Object.keys(hashes).filter((k) => hashes[k] !== sign[k]);
  if (changed.length) return { act: "withdraw", withdraw: { kind: "withdraw", pack, pin }, why: `${pack}: ${changed.join(", ")} differ from the signed hash` };
  if (sign.from !== installed) return none(`${pack} is not built from the pin installed now`);
  if (git(["merge-base", "--is-ancestor", pin, "origin/main"]) === null) return none("the pin is not on origin's main");
  if (git(["merge-base", "--is-ancestor", sign.from, pin]) === null) return none("the pin does not descend from what is installed");
  // Every commit from..pin is signed SECURE (its own note or a line note over it), as the landing reads them. gatherFacts asks git for refs/notes/<name>; here the notes live under flight-board/.
  const quiet = (a) => git(a[0] === "notes" ? [a[0], a[1].replace(/^--ref=/, `--ref=flight-board/`), ...a.slice(2)] : a);
  const facts = gatherFacts({ commit: pin, current: sign.from, descends: true, quiet });
  const list = facts.range.map((r) => r.sha);
  if (!list.length) return none("the pack holds no commit");
  const covered = new Set(facts.range.filter((r) => r.covered.security).map((r) => r.sha));
  const un = roleUnsigned({ role: "security", list, notes: (c) => facts.range.find((r) => r.sha === c)?.notes ?? {}, covered });
  if (un.bad.length || un.bare.length) return none(`${un.bad.length + un.bare.length} commit(s) of the pack are not signed SECURE`);
  const subjects = (git(["log", "--format=%s", `${sign.from}..${pin}`]) ?? "").split("\n").filter(Boolean);
  const cards = cardNumbers(subjects);
  if (!cards.length) return none("the commits name no #C number (nothing to install by a card)");
  const offer = { kind: "offer", folder: folderShown, installed, cards, pack, pin, from: sign.from, deploy: sign.deploy, tree: sign.tree, run: sign.run, steps: sign.steps, hooks: sign.hooks, land: sign.land, probes: sign.probes };
  const bad = packOfferRefusal(offer, { on: true });
  return bad ? none(`the offer would be refused: ${bad.rule}`) : { act: "offer", offer };
}

// The waiting pack Security has not signed (no sign, or a withdrawn one): { pack } to wake Security for, else null. With the setting off, or no pack waiting, or no installed pack, null.
export function packUnsigned({ folder, repoPath, setting, git: gitImpl }) {
  if (!setting || typeof folder !== "string" || !folder || typeof repoPath !== "string" || !repoPath) return null;
  const waiting = waitingPair(folder);
  if (!waiting || !installedPin(folder)) return null;
  const git = gitImpl ?? ((args) => { try { return execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 8000 }).trim(); } catch { return null; } });
  const pack = `pc${waiting.n}`;
  return signOf(git(["notes", `--ref=${PACK_NOTES}`, "show", waiting.sha]) ?? "", pack, waiting.sha).state === "safe" ? null : { pack };
}

// The job: plan, then post. `post(path, body)` is probeFetch's POST. A refusal because the setting is off is quiet (it is the default); every other refusal is logged by its rule.
export async function packOfferJob({ folder, repoPath, home, post, log = () => {}, git: gitImpl }) {
  if (typeof folder !== "string" || !folder || typeof repoPath !== "string" || !repoPath) return { act: "none", why: "no pack folder or repository set" };
  const git = gitImpl ?? ((args) => { try { return execFileSync("git", ["-C", repoPath, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 8000 }).trim(); } catch { return null; } });
  const shown = home && folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
  const plan = packOfferPlan({ folder, folderShown: shown, git });
  if (plan.act === "none") return plan;
  if (plan.why) log(`pack offer: ${plan.why}`);
  const body = plan.act === "offer" ? plan.offer : plan.withdraw;
  const r = await post("/api/probe/pack-offer", body);
  if (r.ok) return { act: plan.act, posted: true };
  let rule = "";
  try { rule = String((await r.json())?.refused?.rule ?? ""); } catch { /* no body */ }
  if (rule !== "pack-offer-off") log(`pack offer: ${plan.act} refused (${r.status}${rule ? ` ${rule.replace(/[^a-z-]/g, "")}` : ""})`);
  return { act: plan.act, posted: false, rule };
}

export { packNumber, FULL };
