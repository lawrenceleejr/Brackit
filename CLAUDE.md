# Brackit — notes for working on this repo

Brackit reviews Fujifilm film-simulation brackets: a Rust server
(`src-tauri/`) reads SD cards and serves a plain HTML/CSS/JS UI (`web/`,
embedded into the binary), wrapped in a Tauri window. See README.md.

## Build and test

```bash
npm run build:cli      # terminal-only binary used by the tests
npm test               # server tests (black-box, synthetic Fuji JPEGs)
npm run test:ui        # flip-speed test in headless Chromium (see below)
```

`npm start` serves the UI in a browser. `npm run app` runs the Tauri app.

```bash
npm run lite           # build Brackit Lite into build/lite and serve it
npm run test:lite      # Lite vs the desktop server on one card (part of test:ui)
```

## Flipping must stay instant: 50 ms budget

Pressing an arrow key must visibly change the screen within **50 ms**, every
time: on a warm card, on a cold slow card, and with the key held down.
Anything slower feels sluggish.

- `test/ui/flip-speed.test.js` enforces this with the browser's Event
  Timing API (key event → next paint). It runs in CI (`ui` job).
- **Run `npm run test:ui` before pushing any change to `web/app.js`
  rendering, image loading, layout, keyboard handling or CSS that affects
  the viewer.** If it fails, fix the regression rather than raising the
  budget.
- **The Mac app is WebKit, not Chromium.** `test/ui/webkit-speed.test.js` times
  presses there, from the moment the key goes down; the budget is enforced on
  a Mac (CI job `webkit-mac`, up to three tries per scenario because those
  machines are shared), once a card just opened is ready (everything ahead
  loaded and made). Until then the time is only reported, and so is how long
  getting ready took. Elsewhere it checks what a press puts on screen.
- How the budget is met: **a key press only puts ready pictures on screen**:
  the display-size copy (`displayCopy`, `bigReady`), else the header thumbnail,
  else an empty frame (`.blank`). Never a preview or original `<img>`, which
  would be decoded while the press waits. Sharp pictures are made by
  `picture()` on workers (decode, crop, scale, levels), what's on screen first,
  and swapped in when done. Thumbnails are decoded ahead a few at a time.
  Renders are coalesced to one per frame while a key is held (`holdFlip`;
  every key in `FLIP_KEYS` must also end it).

## Layout

- `src-tauri/src/`: `server.rs` (HTTP API), `library.rs` (scan, grouping,
  RAW matching), `jpeg.rs` (EXIF / MakerNote / MPF parsing, metadata dump),
  `cleanup.rs` (what cleaning up days would delete, and whether copies exist),
  `photos_app.rs` (Mac app: adding to Apple Photos, add-only permission),
  `gui.rs` (Tauri window + Mac menu bar), `main.rs` (CLI / `--serve`).
- `web/`: `app.js` (viewer, picks, export, survey, menu), `tools.js` (loupe,
  clipping, annotations), `library.js` (export-folder Library), `cleanup.js` (done days, clean-up), plus
  `index.html` / `style.css`. Embedded into the binary at build time.
- `site/`: the Hugo website (deployed by `.github/workflows/pages.yml`).
- **Brackit Lite** (the web version, at `/lite/` on the website): the same
  `web/` page plus `web/lite.js`, which answers every `/api` request in the
  browser from picked files, and `src-tauri/src/jpeg.rs` compiled to
  WebAssembly (`lite/wasm`, via its `*_buf` functions). Built by
  `scripts/build-lite.mjs`. Code in `web/` must keep working there: images
  loaded with `fetch` work as is; anything that sets an `/api` URL as a
  `src` directly goes through `mediaUrl()`. Desktop-only features check
  `LITE` and hide with `.full-only`; Lite-only bits use `.lite-only`.
- `test/`: server tests and the UI flip-speed test.

## Rules the code relies on

- **The API only accepts changes from Brackit's own page.** Every non-GET
  request must send `X-Brackit: 1` (the `api()` helper does); a foreign
  `Origin` is refused. Keep it that way for any new endpoint.
- **Photo ids are stable hashes** of path + size + time; never index-based.
- **Exports write `.name.partial` and rename**; "already there" means name,
  size and time all match.

## Conventions

- The photos are the content: minimal chrome, one accent colour (amber =
  picked), Tufte-style data displays (no chart junk).
- Never modify files on the card except through the delete-with-undo path.
- **Cleaning up days** (`/api/cleanup/plan`, then `/api/cleanup`) deletes only the
  plan last looked at: the numbers shown come back with the request, and the
  server checks files, copies and waiting picks again. A copy counts only if
  it's found off the card at that moment. Never tick days for the user, or skip
  a step. `test/cleanup.test.js` and `test/ui/cleanup.test.js` check.
- **Edits** (`S.edits[key]`): `{ angle, crop, aspect, levels? }`. Straighten
  and crop are shared by a bracket's looks, levels are per look. Code that
  draws crops uses `cropOf(p)`; `editOf(p)` (any edit) decides re-encoding on
  export. Change edits with `setEdit` so one never wipes the other.
- **Levels on screen are pixels made ahead, never a filter while flipping**
  (in software rendering a CSS/SVG filter on a big picture blows the 50 ms
  budget): `levelledThumb` (tiny, in the key press), everything sharp by
  `picture()` on a worker. Such canvases carry
  `data-baked` so histogram, clipping and loupe don't apply levels twice.
  While dragging in the Levels panel the photo is a WebGL canvas
  (`levelsGL`: the table as a 256×1 texture), updated at most once a frame
  (`scheduleLevels`); the SVG filter (`showLevels`, `#lv-live`) is only the
  fallback without WebGL. `bakeLevels` applies them on export.
- **Pictures go on screen decoded and drawn at once:** images load with
  `decoding="async"`, but anything put in a frame passes `onScreen()` (or
  `showLevels`, which calls it) to switch to "sync" in WebKit. Otherwise
  WebKit (Safari, iPhone, the Mac app) paints it later, blank or half-done
  (grey on iPhone), and copies inherit the setting. Only WebKit: in Chromium
  "sync" makes the paint wait and blows the flip budget.
  `test/ui/webkit.test.js` checks.
- **Apple Photos** is the destination `photos:` (`PHOTOS`), not a folder:
  anything that needs a folder uses `folderDest()`. Tests set
  `BRACKIT_TEST_PHOTOS` to a folder that stands in for it. To type-check the
  Mac code on Linux: `cargo check --target aarch64-apple-darwin` with stub
  `CC_`/`AR_aarch64_apple_darwin`.
- Every tool needs a key and an entry in the Menu (`MENU` in `web/app.js`)
  and in the Mac menu bar (`src-tauri/src/gui.rs`).
