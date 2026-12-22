'use strict';
// Days done with, and cleaning them off the card: only what was looked at is
// deleted, only when nothing changed meanwhile, and it can be undone.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { buildJpeg } = require('./fixture');

const BIN = process.env.BRACKIT_BIN || path.join(__dirname, '..', 'src-tauri', 'target', 'release', process.platform === 'win32' ? 'brackit.exe' : 'brackit');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brackit-clean-'));
const photosApp = path.join(tmp, 'photos-app'); // stands in for Apple Photos
fs.mkdirSync(photosApp);
let proc;
let base;
let n = 0;

async function api(method, url, body) {
  const r = await fetch(base + url, { method, headers: { 'X-Brackit': '1', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const text = await r.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: r.status, data };
}

test.before(async () => {
  proc = spawn(BIN, ['--serve', '--no-open', '--port', '0'], { env: { ...process.env, HOME: tmp, USERPROFILE: tmp, BRACKIT_TEST_PHOTOS: photosApp } });
  base = await new Promise((resolve, reject) => {
    let out = '';
    proc.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) resolve(`http://127.0.0.1:${m[1]}`);
    });
    setTimeout(() => reject(new Error('server did not start: ' + out)), 5000);
  });
});
test.after(() => proc && proc.kill());

const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();

// A card with three days of two brackets each (the first with a RAW), and an
// export folder with look 1 of each day's first bracket.
async function makeCard({ exportDays = [1, 2, 3] } = {}) {
  const k = ++n;
  const root = path.join(tmp, `card${k}`);
  const dcim = path.join(root, 'DCIM', '100_FUJI');
  const dest = path.join(tmp, `out${k}`);
  fs.mkdirSync(dcim, { recursive: true });
  let num = k * 1000;
  const names = {};
  for (const day of [1, 2, 3]) {
    names[day] = [];
    for (let s = 0; s < 2; s++) {
      const at = new Date(2026, 10, day, 10, s, 0);
      for (const [i, filmMode] of [0x600, 0x800, 0xb00].entries()) {
        const name = `DSCF${num++}`;
        const f = path.join(dcim, name + '.JPG');
        fs.writeFileSync(f, buildJpeg({ dateTime: `2026:11:0${day} 10:0${s}:00`, subSec: String(k), filmMode }));
        fs.utimesSync(f, at, at);
        names[day].push(name + '.JPG');
        if (!s && !i) {
          fs.writeFileSync(path.join(dcim, name + '.RAF'), `FUJIFILMCCD-RAW ${name}`);
          fs.utimesSync(path.join(dcim, name + '.RAF'), at, at);
          names[day].push(name + '.RAF');
        }
      }
    }
  }
  const lib = (await api('POST', '/api/open', { path: root })).data;
  const id = (name) => Object.values(lib.photos).find((p) => p.name === name).id;
  const key = (name) => Object.values(lib.photos).find((p) => p.name === name).key;
  const picks = exportDays.map((d) => names[d][0]);
  if (picks.length) await api('POST', '/api/export', { dest, ids: picks.map(id) });
  return { root, dcim, dest, names, id, key };
}
const D = (d) => `2026-11-0${d}`;
const plan = async (c, days, extra) => (await api('POST', '/api/cleanup/plan', { path: c.root, days: days.map(D), ...extra })).data;
const run = (p, over) => api('POST', '/api/cleanup', { plan: p.plan, files: p.files, noCopy: p.noCopy, rawNoCopy: p.rawNoCopy, ...over });

test('survey: what each day being done is judged by, and marks by hand', async () => {
  const c = await makeCard({ exportDays: [1, 2] });
  await api('PUT', '/api/flags', { flags: [c.key(c.names[2][0]), c.key(c.names[3][0])] });
  let sv = (await api('POST', '/api/survey', { path: c.root })).data;
  assert.deepEqual(sv.days[D(1)], { total: 6, exported: 1, waiting: 0, newer: false });
  assert.deepEqual(sv.days[D(2)], { total: 6, exported: 1, waiting: 0, newer: true }, 'shot after the last export; its pick is exported');
  assert.deepEqual(sv.days[D(3)], { total: 6, exported: 0, waiting: 1, newer: true });
  await api('PUT', '/api/days', { days: { [D(1)]: { done: false, n: 6 }, [D(2)]: { done: true, n: 6 } } });
  sv = (await api('POST', '/api/survey', { path: c.root })).data;
  assert.deepEqual(sv.marks, { [D(1)]: { done: false, n: 6 }, [D(2)]: { done: true, n: 6 } });
  assert.deepEqual((await api('PUT', '/api/days', { days: { [D(1)]: { done: null }, [D(2)]: { done: null } } })).data.marks, {});
  await api('PUT', '/api/flags', { flags: [] });
});

