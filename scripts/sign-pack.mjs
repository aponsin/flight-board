// #C1474: Security's tool for signing a pack. The sign is the note on the pack's pin in refs/notes/pack (never refs/notes/security: that ref's SECURE notes sign commits, and a sign of
// another kind must not share it). The tool, not the signer's hands, writes the line:
//   node scripts/sign-pack.mjs safe <pcN> --folder <the pack folder> --repo <checkout> --deploy <64> --tree <64> --run <64> --steps <64> [--hooks <64>] [--land <64>] [--probes <64>] [--no-push]
//   node scripts/sign-pack.mjs unsafe <pcN> --folder <the pack folder> --repo <checkout> [--no-push]
// `safe`: the hashes are the ones Security checked by hand. The tool hashes the files in the folder ITSELF and refuses (writes nothing) when any differs from the hash given, when a hooks, landing or
// probe file exists that no hash was given for (or a hash is given for a file that does not exist), or when the pack's `from` is not the pin installed now (the newest pack with its .done marker).
// It appends the block "SAFE pack=… pin=… from=… deploy=… tree=… run=… steps=… hooks=… land=… probes=…" + "signed-by: Security" to the note (blocks stay in order; the newest for a pack wins).
// `unsafe` appends "UNSAFE pack=… pin=…" and withdraws the open ask. A sign is a RECORD, not proof of who wrote it: any process on this Mac can write a git note. What the owner's pasted line trusts is
// the hash in it, which runs only a file whose sha-256 matches; the collector re-hashes every file before it offers.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { safeLine } from "../worker/pack-offer.mjs";
import { packHashes, installedPin, PACK_NOTES } from "../collector/pack-offer.mjs";

export const PACK_REF = "refs/notes/pack";
const H64 = /^[0-9a-f]{64}$/, PACK = /^pc\d{1,6}$/;

// The block to append, or { refused: [reasons] }. `given` holds the hashes the signer passes; `folder` and the pin and installed pin are read here.
export function signBlock({ kind, pack, folder, given = {} }) {
  if (!PACK.test(pack ?? "")) return { refused: ["the pack is not named pc<number>"] };
  let pin;
  try { pin = /const SIGNED = "([0-9a-f]{40})"/.exec(readFileSync(join(folder, `board-store-deploy-${pack}.mjs`), "utf8"))?.[1]; } catch { /* below */ }
  if (!pin) return { refused: [`${pack} has no deploy file with a pin in the folder`] };
  if (kind === "unsafe") return { pin, text: `UNSAFE pack=${pack} pin=${pin}\nsigned-by: Security` };
  const from = installedPin(folder);
  if (!from) return { refused: ["no pack has been installed here yet: the first pack is by hand"] };
  const disk = packHashes(folder, pack), refused = [];
  const want = {};
  for (const k of ["deploy", "tree", "run", "steps"]) {
    if (!H64.test(given[k] ?? "")) refused.push(`${k}: no 64-hex hash given`);
    want[k] = given[k];
  }
  for (const k of ["hooks", "land", "probes"]) want[k] = given[k] === undefined ? "none" : given[k];
  for (const k of Object.keys(want)) {
    if (want[k] !== "none" && !H64.test(want[k])) refused.push(`${k}: not a 64-hex hash`);
    else if (disk[k] === null || (disk[k] === "none" && want[k] !== "none")) refused.push(`${k}: the file is missing`);
    else if (disk[k] !== want[k]) refused.push(`${k}: the file on disk hashes to ${disk[k]}, not the hash given`);
  }
  if (refused.length) return { refused };
  return { pin, text: `${safeLine({ pack, pin, from, ...want })}\nsigned-by: Security` };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2), kind = args[0], pack = args[1];
  const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
  const folder = opt("folder"), repo = opt("repo");
  const r = signBlock({ kind, pack, folder: folder ?? "", given: { deploy: opt("deploy"), tree: opt("tree"), run: opt("run"), steps: opt("steps"), hooks: opt("hooks"), land: opt("land"), probes: opt("probes") } });
  if (!["safe", "unsafe"].includes(kind) || !folder || !repo) { console.log("usage: sign-pack.mjs safe|unsafe <pcN> --folder <folder> --repo <checkout> ..."); process.exit(2); }
  if (r.refused) { console.log(`NOT SIGNED:\n- ${r.refused.join("\n- ")}`); process.exit(1); }
  const git = (a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(["notes", `--ref=${PACK_REF}`, "append", "-m", r.text, r.pin]);
  if (!args.includes("--no-push")) git(["push", "origin", `${PACK_REF}:${PACK_REF}`]);
  console.log(`${kind === "safe" ? "SIGNED" : "WITHDRAWN"} ${pack} at ${r.pin}`);
}
export { PACK_NOTES };
