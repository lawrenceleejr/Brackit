# Changelog

## Unreleased

**Flipping**
- Every press of a flip key shows something at once, in the Mac app too: the
  sharp picture if it's ready, else a small one, and the sharp one follows. A
  press used to wait while three photos were decoded, for up to a second just
  after opening a card. Decoding, cropping and levels now run in the
  background.
- Holding `j`, `k`, `↑` or `↓` and letting go left Brackit thinking the key was
  still held, and flipping stayed slow until you used `←` or `→`.

**Days done with**
- On the card screen, each day's bar shows how much of it was exported, and
  days you're likely done with are marked: something was exported, no pick is
  waiting, and nothing was shot after your last export. `D` marks a day done,
  or not done, by hand.
- `X` cleans done days off the card. Nothing is ticked for you; it looks for
  each exported photo's copy in your export folders, shows every shot that has
  none, asks you to type the number of files, checks everything again, and can
  be undone for a minute.

**Apple Photos** (Mac app)
- `P` on the picks screen exports to Apple Photos instead of a folder, with
  crops, levels and the camera data as in a folder; a RAW goes in with its
  JPEG as one picture. Brackit may only add pictures, not look at your library.

## 0.1.2

**Fixes**
- Photos recovered from a formatted card (by PhotoRec or a recovery app) are
  stacked as looks of one shot again: the files lose the camera's names and
  folders, so a bracket is now also known by its capture time, camera and
  film simulations alone.
- Flipping stays within its budget in Chrome on a busy computer: photos are
  decoded at screen size off the main thread, never in the frame a key
  press waits for.
- The window could stay blank, or photos stop loading, now and then: when
  several requests came at once, one could be left waiting.
- The first flips after opening a card are as quick as the rest: photos still
  loading at that moment never got their screen-size copies.
- The Levels panel keeps its place: it moved a little when its numbers grew,
  and the points with it.
- Opening a look in the large view and closing it again could leave that
  look blank among the three.

**Brackit Lite**
- The first screen and the list of keys show which build it is: the version
  and the commit.

## 0.1.1

**Levels**
- `V` (or Levels in a look's caption) opens levels for the look in the large
  view: its histogram with black, grey and white points under it. The photo,
  the histogram and the clipping warnings follow as you drag; the panel says
  how much clips at each end. Exported like a crop (re-encoded with the
  camera's metadata kept), in the desktop app and in Brackit Lite. Levels are
  per look; straighten and crop stay shared by the bracket.

**Brackit Lite**
- A web version at lawrenceleejr.github.io/Brackit/lite/: nothing to
  install, on iPhone and iPad (with a card reader) or any computer. It reads
  the photos with the desktop app's own code, compiled to WebAssembly, and
  uploads nothing. Exports go to the share sheet (Save to Photos / Files), a
  folder (Chrome, Edge) or Downloads. Works offline from the home screen.
- Touch: swipe to flip, tap a look to pick it, double-tap to see it large. On
  an upright phone the three looks stack in a column.
- Deleting from the card, ejecting and the Library stay in the desktop app.

**Made for the keyboard**
- Every step now has a key: the start screen (`1`–`9` open a card, `O` a
  folder, `/` type a path), the date chooser (`←` `→` a day, `⇧` widens,
  `[` `]` folders), the crop tool (arrows move, `−` `+` resize, `1`–`6`
  aspect), picks (`R` RAW, `D` folder, `X` clear unpicked looks), the library
  filters (`⇧1`–`5`, `⇧P`, `T`, `[` `]`) and the menu (`M`, `↑` `↓` `Enter`).
- Flip forward with `→`, `↓` or `j` and back with `←`, `↑` or `k`, wherever
  you move through photos. Clipping warnings moved from `J` to `W`; in the
  large view `1` `2` `3` switch looks.
- The crop tool starts at the photo's original aspect ratio.
- Buttons show their keys, a reminder of the main keys sits under the photos
  until your first pick, and `?` is now a grouped sheet of every key.

**Fixes**
- Photos with a greyscale image embedded (an iPhone's HDR gain map) showed in
  black and white: the preview is now always a colour image, or the photo
  itself.
- In Safari and the Mac app, pictures are drawn the moment they're shown,
  never blank for an instant.
- In the large view by touch, a tap goes back to the looks, a double tap
  zooms, and there's a ×.

## 0.1.0

The first public release.

**Picking**
- Film simulation brackets side by side (row or two-over-one), labelled with
  the simulation from the camera's metadata. Single shots and videos too.
- `1` `2` `3` pick a look, `⌘`/`Ctrl` + number keeps more than one, `0`
  unpicks. `E` exports, optionally with RAW files.
- Flipping stays under 50 ms per key press (checked in CI): embedded
  thumbnails and previews, batched and prefetched; originals only on a pause.

**Looking closely**
- Large view (`Space`) at full resolution, actual pixels (`Z`), loupe (`` ` ``),
  histogram (`H`), clipping overlay (`J`), focus point and faces (`A`),
  camera settings and film recipe plus every metadata tag (`I`).
- Straighten and crop (`C`), applied to the exported copy only.

**Cards and folders**
- Open a folder, a range of days or "new since last import".
- After export, delete the looks you didn't pick; delete any set from the card
  (`⌘⌫`), with 10 seconds to undo; eject the card (`⌘E`).
- Library (`L`) of the export folder: folders, days, 0–5 stars (in-camera
  ratings included), flags, filters, recipe, move to Trash.

**Everywhere**
- macOS (Apple silicon and Intel), Windows and Linux apps of a few MB, plus a
  terminal/browser mode. Nothing leaves your computer.