test('the plan says what has a copy and what has not, and deletes nothing', async () => {
  const c = await makeCard();
  const before = files(c.root);
  const p = await plan(c, [1, 2]);
  assert.equal(p.files, 14);
  assert.deepEqual(p.days.map((d) => [d.day, d.shots, d.photos, d.raws, d.saved, d.gone.length, d.never.length, d.rawsNoCopy]), [
    [D(1), 2, 6, 1, 1, 0, 1, 1],
    [D(2), 2, 6, 1, 1, 0, 1, 1],
  ]);
  assert.equal(p.noCopy, 2);
  assert.equal(p.rawNoCopy, 2);
  assert.equal((await fetch(`${base}/api/img/${p.days[0].never[0]}?thumb=1&src=clean`)).status, 200, 'its thumbnail can be shown');
  // a copy cut short, or gone, isn't a copy
  const copy = path.join(c.dest, c.names[1][0]);
  const bytes = fs.readFileSync(copy);
  fs.writeFileSync(copy, Buffer.alloc(bytes.length));
  assert.equal((await plan(c, [1])).days[0].gone.length, 1, 'same size, other content');
  fs.rmSync(copy);
  assert.equal((await plan(c, [1])).days[0].gone.length, 1, 'deleted');
  // moved to another folder: found once pointed at
  const moved = path.join(tmp, 'moved' + n, 'deep');
  fs.mkdirSync(moved, { recursive: true });
  fs.writeFileSync(path.join(moved, c.names[1][0]), bytes);
  assert.equal((await plan(c, [1], { look: path.dirname(moved) })).days[0].saved, 1);
  // a folder on the card itself doesn't count
  const onCard = path.join(c.root, 'export');
  fs.mkdirSync(onCard);
  fs.copyFileSync(path.join(c.dcim, c.names[2][3]), path.join(onCard, c.names[2][3]));
  const q = await plan(c, [2], { look: onCard });
  assert.equal(q.days[0].saved, 1, 'only the shot with a copy off the card');
  fs.rmSync(onCard, { recursive: true });
  assert.deepEqual(files(c.root), before);
});

test('a cropped export counts as a copy only while it is whole', async () => {
  const c = await makeCard({ exportDays: [] });
  const name = c.names[1][0];
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0, 4, 1, 1]), Buffer.alloc(9000, 5), Buffer.from([0xff, 0xd9])]);
  const r = await fetch(`${base}/api/export-edited?id=${c.id(name)}&dest=${encodeURIComponent(c.dest)}&w=10&h=10`, { method: 'POST', headers: { 'X-Brackit': '1' }, body: jpeg });
  assert.equal(r.status, 200);
  assert.equal((await plan(c, [1])).days[0].saved, 1);
  const f = path.join(c.dest, name);
  const { mtime } = fs.statSync(f);
  fs.truncateSync(f, fs.statSync(f).size - 100);
  fs.utimesSync(f, mtime, mtime);
  const d = (await plan(c, [1])).days[0];
  assert.deepEqual([d.saved, d.gone.length], [0, 1], 'cut short: not a copy');
});

test('cleaning up deletes just those days, and undo brings every file back', async () => {
  const c = await makeCard();
  const before = files(c.root);
  const r = await run(await plan(c, [1, 3]));
  assert.equal(r.status, 200);
  assert.equal(r.data.undoMs, 60000);
  assert.deepEqual(files(c.dcim), c.names[2].slice().sort(), 'day 2 stays, RAW and all');
  assert.equal(files(c.dest).length, 3, 'the copies stay');
  assert.equal((await api('POST', '/api/undo-delete', { token: r.data.token })).status, 200);
  assert.deepEqual(files(c.root), before);
});

