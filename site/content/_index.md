---
title: Brackit
---

I shoot a Fujifilm X100VI with **film simulation bracketing** turned on. Every
time I press the shutter I get three JPEGs of the same frame, each with a
different film simulation. Then I'd sit in Finder flipping between three
almost identical files, trying to decide which one I liked. For hundreds of
photos.

Brackit does that one job. It finds the three looks of each shot on the SD
card, puts them next to each other with the simulation's name underneath, and
lets me keep the one I want with a single key. Then it copies my picks off the
card and leaves the rest.

I vibe coded it on the Shinkansen from Kanazawa to Tokyo, after one too many
evenings of flipping through stacks of triple JPEGs. I made it for myself, but
if you bracket film simulations too, you'll probably find it useful.

## Made for the keyboard

The whole thing works without the mouse: choosing the card and the days,
flipping, picking, looking closely, cropping, exporting, clearing the card and
ejecting it. One hand on the arrows, the other on 1, 2 and 3. That is what
makes a few hundred shots go quickly. Every button in the app shows its key,
and <kbd>?</kbd> lists them all.

<dl class="keys">
  <dt><kbd>←</kbd> <kbd>→</kbd></dt><dd>previous or next shot (or <kbd>↑</kbd> <kbd>↓</kbd>, or <kbd>k</kbd> <kbd>j</kbd>)</dd>
  <dt><kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd></dt><dd>keep that look (<kbd>⌘</kbd> + number to keep more than one)</dd>
  <dt><kbd>Space</kbd></dt><dd>the pick full screen</dd>
  <dt><kbd>Z</kbd> <kbd>`</kbd> <kbd>H</kbd> <kbd>W</kbd></dt><dd>actual pixels, loupe, histogram, clipping</dd>
  <dt><kbd>C</kbd></dt><dd>straighten and crop</dd>
  <dt><kbd>E</kbd></dt><dd>copy the picks off the card</dd>
  <dt><kbd>⌘</kbd> <kbd>⌫</kbd></dt><dd>delete a shot from the card (with undo)</dd>
  <dt><kbd>⌘</kbd> <kbd>E</kbd></dt><dd>eject</dd>
</dl>

## How it works

1. Put the card in and open Brackit. Pick a folder or a few days, or just the
   shots that are new since last time.
2. Flip through with the arrow keys. Press **1**, **2** or **3** to pick a look.
3. Press **Space** to see the pick full screen, at full resolution.
4. Press **E** to copy your picks to a folder. Optionally the RAW files too.

Afterwards it can delete the looks you didn't pick from the card, and eject it.
It also marks the days you're likely done with, and can clean them off the card.
It asks several times first, and shows you every shot that has no copy.

It's quick because it never opens the full photos just to show them. Every
Fujifilm JPEG already contains a small thumbnail and a screen-sized preview,
and Brackit shows those. The 40 megapixel original only loads when you stop
on a photo to look closely.

<figure class="shot inline">
  <img src="img/inspect.jpg" width="1440" height="900" loading="lazy"
       alt="A single look full screen, with the camera settings and film recipe listed in the corner">
  <figcaption>Press I for the settings and film recipe the camera recorded.</figcaption>
</figure>

## For looking closely

- A loupe, actual-pixels zoom and a histogram.
- Clipping warnings: red where highlights are blown, blue where shadows are
  crushed.
- The focus point and any detected faces, as the camera recorded them.
- The film recipe: simulation, grain, Color Chrome, white balance shift,
  dynamic range, tone, and every other tag in the file.
- Straighten and crop, and levels (black, grey and white points over the
  histogram), applied to the exported copy. The card itself is never changed.

## Brackit Lite

[Brackit Lite](lite/) is the same thing in a web browser, for when you're away
from your computer, or on a computer where you can't install anything. On an
iPhone or iPad, put the card in a card reader, open Lite in Safari and choose
the photos from the card. Exports go to Photos or Files through the share
sheet; in Chrome or Edge on a computer they go straight into a folder. Add it
to your home screen and it opens like an app, without a connection too.

It reads the photos with the same code as the desktop app, and nothing leaves
your device. What it can't do is change the card: deleting the looks you
didn't pick, ejecting, and the library of your export folder are only in the
desktop app.

There's also a library for the export folder, with 0–5 stars, a flag, and
filters by simulation. It runs on macOS, Windows and Linux, works offline,
and doesn't upload anything anywhere.
