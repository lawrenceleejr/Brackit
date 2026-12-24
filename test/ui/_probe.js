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


test('probe', async () => {
  const variants = {
    'as is': () => {},
    'as is, again': () => {},
    'workers warmed up': async () => { startMakers(); await new Promise((r) => setTimeout(r, 1200)); },
    'warm: real picture + canvas shown': async () => {
      const c = document.createElement('canvas'); c.width = c.height = 64; c.getContext('2d').fillRect(0, 0, 64, 64);
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg'));
      const img = new Image(); await new Promise((r) => { img.onload = r; img.src = URL.createObjectURL(blob); });
      BLOB_OF.set(img, blob); const k = await picture(img, null, { b: 1, g: 1, w: 250 }, 32); k.style.cssText = 'position:fixed;left:0;top:0;width:2px'; document.body.append(k); await new Promise((r) => setTimeout(r, 1000)); k.remove();
    },
    'no pictures made': () => { picture = async () => null; },
    'no thumbnails': () => { thumbImage = async () => null; decodeThumbWindow = () => {}; },
    'no preloading': () => { const f = preloadAround; preloadAround = () => {}; },
    'one worker': () => { Object.defineProperty(navigator, 'hardwareConcurrency', { value: 3 }); },
  };
  for (const [name, f] of Object.entries(variants)) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    await page.goto(`${base}/?open=${encodeURIComponent(card)}`);
    await page.waitForSelector('#survey:not([hidden])');
    await page.evaluate(`(${f})()`);
    const r = await page.evaluate(async () => {
      const t0 = performance.now(); const log = []; let on = true;
      let lr = t0, lm = t0; const raf = () => { const n = performance.now(); if (n - lr > 60) log.push('draw ' + Math.round(lr - t0) + '+' + Math.round(n - lr)); lr = n; on && requestAnimationFrame(raf); }; raf();
      const mc = new MessageChannel(); mc.port1.onmessage = () => { const n = performance.now(); if (n - lm > 40) log.push('page ' + Math.round(lm - t0) + '+' + Math.round(n - lm)); lm = n; on && mc.port2.postMessage(0); }; mc.port2.postMessage(0);
      const mk = []; const p0 = performance.getEntriesByType('resource').length;
      openScoped(); while ($('#viewer').hidden) await new Promise((r) => setTimeout(r, 5)); log.push('viewer ' + Math.round(performance.now() - t0));
      await new Promise((r) => setTimeout(r, 3000)); on = false;
      return log.join('  ') + '  copies ' + DISP.size + ' cores ' + navigator.hardwareConcurrency;
    });
    console.log(`  ${name}: ${r}`);
    await page.close();
  }
});
