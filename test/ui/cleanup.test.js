'use strict';
/* Days done with, on the card screen, and cleaning them off the card, step by
   step from the keyboard: nothing is ticked for you, every step can be left,
   and only the typed number deletes. */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const { buildJpeg } = require('../fixture');

const BIN = process.env.BRACKIT_BIN || path.join(__dirname, '..', '..', 'src-tauri', 'target', 'release', process.platform === 'win32' ? 'brackit.exe' : 'brackit');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brackit-cleanui-'));
const card = path.join(tmp, 'card');
const dcim = path.join(card, 'DCIM', '100_FUJI');
const dest = path.join(tmp, 'Pictures', 'Brackit');
const photosApp = path.join(tmp, 'photos-app'); // stands in for Apple Photos
fs.mkdirSync(photosApp);
let browser;
let server;
let base;

const post = async (url, body, method = 'POST') => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', 'X-Brackit': '1' }, body: JSON.stringify(body) });
  const t = await r.text();
  return t.includes('\n') ? t : JSON.parse(t);
};
const onCard = () => fs.readdirSync(dcim).sort();
const shot = (page, name) => process.env.BRACKIT_SHOTS && page.screenshot({ path: path.join(process.env.BRACKIT_SHOTS, name + '.png') });

test.before(async () => {
  browser = await chromium.launch();
  const maker = await browser.newPage();
  const scenes = await maker.evaluate(() =>
    [0, 1, 2, 3, 4, 5].map((s) => {
      const c = document.createElement('canvas');
      c.width = 160;
      c.height = 107;
      const x = c.getContext('2d');
      const g = x.createLinearGradient(0, 0, 0, 107);
      g.addColorStop(0, `hsl(${200 + s * 9},35%,${62 - s * 4}%)`);
      g.addColorStop(0.6, `hsl(${30 + s * 8},45%,70%)`);
      g.addColorStop(1, `hsl(${90 + s * 12},25%,24%)`);
      x.fillStyle = g;
      x.fillRect(0, 0, 160, 107);
      x.fillStyle = 'rgba(20,22,20,.75)';
      x.fillRect(15 + s * 20, 38, 22, 69);
      return c.toDataURL('image/jpeg', 0.85).split(',')[1];
    })
  );
  await maker.close();
  fs.mkdirSync(dcim, { recursive: true });
  // day -> shots, exported shots
  const days = { 2: [14, 5], 3: [30, 12], 5: [8, 0], 9: [22, 9], 10: [6, 1] };
  let n = 1;
  const picks = [];
  for (const [day, [shots, exported]] of Object.entries(days))
    for (let s = 0; s < shots; s++)
      for (const filmMode of [0x600, 0x800, 0xb00]) {
        const name = `DSCF${String(n++).padStart(4, '0')}.JPG`;
        const thumb = Buffer.from(scenes[s % 6], 'base64');
        const z = (v) => String(v).padStart(2, '0');
        fs.writeFileSync(path.join(dcim, name), buildJpeg({ dateTime: `2026:10:${z(day)} 09:${z(s)}:00`, filmMode }, { image: thumb, preview: thumb, thumb }));
        const at = new Date(2026, 9, day, 9, s, 0);
        fs.utimesSync(path.join(dcim, name), at, at);
        if (filmMode === 0x800 && s < exported) picks.push(name);
      }
  server = spawn(BIN, ['--serve', '--no-open', '--port', '0'], { env: { ...process.env, HOME: tmp, USERPROFILE: tmp, BRACKIT_TEST_PHOTOS: photosApp } });
  base = await new Promise((resolve, reject) => {
    let o = '';
    server.stdout.on('data', (d) => {
      o += d;
      const m = o.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) resolve(`http://127.0.0.1:${m[1]}`);
    });
    setTimeout(() => reject(new Error('server did not start: ' + o)), 5000);
  });
  const lib = await post('/api/open', { path: card });
  const byName = Object.fromEntries(Object.values(lib.photos).map((p) => [p.name, p]));
  await post('/api/export', { dest, ids: picks.map((p) => byName[p].id) });
});
test.after(async () => {
  if (browser) await browser.close();
  if (server) server.kill();
});