test('nothing is deleted when the numbers or the files are not what was looked at', async () => {
  const c = await makeCard();
  const before = files(c.root);
  const refused = async (what, r) => {
    assert.equal(r.status, 409, what);
    assert.match(r.data.error, /Nothing was deleted|again first/, what);
    assert.deepEqual(files(c.root), before, what);
  };
  await refused('no plan', await api('POST', '/api/cleanup', { plan: 'x', files: 7, noCopy: 1, rawNoCopy: 1 }));
  await refused('another number', await run(await plan(c, [1]), { files: 6 }));
  await refused('no count of what has no copy', await run(await plan(c, [1]), { noCopy: undefined }));
  const old = await plan(c, [1]);
  await plan(c, [2]);
  await refused('an older plan', await run(old));
  let p = await plan(c, [1]);
  fs.renameSync(path.join(c.dest, c.names[1][0]), path.join(c.dest, 'x.tmp'));
  await refused('a copy has gone meanwhile', await run(p));
  fs.renameSync(path.join(c.dest, 'x.tmp'), path.join(c.dest, c.names[1][0]));
  p = await plan(c, [1]);
  await api('PUT', '/api/flags', { flags: [c.key(c.names[1][4])] });
  await refused('picked meanwhile, not exported', await run(p));
  await api('PUT', '/api/flags', { flags: [] });
  p = await plan(c, [1]);
  fs.appendFileSync(path.join(c.dcim, c.names[1][5]), 'more');
  await refused('a file changed on the card', await run(p));
  p = await plan(c, [1]);
  await run(p, { plan: 'no' });
  await refused('a plan is good for one try', await run(p));
  const foreign = await fetch(base + '/api/cleanup', { method: 'POST', body: '{}' });
  assert.equal(foreign.status, 403, 'only from the app itself');
});

test('export to Apple Photos: once each, the RAW with its JPEG, and never taken for a checked copy', async () => {
  const c = await makeCard({ exportDays: [] });
  const [jpg, raw] = c.names[1]; // DSCF…000.JPG and its RAF
  const other = c.names[1][4];
  const send = async (names, rawFor = []) => {
    const r = await api('POST', '/api/export', { dest: 'photos:', ids: names.map(c.id), rawFor: rawFor.map(c.id) });
    return JSON.parse(r.data.trim().split('\n').at(-1));
  };
  let r = await send([jpg, other], [jpg]);
  assert.deepEqual([r.copied, r.skipped, r.failed], [3, 0, []]);
  assert.deepEqual(files(photosApp), [jpg, raw, other].sort());
  for (const f of files(photosApp)) assert.deepEqual(fs.readFileSync(path.join(photosApp, f)), fs.readFileSync(path.join(c.dcim, f)), f);
  r = await send([jpg, other], [jpg]);
  assert.deepEqual([r.copied, r.skipped], [0, 3], 'not twice');
  assert.deepEqual((await api('GET', '/api/dest?path=photos:')).data.files.map((f) => f.name).sort(), [jpg, raw, other].sort());
  // a cropped one: through a temporary file that doesn't stay
  const body = fs.readFileSync(path.join(c.dcim, c.names[2][0]));
  const e = await fetch(`${base}/api/export-edited?id=${c.id(c.names[2][0])}&dest=photos:&w=10&h=10`, { method: 'POST', headers: { 'X-Brackit': '1' }, body });
  assert.equal(e.status, 200);
  assert.ok(files(photosApp).includes(c.names[2][0]));
  assert.deepEqual(fs.readdirSync(path.join(tmp, '.brackit')).filter((f) => f.startsWith('to-photos')), []);
  const st = (await api('GET', '/api/state')).data;
  assert.deepEqual([st.canPhotos, st.lastDest], [true, 'photos:']);
  assert.ok(st.lastFolder && st.lastFolder !== 'photos:');
  // cleaning up: sent, but it can't be checked
  const p = await plan(c, [1]);
  assert.deepEqual([p.days[0].saved, p.days[0].gone.length, p.days[0].inPhotos.length, p.days[0].never.length], [0, 0, 2, 0]);
  assert.equal(p.noCopy, 2);
});
