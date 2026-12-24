'use strict';
/* Flipping in WebKit, the engine of the Mac app and of Safari. WebKit decodes
   and draws differently from Chromium, so flip-speed.test.js says nothing
   about it.

   A worker is the finger: it presses j at exact times, whatever the page is
   doing, and each press is timed from then until its frame has been drawn.
   So a key that has to wait for other work counts as slow, too.

   Every machine checks what a press puts on screen: a ready picture, its
   thumbnail or an empty frame, never a photo still to be decoded. The time
   itself is checked on a Mac (the CI job "webkit-mac"), at Retina size. */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium, webkit } = require('playwright');
const { buildJpeg } = require('../fixture');

const BUDGET_MS = 50;
const TIMED = process.platform === 'darwin' || process.env.BRACKIT_TIMED === '1';
const BIN = process.env.BRACKIT_BIN || path.join(__dirname, '..', '..', 'src-tauri', 'target', 'release', process.platform === 'win32' ? 'brackit.exe' : 'brackit');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brackit-wks-'));
const card = path.join(tmp, 'card');
let browser;
let server;
let base;

test.before(async () => {
  // detailed scenes (grain): JPEGs as heavy as a camera's
  browser = await webkit.launch();
  const maker = process.env.BRACKIT_MAKER === 'webkit' ? browser : await chromium.launch();
  const page = await maker.newPage();
  const scenes = await page.evaluate(() => {
    const render = (w, h, s, q) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, `hsl(${s * 60},50%,65%)`);
      g.addColorStop(1, `hsl(${s * 60 + 90},40%,25%)`);
      x.fillStyle = g;
      x.fillRect(0, 0, w, h);
      const im = x.getImageData(0, 0, w, h);
      for (let i = 0; i < im.data.length; i += 4) {
        const n = (Math.random() - 0.5) * 34;
        im.data[i] += n;
        im.data[i + 1] += n;
        im.data[i + 2] += n;
      }
      x.putImageData(im, 0, 0);
      return c.toDataURL('image/jpeg', q).split(',')[1];
    };
    return [0, 1, 2, 3].map((s) => ({ prev: render(1920, 1280, s, 0.9), thumb: render(160, 107, s, 0.8) }));
  });
  await page.close();
  if (maker !== browser) await maker.close();
  const dir = path.join(card, 'DCIM', '100_FUJI');
  fs.mkdirSync(dir, { recursive: true });
  let n = 1;
  for (let s = 0; s < 60; s++) {
    const d = new Date(2026, 9, 1, 9, s, 0);
    for (let look = 0; look < 3; look++) {
      const f = path.join(dir, `DSCF${String(n++).padStart(4, '0')}.JPG`);
      const [prev, thumb] = [scenes[(s + look) % 4].prev, scenes[(s + look) % 4].thumb].map((x) => Buffer.from(x, 'base64'));
      fs.writeFileSync(f, buildJpeg({ dateTime: `2026:10:01 09:${String(s).padStart(2, '0')}:00`, filmMode: [0x600, 0x800, 0xb00][look] }, { image: prev, preview: prev, thumb }));
      fs.utimesSync(f, d, d);
    }
  }
  server = spawn(BIN, ['--serve', '--no-open', '--port', '0'], { env: { ...process.env, HOME: tmp, USERPROFILE: tmp } });
  base = await new Promise((resolve, reject) => {
    let o = '';
    server.stdout.on('data', (d) => {
      o += d;
      const m = o.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) resolve(`http://127.0.0.1:${m[1]}`);
    });
    setTimeout(() => reject(new Error('server did not start: ' + o)), 5000);
  });
});
test.after(async () => {
  if (browser) await browser.close();
  if (server) server.kill();
});

// Press `key` `presses` times, `gap` ms apart: [ms waited, ms handling, ms in all, what's shown]
const press = (page, key, presses, gap) =>
  page.evaluate(
    ([key, presses, gap]) =>
      new Promise((done) => {
        const now = () => performance.timeOrigin + performance.now();
        const finger = new Worker(
          URL.createObjectURL(
            new Blob([
              `onmessage = ({ data: { n, gap } }) => { const now = () => performance.timeOrigin + performance.now(); const t0 = now() + gap; let i = 0;
                const tick = () => { if (now() >= t0 + i * gap) { postMessage(now()); if (++i >= n) return; } setTimeout(tick, Math.max(0, Math.min(4, t0 + i * gap - now()))); }; tick(); };`,
            ])
          )
        );
        const out = [];
        finger.onmessage = ({ data: at }) => {
          const h0 = now();
          document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
          const h1 = now();
          const frames = S.solo ? [$('#solo-frame')] : [...document.querySelectorAll('#stage .frame')];
          const shown = frames.map((f) => {
            const c = f.firstElementChild;
            return !c ? 'nothing' : c.matches('.blank, .lowres') ? 'stand-in' : c.tagName === 'CANVAS' ? 'sharp' : 'photo';
          });
          requestAnimationFrame(() => {
            const m = new MessageChannel(); // runs after this frame is drawn
            m.port1.onmessage = () => {
              out.push([h0 - at, h1 - h0, now() - at, shown.join()]);
              if (out.length === presses) {
                finger.terminate();
                done(out);
              }
            };
            m.port2.postMessage(0);
          });
        };
        finger.postMessage({ n: presses, gap });
      }),
    [key, presses, gap]
  );