test('done days: marked on the card screen, cleaned up in three steps, undone', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: process.env.BRACKIT_SHOTS ? 2 : 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const key = (k) => page.keyboard.press(k);
  const text = (s) => page.locator(s).innerText();
  await page.goto(`${base}/?open=${encodeURIComponent(card)}`);
  await page.waitForSelector('#survey:not([hidden])');

  // likely done: exported from, nothing newer (the last day has more shots)
  assert.deepEqual(await page.evaluate(() => doneDays()), ['2026-10-02', '2026-10-03', '2026-10-09']);
  assert.match(await text('#days-legend'), /exported\s*3 days likely done/);
  await key('a');
  await key('ArrowRight');
  assert.match(await text('#day-words'), /5 of 42 exported · likely done/);
  await key('d'); // not done after all
  await page.waitForFunction(() => dayStatus('2026-10-02') === null);
  await key('ArrowRight');
  await key('ArrowRight');
  await key('d'); // the 5th: nothing exported, marked done by hand
  await page.waitForFunction(() => dayStatus('2026-10-05') === 'done');
  await shot(page, 'days-survey');

  // 1. days: nothing ticked, so nothing to go on with
  const before = onCard();
  await key('x');
  await page.waitForSelector('.clean-table');
  assert.equal(await page.locator('.clean-table tr[data-day]').count(), 3);
  assert.equal(await page.locator('.clean-table input:checked').count(), 0, 'nothing is ticked for you');
  assert.ok(await page.locator('#clean-go').isDisabled());
  await key('Enter');
  assert.match(await text('#clean-step'), /1 of 3/);
  await key(' ');
  await key('ArrowDown');
  await shot(page, 'days-table');
  await key('Enter');

  // 2. what goes: what has no copy is shown and must be acknowledged
  await page.waitForFunction(() => CL.step === 'look');
  assert.match(await text('#clean-body'), /90 files.*would be deleted/s);
  assert.match(await text('#clean-body'), /12 shots have a copy/);
  assert.match(await text('#clean-body'), /18 shots never exported/);
  assert.equal(await page.locator('.clean-grid img').count(), 18);
  await page.waitForTimeout(300);
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('.clean-grid img')].some((i) => i.naturalWidth === 160)), 'thumbnails');
  await key('Enter');
  assert.equal(await page.evaluate(() => CL.step), 'look', 'Enter alone doesn’t get past');
  await key('y');
  await shot(page, 'days-look');
  await key('Enter');

  // 3. the number, typed
  assert.equal(await page.evaluate(() => CL.step), 'type');
  await key('Enter');
  await page.keyboard.type('9');
  await key('Enter');
  assert.ok(await page.locator('#clean-go').isDisabled());
  assert.deepEqual(onCard(), before, 'still all there');
  await key('Escape'); // back, and the acknowledgement is asked again
  assert.equal(await page.evaluate(() => CL.step), 'look');
  assert.ok(await page.locator('#clean-go').isDisabled());
  await key('y');
  await key('Enter');
  await page.keyboard.type('90');
  await shot(page, 'days-type');
  assert.deepEqual(onCard(), before);
  await key('Enter');
  await page.waitForSelector('#survey:not([hidden])');
  await page.waitForSelector('#toast:not([hidden])');
  assert.match(await text('#toast'), /Deleted 90 files from the card/);
  assert.equal(onCard().length, before.length - 90);
  assert.deepEqual(onCard(), before.filter((f) => !(f >= 'DSCF0043.JPG' && f <= 'DSCF0132.JPG')), 'only the 3rd');
  await shot(page, 'days-after');

  // and back
  await key('Control+z');
  await page.waitForFunction(() => SV.data.days['2026-10-03']);
  assert.deepEqual(onCard(), before);

  // Esc leaves from every step
  await key('x');
  await page.waitForSelector('.clean-table');
  await key(' ');
  await key('Enter');
  await page.waitForFunction(() => CL.step === 'look' && !CL.busy);
  await key('Escape');
  await page.waitForFunction(() => CL.step === 'days' && !CL.busy);
  await key('Control+Backspace'); // the viewer's delete doesn't work here
  await key('Escape');
  assert.ok(await page.locator('#survey').isVisible());
  assert.deepEqual(onCard(), before);
  assert.deepEqual(errors, []);
  await page.close();
});

test('Apple Photos as the destination: P on the picks screen, E sends, P goes back to the folder', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: process.env.BRACKIT_SHOTS ? 2 : 1 });
  await page.goto(`${base}/?open=${encodeURIComponent(card)}`);
  await page.waitForSelector('#survey:not([hidden])');
  await page.keyboard.press('l');
  await page.keyboard.press('ArrowRight'); // the last day
  await page.keyboard.press('Enter');
  await page.waitForSelector('#viewer:not([hidden])');
  await page.keyboard.press('2');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('1');
  await page.keyboard.press('s');
  await page.waitForSelector('#staged:not([hidden])');
  await page.waitForFunction(() => $('#dest').textContent);
  const folder = await page.locator('#dest').innerText();
  await page.keyboard.press('p');
  await page.waitForFunction(() => $('#dest').textContent === 'Apple Photos');
  await page.waitForFunction(() => !$('#export').disabled);
  await page.keyboard.press('e');
  await page.waitForFunction(() => /Copied|failed/.test($('#export-result').textContent));
  await page.waitForFunction(() => document.querySelectorAll('#staged-grid .there').length === 2);
  assert.match(await page.locator('#export-result').innerText(), /Copied 2 → Apple Photos/);
  await page.waitForTimeout(300);
  await shot(page, 'to-photos');
  assert.equal(fs.readdirSync(photosApp).length, 2);
  await page.keyboard.press('p');
  await page.waitForFunction((f) => $('#dest').textContent === f, folder);
  await page.close();
});
