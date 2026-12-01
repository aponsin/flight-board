# The team's repository: which paths need Designer's look (#C1442)

The dispatch picks the design review from the paths a READY tip changed (#C897, `collector/review-paths.mjs`), whatever the card's `look_change` says: the
design review is gated on a card flag, so the team's `reviewPaths.design` list both raises and lowers it. #C1439 (two Spanish site videos under `assets/`) and
#C1422 went without Designer because that list named only the style sheets, the fonts and two render files, while ship asks for Designer's LOOK-OK on
everything a visitor or the admin sees (`needsLook` in the team repository's `scripts/lib/ship.mjs`): the render code, every file under `assets/` (markup,
CSS, scripts, fonts, images, videos), and a site's or an example's photos.

The owner's config carries the list as `collector.reviewPaths.design`, the same rule as ship's, as path patterns:

```json
{ "design": ["assets/**", "lib/render/**", "sites/*/photos/**", "docs/examples/*/photos/**"] }
```

It replaces `assets/css/**`, `assets/*.css`, `lib/render/themes.js`, `lib/render/admin-css.js` and `assets/fonts/**`, which it covers.

Two differences from ship, both known: ship leaves out `lib/render/*-copy.js` (words only, Linguist's), which a path pattern cannot leave out, so Designer
is also sent those (an extra look, never a missed one); and ship asks for Designer when a site's data file changes its `look` field, which a path cannot
say, so that case still rests on the card's `look_change` (and on ship's own check at release).

Applied by the owner in Terminal, in the board folder (the one `board.config.json` is in); a backup of the live file is kept beside it as
`board.config.json.before-c1442`:

```sh
node -e 'const fs=require("fs"),f=process.argv[1];fs.copyFileSync(f,f+".before-c1442");const c=JSON.parse(fs.readFileSync(f,"utf8"));c.collector.reviewPaths.design=["assets/**","lib/render/**","sites/*/photos/**","docs/examples/*/photos/**"];fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n")' board.config.json
```

`tests/look-change-from-paths.test.mjs` holds this list against the engine (a site video on a card with `look_change` false gets a Designer turn) and checks
that the JSON block and the Terminal line above both say the same four patterns.
