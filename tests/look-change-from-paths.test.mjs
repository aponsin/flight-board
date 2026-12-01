// #C1442 (11-30: #C1439 changed two site videos under assets/ on a card made without look_change, Designer was never sent the tip,
// and only Release's dry run caught the missing LOOK-OK at ship; the second time after #C1422): the dispatch already picks the
// design review from the paths a READY tip changed (#C897, collector/review-paths.mjs), whatever the card's look_change says. What
// was missing was the paths: the design list named only the style sheets, fonts and two render files, while ship asks for LOOK-OK
// on everything a visitor sees (the render code, every file under assets/, a site's photos). These tests pin that a tip changing a
// site video, on a card with look_change false, gets a Designer turn once the design list covers what ship covers. Real git;
// fictional repository, paths and names.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fullConfig } from "../scripts/config.mjs";
import { cardState } from "../collector/state.mjs";
import { turnsOf } from "../collector/store-dispatch.mjs";
import { reviewPathsErrors, pathPhases } from "../collector/review-paths.mjs";

const T0 = 1_790_000_000;
const NOTES = { language: "refs/notes/linguist", design: "refs/notes/designer", checker: "refs/notes/checker", security: "refs/notes/security" };
const PHASES = [["plan", "Plan"], ["build", "Build"], ["test", "Test"], ["language", "Linguist"], ["design", "Design"], ["checker", "Checker"], ["security", "Security"], ["ship", "Ship"], ["live", "Live"]];
const SKIPS = [{ phase: "security", unlessLevel: "Full" }, { phase: "language", whenFalse: "customerText" }, { phase: "design", unlessTrue: "lookChange" }];
// Ship's rule for LOOK-OK, as path patterns: the render code, every file under assets/, a site's or an example's photos. Read from the
// doc the owner's config change is made from, so the list the tests hold is the list that goes live.
const DOC = readFileSync(new URL("../docs/review-paths-design.md", import.meta.url), "utf8");
const SHIP_LOOK = JSON.parse(DOC.match(/```json\n([\s\S]*?)\n```/)[1]).design;
const APPLY = DOC.match(/```sh\nnode -e '([^']*)' board\.config\.json\n```/)?.[1];
// The narrow list that let #C1439 through: style sheets, fonts and two render files.
const NARROW_LOOK = ["assets/css/**", "assets/*.css", "lib/render/themes.js", "lib/render/admin-css.js", "assets/fonts/**"];
const VIDEO = "assets/main/video/home-es.mp4";