const slow = [];
// Up to five tries: on CI's small shared Macs another job can take the
// processor for a moment. Something slow in Brackit is slow every time.
async function within(name, flip, before, enforced = true) {
  let worst;
  for (let i = 0; i < (TIMED && enforced ? 5 : 1); i++) {
    if (before) await before();
    const presses = await flip();
    const ms = presses.map((x) => Math.round(x[2])).sort((a, b) => a - b);
    const sharp = presses.filter((x) => /^sharp(,sharp)*$/.test(x[3])).length;
    worst = presses.reduce((a, x) => (x[2] > a[2] ? x : a));
    const [w, h, t] = worst.map((x) => (typeof x === 'number' ? Math.round(x) : x));
    console.log(`  ${name}: median ${ms[ms.length >> 1]} ms · max ${ms.at(-1)} ms (waited ${w}, handling ${h}, drawing ${t - w - h}) · ${sharp} of ${ms.length} sharp at once`);
    assert.ok(!presses.some((x) => /photo|nothing/.test(x[3])), `${name}: a press put an undecoded photo, or nothing, on screen`);
    if (worst[2] <= BUDGET_MS) return;
  }
  if (enforced) slow.push(`${name} ${Math.round(worst[2])} ms`);
}

test('WebKit: every press of j or k shows something at once', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const wait = (ms) => page.waitForTimeout(ms);
  await page.goto(`${base}/?open=${encodeURIComponent(card)}`);
  await page.waitForSelector('#survey:not([hidden])');
  const open = (then) => async () => {
    if (await page.evaluate(() => $('#survey').hidden)) await page.evaluate(() => openFolder(S.lib.root));
    await page.waitForSelector('#survey:not([hidden])');
    await wait(500);
    await page.keyboard.press('Enter');
    await page.waitForSelector('#viewer:not([hidden])');
    await page.evaluate(() => ((S.idx = 0), render()));
    await then();
  };
  // Ready: every photo ahead is loaded and its picture made. How long that
  // takes after opening is reported, and mustn't get out of hand (it's all
  // computing: about 5 s on CI's Macs, which have few and slow processors).
  const ready = async () => {
    const took = await page.evaluate(async () => {
      const busy = () => inflight || queue.length || dispQueue.length || copying || TH.inflight || thDecoding;
      while (busy() || !displayCopy(previewUrl(S.view[1].photos[0]), S.view[1], S.view[1].photos[0])) await new Promise((r) => setTimeout(r, 20));
      return performance.now() - openedAt;
    });
    console.log(`  ready ${Math.round(took)} ms after opening`);
    if (TIMED) assert.ok(took < 12000, `took ${Math.round(took)} ms to get ready`);
  };
  // A card may take a moment to get ready; once it is, every press is quick.
  // (Before that the time is only reported. What a press shows is checked.)
  await within('just opened (no limit)', () => press(page, 'j', 8, 200), open(() => wait(250)), false);
  await within('opened and ready', () => press(page, 'j', 8, 200), open(ready));
  assert.equal(await page.evaluate(() => OFF_THREAD), true, 'pictures are made on workers');
  const from = (idx) => async () => {
    await page.evaluate((idx) => ((S.idx = idx), render()), idx);
    await wait(1200);
  };
  await within('looking', () => press(page, 'j', 10, 450), from(5));
  await within('brisk', () => press(page, 'j', 20, 150), from(15));
  await within('fast', () => press(page, 'k', 25, 60), from(50));
  // held, let go, and on: as quick as before
  await within('after holding j', () => press(page, 'j', 8, 200), async () => {
    await from(10)();
    for (let i = 0; i < 8; i++) await page.keyboard.down('j');
    await page.keyboard.up('j');
    await wait(1200);
  });
  await page.evaluate(() => openSolo(1));
  await within('large view', () => press(page, 'k', 16, 200), from(40));
  await within('large view, fast', () => press(page, 'j', 20, 60), from(10));
  // and once you stop, it's sharp
  await page.waitForFunction(() => $('#solo-frame canvas.ready:not(.lowres)'), null, { timeout: 5000 });
  assert.deepEqual(errors, []);
  if (TIMED) assert.deepEqual(slow, [], `over ${BUDGET_MS} ms in every try`);
  await page.close();
});