function scratch(design) {
  const table = { language: ["lib/core/labels.js"], design, security: ["worker/**"] };
  const cfg = fullConfig({ owner: "Sam", phases: PHASES, skips: SKIPS, collector: { repoPath: "/x", notes: NOTES, reviewPaths: table } });
  const dir = mkdtempSync(join(tmpdir(), "fb-look-"));
  const work = join(dir, "repo"), bare = join(dir, "origin.git");
  const g = (args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_COMMITTER_DATE: `${T0} +0000`, GIT_AUTHOR_DATE: `${T0} +0000` } });
  execFileSync("git", ["init", "-q", "--bare", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  g(["config", "user.email", "t@example.com"]); g(["config", "user.name", "T"]); g(["remote", "add", "origin", bare]);
  writeFileSync(join(work, "base.md"), "start\n"); g(["add", "-A"]); g(["commit", "-qm", "start"]);
  const read = (card, files) => {
    g(["checkout", "-qb", card.id]);
    for (const f of files) { mkdirSync(dirname(join(work, f)), { recursive: true }); writeFileSync(join(work, f), `${card.id}\n`); }
    const msg = `Work\n\nBoard-Id: ${card.id}`;
    g(["add", "-A"]); g(["commit", "-qm", msg]);
    const sha = g(["rev-parse", "HEAD"]).trim();
    g(["checkout", "-q", "main"]); g(["push", "-q", "--all", "-f", "origin"]); g(["fetch", "-q", "--prune", "origin"]);
    const repo = { git: (args) => g(args), remote: "origin", main: "main", notes: NOTES, live: null, versionPattern: null, reviewPaths: table, tips: [{ branch: "main", sha: "x", at: T0, message: "" }, { branch: `origin/${card.id}`, sha, at: (T0 + 10) * 1000, message: msg }] };
    return cardState({ phase: "plan", num: 1442, ...card }, repo, cfg, T0 * 1000);
  };
  return { read };
}
const roles = (card, st) => turnsOf({ id: card.id, owner_role: "Builder", review_level: "Quick" }, st).map((t) => t.role);

test("a READY tip changing a site video, on a card with look_change false, gets a Designer turn (#C1439)", () => {
  const card = { id: "spanish-videos", level: "Quick", lookChange: false, customerText: false };
  const st = scratch(SHIP_LOOK).read(card, [VIDEO, "CHANGELOG.md"]);
  assert.deepEqual(st.waitingFor, ["design", "checker"], "the video asks for the design review whatever the card's flag says");
  assert.deepEqual(roles(card, st), ["Designer"], "the design phase comes first, so the dispatch sends the tip to Designer");
});

test("every kind of file ship asks LOOK-OK for raises Designer: render code, any file under assets/, a site's photos", () => {
  const s = scratch(SHIP_LOOK);
  for (const [id, f] of [["render", "lib/render/home.js"], ["script", "assets/main/app.js"], ["image", "assets/learn/img/step.webp"], ["photo", "sites/some-shop/photos/front.jpg"], ["example", "docs/examples/a-shop/photos/van.jpg"]]) {
    assert.deepEqual(s.read({ id, level: "Quick", lookChange: false }, [f]).waitingFor, ["design", "checker"], f);
  }
  assert.deepEqual(s.read({ id: "code-only", level: "Quick", lookChange: false }, ["lib/core/rating.js"]).waitingFor, ["checker"], "code a visitor does not see stays without Designer");
});

test("the doc's list: the four patterns, well formed, covering every path the old list did", () => {
  assert.deepEqual(SHIP_LOOK, ["assets/**", "lib/render/**", "sites/*/photos/**", "docs/examples/*/photos/**"]);
  assert.deepEqual(reviewPathsErrors({ design: SHIP_LOOK }, Object.keys(NOTES)), []);
  for (const f of ["assets/css/site.css", "assets/main.css", "lib/render/themes.js", "lib/render/admin-css.js", "assets/fonts/a.woff2"]) {
    assert.ok(pathPhases({ design: NARROW_LOOK }, [f]).has("design"), `the old list had ${f}`);
    assert.ok(pathPhases({ design: SHIP_LOOK }, [f]).has("design"), `the new list keeps ${f}`);
  }
});

test("the doc's Terminal line sets exactly that list on a copy of a config, keeps a backup and leaves every other field alone", () => {
  assert.ok(APPLY, "the doc carries one node -e line for the board folder's board.config.json");
  const dir = mkdtempSync(join(tmpdir(), "fb-look-apply-")), f = join(dir, "board.config.json");
  const before = { title: "T", collector: { repoPath: "/x", reviewPaths: { language: ["sites/**"], design: NARROW_LOOK, security: ["worker/**"] } } };
  writeFileSync(f, JSON.stringify(before, null, 2) + "\n");
  execFileSync(process.execPath, ["-e", APPLY, f]);
  const after = JSON.parse(readFileSync(f, "utf8"));
  assert.deepEqual(after.collector.reviewPaths.design, SHIP_LOOK, "the line and the JSON block say the same list");
  assert.deepEqual({ ...after, collector: { ...after.collector, reviewPaths: { ...after.collector.reviewPaths, design: NARROW_LOOK } } }, before);
  assert.ok(existsSync(`${f}.before-c1442`));
  assert.deepEqual(JSON.parse(readFileSync(`${f}.before-c1442`, "utf8")), before);
});

test("the cause: with only the style sheets and fonts on the design list, the same video tip skips Designer", () => {
  const card = { id: "spanish-videos-narrow", level: "Quick", lookChange: false, customerText: false };
  const st = scratch(NARROW_LOOK).read(card, [VIDEO]);
  assert.deepEqual(st.waitingFor, ["checker"]);
  assert.deepEqual(roles(card, st), ["Checker"]);
});
