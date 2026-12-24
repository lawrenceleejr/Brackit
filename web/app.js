'use strict';
/* Brackit UI. No framework: a handful of views toggled by `hidden`, a keyboard
   map, and a small decoded-image cache so flipping between sets is instant. */

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const api = async (method, url, body) => {
  const r = await fetch(url, {
    method,
    // the server only accepts changes from its own page (see server.rs handle)
    headers: { 'X-Brackit': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
};
const dpr = () => window.devicePixelRatio || 1;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Brackit Lite (the web version) answers /api in the browser; see lite.js.
const LITE = window.BrackitLite || null;
// Media the page loads by setting src (not fetch) go through Lite there.
const mediaUrl = (u) => (LITE ? LITE.url(u) : u);
const PHOTOS = 'photos:'; // the destination that isn't a folder: Apple Photos (Mac app)
const homeless = (path) => (path === PHOTOS ? 'Apple Photos' : S.server.home ? path.replace(S.server.home, '~') : path);
const folderDest = () => (S.dest !== PHOTOS ? S.dest : S.server.lastFolder || S.server.defaultDest);

const S = {
  server: null,
  lib: null, // {root, sets, photos}
  view: [], // visible sets (filtered)
  idx: 0,
  bracketsOnly: false,
  flags: new Set(),
  exported: new Set(),
  edits: {},
  dest: null,
  solo: null, // {pos, zoom}
  editor: null,
  hoverPos: null,
};

/* ------------------------------------------------------------ boot */

async function boot() {
  const params = new URLSearchParams(location.search);
  if (params.get('shell') === 'tauri') document.body.classList.add('app');
  S.server = await api('GET', '/api/state');
  document.body.classList.add(S.server.platform);
  S.flags = new Set(S.server.flags || []);
  S.exported = new Set(S.server.exported || []);
  S.edits = S.server.edits || {};
  S.dest = S.server.lastDest || S.server.defaultDest;
  if (S.dest === PHOTOS && !S.server.canPhotos) S.dest = folderDest();
  bindUi();
  const open = params.get('open');
  history.replaceState(null, '', location.pathname + (S.server.shell === 'tauri' ? '?shell=tauri' : ''));
  if (open) {
    showWelcome();
    return openFolder(open);
  }
  if (S.server.root) {
    // the server already has a card loaded (e.g. the window was reloaded)
    const lib = await api('GET', '/api/library').catch(() => null);
    if (lib && lib.sets) return loadLibrary(lib);
  }
  showWelcome();
}

/* ------------------------------------------------------------ welcome */

async function showWelcome() {
  $('#viewer').hidden = true;
  $('#cleanup').hidden = true;
  $('#survey').hidden = true;
  $('#welcome').hidden = false;
  $('#bar .center').hidden = true;
  $('#staged-btn').hidden = $('#fs-btn').hidden = $('#ov-btn').hidden = $('#eject-btn').hidden = true;
  $('#folder').textContent = '';
  $('#folder').hidden = true;
  const box = $('#volumes');
  box.innerHTML = '';
  const { volumes } = await api('GET', '/api/volumes').catch(() => ({ volumes: [] }));
  const entries = volumes.map((v) => ({ name: v.name, path: v.path, where: 'card', ejectable: v.ejectable }));
  if (S.server.lastRoot && !entries.some((e) => e.path === S.server.lastRoot)) {
    entries.push({ name: S.server.lastRoot.split('/').filter(Boolean).pop() || '/', path: S.server.lastRoot, where: 'last opened' });
  }
  entries.forEach((v, i) => {
    const row = el('div', 'volume-row');
    const b = el('button', 'volume');
    const where = el('span', 'where', v.where === 'card' ? v.path : v.where);
    const name = el('span', 'name');
    if (i < 9) name.append(el('kbd', '', String(i + 1)));
    name.append(v.name);
    b.append(name, where);
    b.dataset.n = i + 1;
    b.onclick = () => openFolder(v.path);
    row.append(b);
    if (v.ejectable) {
      const ej = el('button', 'eject', '⏏');
      ej.title = `Eject ${v.name}`;
      ej.setAttribute('aria-label', `Eject ${v.name}`);
      ej.onclick = () => ejectCard(v.path, v.name);
      row.append(ej);
    }
    box.append(row);
  });
  $('#path-input').value = '';
}

async function chooseFolder(prompt, defaultPath) {
  if (!S.server.canPick) {
    const p = window.prompt(prompt, defaultPath || '');
    return p && p.trim();
  }
  const { path } = await api('POST', '/api/pick', { prompt, defaultPath });
  return path;
}

/* ------------------------------------------------------------ eject */

// Let go of everything that might hold the card (playing video, image
// downloads), then ask the server to eject it. Picks are kept for later.
async function ejectCard(path, name) {
  if (exporting) return toast('Wait for the export to finish', { ms: 2500 });
  const label = name || 'Card';
  toast(`Ejecting ${label}…`, { ms: 10000 });
  document.querySelectorAll('video').forEach((v) => {
    v.pause();
    v.removeAttribute('src');
    v.load();
  });
  for (const e of imageCache.values()) drop(e);
  imageCache.clear();
  resetThumbs();
  let res;
  try {
    res = await api('POST', '/api/eject', { path });
  } catch (e) {
    toast(e.message, { ms: 5000 });
    if (S.lib && !$('#viewer').hidden) render(); // still mounted: carry on
    return;
  }
  surveyToken++;
  if (S.solo) closeSolo();
  if (!$('#overview').hidden) closeOverview();
  if (!$('#staged').hidden) closeStaged();
  const mount = res.path || path;
  if (S.lib && (S.lib.root === mount || S.lib.root.startsWith(mount + '/'))) {
    S.lib = null; // the loaded card is gone
    $('#stage').innerHTML = '';
  }
  await showWelcome();
  toast(`${label} ejected — safe to remove`, { ms: 3500 });
}

/* ------------------------------------------------------------ survey: choose what to load */

// Picking a card first shows a cheap overview (folders, shots per day) so a
// big card can be narrowed to a folder and/or date range before loading.
let surveyToken = 0;
async function openFolder(path) {
  const token = ++surveyToken;
  const status = $('#scan-status');
  status.textContent = 'Looking at the card…';
  try {
    const sv = await api('POST', '/api/survey', { path });
    if (token !== surveyToken) return;
    status.textContent = '';
    showSurvey(sv);
  } catch (e) {
    if (token === surveyToken) status.textContent = e.message;
  }
}

const SV = { data: null, folder: '', from: null, to: null, days: [], drag: null };
const dayMs = 86400000;
const parseDay = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const fmtDayUTC = (t) => new Date(t).toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function niceDay(d, withYear = true) {
  const [y, m, dd] = d.split('-');
  return `${+dd} ${MONTHS[+m - 1]}${withYear ? ' ' + y : ''}`;
}
const fmtN = (n) => n.toLocaleString('en-US');

// From the card screen, return to the photos already loaded (nothing rescans).
function backToPhotos() {
  if (!S.lib) return;
  surveyToken++;
  loadLibrary(S.lib);
}

function showSurvey(sv) {
  SV.data = sv;
  $('#survey-return').hidden = !S.lib;
  SV.folder = '';
  SV.from = SV.to = null;
  SV.after = null;
  const since = sv.sinceLast;
  const newBtn = $('#survey-quick [data-q="new"]');
  newBtn.hidden = !since;
  if (since) {
    newBtn.textContent = since.count ? `New since last import (${fmtN(since.count)}) ` : 'Nothing new since last import';
    if (since.count) newBtn.append(el('kbd', '', 'N'));
    newBtn.disabled = !since.count;
    // straight to what's new: Enter opens just the shots you haven't imported
    if (since.count) {
      SV.after = since.after;
      SV.from = since.firstDay;
    }
  }
  $('#welcome').hidden = true;
  $('#viewer').hidden = true;
  $('#cleanup').hidden = true;
  $('#survey').hidden = false;
  if (OFF_THREAD && !makers) startMakers(); // ready by the time the card is open
  // the photo viewer's top-bar items don't apply here
  $('#bar .center').hidden = true;
  $('#staged-btn').hidden = $('#fs-btn').hidden = $('#ov-btn').hidden = $('#eject-btn').hidden = true;
  $('#folder').textContent = '';
  $('#folder').hidden = true;
  $('#survey-name').textContent = sv.root.split(/[\\/]/).filter(Boolean).pop() || sv.root;
  $('#survey-name').title = sv.root;
  $('#survey-status').textContent = '';
  $('#survey-eject').hidden = !(sv.volume && sv.volume.ejectable);
  $('#survey-eject').onclick = () => ejectCard(sv.root, sv.volume.name);
  // folders: those that directly hold photos or videos
  const folders = new Map();
  for (const g of sv.groups) folders.set(g.folder, (folders.get(g.folder) || 0) + g.photos + g.videos);
  const box = $('#survey-folders');
  box.innerHTML = '';
  const chip = (label, value, n, title) => {
    const b = el('button', 'chip');
    b.append(el('span', '', label), el('span', 'n', fmtN(n)));
    b.dataset.folder = value;
    b.title = title || label;
    b.onclick = () => {
      SV.folder = value;
      // keep the date range only if it still holds something in this folder
      renderSurvey();
    };
    box.append(b);
  };
  chip('All folders', '', sv.total);
  [...folders.keys()].sort().forEach((f) => chip(f.split('/').pop() || '(card root)', f, folders.get(f), f));
  $('#survey-folders-row').hidden = folders.size < 2;
  renderSurvey();
}

// per-day totals for the chosen folder, on a continuous day axis
function surveyDays() {
  const by = new Map();
  for (const g of SV.data.groups) {
    if (SV.folder && g.folder !== SV.folder) continue;
    const d = by.get(g.day) || { photos: 0, videos: 0 };
    d.photos += g.photos;
    d.videos += g.videos;
    by.set(g.day, d);
  }
  return [...by.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, v]) => ({ day, ...v, n: v.photos + v.videos }));
}

function selectedDays() {
  // (with 'since last import' the first day is partly old; counts come from the server)
  return SV.days.filter((d) => (!SV.from || d.day >= SV.from) && (!SV.to || d.day <= SV.to));
}

function renderSurvey() {
  SV.days = surveyDays();
  document.querySelectorAll('#survey-folders .chip').forEach((c) => c.classList.toggle('on', c.dataset.folder === SV.folder));
  drawSurveyChart();
  renderDays();
  const sel = selectedDays();
  let photos = sel.reduce((a, d) => a + d.photos, 0);
  let videos = sel.reduce((a, d) => a + d.videos, 0);
  if (SV.after && !SV.folder) {
    // exact count of files newer than the last import
    photos = SV.data.sinceLast.count;
    videos = 0;
  }
  let range = 'All days';
  if (SV.from || SV.to) {
    const a = SV.from || SV.days[0]?.day;
    const b = SV.to || SV.days.at(-1)?.day;
    range = a === b ? niceDay(a) : `${niceDay(a, a.slice(0, 4) !== b.slice(0, 4))} – ${niceDay(b)}`;
  }
  if (SV.after) range = 'New since last import';
  const parts = [range, `${fmtN(photos)} ${SV.after && !SV.folder ? 'new' : 'photo' + (photos === 1 ? '' : 's')}`];
  if (videos) parts.push(`${fmtN(videos)} video${videos === 1 ? '' : 's'}`);
  $('#survey-sel').textContent = parts.join(' · ');
  $('#survey-open').textContent = `Open ${fmtN(photos + videos)}`;
  $('#survey-open').disabled = photos + videos === 0;
  document
    .querySelectorAll('#survey-quick button')
    .forEach((b) => b.classList.toggle('on', (b.dataset.q === 'all' && !SV.from && !SV.to && !SV.after) || (b.dataset.q === 'new' && !!SV.after)));
}

/* Shots per day as a strip of bars on a true time axis (empty days are
   gaps, not squeezed out). Selected days in ink, the rest recede. */
function drawSurveyChart() {
  const svg = $('#survey-chart');
  const W = svg.clientWidth || 600;
  const H = 72;
  svg.setAttribute('viewBox', `0 0 ${W} ${H + 22}`);
  svg.innerHTML = '';
  const days = SV.days;
  if (!days.length) return;
  const t0 = parseDay(days[0].day);
  const t1 = parseDay(days.at(-1).day);
  const n = Math.round((t1 - t0) / dayMs) + 1;
  const step = W / n;
  const bw = Math.max(1, Math.min(14, step * 0.7));
  const max = Math.max(...days.map((d) => d.n));
  const NS = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs, text) => {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    svg.append(e);
    return e;
  };
  SV.geom = { t0, n, step, W };
  const inSel = (d) => (!SV.from || d >= SV.from) && (!SV.to || d <= SV.to);
  if (SV.from || SV.to) {
    // faint band marking the chosen span, including its empty days
    const i0 = SV.from ? Math.round((parseDay(SV.from) - t0) / dayMs) : 0;
    const i1 = SV.to ? Math.round((parseDay(SV.to) - t0) / dayMs) : n - 1;
    mk('rect', { x: (Math.max(0, i0) * step).toFixed(2), y: 0, width: ((Math.min(n - 1, i1) - Math.max(0, i0) + 1) * step).toFixed(2), height: H, class: 'band' });
  }
  for (const d of days) {
    const i = Math.round((parseDay(d.day) - t0) / dayMs);
    const h = Math.max(1.5, (d.n / max) * H);
    const x = i * step + (step - bw) / 2;
    const r = mk('rect', { x: x.toFixed(2), y: (H - h).toFixed(2), width: bw.toFixed(2), height: h.toFixed(2), class: inSel(d.day) ? 'bar on' : 'bar' });
    r.append(Object.assign(document.createElementNS(NS, 'title'), { textContent: `${niceDay(d.day)}: ${fmtN(d.n)}` }));
    // the part of the day already exported, and whether the day is done
    // (whole days: not when looking at one folder)
    const info = !SV.folder && dayInfo(d.day);
    if (info && info.exported) {
      const eh = Math.max(1, (info.exported / max) * H);
      mk('rect', { x: x.toFixed(2), y: (H - eh).toFixed(2), width: bw.toFixed(2), height: eh.toFixed(2), class: 'exp' });
    }
    const st = dayStatus(d.day);
    if (st) mk('circle', { cx: (x + bw / 2).toFixed(2), cy: H + 5, r: 2, class: st });
  }
  // baseline, the tallest day labelled directly, and sparse date labels
  mk('line', { x1: 0, x2: W, y1: H + 0.5, y2: H + 0.5, class: 'base' });
  const top = days.reduce((a, d) => (d.n > a.n ? d : a));
  const ti = Math.round((parseDay(top.day) - t0) / dayMs);
  const tx = clamp(ti * step + step / 2, 14, W - 14);
  mk('text', { x: tx, y: Math.max(9, H - (top.n / max) * H - 4), class: 'peak', 'text-anchor': 'middle' }, fmtN(top.n));
  const labels = [];
  labels.push({ i: 0, text: niceDay(days[0].day), anchor: 'start' });
  if (n > 1) labels.push({ i: n - 1, text: niceDay(days.at(-1).day), anchor: 'end' });
  if (n > 45) {
    // month starts in between
    for (let i = 1; i < n - 1; i++) {
      const d = fmtDayUTC(t0 + i * dayMs);
      if (d.endsWith('-01')) labels.push({ i, text: MONTHS[+d.slice(5, 7) - 1] + (d.slice(5, 7) === '01' ? ' ' + d.slice(0, 4) : ''), anchor: 'middle', tick: true });
    }
  }
  let lastRight = -Infinity;
  for (const l of labels.sort((a, b) => a.i - b.i)) {
    const x = l.anchor === 'start' ? 0 : l.anchor === 'end' ? W : l.i * step;
    const est = l.text.length * 6;
    const left = l.anchor === 'start' ? x : l.anchor === 'end' ? x - est : x - est / 2;
    if (left < lastRight + 8 && l.anchor !== 'end') continue;
    if (l.tick) mk('line', { x1: x, x2: x, y1: H + 1, y2: H + 5, class: 'tick' });
    mk('text', { x, y: H + 17, 'text-anchor': l.anchor, class: 'axis' }, l.text);
    lastRight = left + est;
  }
}

function chartDayAt(clientX) {
  const svg = $('#survey-chart');
  const g = SV.geom;
  if (!g) return null;
  const r = svg.getBoundingClientRect();
  const x = ((clientX - r.left) / r.width) * g.W;
  const i = clamp(Math.floor(x / g.step), 0, g.n - 1);
  return fmtDayUTC(g.t0 + i * dayMs);
}

function setRange(a, b) {
  SV.after = null; // a hand-picked range replaces 'since last import'
  if (a && b && a > b) [a, b] = [b, a];
  const whole = !a || !b || (a <= SV.days[0]?.day && b >= SV.days.at(-1)?.day);
  SV.from = whole ? null : a;
  SV.to = whole ? null : b;
  renderSurvey();
}

function quickRange(q) {
  const days = SV.days;
  if (!days.length) return;
  const last = days.at(-1).day;
  if (q === 'new') {
    const since = SV.data.sinceLast;
    if (!since || !since.count) return;
    SV.from = since.firstDay;
    SV.to = null;
    SV.after = since.after;
    return renderSurvey();
  }
  if (q === 'all') setRange(null, null);
  else if (q === 'last') setRange(last, last);
  else if (q === 'week') setRange(fmtDayUTC(parseDay(last) - 6 * dayMs), last);
}

// Keyboard range: ← → select one shooting day at a time; with ⇧ the range
// grows or shrinks at its end. Days without shots are skipped.
function stepDay(d, widen) {
  const days = SV.days.map((x) => x.day);
  if (!days.length) return;
  const whole = !SV.from && !SV.to && !SV.after;
  if (!widen) {
    const at = whole ? (d > 0 ? -1 : days.length) : days.indexOf(SV.to || SV.from);
    const base = at === -1 && !whole ? days.findIndex((x) => x >= (SV.to || SV.from)) : at;
    const i = clamp(base + d, 0, days.length - 1);
    return setRange(days[i], days[i]);
  }
  const from = SV.from || days[0];
  let to = SV.to || days.at(-1);
  let i = days.indexOf(to);
  if (i === -1) i = days.findIndex((x) => x >= to);
  const lo = days.findIndex((x) => x >= from);
  i = clamp(i + d, Math.max(0, lo), days.length - 1);
  setRange(from, days[i]);
}

function stepSurveyFolder(d) {
  const chips = [...document.querySelectorAll('#survey-folders .chip')];
  if (chips.length < 2 || $('#survey-folders-row').hidden) return;
  const i = chips.findIndex((c) => c.dataset.folder === SV.folder);
  chips[(i + d + chips.length) % chips.length].click();
}

function bindSurvey() {
  const svg = $('#survey-chart');
  svg.addEventListener('pointerdown', (e) => {
    const d = chartDayAt(e.clientX);
    if (!d) return;
    svg.setPointerCapture(e.pointerId);
    SV.drag = e.shiftKey && (SV.from || SV.to) ? SV.from || SV.to : d;
    setRange(SV.drag, d);
  });
  svg.addEventListener('pointermove', (e) => {
    if (SV.drag == null) return;
    const d = chartDayAt(e.clientX);
    if (d) setRange(SV.drag, d);
  });
  const end = () => (SV.drag = null);
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  svg.addEventListener('dblclick', () => setRange(null, null));
  $('#survey-quick').onclick = (e) => {
    const b = e.target.closest('button');
    if (b && b.dataset.q) quickRange(b.dataset.q);
  };
  $('#survey-open').onclick = () => openScoped();
  $('#survey-back').onclick = () => {
    surveyToken++;
    $('#survey').hidden = true;
    showWelcome();
  };
  $('#survey-return').onclick = () => backToPhotos();
}

let openToken = 0;
async function openScoped() {
  if (!SV.data) return;
  const token = ++openToken;
  const status = $('#survey-status');
  const scope = { folder: SV.folder || null, from: SV.from, to: SV.to, after: SV.after || null };
  $('#survey-open').disabled = true;
  status.textContent = 'Reading…';
  let polling = true;
  (async function poll() {
    while (polling && token === openToken) {
      await new Promise((r) => setTimeout(r, 200));
      const p = await api('GET', '/api/progress').catch(() => null);
      if (polling && token === openToken && p && p.total) {
        status.textContent = `Reading ${fmtN(Math.min(p.done, p.total))} of ${fmtN(p.total)} files`;
      }
    }
  })();
  try {
    const lib = await api('POST', '/api/open', { path: SV.data.root, ...scope });
    if (token !== openToken) return; // a newer open replaced this one
    polling = false;
    status.textContent = '';
    S.server.lastRoot = lib.root;
    $('#survey').hidden = true;
    loadLibrary(lib);
  } catch (e) {
    polling = false;
    if (token === openToken) status.textContent = e.message;
  } finally {
    if (token === openToken) $('#survey-open').disabled = false;
  }
}

function scopeLabel(lib) {
  const sc = lib.scope || {};
  const name = lib.root.split(/[\\/]/).filter(Boolean).pop() || lib.root;
  const parts = [name];
  if (sc.folder) parts.push(sc.folder.split('/').pop());
  if (sc.after) parts.push('new since last import');
  else if (sc.from || sc.to) {
    const a = sc.from || '…';
    const b = sc.to || '…';
    parts.push(a === b ? niceDay(a) : `${a === '…' ? a : niceDay(a, false)} – ${b === '…' ? b : niceDay(b)}`);
  }
  return parts.join(' · ');
}

function loadLibrary(lib) {
  S.lib = lib;
  openedAt = performance.now();
  for (const e of imageCache.values()) drop(e); // abort old downloads, free object URLs
  imageCache.clear();
  queue.length = 0;
  DISP.clear();
  BIG.clear();
  infoCache.clear();
  if (typeof metaCache !== 'undefined') metaCache.clear();
  // undo applies to the library it was made in (a clean-up: to the card)
  for (let i = lastDeletes.length; i--; ) if (!lastDeletes[i].card) lastDeletes.splice(i, 1);
  resetThumbs();
  applyFilter(false);
  let saved = 0;
  try {
    saved = Number(localStorage.getItem(idxKey())) || 0;
  } catch {}
  S.idx = clamp(saved, 0, Math.max(0, S.view.length - 1));
  $('#welcome').hidden = true;
  $('#survey').hidden = true;
  $('#viewer').hidden = false;
  $('#bar .center').hidden = false;
  $('#staged-btn').hidden = $('#fs-btn').hidden = $('#ov-btn').hidden = false;
  $('#eject-btn').hidden = !(lib.volume && lib.volume.ejectable);
  $('#key-hint').hidden = keysLearned();
  $('#folder').textContent = scopeLabel(lib);
  $('#folder').hidden = false;
  $('#folder').title = lib.root + ' — choose another card, folder or dates (O)';
  render();
  updateFlagsUi();
}

const idxKey = () => 'brackit:idx:' + S.lib.root + '|' + JSON.stringify(S.lib.scope || {});

function applyFilter(keep = true) {
  ticksChanged();
  const current = keep ? S.view[S.idx] : null;
  const all = S.lib ? S.lib.sets : [];
  S.view = S.bracketsOnly ? all.filter((s) => s.photos.length > 1) : all;
  if (current) {
    let i = S.view.indexOf(current);
    if (i < 0) i = S.view.findIndex((s) => s.index > current.index);
    S.idx = i < 0 ? S.view.length - 1 : i;
  }
  S.idx = clamp(S.idx, 0, Math.max(0, S.view.length - 1));
}

/* ------------------------------------------------------------ image cache */

/* Image loading. Every preview goes through one prioritised queue: the set on
   screen first, then the sets ahead in order, then one behind. Moving on
   re-ranks the queue and cancels downloads that are no longer wanted, so the
   photo you're looking at never waits behind prefetches. Decoded images are
   kept in a small LRU cache. */
const MAX_INFLIGHT = 6; // browsers allow ~6 connections per host
const AHEAD = 12; // sets to prefetch forward (full-quality previews, decoded)
const THUMBS_AHEAD = 40; // sets to prefetch forward (tiny header thumbnails)
const CACHE_MAX = 90; // decoded previews kept (~3 per set)
const THUMB_CACHE_MAX = 900; // ~10 KB each
// Lanes: background work may only use part of the connections, so whatever
// is on screen (priority < 1) always finds a free slot immediately.
const LANE = { thumb: 2, preview: 3 };
const kindOf = (url) => (url.includes('full=1') ? 'full' : url.includes('thumb=1') ? 'thumb' : 'preview');
const imageCache = new Map(); // url -> entry
const queue = []; // entries waiting to start
let inflight = 0;

function makeEntry(url, priority) {
  const entry = { url, kind: kindOf(url), priority, img: new Image(), done: false, started: false, ctrl: null, objectUrl: null };
  entry.img.decoding = 'async';
  entry.img.draggable = false;
  entry.promise = new Promise((resolve) => (entry.resolve = resolve));
  return entry;
}

function getImage(url, priority = 0) {
  let entry = imageCache.get(url);
  if (entry) {
    imageCache.delete(url); // refresh LRU position
    imageCache.set(url, entry);
    if (!entry.started && priority < entry.priority) entry.priority = priority;
  } else {
    entry = makeEntry(url, priority);
    imageCache.set(url, entry);
    queue.push(entry);
    evict();
  }
  pump();
  return entry;
}

function evict() {
  // decoded 40 MP originals are ~160 MB each: keep only the two most recent
  const fulls = [...imageCache.keys()].filter((u) => u.includes('full=1'));
  for (const u of fulls.slice(0, Math.max(0, fulls.length - 2))) {
    drop(imageCache.get(u));
    imageCache.delete(u);
  }
  let previews = 0;
  let thumbs = 0;
  for (const e of imageCache.values()) e.kind === 'thumb' ? thumbs++ : previews++;
  for (const [url, e] of imageCache) {
    if (previews <= CACHE_MAX && thumbs <= THUMB_CACHE_MAX) break;
    if (e.priority < 1 && !e.done) continue; // never drop what's on screen
    if (e.kind === 'thumb' ? thumbs <= THUMB_CACHE_MAX : previews <= CACHE_MAX) continue;
    drop(e);
    imageCache.delete(url);
    e.kind === 'thumb' ? thumbs-- : previews--;
  }
}

/* Blob URLs, made in a worker. URL.createObjectURL waits for the browser's
   main process (which is also busy with the downloads): usually nothing, but
   on a loaded machine up to 100 ms, in the way of a key press. In a worker
   only the worker waits. (WebKit, or no Worker: made right here.) */
const URL_MAKER = `const mine = new Set();
self.onmessage = ({ data }) => {
  if (data.free) return mine.delete(data.free) && URL.revokeObjectURL(data.free);
  const urls = data.blobs.map((b) => URL.createObjectURL(b));
  urls.forEach((u) => mine.add(u));
  self.postMessage({ n: data.n, urls });
};`;
let urlMaker = null;
const urlJobs = new Map(); // request number -> { blobs, resolve }
const workerUrls = new Set(); // (only the worker that made a URL can free it)
let urlN = 0;
function urlMakerGone() {
  urlMaker = false;
  for (const j of urlJobs.values()) j.resolve(j.blobs.map((b) => URL.createObjectURL(b)));
  urlJobs.clear();
}
function blobUrls(blobs) {
  if (urlMaker === null) {
    if (SYNC_DECODE || typeof Worker !== 'function') urlMaker = false;
    else
      try {
        urlMaker = new Worker(URL.createObjectURL(new Blob([URL_MAKER], { type: 'text/javascript' })));
        urlMaker.onerror = urlMakerGone;
        urlMaker.onmessage = (e) => {
          const j = urlJobs.get(e.data.n);
          urlJobs.delete(e.data.n);
          e.data.urls.forEach((u) => workerUrls.add(u));
          if (j) j.resolve(e.data.urls);
        };
      } catch {
        urlMaker = false;
      }
  }
  if (!urlMaker) return Promise.resolve(blobs.map((b) => URL.createObjectURL(b)));
  return new Promise((resolve) => {
    const n = ++urlN;
    urlJobs.set(n, { blobs, resolve });
    urlMaker.postMessage({ n, blobs });
  });
}
function freeUrl(u) {
  if (workerUrls.delete(u)) urlMaker && urlMaker.postMessage({ free: u });
  else URL.revokeObjectURL(u);
}

// The <img> of an entry whose Blob has arrived, loaded (not decoded).
const ENTRY_OF = new WeakMap(); // <img> -> its entry
async function ensureLoaded(img) {
  const e = ENTRY_OF.get(img);
  if (!e || !BLOB_OF.has(img)) return img;
  e.loading = e.loading || (async () => {
    const [url] = await blobUrls([BLOB_OF.get(img)]);
    e.objectUrl = url;
    await new Promise((done) => {
      img.onload = img.onerror = done;
      img.src = url;
    });
    if (e.dropped) setTimeout(() => freeUrl(url), 60000); // (still in use somewhere)
  })();
  await e.loading;
  return img;
}
const loadImage = (url, priority) => getImage(url, priority).promise.then(ensureLoaded);

function drop(e) {
  e.dropped = true;
  if (e.ctrl && !e.done) e.ctrl.abort();
  const qi = queue.indexOf(e);
  if (qi >= 0) queue.splice(qi, 1);
  if (e.objectUrl) setTimeout(() => freeUrl(e.objectUrl), 1000);
}

const lanes = { thumb: 0, preview: 0 }; // background requests in flight

// Is the screen keeping up? Each press is timed until its frame is drawn. After
// a late one, nothing is fetched or made ahead until the keys pause, or a
// press is on time again: whatever holds up the drawing, it isn't us.
let lag = 0;
let lagTimer = 0;
function watchLag(at) {
  afterPaint().then(() => {
    lag = performance.now() - at;
    clearTimeout(lagTimer);
    lagTimer = setTimeout(goOn, behind() ? 320 : 0);
  });
}
const behind = () => lag > 40 && quietFor() < 300;
function goOn() {
  if (behind()) return (lagTimer = setTimeout(goOn, 100));
  pump();
  if (dispQueue.length) scheduleDisplayCopy();
}
// A card just opened: the page, its workers and the drawing all start at once.
const justOpened = () => performance.now() - openedAt < 1000;

function startable(e) {
  if (inflight >= MAX_INFLIGHT) return false;
  if (e.priority < 1 || e.kind === 'full') return true; // on screen: always
  // (fewer at a time while keys are coming: drawing needs the processor more)
  if (e.kind !== 'preview') return lanes[e.kind] < LANE[e.kind];
  if (behind()) return false;
  return lanes.preview < (quietFor() < 400 || justOpened() ? 1 : LANE.preview);
}

function pump() {
  queue.sort((a, b) => a.priority - b.priority);
  for (let i = 0; i < queue.length && inflight < MAX_INFLIGHT; ) {
    const e = queue[i];
    if (!startable(e)) {
      i++;
      continue;
    }
    queue.splice(i, 1);
    const lane = e.priority >= 1 && e.kind !== 'full' ? e.kind : null;
    if (lane) lanes[lane]++;
    e.started = true;
    e.ctrl = new AbortController();
    inflight++;
    fetch(e.url, { signal: e.ctrl.signal })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(r.status))))
      .then((blob) => {
        if (e.dropped) throw new DOMException('no longer wanted', 'AbortError');
        // The Blob is all the workers need. The <img> is only loaded when one
        // is really wanted (loadImage), except where there are no workers.
        BLOB_OF.set(e.img, blob);
        ENTRY_OF.set(e.img, e);
        if (!OFF_THREAD) return ensureLoaded(e.img).then(() => e.img.decode().catch(() => {}));
      })
      .then(
        () => {
          e.done = true;
          e.resolve(e.img);
          if (e.kind === 'preview' && dispQueue.length) scheduleDisplayCopy();
        },
        (err) => {
          if (err && err.name === 'AbortError') return; // re-requested later if needed
          e.done = true;
          e.resolve(e.img);
        }
      )
      .finally(() => {
        inflight--;
        if (lane) lanes[lane]--;
        pump();
      });
  }
}

const previewUrl = (id) => `/api/img/${id}`;
const fullUrl = (id) => `/api/img/${id}?full=1`;
const thumbUrl = (id) => `/api/img/${id}?thumb=1`;
const photo = (id) => S.lib.photos[id];

/* Thumbnail store. Every shot's ~10 KB header thumbnail, fetched in batches
   of 60 per request (two at a time, beside the preview traffic) for a wide
   window around you, mostly ahead. They're kept compressed; only the nearby
   ones are decoded, so a placeholder is always ready the instant you flip. */
const TH = { url: new Map(), img: new Map(), none: new Set(), loading: new Set(), q: [], inflight: 0, waiters: new Map(), gen: 0 };
const TH_BATCH = 60;
const TH_INFLIGHT = 2;
const TH_AHEAD = 500; // sets ahead to fetch
const TH_BEHIND = 80;
const TH_DECODE_AHEAD = 40; // sets ahead to keep decoded
const TH_URL_MAX = 4000; // compressed thumbnails kept (~40 MB)
const TH_IMG_MAX = 300; // decoded thumbnails kept

function thumbIdsAround() {
  const ids = [];
  const add = (set) => set && set.kind !== 'video' && ids.push(...set.photos);
  add(S.view[S.idx]);
  for (let d = 1; d <= 40; d++) add(S.view[S.idx + d]);
  for (let d = 1; d <= 10; d++) add(S.view[S.idx - d]);
  for (let d = 41; d <= TH_AHEAD; d++) add(S.view[S.idx + d]);
  for (let d = 11; d <= TH_BEHIND; d++) add(S.view[S.idx - d]);
  return ids;
}

function scheduleThumbs() {
  if (!S.lib) return;
  const urgent = TH.q.filter((id) => TH.waiters.has(id));
  TH.q = [...urgent, ...thumbIdsAround().filter((id) => !TH.url.has(id) && !TH.none.has(id) && !TH.loading.has(id))];
  pumpThumbs();
  decodeThumbWindow();
}

// Keep the next few dozen decoded, so stand-ins appear in the key press.
// Nearest first and a few at a time: all at once they'd hold up the page for
// a third of a second just after a card opens.
const TH_SLICE = 6;
let thDecoding = false;
function decodeThumbWindow() {
  if (thDecoding) return;
  thDecoding = true;
  setTimeout(() => {
    thDecoding = false;
    if (!S.lib) return;
    let n = 0;
    for (let d = 0; d <= TH_DECODE_AHEAD; d++)
      for (const k of d && d <= 3 ? [d, -d] : [d]) {
        const set = S.view[S.idx + k];
        if (!set || set.kind === 'video') continue;
        for (const id of set.photos) {
          if (!TH.url.has(id) || TH.img.has(id)) continue;
          if (n++ >= TH_SLICE) return decodeThumbWindow();
          thumbImage(id);
        }
      }
  }, 8);
}

function pumpThumbs() {
  while (TH.inflight < TH_INFLIGHT && TH.q.length) {
    const batch = [];
    while (batch.length < TH_BATCH && TH.q.length) {
      const id = TH.q.shift();
      if (!TH.url.has(id) && !TH.none.has(id) && !TH.loading.has(id)) batch.push(id);
    }
    if (!batch.length) break;
    batch.forEach((id) => TH.loading.add(id));
    TH.inflight++;
    const gen = TH.gen;
    fetch(`/api/thumbs?ids=${batch.join(',')}`)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status))))
      .then(async (ab) => {
        if (gen !== TH.gen) return; // a different card/range was loaded meanwhile
        const bytes = new Uint8Array(ab);
        const nl = bytes.indexOf(10);
        const index = JSON.parse(new TextDecoder().decode(bytes.subarray(0, nl)));
        let off = nl + 1;
        const blobs = index.map(([, len]) => new Blob([bytes.subarray(off, (off += len))], { type: 'image/jpeg' }));
        const made = await blobUrls(blobs);
        if (gen !== TH.gen) return made.forEach(freeUrl);
        index.forEach(([id], i) => TH.url.set(String(id), made[i]));
        while (TH.url.size > TH_URL_MAX) {
          const [old, u] = TH.url.entries().next().value;
          TH.url.delete(old);
          TH.img.delete(old);
          freeUrl(u);
        }
      })
      .catch(() => {})
      .finally(() => {
        TH.inflight--;
        if (gen !== TH.gen) return pumpThumbs();
        decodeThumbWindow(); // what just arrived may be right ahead of you
        for (const id of batch) {
          TH.loading.delete(id);
          if (!TH.url.has(id)) TH.none.add(id); // no thumbnail in this file
          const ws = TH.waiters.get(id);
          if (ws) {
            TH.waiters.delete(id);
            ws.forEach((fn) => fn());
          }
        }
        pumpThumbs();
      });
  }
}

// Decoded thumbnail for a photo (null if the file has none).
function thumbImage(id) {
  const have = TH.img.get(id);
  if (have) return have.promise;
  if (TH.none.has(id)) return Promise.resolve(null);
  if (!TH.url.has(id)) {
    return new Promise((resolve) => {
      const ws = TH.waiters.get(id) || [];
      ws.push(resolve);
      TH.waiters.set(id, ws);
      TH.q = TH.q.filter((x) => x !== id);
      TH.q.unshift(id); // wanted on screen: next batch
      pumpThumbs();
    }).then(() => thumbImage(id));
  }
  const img = new Image();
  img.decoding = 'async';
  img.src = TH.url.get(id);
  const entry = { img, done: false };
  entry.promise = img.decode().then(
    () => ((entry.done = true), img),
    () => null
  );
  TH.img.set(id, entry);
  while (TH.img.size > TH_IMG_MAX) TH.img.delete(TH.img.keys().next().value);
  return entry.promise;
}
// Photo ids are per scan: forget every thumbnail when a new card/range loads.
function resetThumbs() {
  TH.gen++;
  for (const u of TH.url.values()) freeUrl(u);
  TH.loading.clear();
  TH.url.clear();
  TH.img.clear();
  TH.none.clear();
  TH.q = [];
  TH.waiters.clear();
}

const thumbReady = (id) => {
  const e = TH.img.get(id);
  return e && e.done ? e.img : null;
};

/* What a key press may show. A flip only ever puts ready pictures on screen:
   the display-size copy if it's made, else the header's thumbnail, else an
   empty frame of the right size. It never decodes or scales a photo: three
   previews take 50-300 ms, and the press would wait for them. The sharp
   picture follows when it's ready. */
const DISP = new Map(); // preview url -> { canvas, key }
const DISP_MAX = 60;
let dispQueue = [];
let dispScheduled = false;

/* Sharp pictures are made on workers: decode, straighten, crop, scale and
   levels, all from the photo's Blob, handed back finished. The page's own
   thread, where the keys are handled, only puts them on screen. (Drawing an
   <img> into a canvas, createImageBitmap(img), and in Chromium its resizing,
   all run on the page's thread.) What's on screen goes before what's ahead. */
const BLOB_OF = new WeakMap(); // <img> -> the Blob it was loaded from
const MAKER = `${coverScale}
${drawEdited}
self.onmessage = async ({ data }) => {
  const { n, blob, wide, edit, lut, w } = data;
  try {
    const full = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    if (wide != null && full.width !== full.height && full.width > full.height !== wide) throw new Error('turned'); // orientation ignored
    const e = edit || { angle: 0, crop: { x: 0, y: 0, w: 1, h: 1 } };
    const cw = e.crop.w * full.width;
    const k = w ? Math.min(1, w / cw) : 1;
    let out = full;
    if (edit || lut || k < 1) {
      const c = new OffscreenCanvas(Math.max(1, Math.round(cw * k)), Math.max(1, Math.round(e.crop.h * full.height * k)));
      const g = c.getContext('2d', lut ? { willReadFrequently: true } : undefined);
      drawEdited(g, full, full.width, full.height, e, k, true);
      full.close();
      const rows = Math.max(1, Math.floor(2000000 / c.width));
      for (let y = 0; lut && y < c.height; y += rows) {
        const im = g.getImageData(0, y, c.width, Math.min(rows, c.height - y));
        const d = im.data;
        for (let i = 0; i < d.length; i += 4) {
          d[i] = lut[d[i]];
          d[i + 1] = lut[d[i + 1]];
          d[i + 2] = lut[d[i + 2]];
        }
        g.putImageData(im, 0, y);
      }
      out = c.transferToImageBitmap();
    }
    self.postMessage({ n, bmp: out }, [out]);
  } catch (err) {
    self.postMessage({ n, bmp: null, failed: String(err) });
  }
};`;
let makers = null; // [{ worker, job }]
let makeJobs = []; // waiting: { blob…, first, still, resolve }
let makeN = 0;
function makersGone() {
  OFF_THREAD = false; // from now on, on the page's thread, in quiet moments
  const left = [...makeJobs, ...(makers || []).map((m) => m.job).filter(Boolean)];
  for (const m of makers || []) m.worker.terminate();
  makers = [];
  makeJobs = [];
  for (const j of left) j.resolve(null);
}
function startMakers() {
  makers = [];
  try {
    const url = URL.createObjectURL(new Blob([MAKER], { type: 'text/javascript' }));
    const n = clamp((navigator.hardwareConcurrency || 4) - 2, 1, 3); // leave room for drawing
    for (let i = 0; i < n; i++) {
      const m = { worker: new Worker(url), job: null };
      m.worker.onmessage = ({ data }) => {
        const j = m.job;
        m.job = null;
        if (data.failed && /turned|OffscreenCanvas|not defined|not a function|not a constructor/i.test(data.failed)) {
          if (j) j.resolve(null);
          return makersGone();
        }
        if (j) j.resolve(data.bmp);
        nextJob();
      };
      m.worker.onerror = makersGone;
      makers.push(m);
    }
  } catch {
    makersGone();
  }
}
function nextJob() {
  for (const m of makers) {
    if (m.job) continue;
    let j;
    do {
      const i = makeJobs.findIndex((x) => x.first);
      j = makeJobs.splice(Math.max(0, i), 1)[0];
      if (j && !j.still()) {
        j.resolve(null); // no longer wanted
        j = { skip: true };
      }
    } while (j && j.skip);
    if (!j) return;
    m.job = j;
    m.worker.postMessage(j.data);
  }
}
const quietFor = () => performance.now() - (S.lastKeyAt || 0);
// While keys come fast, nothing is sharpened that the next one will replace:
// resolves once they pause (at an ordinary pace, at once).
async function settled(still) {
  while (still() && S.keyGap < 120 && quietFor() < 120) await new Promise((r) => setTimeout(r, 30));
  return still();
}
// For a photo the camera marked as turned: is it wider than high once turned?
// (To notice an engine that ignores the mark.)
function wideOf(img) {
  const e = ENTRY_OF.get(img);
  const p = e && S.lib && S.lib.photos[(/\/api\/img\/([^?]+)/.exec(e.url) || [])[1]];
  return p && p.orientation >= 5 && p.width && p.height && p.width !== p.height ? p.height > p.width : null;
}
/* The picture of `img` at most `maxWidth` device pixels wide (0: every
   pixel), with its crop and levels, as a canvas. `still()` says whether it's
   still wanted; null if not. `first`: it's for what's on screen now. */
async function picture(img, edit, lv, maxWidth, still = () => true, first = false) {
  const blob = BLOB_OF.get(img);
  if (!blob) return null;
  let c = null;
  if (OFF_THREAD && blob) {
    if (!makers) startMakers();
    const bmp = await new Promise((resolve) => {
      if (!OFF_THREAD) return resolve(null);
      const plain = edit && { angle: edit.angle, crop: { ...edit.crop } };
      makeJobs.push({ first, still, resolve, data: { n: ++makeN, blob, wide: wideOf(img), edit: plain || null, lut: lv ? levelsLut(lv) : null, w: maxWidth } });
      nextJob();
    });
    if (bmp) {
      c = document.createElement('canvas');
      c.width = bmp.width;
      c.height = bmp.height;
      c.getContext('bitmaprenderer').transferFromImageBitmap(bmp);
    } else if (OFF_THREAD) return null;
  }
  if (!c) {
    // no workers here: on the page's thread, once the keys have been quiet
    // for a while, one after the other
    const mine = (picture.turn || Promise.resolve()).then(async () => {
      while (still() && (S.flipping || quietFor() < (first ? 250 : 700))) await new Promise((r) => setTimeout(r, 80));
      await ensureLoaded(img);
      await afterPaint();
      return still() && img.naturalWidth ? bakeLevels(renderEdited(img, edit || IDENTITY, maxWidth), lv) : null;
    });
    picture.turn = mine.catch(() => null);
    c = await picture.turn;
    if (!c) return null;
  }
  c.className = 'ready';
  if (lv) c.dataset.baked = '1';
  return c;
}
// Resolves once the frame now being made is on screen.
const afterPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
// The width, in device pixels, of a photo of `set` in the 3-up.
function copyWidth(set) {
  const { imgMax, lookW, a } = layoutFor(set);
  return Math.max(1, Math.round(Math.min(lookW, imgMax * a) * dpr()));
}

// The box a photo of `set` will occupy, without touching the DOM.
function layoutFor(set) {
  const stage = $('#stage');
  const SW = stage.clientWidth;
  const SH = stage.clientHeight;
  const gap = 10;
  const n = set.photos.length;
  const p0 = photo(set.photos[0]);
  const ed = cropOf(p0);
  const a = photoAspect(p0) * (ed ? ed.crop.w / ed.crop.h : 1);
  let imgMax = Math.max(50, Math.floor(SH - CAPTION_H - 2));
  let lookW = (SW - gap * (n - 1)) / n;
  const shape = n > 1 && set.kind !== 'video' ? stageShape(SW, SH, gap, n, a) : null;
  if (shape) {
    imgMax = shape.imgMax;
    lookW = shape.lookW;
  }
  return { imgMax, lookW, a };
}

function dispKey(set, id) {
  const { imgMax, lookW } = layoutFor(set);
  const ed = id ? cropOf(photo(id)) : null;
  const lv = id ? levelsOf(photo(id)) : null;
  return `${Math.round(lookW)}x${imgMax}@${dpr()}${ed ? JSON.stringify(ed) : ''}${lv ? JSON.stringify(lv) : ''}`;
}

function displayCopy(url, set, id) {
  const d = DISP.get(url);
  return d && d.key === dispKey(set, id) ? d.canvas : null;
}

function queueDisplayCopies() {
  dispQueue = [];
  for (let d = 0; d <= AHEAD; d++) {
    const set = S.view[S.idx + d];
    if (set && set.kind !== 'video') for (const id of set.photos) dispQueue.push({ id, set });
  }
  scheduleDisplayCopy();
}

function scheduleDisplayCopy(delay = 0) {
  if (dispScheduled) return;
  dispScheduled = true;
  const go = () => (window.requestIdleCallback || ((f) => setTimeout(f, 16)))(makeDisplayCopy);
  delay ? setTimeout(go, delay) : go();
}

// A photo of `set` sharp at the size it's shown in the 3-up, kept in DISP.
const making = new Map(); // url + key -> promise, so none is made twice
function sharpCopy(img, set, id, still, first) {
  const url = previewUrl(id);
  const key = dispKey(set, id);
  const have = displayCopy(url, set, id);
  if (have) return Promise.resolve(have);
  const k = `${url} ${key}`;
  const now = making.get(k);
  if (now) {
    // being made for later, and wanted now: it goes to the front
    now.wants.push(still);
    if (first) for (const j of makeJobs) if (j.still === now.still) j.first = true;
    return now.promise;
  }
  const job = { wants: [still] };
  job.still = () => job.wants.some((f) => f());
  job.promise = picture(img, cropOf(photo(id)), levelsOf(photo(id)), copyWidth(set), job.still, first)
    .catch(() => null)
    .then((c) => {
      making.delete(k);
      if (!c) return null;
      DISP.set(url, { canvas: c, key });
      while (DISP.size > DISP_MAX) DISP.delete(DISP.keys().next().value);
      return c;
    });
  making.set(k, job);
  return job.promise;
}

// Make the copies ahead, nearest first: one at a time while you're flipping
// or have just opened a card (drawing needs the processor more), else two.
const copiesAtOnce = () => (OFF_THREAD && quietFor() > 500 && !justOpened() ? 2 : 1);
let openedAt = 0;
let copying = 0;
function makeDisplayCopy() {
  dispScheduled = false;
  // not while keys come in a burst (held, or tapped faster than every 80 ms)
  if (S.flipping || behind() || (S.keyGap < 80 && quietFor() < 100)) return scheduleDisplayCopy(100);
  for (let i = 0; i < dispQueue.length && copying < copiesAtOnce(); ) {
    const { id, set } = dispQueue[i];
    const url = previewUrl(id);
    const e = imageCache.get(url);
    // still downloading: keep its place (its arrival brings us back here)
    if (e && !e.done) {
      i++;
      continue;
    }
    dispQueue.splice(i, 1);
    if (!e || !BLOB_OF.has(e.img) || displayCopy(url, set, id)) continue;
    copying++;
    const wanted = () => !S.flipping && Math.abs(S.view.indexOf(set) - S.idx) <= AHEAD;
    sharpCopy(e.img, set, id, wanted, false).then(() => {
      copying--;
      if (dispQueue.length) scheduleDisplayCopy();
    });
  }
}

// Re-rank the preview queue around the current set; cancel what's no longer
// wanted. Thumbnails are handled by the store above.
function preloadAround() {
  const want = new Map(); // url -> priority
  const add = (set, pr) => {
    if (!set || set.kind === 'video') return;
    set.photos.forEach((id, i) => want.set(previewUrl(id), pr + i * 0.01));
  };
  add(S.view[S.idx], 0.1);
  // while a key is held down, only the set on screen; full prefetch on release
  const ahead = S.flipping ? 0 : AHEAD;
  for (let d = 1; d <= ahead; d++) add(S.view[S.idx + d], d);
  if (!S.flipping) add(S.view[S.idx - 1], 1.5);
  for (const [url, e] of [...imageCache]) {
    if (e.done) continue;
    if (want.has(url)) {
      e.priority = want.get(url);
    } else if (e.kind === 'thumb' && e.started) {
      // tiny: let it finish
    } else if (e.kind !== 'full' || e.priority >= 0) {
      // (a full-resolution file being inspected right now has priority −1: keep it)
      drop(e); // stale prefetch: free the connection for what matters now
      imageCache.delete(url);
    }
  }
  for (const [url, pr] of want) getImage(url, pr);
  scheduleThumbs();
  queueDisplayCopies();
}

/* ------------------------------------------------------------ edits (straighten & crop) */

const IDENTITY = { angle: 0, crop: { x: 0, y: 0, w: 1, h: 1 }, aspect: 'free' };
// A photo's edit: { angle, crop, aspect, levels? }. Straighten & crop are
// shared by the looks of a bracket; levels belong to one look.
const editOf = (p) => (p && S.edits[p.key]) || null;
const hasGeometry = (e) =>
  !!e && !!e.crop && (Math.abs(e.angle || 0) >= 0.001 || e.crop.x > 1e-4 || e.crop.y > 1e-4 || e.crop.w < 0.9999 || e.crop.h < 0.9999);
// the edit if it straightens or crops (what every crop-drawing path needs)
const cropOf = (p) => {
  const e = editOf(p);
  return hasGeometry(e) ? e : null;
};
const lvIdentity = (lv) => !lv || (lv.b === 0 && lv.w === 255 && Math.abs(lv.g - 1) < 0.005);
const levelsOf = (p) => {
  const e = editOf(p);
  return e && !lvIdentity(e.levels) ? e.levels : null;
};
// "cropped", "levels" or both, for captions and badges
const editLabel = (p) => [cropOf(p) && 'cropped', levelsOf(p) && 'levels'].filter(Boolean).join(' · ');

// Merge a change into a photo's edit; nothing left to do = no edit at all.
function setEdit(key, patch) {
  const e = { ...IDENTITY, crop: { ...IDENTITY.crop }, ...(S.edits[key] || {}), ...patch };
  if (lvIdentity(e.levels)) delete e.levels;
  if (!hasGeometry(e) && !e.levels) delete S.edits[key];
  else S.edits[key] = e;
}

/* ------------------------------------------------------------ levels */

/* Levels: black point b and white point w (0–255) and grey g (a gamma; 1 =
   unchanged, above 1 brighter). out = ((in − b) / (w − b)) ^ (1 / g), on each
   of R, G, B. On screen it's an SVG colour lookup applied by the GPU, so
   flipping and dragging cost nothing extra; on export the same table is
   applied to the pixels. */
const LV_NONE = { b: 0, g: 1, w: 255 };
function levelsLut(lv) {
  const t = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) {
    const x = Math.min(1, Math.max(0, (i - lv.b) / (lv.w - lv.b)));
    t[i] = Math.round(255 * Math.pow(x, 1 / lv.g));
  }
  return t;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
let lvDefs = null;
const lvFilters = new Map(); // "b_w_g" -> filter id
function makeLevelsFilter(id) {
  if (!lvDefs) {
    lvDefs = document.createElementNS(SVG_NS, 'svg');
    lvDefs.setAttribute('aria-hidden', 'true');
    lvDefs.setAttribute('width', '0');
    lvDefs.setAttribute('height', '0');
    lvDefs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
    document.body.append(lvDefs);
  }
  const f = document.createElementNS(SVG_NS, 'filter');
  f.id = id;
  f.setAttribute('color-interpolation-filters', 'sRGB');
  for (const [k, v] of [['x', '0'], ['y', '0'], ['width', '1'], ['height', '1']]) f.setAttribute(k, v);
  const ct = document.createElementNS(SVG_NS, 'feComponentTransfer');
  for (const c of ['feFuncR', 'feFuncG', 'feFuncB']) {
    const fn = document.createElementNS(SVG_NS, c);
    fn.setAttribute('type', 'table');
    ct.append(fn);
  }
  f.append(ct);
  lvDefs.append(f);
  return f;
}
function setLevelsTable(f, lv) {
  const vals = Array.from(levelsLut(lv), (v) => (v / 255).toFixed(4)).join(' ');
  for (const fn of f.querySelectorAll('feFuncR, feFuncG, feFuncB')) fn.setAttribute('tableValues', vals);
}
function levelsFilter(lv) {
  const k = `${lv.b}_${lv.w}_${lv.g.toFixed(2)}`;
  let id = lvFilters.get(k);
  if (!id) {
    id = 'lv-' + k.replace('.', 'p');
    setLevelsTable(makeLevelsFilter(id), lv);
    lvFilters.set(k, id);
  }
  return `url(#${id})`;
}
// The CSS filter for a photo on screen (the live one while you drag).
function levelsCss(p) {
  if (LV && LV.key === p.key) return 'url(#lv-live)';
  const lv = levelsOf(p);
  return lv ? levelsFilter(lv) : '';
}
/* Pictures go on screen already decoded: images are loaded with
   decoding="async" (off the main thread), but in WebKit (Safari, iPhone, the
   Mac app) an element so marked is painted later on its own, blank or
   half-done (grey on iPhone) at first, and a copy of an element inherits the
   setting. There, pictures put on screen are switched to "sync"; they're
   decoded already or tiny. */
// (Chromium paints such an element at once anyway, and "sync" there makes the
// paint wait for decoding instead: only WebKit gets it.)
const SYNC_DECODE = /Apple/.test(navigator.vendor || '');
// Sharp pictures are made on workers (picture()), in every engine that can;
// false where it can't (Safari before 16.4), or once it turns out not to work.
let OFF_THREAD = typeof Worker === 'function' && typeof OffscreenCanvas === 'function';
function onScreen(node) {
  if (!node || !SYNC_DECODE) return node;
  if (node.tagName === 'IMG') node.decoding = 'sync';
  else if (node.querySelectorAll) for (const im of node.querySelectorAll('img')) im.decoding = 'sync';
  return node;
}

function showLevels(node, p) {
  onScreen(node);
  // a display copy made in idle time has its levels in its pixels already
  if (node && node.style) node.style.filter = node.dataset && node.dataset.baked ? '' : levelsCss(p);
  return node;
}

// Levels into the pixels (export, the picks view), a band of rows at a time.
function bakeLevels(canvas, lv) {
  if (!lv || lvIdentity(lv)) return canvas;
  const t = levelsLut(lv);
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const rows = Math.max(1, Math.floor(2_000_000 / W));
  for (let y = 0; y < canvas.height; y += rows) {
    const h = Math.min(rows, canvas.height - y);
    const im = ctx.getImageData(0, y, W, h);
    const d = im.data;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = t[d[i]];
      d[i + 1] = t[d[i + 1]];
      d[i + 2] = t[d[i + 2]];
    }
    ctx.putImageData(im, 0, y);
  }
  return canvas;
}

/* On screen, levels are always pixels made ahead (never a filter while
   flipping: in software rendering a filter on a large picture costs far more
   than the 50 ms budget):
   - the header thumbnail stand-in: levelled on the spot (it's tiny);
   - everything sharp: levelled on the worker that makes it (picture()).
   The live filter is used only while dragging in Levels. */
function levelledThumb(timg, p) {
  const c = bakeLevels(makePlaceholder(timg, p, cropOf(p), 240), levelsOf(p));
  c.dataset.baked = '1';
  return c;
}

function coverScale(W, H, deg) {
  const t = (Math.abs(deg) * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  return Math.max((W * c + H * s) / W, (W * s + H * c) / H);
}

// Draws the straightened (rotate + scale-to-cover) image, optionally cropped.
function drawEdited(ctx, src, W, H, edit, scale, cropped) {
  const k = coverScale(W, H, edit.angle);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.scale(scale, scale);
  if (cropped) ctx.translate(-edit.crop.x * W, -edit.crop.y * H);
  ctx.translate(W / 2, H / 2);
  ctx.rotate((edit.angle * Math.PI) / 180);
  ctx.scale(k, k);
  ctx.drawImage(src, -W / 2, -H / 2, W, H);
  ctx.restore();
}

/* A preview-sized canvas holding the upscaled header thumbnail, cropped to
   the photo's true shape (Fuji thumbnails can be letterboxed) and with any
   straighten/crop applied, so it occupies exactly the space the sharp
   preview will. Drawn once per flip; cheap. */
// Cheap placeholder: the decoded thumbnail itself, sized by CSS to the space
// the sharp preview will take (object-fit crops any letterboxing).
function placeholderImg(timg, p, frame) {
  const a = photoAspect(p);
  const maxH = S.imgMax || frame.clientHeight || 600;
  const w = Math.max(1, Math.min(frame.clientWidth || 600, maxH * a));
  const im = onScreen(timg.cloneNode());
  im.className = 'lowres ready';
  im.style.width = `${Math.round(w)}px`;
  im.style.height = `${Math.round(w / a)}px`;
  im.style.objectFit = 'cover';
  return im;
}

/* A crop shown without redrawing: the decoded image sits inside a clipped
   box, positioned, rotated and scaled with CSS (composited by the GPU, so
   flipping onto cropped photos is as cheap as onto plain ones). Mirrors
   drawEdited(): rotate about the centre, scale to cover, then crop. */
// `src` is the decoded image (for its size); a copy of it is placed in the box
// (a fresh copy reports 0×0 until it has loaded, so never measure the copy).
function cropView(src, p, edit, boxW, maxH) {
  const W = srcW(src) || 1;
  const H = srcH(src) || 1;
  const img = onScreen(src.cloneNode());
  const a = (W * edit.crop.w) / (H * edit.crop.h);
  const w = Math.max(1, Math.min(boxW || 600, (maxH || 600) * a));
  const h = w / a;
  const s = w / (edit.crop.w * W); // screen px per image px
  const box = el('div', 'crop-view ready');
  box.style.width = `${Math.round(w)}px`;
  box.style.height = `${Math.round(h)}px`;
  const inner = el('div', 'crop-frame');
  Object.assign(inner.style, { left: `${-edit.crop.x * W * s}px`, top: `${-edit.crop.y * H * s}px`, width: `${W * s}px`, height: `${H * s}px` });
  img.classList.add('ready');
  img.style.transform = `rotate(${edit.angle}deg) scale(${coverScale(W, H, edit.angle)})`;
  inner.append(img);
  box.append(inner);
  return box;
}

// Give a stand-in the exact size the sharp picture will have.
function sizeToFrame(node, frame, a, maxH) {
  const w = Math.max(1, Math.min(frame.clientWidth || 600, (maxH || frame.clientHeight || 600) * a));
  node.style.width = `${Math.round(w)}px`;
  node.style.height = `${Math.round(w / a)}px`;
  return node;
}

const placeholderCache = new Map(); // `${id}:${crop}` -> canvas
function placeholder(timg, p, edit) {
  const pk = `${p.id}:${JSON.stringify(edit)}`;
  const hit = placeholderCache.get(pk);
  if (hit) return hit.cloneNode ? cloneCanvas(hit) : hit;
  const made = makePlaceholder(timg, p, edit);
  placeholderCache.set(pk, made);
  while (placeholderCache.size > 120) placeholderCache.delete(placeholderCache.keys().next().value);
  return cloneCanvas(made);
}
function cloneCanvas(c) {
  const d = document.createElement('canvas');
  d.width = c.width;
  d.height = c.height;
  d.className = c.className;
  d.getContext('2d').drawImage(c, 0, 0);
  return d;
}
function makePlaceholder(timg, p, edit, size = 640) {
  const a = photoAspect(p);
  const c = document.createElement('canvas');
  c.width = a >= 1 ? size : Math.round(size * a);
  c.height = Math.round(c.width / a);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'medium';
  const tw = timg.naturalWidth;
  const th = timg.naturalHeight;
  let sx = 0, sy = 0, sw = tw, sh = th;
  if (tw / th > a) {
    sw = th * a;
    sx = (tw - sw) / 2;
  } else {
    sh = tw / a;
    sy = (th - sh) / 2;
  }
  ctx.drawImage(timg, sx, sy, sw, sh, 0, 0, c.width, c.height);
  const out = edit ? renderEdited(c, edit) : c;
  out.classList.add('ready', 'lowres');
  return out;
}

const srcW = (img) => img.naturalWidth || img.width;
const srcH = (img) => img.naturalHeight || img.height;

function renderEdited(img, edit, maxWidth) {
  const W = srcW(img);
  const H = srcH(img);
  const cw = edit.crop.w * W;
  const scale = maxWidth ? Math.min(1, maxWidth / cw) : 1;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(cw * scale));
  c.height = Math.max(1, Math.round(edit.crop.h * H * scale));
  drawEdited(c.getContext('2d'), img, W, H, edit, scale, true);
  return c;
}

let editsTimer = null;
function saveEdits() {
  clearTimeout(editsTimer);
  editsTimer = setTimeout(() => api('PUT', '/api/edits', { edits: S.edits }).catch(() => toast('Could not save edits')), 200);
}

/* ------------------------------------------------------------ flags */

let flagTimer = null;
function saveFlags() {
  clearTimeout(flagTimer);
  flagTimer = setTimeout(() => api('PUT', '/api/flags', { flags: [...S.flags] }).catch(() => toast('Could not save flags')), 150);
}

/* Selection model: 1/2/3 picks one version of the set (replacing any other
   pick), ⌘+number adds/removes a version to pick several, 0 unstages the set. */
function selectOnly(pos) {
  const set = S.view[S.idx];
  if (!set || pos >= set.photos.length) return false;
  set.photos.forEach((id, i) => {
    const key = photo(id).key;
    if (i === pos) S.flags.add(key);
    else S.flags.delete(key);
  });
  saveFlags();
  updateFlagsUi();
  learnKeys();
  return true;
}

function toggleFlag(pos) {
  const set = S.view[S.idx];
  if (!set || pos >= set.photos.length) return false;
  const p = photo(set.photos[pos]);
  if (S.flags.has(p.key)) S.flags.delete(p.key);
  else S.flags.add(p.key);
  saveFlags();
  updateFlagsUi();
  learnKeys();
  return true;
}

function clearSet() {
  const set = S.view[S.idx];
  if (!set) return;
  let had = false;
  for (const id of set.photos) had = S.flags.delete(photo(id).key) || had;
  if (had) {
    saveFlags();
    updateFlagsUi();
    toast('Unstaged');
  }
}

function selectedPos(set) {
  const i = set ? set.photos.findIndex((id) => S.flags.has(photo(id).key)) : -1;
  return i < 0 ? null : i;
}

function stagedPhotos() {
  if (!S.lib) return [];
  const out = [];
  for (const set of S.lib.sets) for (const id of set.photos) if (S.flags.has(photo(id).key)) out.push(photo(id));
  return out;
}

function updateFlagsUi() {
  const set = S.view[S.idx];
  if (set) {
    document.querySelectorAll('#stage .look').forEach((look, i) => {
      look.classList.toggle('flagged', S.flags.has(photo(set.photos[i]).key));
    });
    if (S.solo) renderSoloCaption();
  }
  ticksChanged();
  const n = stagedPhotos().length;
  $('#staged-count').textContent = n;
  $('#staged-btn').classList.toggle('has', n > 0);
  drawTicks();
}

/* ------------------------------------------------------------ viewer */

function fmtDate(dt) {
  if (!dt) return '';
  const m = dt.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}:\d{2}:\d{2})/);
  if (!m) return dt;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${+m[3]} ${months[+m[2] - 1]} ${m[1]}  ${m[4]}`;
}
const fmtBytes = (b) => (b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(b > 1e8 ? 0 : 1) + ' MB');
const fmtDur = (s) => (isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '');

function caption(p, pos, count) {
  const c = el('div', 'caption');
  const key = el('span', 'key', String(pos + 1));
  key.title = `Pick this look (${pos + 1}); click to add or remove it`;
  key.onclick = (e) => {
    e.stopPropagation();
    toggleFlag(pos);
  };
  c.append(key);
  c.append(el('span', 'sim', p.kind === 'video' ? 'Video' : p.filmSim || (count > 1 ? `Look ${pos + 1}` : 'Photo')));
  c.append(el('span', 'file', p.name));
  if (editOf(p)) c.append(el('span', 'edited', editLabel(p)));
  if (S.exported.has(p.key)) c.append(el('span', 'exported', 'exported'));
  if (p.kind !== 'video') c.append(cropButton(pos), levelsButton(pos));
  return c;
}

function levelsButton(pos) {
  const b = el('button', 'tool', 'Levels');
  b.title = 'Levels (V)';
  b.onclick = (e) => {
    e.stopPropagation();
    openLevels(pos);
  };
  return b;
}

function cropButton(pos) {
  const b = el('button', 'tool', 'Crop & straighten');
  b.title = 'Crop & straighten (C)';
  b.onclick = (e) => {
    e.stopPropagation();
    openEditor(pos);
  };
  return b;
}

let renderToken = 0;
function render() {
  const token = ++renderToken;
  const stage = $('#stage');
  const set = S.view[S.idx];
  if (!set || !S.solo) stage.innerHTML = '';
  if (!set) {
    stage.append(el('div', 'empty', S.lib && S.lib.sets.length ? 'No brackets here — press B to show all photos.' : 'No JPEGs or videos found in this folder.'));
    $('#counter').textContent = '';
    $('#set-date').textContent = $('#set-files').textContent = '';
    drawTicks();
    return;
  }
  try {
    localStorage.setItem(idxKey(), S.idx);
  } catch {}
  preloadAround(); // rank this set first before anything else is requested
  $('#counter').innerHTML = `<b>${S.idx + 1}</b> / ${S.view.length}`;
  $('#set-date').textContent = fmtDate(set.dateTime);
  const names = set.photos.map((id) => photo(id).name);
  $('#set-files').textContent = names.length > 1 ? `${names[0]} – ${names[names.length - 1]}` : names[0];

  if (S.solo) {
    // the large view covers the 3-up: skip building it until the view closes
    S.stageStale = true;
    drawTicks();
    renderSolo();
    return;
  }
  S.stageStale = false;
  stage.innerHTML = '';
  layoutStage(stage, set);
  set.photos.forEach((id, pos) => {
    const p = photo(id);
    const look = el('div', 'look');
    if (S.flags.has(p.key)) look.classList.add('flagged');
    const frame = el('div', 'frame');
    look.append(frame, caption(p, pos, set.photos.length));
    look.onmouseenter = () => (S.hoverPos = pos);
    stage.append(look);

    if (p.kind === 'video') {
      look.classList.add('video');
      const v = document.createElement('video');
      v.src = mediaUrl(previewUrl(id));
      v.controls = true;
      v.preload = 'metadata';
      v.playsInline = true;
      v.onloadedmetadata = () => {
        const sim = look.querySelector('.sim');
        if (sim) sim.textContent = `Video  ${fmtDur(v.duration)}`;
      };
      v.onerror = () => {
        frame.innerHTML = '';
        frame.append(el('div', 'empty muted', 'This video’s codec can’t be previewed here. It will still export.'));
      };
      frame.append(v);
      return;
    }

    frame.onclick = () => (lastPointer === 'touch' ? tapLook(pos) : openSolo(pos));
    frame.dataset.photo = id; // for the loupe
    frame.dataset.src = 'card';
    const edit = cropOf(p);
    const lv = levelsOf(p);
    const entry = getImage(previewUrl(id), 0.1);
    const url = previewUrl(id);
    let sharp = false;
    const showSharp = (c) => {
      if (token !== renderToken || !c) return;
      sharp = true;
      frame.replaceChildren(showLevels(c, p));
      if (S.showHist) {
        // a word-sized histogram in the caption, after the simulation name
        const cap = look.querySelector('.caption');
        const sim = cap && cap.querySelector('.sim');
        if (sim) sim.after(histCanvas(c, 56, 14, 'hist-mini', c.dataset.baked ? null : lv));
      }
    };
    const copy = displayCopy(url, set, id);
    if (copy) return showSharp(copy);
    // not ready: the header's thumbnail (usually decoded already, so it's on
    // screen in this same frame), or an empty frame; never the photo itself
    const box = layoutFor(set);
    const showThumb = (timg) => {
      if (token !== renderToken || sharp || !timg || !timg.naturalWidth) return;
      if (lv) frame.replaceChildren(sizeToFrame(levelledThumb(timg, p), frame, box.a, box.imgMax));
      else if (edit) {
        const v = cropView(timg, p, edit, box.lookW, box.imgMax);
        v.classList.add('lowres');
        frame.replaceChildren(v);
      } else frame.replaceChildren(placeholderImg(timg, p, frame));
    };
    const ready = thumbReady(id);
    if (ready) showThumb(ready);
    else {
      frame.append(sizeToFrame(el('div', 'blank'), frame, box.a, box.imgMax));
      thumbImage(id).then(showThumb);
    }
    const still = () => token === renderToken && !S.flipping && !S.solo;
    entry.promise.then((img) => settled(still).then((ok) => ok && sharpCopy(img, set, id, still, true))).then(showSharp);
  });
  S.hoverPos = null;
  drawTicks();
  if (S.solo) renderSolo();
}

/* Three looks either sit in a row or as 2 + 1 (two on top, one centred
   below); whichever shows the photos bigger wins. On most screens that makes
   landscape brackets 2 + 1. */
const CAPTION_H = 30;
function photoAspect(p) {
  let w = p.width || 3;
  let h = p.height || 2;
  if (p.orientation >= 5 && p.orientation <= 8) [w, h] = [h, w];
  return w / h;
}
// The arrangement that shows the photos biggest: all in a row, 2 + 1 (for
// three), or stacked in a column (a phone held upright). Null = in a row.
function stageShape(SW, SH, gap, n, a) {
  const inRow = Math.min((SW - (n - 1) * gap) / n, (SH - CAPTION_H) * a);
  const colH = (SH - (n - 1) * gap - n * CAPTION_H) / n;
  const inCol = Math.min(SW, colH * a);
  let best = { w: inRow, cls: null };
  if (n === 3) {
    const rowH = (SH - gap - 2 * CAPTION_H) / 2;
    const twoOne = Math.min((SW - gap) / 2, rowH * a);
    if (twoOne > best.w * 1.04) best = { w: twoOne, cls: 'g21', imgMax: Math.floor(rowH), lookW: (SW - gap) / 2 };
  }
  if (inCol > best.w * 1.04) best = { w: inCol, cls: 'gcol', imgMax: Math.floor(colH), lookW: SW };
  return best.cls ? best : null;
}

function layoutStage(stage, set) {
  stage.classList.remove('g21', 'gcol');
  const SW = stage.clientWidth;
  const SH = stage.clientHeight;
  // tallest a photo may be (one row); known in px so placeholders can be sized
  S.imgMax = Math.max(50, Math.floor(SH - CAPTION_H - 2));
  stage.style.setProperty('--img-max', `${S.imgMax}px`);
  if (set.photos.length < 2 || set.kind === 'video') return;
  const gap = parseFloat(getComputedStyle(stage).columnGap) || 10;
  // the shape on screen: a crop changes it
  const p0 = photo(set.photos[0]);
  const ed = cropOf(p0);
  const a = photoAspect(p0) * (ed ? ed.crop.w / ed.crop.h : 1);
  const shape = stageShape(SW, SH, gap, set.photos.length, a);
  if (shape) {
    stage.classList.add(shape.cls);
    S.imgMax = shape.imgMax;
    stage.style.setProperty('--img-max', `${S.imgMax}px`);
  }
}

function go(delta) {
  if (!S.view.length) return;
  let next = clamp(S.idx + delta, 0, S.view.length - 1);
  if (S.solo) {
    // the large view shows photos: step over video sets instead of closing
    const dir = Math.sign(delta) || 1;
    while (S.view[next] && S.view[next].kind === 'video' && next + dir >= 0 && next + dir < S.view.length) next += dir;
    if (S.view[next].kind === 'video') return;
  }
  if (next === S.idx) return;
  S.idx = next;
  if (S.solo) {
    S.solo.zoom = false;
    const set = S.view[S.idx];
    // follow the pick in the new set, otherwise keep looking at the same slot
    S.solo.pos = selectedPos(set) ?? Math.min(S.solo.pos, set.photos.length - 1);
  }
  const now = performance.now();
  S.keyGap = now - (S.lastKeyAt || -1e9); // short: keys coming in a burst
  S.lastKeyAt = now;
  watchLag(now);
  // a single press renders right now (no waiting for the next frame); held-key
  // repeats are coalesced to one render per frame
  if (!S.flipping && !renderPending) render();
  else scheduleRender();
}

// Key repeat can outpace the screen: draw at most once per frame, always
// the latest position, so input never queues up behind rendering.
let renderPending = false;
function scheduleRender() {
  $('#counter').innerHTML = `<b>${S.idx + 1}</b> / ${S.view.length}`;
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => {
    renderPending = false;
    render();
  });
}

function nextUnflagged() {
  for (let i = S.idx + 1; i < S.view.length; i++) {
    if (!S.view[i].photos.some((id) => S.flags.has(photo(id).key))) {
      S.idx = i;
      return render();
    }
  }
  toast('Every later set has a pick');
}

/* index: one hairline tick per set. Flagged sets stand taller, in the accent. */
/* The canvas is taller than the strip (BULGE px of headroom above the
   22 px baseline area) so hovered ticks can swell upward over the page. */
const TICK_H = 22;
const BULGE = 26;
// hover state: `strength` eases 0↔1, `fx` follows the mouse (canvas px)
const TL = { strength: 0, target: 0, fx: 0, mx: 0, raf: 0 };

// Fisheye (Sarkar–Brown): spreads ticks near the focus, compresses the rest.
function fisheye(x, fx, w, d) {
  if (d <= 0) return x;
  const left = x < fx;
  const span = left ? fx : w - fx;
  if (span <= 0) return x;
  const t = Math.abs(x - fx) / span;
  const g = ((d + 1) * t) / (d * t + 1);
  return left ? fx - g * span : fx + g * span;
}

function drawTicks() {
  const c = $('#ticks');
  const w = c.clientWidth;
  const H = TICK_H + BULGE;
  if (!w) return;
  if (c.width !== Math.round(w * dpr()) || c.height !== Math.round(H * dpr())) {
    c.width = Math.round(w * dpr());
    c.height = Math.round(H * dpr());
  }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr(), 0, 0, dpr(), 0, 0);
  ctx.clearRect(0, 0, w, H);
  const n = S.view.length;
  if (!n) return;
  // At rest the strip only changes when picks, the filter or the size do:
  // draw it once off-screen and, per key press, just copy it and add the cursor.
  if (TL.strength === 0 && TL.target === 0) {
    const key = `${w}|${n}|${dpr()}|${TL.version}|${S.view[0] && S.view[0].index}`;
    if (!TL.base || TL.baseKey !== key) {
      TL.base = document.createElement('canvas');
      TL.base.width = c.width;
      TL.base.height = c.height;
      const bctx = TL.base.getContext('2d');
      bctx.setTransform(dpr(), 0, 0, dpr(), 0, 0);
      paintTicks(bctx, w, H, n, false);
      TL.baseKey = key;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(TL.base, 0, 0);
    ctx.setTransform(dpr(), 0, 0, dpr(), 0, 0);
    paintCursor(ctx, w, H, n);
    return;
  }
  paintTicks(ctx, w, H, n, true);
}

// picks changed: the cached strip must be redrawn
function ticksChanged() {
  TL.version = (TL.version || 0) + 1;
}

function paintCursor(ctx, w, H, n) {
  const step = w / n;
  const tw = Math.max(1, Math.min(2, step - 1));
  const x = S.idx * step + step / 2 - Math.max(tw, 1.5) / 2;
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim();
  ctx.fillRect(x, H - TICK_H, Math.max(tw, 1.5), TICK_H);
}

function paintTicks(ctx, w, H, n, withCursor) {
  const step = w / n;
  const css = getComputedStyle(document.documentElement);
  const faint = css.getPropertyValue('--tick').trim();
  const accent = css.getPropertyValue('--accent').trim();
  const ink = css.getPropertyValue('--ink').trim();
  const s = TL.strength;
  const d = 3 * s; // fisheye distortion
  const sigma = 48; // px: how wide the bulge is
  const geom = (i) => {
    const x0 = fisheye(i * step, TL.fx, w, d);
    const x1 = fisheye((i + 1) * step, TL.fx, w, d);
    const mid = (x0 + x1) / 2;
    const dx = mid - TL.fx;
    const lift = s * Math.exp(-(dx * dx) / (2 * sigma * sigma)); // 0..1
    const tw = Math.max(1, Math.min(2 + 4 * lift, x1 - x0 - 1));
    return { x: mid - tw / 2, tw, lift };
  };
  for (let i = 0; i < n; i++) {
    const set = S.view[i];
    const flagged = set.photos.some((id) => S.flags.has(photo(id).key));
    const base = flagged ? 13 : set.kind === 'video' ? 9 : 6;
    const { x, tw, lift } = geom(i);
    const th = Math.min(H, base * (1 + 2.6 * lift));
    ctx.fillStyle = flagged ? accent : faint;
    ctx.globalAlpha = flagged ? 1 : 0.85 + 0.15 * lift;
    ctx.fillRect(x, H - th, tw, th);
  }
  ctx.globalAlpha = 1;
  if (!withCursor) return;
  // the current set: a full-height ink line (taller when bulged)
  const cur = geom(S.idx);
  ctx.fillStyle = ink;
  ctx.fillRect(cur.x, H - TICK_H * (1 + 0.9 * cur.lift), Math.max(cur.tw, 1.5), TICK_H * (1 + 0.9 * cur.lift));
}

const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
function animateTimeline() {
  if (reduceMotion) {
    TL.strength = TL.target;
    TL.fx = TL.mx;
    return drawTicks();
  }
  if (TL.raf) return;
  const tick = () => {
    TL.strength += (TL.target - TL.strength) * 0.22;
    TL.fx += (TL.mx - TL.fx) * 0.35;
    if (Math.abs(TL.target - TL.strength) < 0.01) TL.strength = TL.target;
    if (Math.abs(TL.mx - TL.fx) < 0.5) TL.fx = TL.mx;
    drawTicks();
    const moving = TL.strength !== TL.target || TL.fx !== TL.mx;
    TL.raf = moving ? requestAnimationFrame(tick) : 0;
  };
  TL.raf = requestAnimationFrame(tick);
}

/* ------------------------------------------------------------ timeline hover preview */

// Hovering the tick strip shows that set's embedded header thumbnail (the
// pick if there is one), its position and capture time.
let peekIdx = -1;
function peekAt(e) {
  const c = $('#ticks');
  const r = c.getBoundingClientRect();
  const n = S.view.length;
  if (!n) return;
  const i = clamp(Math.floor(((e.clientX - r.left) / r.width) * n), 0, n - 1);
  const peek = $('#peek');
  const host = $('#index').getBoundingClientRect();
  const W = 168;
  peek.style.left = `${clamp(e.clientX - host.left - W / 2, 0, host.width - W)}px`;
  peek.hidden = false;
  if (i === peekIdx) return;
  peekIdx = i;
  const set = S.view[i];
  const shown = photo(set.photos[selectedPos(set) ?? 0]);
  const box = peek.querySelector('.peek-img');
  box.replaceChildren();
  const dt = (set.dateTime || '').match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}:\d{2})/);
  const when = dt ? `${+dt[3]} ${MONTHS[+dt[2] - 1]} ${dt[4]}` : '';
  peek.querySelector('.peek-cap').textContent = `${fmtN(i + 1)}${when ? ' · ' + when : ''}`;
  peek.classList.toggle('picked', selectedPos(set) != null);
  if (set.kind === 'video') {
    box.append(el('span', 'peek-video', '▶'));
    return;
  }
  const put = (img) => {
    if (peekIdx !== i || !img || !img.naturalWidth) return;
    box.replaceChildren(onScreen(img.cloneNode()));
  };
  const ready = thumbReady(shown.id);
  if (ready) put(ready);
  else thumbImage(shown.id).then(put);
}

/* ------------------------------------------------------------ overview (thumbnail grid) */

/* Every set as a small tile, grouped by day, for scrolling around a card
   quickly. Uses the ~160 px thumbnail embedded in each JPEG header, so even
   thousands of tiles cost almost nothing to load. */
const OV = { tiles: [], cursor: 0, io: null };

function openOverview() {
  if (!S.lib || !S.view.length) return;
  if (S.solo) closeSolo();
  const grid = $('#ov-grid');
  grid.innerHTML = '';
  if (OV.io) OV.io.disconnect();
  // Background preview prefetch would compete with the tiles: pause it.
  for (const [url, e] of [...imageCache]) {
    if (!e.done && e.kind === 'preview') {
      drop(e);
      imageCache.delete(url);
    }
  }
  // Tiles show each file's embedded header thumbnail (~10 KB, a partial
  // read), through the same queue at on-screen priority, reusing any the
  // viewer already prefetched.
  OV.io = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        OV.io.unobserve(en.target);
        const tile = en.target;
        thumbImage(tile.dataset.id).then((img) => {
          if (!img || !img.naturalWidth || !tile.isConnected) return;
          const c = onScreen(img.cloneNode());
          c.alt = '';
          tile.prepend(c);
        });
      }
    },
    { root: $('#overview'), rootMargin: '600px 0px' }
  );
  OV.tiles = [];
  let day = null;
  let row = null;
  const perDay = new Map();
  for (const set of S.view) {
    const d = (set.dateTime || '').slice(0, 10);
    perDay.set(d, (perDay.get(d) || 0) + 1);
  }
  S.view.forEach((set, i) => {
    const d = (set.dateTime || '').slice(0, 10);
    if (d !== day) {
      day = d;
      const count = perDay.get(d);
      const h = el('div', 'ov-day');
      h.append(el('span', '', d ? niceDay(d.replace(/:/g, '-')) : 'Undated'), el('span', 'muted', ` ${fmtN(count)}`));
      grid.append(h);
      row = el('div', 'ov-row');
      grid.append(row);
    }
    const pick = selectedPos(set);
    const shown = photo(set.photos[pick ?? 0]);
    const tile = el('button', 'ov-tile');
    if (pick != null) tile.classList.add('picked');
    if (set.kind === 'video') tile.classList.add('video');
    if (i === S.idx) tile.classList.add('current');
    tile.title = `${set.photos.map((id) => photo(id).name).join(', ')}${shown.filmSim ? ' · ' + shown.filmSim : ''}`;
    if (set.kind === 'video') tile.append(el('span', 'ov-video', '▶'));
    else {
      tile.dataset.id = shown.id;
      OV.io.observe(tile);
    }
    if (set.photos.length > 1) tile.append(el('span', 'ov-n', String(set.photos.length)));
    tile.onclick = () => closeOverview(i);
    row.append(tile);
    OV.tiles.push(tile);
  });
  OV.cursor = S.idx;
  $('#overview').hidden = false;
  moveOverviewCursor(S.idx, 'center');
}

function closeOverview(jumpTo) {
  $('#overview').hidden = true;
  if (OV.io) OV.io.disconnect();
  $('#ov-grid').innerHTML = '';
  OV.tiles = [];
  if (jumpTo != null && jumpTo !== S.idx) {
    S.idx = jumpTo;
    render();
  } else preloadAround(); // resume prefetching where we were
}

function moveOverviewCursor(i, block = 'nearest') {
  i = clamp(i, 0, OV.tiles.length - 1);
  OV.tiles[OV.cursor]?.classList.remove('cursor');
  OV.cursor = i;
  const t = OV.tiles[i];
  t.classList.add('cursor');
  t.scrollIntoView({ block });
}

// up/down: the tile in the next/previous visual row closest in x
function overviewVertical(dir) {
  const cur = OV.tiles[OV.cursor].getBoundingClientRect();
  const cx = cur.left + cur.width / 2;
  let best = null;
  let bestRowTop = null;
  for (let k = 1; k < 400; k++) {
    const j = OV.cursor + dir * k;
    if (j < 0 || j >= OV.tiles.length) break;
    const r = OV.tiles[j].getBoundingClientRect();
    if (dir > 0 ? r.top <= cur.top + 1 : r.top >= cur.top - 1) continue;
    if (bestRowTop == null) bestRowTop = r.top;
    if (Math.abs(r.top - bestRowTop) > 1) break;
    const dist = Math.abs(r.left + r.width / 2 - cx);
    if (!best || dist < best.dist) best = { j, dist };
  }
  if (best) moveOverviewCursor(best.j);
}

/* ------------------------------------------------------------ solo (one look, large) */

// opts.fullscreen: also take the whole screen; leaving the view restores it.
function openSolo(pos, opts = {}) {
  const set = S.view[S.idx];
  if (!set || set.kind === 'video') return;
  S.solo = { pos, zoom: false, ownsFs: false };
  $('#solo').hidden = false;
  renderSolo();
  if (opts.fullscreen && !isFullscreen()) {
    S.solo.ownsFs = true;
    setFullscreen(true).then((ok) => !ok && S.solo && (S.solo.ownsFs = false));
  }
}

function closeSolo() {
  if (LV) closeLevels(false);
  soloToken++; // anything still pending for the large view is now stale
  clearTimeout(fullTimer);
  clearOverlays($('#solo'));
  // (the 3-up may have been left half-made when the large view opened)
  if (S.stageStale || $('#stage .lowres, #stage .blank')) requestAnimationFrame(() => !S.solo && S.lib && render());
  $('#solo-info').hidden = true;
  const sh = $('#solo-hist');
  if (sh) sh.remove();
  const ownsFs = S.solo && S.solo.ownsFs;
  S.solo = null;
  if (ownsFs && isFullscreen()) setFullscreen(false);
  $('#solo').hidden = true;
  $('#solo').classList.remove('zoom');
  $('#solo-frame').innerHTML = '';
}

let soloToken = 0;
/* The large view must flip as fast as the 3-up: show the preview at once
   (or the header thumbnail, scaled to fit), and only fetch and decode the
   40 MP original once you pause on a photo — a third of a second without
   another key. Full-size downloads for photos you've moved past are cancelled. */
const FULL_DWELL_MS = 350;
let fullTimer = 0;

// The width, in device pixels, of a photo in the large view.
function soloWidth(p) {
  const frame = $('#solo-frame');
  const edit = cropOf(p);
  const a = photoAspect(p) * (edit ? edit.crop.w / edit.crop.h : 1);
  return Math.max(1, Math.round(Math.min(frame.clientWidth, frame.clientHeight * a) * dpr()));
}
// Large sharp pictures of the photo on screen and its neighbours.
const BIG = new Map(); // key -> canvas, or the promise of one
const BIG_MAX = 8;
function bigKey(id) {
  const p = photo(id);
  return `${id} ${soloWidth(p)} ${JSON.stringify([cropOf(p), levelsOf(p)])}`;
}
const bigReady = (id) => {
  const c = BIG.get(bigKey(id));
  return c && c.nodeName ? c : null;
};
function bigPicture(img, id, still, first) {
  const p = photo(id);
  const key = bigKey(id);
  const have = BIG.get(key);
  if (have && (have.nodeName || !first)) return Promise.resolve(have);
  const making = picture(img, cropOf(p), levelsOf(p), soloWidth(p), still, first).then((c) => {
    if (c) BIG.set(key, c);
    else if (BIG.get(key) === making) BIG.delete(key);
    while (BIG.size > BIG_MAX) BIG.delete(BIG.keys().next().value);
    return c;
  });
  BIG.set(key, making);
  return making;
}
function bigAhead(set, pos) {
  if (!OFF_THREAD || !set || set.kind === 'video') return;
  const id = set.photos[Math.min(pos, set.photos.length - 1)];
  const near = () => !!S.solo && !S.flipping && Math.abs(S.view.indexOf(set) - S.idx) <= 2;
  if (!BIG.has(bigKey(id))) getImage(previewUrl(id), 1).promise.then((img) => near() && !BIG.has(bigKey(id)) && bigPicture(img, id, near, false));
}

function renderSolo() {
  const token = ++soloToken;
  const set = S.view[S.idx];
  if (!set || set.kind === 'video') return closeSolo();
  const id = set.photos[S.solo.pos];
  const p = photo(id);
  const frame = $('#solo-frame');
  const solo = $('#solo');
  solo.classList.toggle('zoom', !!S.solo.zoom);
  renderSoloCaption();
  renderInfo();
  clearTimeout(fullTimer);
  for (const [url, e] of [...imageCache]) {
    if (e.kind === 'full' && !e.done && url !== fullUrl(id)) {
      drop(e);
      imageCache.delete(url);
    }
  }
  const show = (node, level) => {
    if (token !== soloToken) return;
    if (LV && LV.gl && LV.id === id) return; // adjusting levels: the GPU copy stays
    frame.dataset.id = id;
    frame.dataset.photo = id;
    frame.dataset.src = 'card';
    frame.dataset.level = level;
    if (level !== 'thumb') {
      node.style.width = '';
      node.style.height = '';
      node.style.transform = '';
    }
    frame.replaceChildren(showLevels(node, p));
    const old = $('#solo-hist');
    if (old) old.remove();
    if (S.showHist && level !== 'thumb' && !LV) {
      const h = histCanvas(node, 220, 64, '', node.dataset && node.dataset.baked ? null : levelsOf(p));
      h.id = 'solo-hist';
      solo.append(h);
    }
    if (S.solo && S.solo.zoom && level === 'full') zoomTo(S.solo.zx ?? 0.5, S.solo.zy ?? 0.5);
    // clipping / annotations sit over sharp pictures only (not the thumbnail)
    if (level === 'thumb') clearOverlays(solo);
    else requestAnimationFrame(() => token === soloToken && S.solo && applyOverlays(solo, node, id, 'card', { zoomed: S.solo.zoom }));
  };
  const edit = cropOf(p);
  // levelled (and not being adjusted right now): pixels made ahead, no filter
  const lv = LV && LV.key === p.key ? null : levelsOf(p);
  const alive = () => token === soloToken;
  const fitWidth = () => soloWidth(p);
  const sizeSolo = (node) => {
    const a = photoAspect(p) * (edit ? edit.crop.w / edit.crop.h : 1);
    const w = Math.min(frame.clientWidth, frame.clientHeight * a);
    node.style.width = `${Math.round(w)}px`;
    node.style.height = `${Math.round(w / a)}px`;
    return node;
  };
  const sharper = (level) => frame.dataset.id === id && (frame.dataset.level === 'full' || (level === 'thumb' && frame.dataset.level === 'preview'));

  // 1. something on screen in this frame, whatever is ready: the sharp large
  // picture, the 3-up's copy stretched, the thumbnail, or an empty frame
  const adjusting = LV && LV.key === p.key;
  const kept = frame.dataset.id === id && frame.firstElementChild;
  const url = previewUrl(id);
  const big = !adjusting && bigReady(id);
  const copy = !big && !adjusting && displayCopy(url, set, id);
  if (big) {
    if (!sharper('preview')) show(big, 'preview');
  } else if (copy) {
    if (!sharper('thumb')) {
      const c = cloneCanvas(copy);
      if (lv) c.dataset.baked = '1';
      c.classList.add('lowres');
      show(sizeSolo(c), 'thumb');
    }
  } else if (!kept) {
    const showThumb = (timg) => {
      if (token !== soloToken || !timg || !timg.naturalWidth || sharper('thumb')) return;
      let node;
      if (lv) node = sizeSolo(levelledThumb(timg, p));
      else if (edit) node = cropView(timg, p, edit, frame.clientWidth, frame.clientHeight);
      else {
        node = sizeSolo(onScreen(timg.cloneNode()));
        node.style.objectFit = 'cover';
      }
      node.classList.add('lowres');
      show(node, 'thumb');
    };
    const ready = thumbReady(id);
    if (ready) showThumb(ready);
    else {
      show(sizeSolo(el('div', 'blank')), 'thumb');
      thumbImage(id).then(showThumb);
    }
  }
  // then the sharp one, and the same look in the sets around it
  if (!big) {
    const pre = getImage(url, 0).promise;
    pre
      .then((img) => settled(alive).then((ok) => ok && img))
      .then((img) => img && !sharper('preview') && (adjusting ? picture(img, edit, null, fitWidth(), alive, true) : bigPicture(img, id, alive, true)))
      .then((c) => c && alive() && !sharper('preview') && show(c, 'preview'));
  }
  if (!S.flipping && !adjusting) for (const d of [1, 2, -1]) bigAhead(S.view[S.idx + d], S.solo.pos);

  // 2. full resolution once you pause here (right away when zoomed in)
  fullTimer = setTimeout(
    () => {
      if (token !== soloToken) return;
      getImage(fullUrl(id), -1).promise.then((full) => {
        if (token !== soloToken || !BLOB_OF.has(full)) return;
        if (S.solo.zoom && !edit && !lv) {
          // every pixel, as the camera made it
          return ensureLoaded(full).then(() => full.decode()).then(() => alive() && show(full, 'full'), () => {});
        }
        picture(full, edit, lv, S.solo.zoom ? 0 : fitWidth(), alive, true).then((c) => c && alive() && show(c, 'full'));
      });
      // and the same look in the next set, so stepping on is sharp too
      const next = S.view[S.idx + 1];
      if (next && next.kind !== 'video') getImage(fullUrl(next.photos[Math.min(S.solo.pos, next.photos.length - 1)]), 3);
    },
    S.solo.zoom ? 0 : FULL_DWELL_MS
  );
}

/* I: camera settings and the film recipe of the look on screen, as a small
   table over the bottom-left of the inspect view. */
const infoCache = new Map();
S.showInfo = (() => {
  try {
    return localStorage.getItem('brackit:info') === '1';
  } catch {
    return false;
  }
})();
async function renderInfo() {
  const box = $('#solo-info');
  const set = S.view[S.idx];
  if (!S.solo || !S.showInfo || !set) return (box.hidden = true);
  const id = set.photos[S.solo.pos];
  let rows = infoCache.get(id);
  if (!rows) {
    rows = (await api('GET', `/api/info/${id}`).catch(() => ({ rows: [] }))).rows;
    infoCache.set(id, rows);
  }
  if (!S.solo || set.photos[S.solo.pos] !== id) return;
  box.replaceChildren();
  for (const [k, v] of rows) box.append(el('span', 'k', k), el('span', 'v', v));
  // every tag the camera wrote, on request
  const more = el('button', 'more', S.showAllMeta ? 'Hide all metadata' : 'All metadata');
  more.onclick = (e) => {
    e.stopPropagation();
    S.showAllMeta = !S.showAllMeta;
    renderInfo();
  };
  box.append(more);
  box.hidden = false;
  if (S.showAllMeta) {
    const m = await photoMeta(id, 'card');
    if (!S.solo || set.photos[S.solo.pos] !== id || !m) return;
    box.append(metaTable(m.tags));
  }
}
function toggleInfo() {
  S.showInfo = !S.showInfo;
  try {
    localStorage.setItem('brackit:info', S.showInfo ? '1' : '0');
  } catch {}
  renderInfo();
}

// Caption for the inspect view: a key per look — the one on screen is
// outlined, picked ones are filled — then the name of the look on screen.
function renderSoloCaption() {
  const set = S.view[S.idx];
  if (!S.solo || !set) return;
  const p = photo(set.photos[S.solo.pos]);
  const c = el('div', 'caption');
  c.id = 'solo-caption';
  if (set.photos.length > 1) {
    const keys = el('span', 'keys');
    set.photos.forEach((id, i) => {
      const k = el('span', 'key', String(i + 1));
      if (S.flags.has(photo(id).key)) k.classList.add('on');
      if (i === S.solo.pos) k.classList.add('here');
      k.title = photo(id).filmSim || '';
      k.onclick = (e) => {
        e.stopPropagation();
        selectOnly(i);
        S.solo.pos = i;
        renderSolo();
      };
      keys.append(k);
    });
    c.append(keys);
  }
  c.classList.toggle('flagged', S.flags.has(p.key));
  c.append(el('span', 'sim', p.filmSim || 'Photo'), el('span', 'file', p.name));
  if (editOf(p)) c.append(el('span', 'edited', editLabel(p)));
  c.append(cropButton(S.solo.pos), levelsButton(S.solo.pos));
  $('#solo-caption').replaceWith(c);
}

function soloNode() {
  return $('#solo-frame').firstChild;
}
function naturalSize(node) {
  return node.tagName === 'CANVAS' ? [node.width, node.height] : [node.naturalWidth, node.naturalHeight];
}
function zoomTo(fx, fy) {
  const node = soloNode();
  if (!node) return;
  const frame = $('#solo-frame');
  const [nw, nh] = naturalSize(node);
  const w = nw / dpr();
  const h = nh / dpr();
  node.style.width = w + 'px';
  const fw = frame.clientWidth;
  const fh = frame.clientHeight;
  const tx = w > fw ? -(w - fw) * fx : (fw - w) / 2;
  const ty = h > fh ? -(h - fh) * fy : (fh - h) / 2;
  node.style.transform = `translate(${tx}px, ${ty}px)`;
  S.solo.zx = fx;
  S.solo.zy = fy;
}
function toggleZoom(e) {
  if (!S.solo) return;
  S.solo.zoom = !S.solo.zoom;
  if (S.solo.zoom && $('#solo-frame').dataset.level !== 'full') {
    // actual pixels needs the original: fetch it now rather than after the pause
    const r = $('#solo-frame').getBoundingClientRect();
    S.solo.zx = e ? clamp((e.clientX - r.left) / r.width, 0, 1) : 0.5;
    S.solo.zy = e ? clamp((e.clientY - r.top) / r.height, 0, 1) : 0.5;
    return renderSolo();
  }
  $('#solo').classList.toggle('zoom', S.solo.zoom);
  const node = soloNode();
  if (!node) return;
  if (S.solo.zoom) {
    const r = $('#solo-frame').getBoundingClientRect();
    const fx = e ? clamp((e.clientX - r.left) / r.width, 0, 1) : 0.5;
    const fy = e ? clamp((e.clientY - r.top) / r.height, 0, 1) : 0.5;
    zoomTo(fx, fy);
  } else {
    node.style.width = '';
    node.style.transform = '';
  }
  refreshOverlays(); // overlays hide at actual pixels, return when fitted
}

/* ------------------------------------------------------------ straighten & crop editor */

function openEditor(pos) {
  const set = S.view[S.idx];
  if (!set || set.kind === 'video') return;
  pos = pos ?? (S.solo ? S.solo.pos : S.hoverPos ?? 0);
  const p = photo(set.photos[pos]);
  const existing = cropOf(p) || IDENTITY;
  S.editor = {
    set,
    pos,
    img: null,
    angle: existing.angle,
    crop: { ...existing.crop },
    aspect: (cropOf(p) && existing.aspect) || 'orig',
  };
  $('#editor').hidden = false;
  $('#angle').value = existing.angle;
  setAspectUi(S.editor.aspect);
  loadImage(previewUrl(p.id)).then((img) => {
    if (!S.editor) return;
    S.editor.img = img;
    layoutEditor();
  });
}

function closeEditor(commit) {
  const ed = S.editor;
  if (!ed) return;
  if (commit) {
    const isIdentity =
      Math.abs(ed.angle) < 0.001 && ed.crop.x < 1e-4 && ed.crop.y < 1e-4 && ed.crop.w > 0.9999 && ed.crop.h > 0.9999;
    // composition is shared by every look in the bracket, so apply to all
    for (const id of ed.set.photos) {
      const key = photo(id).key;
      if (isIdentity) setEdit(key, { angle: 0, crop: { ...IDENTITY.crop }, aspect: IDENTITY.aspect });
      else setEdit(key, { angle: +ed.angle.toFixed(2), crop: { ...ed.crop }, aspect: ed.aspect });
    }
    saveEdits();
  }
  S.editor = null;
  $('#editor').hidden = true;
  if (commit) {
    render();
    if (!$('#staged').hidden) renderStaged();
  }
}

function aspectRatio(a) {
  const ed = S.editor;
  const W = ed.img.naturalWidth;
  const H = ed.img.naturalHeight;
  if (a === 'free') return null;
  if (a === 'orig') return W / H;
  const r = parseFloat(a);
  return W >= H ? r : 1 / r; // follow the photo's orientation
}

function setAspectUi(a) {
  document.querySelectorAll('#aspects button').forEach((b) => b.classList.toggle('on', b.dataset.a === a));
  $('#editor').classList.toggle('locked', a !== 'free');
}

function setAspect(a) {
  const ed = S.editor;
  if (!ed || !ed.img) return;
  ed.aspect = a;
  setAspectUi(a);
  const R = aspectRatio(a);
  if (R) {
    const W = ed.img.naturalWidth;
    const H = ed.img.naturalHeight;
    let w = Math.min(1, (R * H) / W);
    let h = (w * W) / (R * H);
    if (h > 1) {
      w /= h;
      h = 1;
    }
    const cx = ed.crop.x + ed.crop.w / 2;
    const cy = ed.crop.y + ed.crop.h / 2;
    ed.crop = { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
  }
  drawEditor();
}

function layoutEditor() {
  const ed = S.editor;
  if (!ed || !ed.img) return;
  const area = $('#editor-area');
  const cs = getComputedStyle(area);
  const aw = area.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const ah = area.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const W = ed.img.naturalWidth;
  const H = ed.img.naturalHeight;
  const s = Math.min(aw / W, ah / H);
  ed.dw = Math.floor(W * s);
  ed.dh = Math.floor(H * s);
  const c = $('#editor-canvas');
  c.style.width = ed.dw + 'px';
  c.style.height = ed.dh + 'px';
  c.width = Math.round(ed.dw * dpr());
  c.height = Math.round(ed.dh * dpr());
  drawEditor();
}

function drawEditor() {
  const ed = S.editor;
  if (!ed || !ed.img) return;
  const c = $('#editor-canvas');
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  drawEdited(ctx, ed.img, ed.img.naturalWidth, ed.img.naturalHeight, ed, c.width / ed.img.naturalWidth, false);
  const box = $('#crop-box');
  box.style.left = ed.crop.x * ed.dw + 'px';
  box.style.top = ed.crop.y * ed.dh + 'px';
  box.style.width = ed.crop.w * ed.dw + 'px';
  box.style.height = ed.crop.h * ed.dh + 'px';
  $('#angle-val').textContent = (ed.angle > 0 ? '+' : ed.angle < 0 ? '−' : '') + Math.abs(ed.angle).toFixed(1) + '°';
}

function setAngle(a) {
  if (!S.editor) return;
  S.editor.angle = clamp(Math.round(a * 100) / 100, -15, 15);
  $('#angle').value = S.editor.angle;
  drawEditor();
}

// Crop from the keyboard: arrows move the box, − + resize it about its centre
// (keeping a locked aspect ratio).
function nudgeCrop(k, step) {
  const ed = S.editor;
  if (!ed || !ed.img) return;
  const c = ed.crop;
  const dx = k === 'ArrowLeft' ? -step : k === 'ArrowRight' ? step : 0;
  const dy = k === 'ArrowUp' ? -step : k === 'ArrowDown' ? step : 0;
  ed.crop = { ...c, x: clamp(c.x + dx, 0, 1 - c.w), y: clamp(c.y + dy, 0, 1 - c.h) };
  drawEditor();
}

function scaleCrop(f) {
  const ed = S.editor;
  if (!ed || !ed.img) return;
  const c = ed.crop;
  // one factor for both sides keeps the shape; never past the photo's edge
  const k = clamp(f, 0.04 / Math.min(c.w, c.h), 1 / Math.max(c.w, c.h));
  const w = c.w * k;
  const h = c.h * k;
  const cx = c.x + c.w / 2;
  const cy = c.y + c.h / 2;
  ed.crop = { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
  drawEditor();
}

function bindCropDrag() {
  const box = $('#crop-box');
  const MIN = 0.04;
  box.addEventListener('pointerdown', (e) => {
    const ed = S.editor;
    if (!ed || !ed.img) return;
    e.preventDefault();
    box.setPointerCapture(e.pointerId);
    const handle = e.target.dataset.h || 'move';
    const r0 = { ...ed.crop };
    const sx = e.clientX;
    const sy = e.clientY;
    const W = ed.img.naturalWidth;
    const H = ed.img.naturalHeight;
    const R = aspectRatio(ed.aspect);
    const move = (ev) => {
      const dx = (ev.clientX - sx) / ed.dw;
      const dy = (ev.clientY - sy) / ed.dh;
      let { x, y, w, h } = r0;
      if (handle === 'move') {
        x = clamp(r0.x + dx, 0, 1 - r0.w);
        y = clamp(r0.y + dy, 0, 1 - r0.h);
      } else if (R && handle.length === 2) {
        // aspect-locked corner: anchor the opposite corner
        const right = handle.includes('e');
        const down = handle.includes('s');
        const ax = right ? r0.x : r0.x + r0.w;
        const ay = down ? r0.y : r0.y + r0.h;
        const px = (right ? r0.x + r0.w : r0.x) + dx;
        const py = (down ? r0.y + r0.h : r0.y) + dy;
        const toH = W / (R * H); // normalized h per normalized w
        w = Math.max(Math.abs(px - ax), Math.abs(py - ay) / toH);
        const maxW = right ? 1 - ax : ax;
        const maxH = down ? 1 - ay : ay;
        w = clamp(w, MIN, Math.min(maxW, maxH / toH));
        h = w * toH;
        x = right ? ax : ax - w;
        y = down ? ay : ay - h;
      } else {
        if (handle.includes('w')) {
          x = clamp(r0.x + dx, 0, r0.x + r0.w - MIN);
          w = r0.x + r0.w - x;
        }
        if (handle.includes('e')) w = clamp(r0.w + dx, MIN, 1 - r0.x);
        if (handle.includes('n')) {
          y = clamp(r0.y + dy, 0, r0.y + r0.h - MIN);
          h = r0.y + r0.h - y;
        }
        if (handle.includes('s')) h = clamp(r0.h + dy, MIN, 1 - r0.y);
      }
      ed.crop = { x, y, w, h };
      drawEditor();
    };
    const up = () => {
      box.removeEventListener('pointermove', move);
      box.removeEventListener('pointerup', up);
      box.removeEventListener('pointercancel', up);
    };
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
    box.addEventListener('pointercancel', up);
  });
}

/* ------------------------------------------------------------ staged & export */

function openStaged() {
  if (!S.lib) return;
  $('#staged').hidden = false;
  $('#export-result').innerHTML = '';
  $('#export-progress div').style.width = '0';
  renderStaged();
}
function closeStaged() {
  $('#staged').hidden = true;
  $('#staged-grid').innerHTML = '';
}

// "Include RAW" is a per-viewer preference
const withRaw = () => $('#with-raw').checked;
function rawsOf(items) {
  const m = new Map(); // one RAW per set, even if several looks are picked
  for (const p of items) if (p.rawName) m.set(`${p.rawName}:${p.rawSize}`, p);
  return m;
}

let destToken = 0;
async function renderStaged() {
  const token = ++destToken;
  stagedIOs.forEach((io) => io.disconnect());
  stagedIOs = [];
  // what's already in the export folder (also tells us which picks are there)
  const dest = await api('GET', `/api/dest?path=${encodeURIComponent(S.dest)}`).catch(() => ({ files: [] }));
  if (token !== destToken) return;
  // same rule as the server: name, size and time (±2 s) must all match
  const byName = new Map();
  for (const f of dest.files) byName.set(f.name, [...(byName.get(f.name) || []), f]);
  const inFolder = (name, size, mtime) => (byName.get(name) || []).some((f) => f.size === size && (mtime == null || Math.abs(f.mtime - mtime) <= 2000));
  const names = new Set(dest.files.map((f) => f.name));
  // already written: an identical file is in the folder (cropped exports
  // differ in size, so for those: exported before and the name is there)
  const jpegWritten = (p) => (editOf(p) ? S.exported.has(p.key) && names.has(p.name) : inFolder(p.name, p.size, p.mtime));
  const rawWritten = (p) => !withRaw() || !p.rawName || inFolder(p.rawName, p.rawSize);
  const written = (p) => jpegWritten(p) && rawWritten(p);
  const items = stagedPhotos();
  const grid = $('#staged-grid');
  grid.innerHTML = '';
  renderDest(dest);
  const vids = items.filter((p) => p.kind === 'video').length;
  const bytes = items.reduce((a, p) => a + p.size, 0);
  const parts = [];
  if (items.length - vids) parts.push(`${items.length - vids} photo${items.length - vids === 1 ? '' : 's'}`);
  if (vids) parts.push(`${vids} video${vids === 1 ? '' : 's'}`);
  const edited = items.filter((p) => editOf(p)).length;
  if (edited) parts.push(`${edited} edited`);
  const raws = rawsOf(items);
  const rawBytes = [...raws.values()].reduce((a, p) => a + p.rawSize, 0);
  $('#raw-opt').hidden = !raws.size;
  $('#raw-count').textContent = raws.size ? `(${fmtN(raws.size)})` : '';
  if (raws.size && withRaw()) parts.push(`${fmtN(raws.size)} RAW`);
  const total = bytes + (withRaw() ? rawBytes : 0);
  $('#staged-summary').textContent = items.length ? `${parts.join(' · ')} · ${fmtBytes(total)}` : 'No picks yet';
  $('#dest').textContent = homeless(S.dest);
  $('#dest').title = S.dest === PHOTOS ? 'Added to your Photos library' : S.dest;
  $('#to-photos').hidden = $('#to-photos-key').hidden = !S.server.canPhotos;
  $('#to-photos').textContent = S.dest === PHOTOS ? 'or to a folder' : 'or to Photos';
  const pending = items.filter((p) => !written(p)).length;
  $('#export').disabled = !pending;
  $('#export').textContent = pending && pending < items.length ? `Export ${fmtN(pending)} new` : 'Export';
  $('#clear-flags').hidden = !items.length;
  if (!items.length) {
    grid.append(el('div', 'staged-empty', 'Press 1, 2 or 3 on a set to stage a look.'));
    return;
  }
  const io = stagedObserver();

  for (const p of items) {
    const tile = el('div', 'tile');
    const thumb = el('div', 'thumb');
    tile.append(thumb);
    const meta = el('div', 'meta');
    meta.append(el('span', 'sim', p.kind === 'video' ? 'Video' : p.filmSim || 'Photo'), el('span', 'muted', p.name));
    tile.append(meta);
    if (withRaw() && p.rawName) meta.append(el('span', 'rawtag', '+RAW'));
    if (written(p)) meta.append(el('span', 'there', S.dest === PHOTOS ? 'sent' : 'in folder'));
    else tile.classList.add('pending'); // will be written on export: outlined
    if (p.kind === 'video') tile.append(el('span', 'badge', 'video'));
    else if (editOf(p)) tile.append(el('span', 'badge', editLabel(p)));
    const rm = el('button', 'remove', '×');
    rm.title = 'Unstage';
    rm.onclick = (e) => {
      e.stopPropagation();
      S.flags.delete(p.key);
      saveFlags();
      updateFlagsUi();
      renderStaged();
    };
    tile.append(rm);
    tile.onclick = () => {
      const i = S.view.findIndex((s) => s.photos.includes(p.id));
      if (i < 0) {
        S.bracketsOnly = false;
        applyFilter(false);
      }
      S.idx = S.view.findIndex((s) => s.photos.includes(p.id));
      closeStaged();
      render();
    };
    thumb._load = () => {
      if (p.kind === 'video') {
        const v = document.createElement('video');
        v.src = mediaUrl(previewUrl(p.id) + '#t=0.5');
        v.preload = 'metadata';
        v.muted = true;
        thumb.append(v);
        return;
      }
      const img = new Image();
      img.decoding = 'async';
      img.src = mediaUrl(previewUrl(p.id));
      const edit = editOf(p);
      img.decode().then(() => thumb.append(edit ? bakeLevels(renderEdited(img, edit, 700), levelsOf(p)) : img), () => {});
    };
    io.observe(thumb);
    grid.append(tile);
  }
}

// P: to Apple Photos, or back to the folder.
function togglePhotos() {
  if (!S.server.canPhotos || exporting) return;
  if (S.dest === PHOTOS) S.dest = folderDest();
  else {
    S.server.lastFolder = S.dest;
    S.dest = PHOTOS;
  }
  renderStaged();
}

// E: export everything staged, showing the staged view so progress is visible
function exportAll() {
  if (!S.lib) return;
  if (!stagedPhotos().length) return toast('No picks yet — press 1, 2 or 3 to pick a look');
  if (S.solo) closeSolo();
  openStaged();
  doExport();
}

let exporting = false;
async function doExport() {
  if (exporting) return;
  const items = stagedPhotos();
  if (!items.length) return;
  exporting = true;
  const bar = $('#export-progress div');
  const result = $('#export-result');
  $('#export').disabled = true;
  $('#export-progress').classList.remove('done');
  result.textContent = 'Exporting…';
  const rawFor = withRaw() ? items.filter((p) => p.rawName).map((p) => p.id) : [];
  const total = items.length + (withRaw() ? rawsOf(items).size : 0);
  let done = 0;
  let copied = 0;
  let skipped = 0;
  const failed = [];
  const tick = (name) => {
    bar.style.width = (100 * done) / total + '%';
    result.textContent = `Exporting ${done} of ${total}${name ? ' · ' + name : ''}`;
  };
  if (LITE) return liteExport(items, bar, result);
  try {
    const plain = items.filter((p) => !editOf(p));
    const edited = items.filter((p) => editOf(p));
    if (plain.length || rawFor.length) {
      const r = await fetch('/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Brackit': '1' },
        body: JSON.stringify({ dest: S.dest, ids: plain.map((p) => p.id), rawFor }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'export failed');
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const base = done;
      for (;;) {
        const { value, done: eof } = await reader.read();
        if (eof) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const msg = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (msg.finished) {
            copied += msg.copied;
            skipped += msg.skipped;
            failed.push(...msg.failed);
          } else {
            done = base + msg.done;
            tick(msg.name);
          }
        }
      }
    }
    for (const p of edited) {
      tick(p.name + ' (editing)');
      try {
        const res = await exportEdited(p, editOf(p));
        if (res.skipped) skipped++;
        else copied++;
      } catch (err) {
        failed.push({ name: p.name, error: err.message });
      }
      done++;
      tick();
    }
    for (const p of items) if (!failed.some((f) => f.name === p.name)) S.exported.add(p.key);
    try {
      if (copied) localStorage.setItem('brackit:keysLearned', '1'); // the key hint has done its job
    } catch {}
    bar.style.width = '100%';
    $('#export-progress').classList.add('done');
    result.innerHTML = '';
    const bits = [`Copied ${copied}`];
    if (skipped) bits.push(`${skipped} already there`);
    if (failed.length) bits.push(`${failed.length} failed — ${failed[0].name}: ${failed[0].error}${failed.length > 1 ? ' (and others)' : ''}`);
    result.append(el('span', '', bits.join(' · ') + ' → '));
    const reveal = el('button', '', homeless(S.dest));
    reveal.title = S.dest === PHOTOS ? 'Open Photos' : 'Show in Finder';
    reveal.onclick = () => api('POST', '/api/reveal', { path: S.dest });
    result.append(reveal);
    const unpicked = unpickedIn(items.filter((p) => !failed.some((f) => f.name === p.name)));
    if (unpicked.length) {
      const clean = el('button', 'cleanup', `Delete ${fmtN(unpicked.length)} unpicked look${unpicked.length === 1 ? '' : 's'} from the card`);
      clean.title = 'The looks you didn\'t pick in these sets. Your picks and RAW files stay. Undo for 10 s.';
      clean.append(' ', el('kbd', '', 'X'));
      clean.onclick = () => {
        clean.remove();
        cleanUpCard(items);
      };
      result.append(el('span', 'muted', '   ·   '), clean);
    }
    render();
    renderStaged(); // written photos lose their outline; the folder list updates
  } catch (e) {
    result.textContent = 'Export failed: ' + e.message;
  } finally {
    exporting = false;
    $('#export').disabled = false;
  }
}

// Renders the crop from the full-resolution file and hands the JPEG to the
// server, which restores the camera's EXIF before writing it.
let stagedIOs = []; // lazy-loading observers of the picks view, disconnected on redraw
function stagedObserver() {
  const io = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        io.unobserve(en.target);
        en.target._load();
      }
    },
    { root: $('#staged-scroll'), rootMargin: '400px' }
  );
  stagedIOs.push(io);
  return io;
}

// Files already in the export folder, newest first, as small thumbnails.
function renderDest(dest) {
  const head = $('#dest-head');
  const grid = $('#dest-grid');
  head.innerHTML = '';
  grid.innerHTML = '';
  if (!dest.files || !dest.files.length || S.dest === PHOTOS) {
    // (Brackit can add to Photos but not look into it)
    head.hidden = grid.hidden = true;
    return;
  }
  head.hidden = grid.hidden = false;
  const bytes = dest.files.reduce((a, f) => a + f.size, 0);
  head.append(
    el('span', '', `Already in ${homeless(S.dest)}`),
    el('span', 'muted', `${fmtN(dest.files.length)} file${dest.files.length === 1 ? '' : 's'} · ${fmtBytes(bytes)}`)
  );
  const io = stagedObserver();
  for (const f of dest.files) {
    const tile = el('div', 'dtile');
    const thumb = el('div', 'thumb');
    tile.title = f.name;
    tile.append(thumb, el('div', 'name', f.name));
    if (f.kind === 'video') thumb.append(el('span', 'play', '▶'));
    else if (f.kind === 'raw') thumb.append(el('span', 'rawlabel', 'RAW'));
    else {
      thumb._load = () => {
        const img = new Image();
        img.decoding = 'async';
        img.alt = '';
        img.src = `/api/dest-img?path=${encodeURIComponent(S.dest)}&name=${encodeURIComponent(f.name)}`;
        thumb.append(img);
      };
      io.observe(thumb);
    }
    grid.append(tile);
  }
}

// Brackit Lite: to a folder, the share sheet or Downloads (see lite.js).
async function liteExport(items, bar, result) {
  try {
    const r = await LITE.exportPicks(items, {
      withRaw: withRaw(),
      bar,
      result,
      tick: (done, total, name) => {
        bar.style.width = (100 * done) / total + '%';
        result.textContent = `Preparing ${done} of ${total}${name ? ' · ' + name : ''}`;
      },
    });
    if (r) {
      bar.style.width = '100%';
      $('#export-progress').classList.add('done');
      const bits = [`${LITE.mode === 'share' ? 'Saved' : 'Copied'} ${r.copied}`];
      if (r.skipped) bits.push(`${r.skipped} already there`);
      if (r.failed.length) bits.push(`${r.failed.length} failed — ${r.failed[0].name}: ${r.failed[0].error}`);
      result.textContent = `${bits.join(' · ')} → ${r.where}`;
      render();
      renderStaged();
    }
  } catch (e) {
    result.textContent = 'Export failed: ' + e.message;
  } finally {
    exporting = false;
    LITE.pendingShare = null;
    $('#export').disabled = false;
  }
}

async function exportEdited(p, edit) {
  const img = new Image();
  img.decoding = 'async';
  img.src = mediaUrl(fullUrl(p.id));
  await img.decode();
  const canvas = bakeLevels(renderEdited(img, edit), levelsOf(p));
  const w = canvas.width;
  const h = canvas.height;
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.95));
  canvas.width = canvas.height = 0;
  if (!blob) throw new Error('could not encode image');
  const q = new URLSearchParams({ id: p.id, dest: S.dest, w, h });
  const r = await fetch(`/api/export-edited?${q}`, { method: 'POST', body: blob, headers: { 'X-Brackit': '1' } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'export failed');
  return data;
}

/* ------------------------------------------------------------ levels editor */

/* V: a histogram of the look in the large view with three handles under it,
   black, grey and white. The photo and the histogram follow as you drag; Done
   keeps it (exported like a crop), Cancel puts it back. */
let LV = null; // { key, id, b, g, w, sel, sample, base }
const LV_HANDLES = ['b', 'g', 'w'];

function openLevels(pos) {
  const set = S.view[S.idx];
  if (!set || set.kind === 'video') return;
  if (!S.solo) openSolo(pos ?? selectedPos(set) ?? S.hoverPos ?? 0);
  else if (pos != null && pos !== S.solo.pos) {
    S.solo.pos = pos;
    renderSolo();
  }
  const p = photo(set.photos[S.solo.pos]);
  const cur = levelsOf(p) || LV_NONE;
  LV = { key: p.key, id: p.id, b: cur.b, g: cur.g, w: cur.w, sel: 'g', sample: null, base: null, gl: null };
  if (!lvFilters.has('live')) {
    makeLevelsFilter('lv-live');
    lvFilters.set('live', 'lv-live');
  }
  const old = $('#solo-hist');
  if (old) old.remove();
  $('#levels').hidden = false;
  $('#levels-title').textContent = `Levels · ${p.filmSim || p.name}`;
  $('#solo').classList.add('levels-on');
  // on a narrow screen the panel spans the width: the photo sits above it
  $('#solo-frame').style.marginBottom = innerWidth <= 700 ? `${$('#levels').offsetHeight + 8}px` : '';
  drawLevels();
  renderSolo(); // the picture without its kept levels (under the live filter until the GPU copy is up)
  const lv = LV;
  loadImage(previewUrl(p.id), 0).then((img) => {
    if (LV !== lv || !img || !img.naturalWidth) return;
    // the preview as cropped, at most 2048 px: what you adjust, on the GPU
    const src = renderEdited(img, cropOf(p) || IDENTITY, 2048);
    LV.sample = sampleOf(src);
    LV.base = LV.sample && lumaHist(LV.sample, null);
    LV.gl = levelsGL(src);
    if (LV.gl) {
      LV.gl.draw(LV);
      $('#solo-frame').replaceChildren(LV.gl.canvas);
      $('#solo-frame').dataset.level = 'levels';
    }
    updateLevels();
  });
}

function closeLevels(commit) {
  if (!LV) return;
  const { key, gl } = LV;
  const lv = { b: LV.b, g: +LV.g.toFixed(2), w: LV.w };
  // kept: the GPU copy (already showing them, sharp) stays up until the
  // sharp levelled copy replaces it; cancelled: it's replaced at once
  if (gl && commit) $('#solo-frame').dataset.level = 'preview';
  LV = null;
  clearTimeout(lvClipTimer);
  $('#levels').hidden = true;
  $('#solo').classList.remove('levels-on');
  $('#solo-frame').style.marginBottom = '';
  if (commit) {
    setEdit(key, { levels: lvIdentity(lv) ? undefined : lv });
    saveEdits();
    S.stageStale = true; // the 3-up shows them when the large view closes
    if (!$('#staged').hidden) renderStaged();
  }
  if (S.solo) {
    const node = $('#solo-frame').firstElementChild;
    if (node && !gl) showLevels(node, S.lib.photos[S.view[S.idx].photos[S.solo.pos]]);
    renderSolo(); // the kept look, made as usual (sharp copy, clipping, caption)
  }
  if (gl) setTimeout(() => gl.dispose(), 2000);
}

// A small copy (200 px) to count the histogram from: cheap to recount per frame.
function sampleOf(src) {
  const w = Math.min(200, srcW(src));
  const h = Math.max(1, Math.round((w * srcH(src)) / srcW(src)));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, w, h);
  try {
    return ctx.getImageData(0, 0, w, h).data;
  } catch {
    return null;
  }
}

/* The live preview while dragging: the picture as a WebGL texture and the
   levels table as a 256×1 texture; each change uploads 256 bytes and draws
   once on the GPU, so dragging stays smooth on phones and on machines where
   a CSS filter over a big picture would run on the CPU. Null without WebGL
   (then the SVG filter stands in). */
function levelsGL(src) {
  let gl;
  const c = document.createElement('canvas');
  c.width = srcW(src);
  c.height = srcH(src);
  try {
    gl = c.getContext('webgl', { preserveDrawingBuffer: true, premultipliedAlpha: false, antialias: false });
  } catch {
    gl = null;
  }
  if (!gl || Math.max(c.width, c.height) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) return null;
  const sh = (type, code) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, code);
    gl.compileShader(s);
    return s;
  };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, 'attribute vec2 p; varying vec2 uv; void main() { uv = vec2(p.x + 1.0, 1.0 - p.y) * 0.5; gl_Position = vec4(p, 0.0, 1.0); }'));
  gl.attachShader(
    prog,
    sh(
      gl.FRAGMENT_SHADER,
      `precision mediump float; varying vec2 uv; uniform sampler2D img; uniform sampler2D lut;
       float L(float v) { return texture2D(lut, vec2((v * 255.0 + 0.5) / 256.0, 0.5)).r; }
       void main() { vec4 c = texture2D(img, uv); gl_FragColor = vec4(L(c.r), L(c.g), L(c.b), 1.0); }`
    )
  );
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const texture = (unit, filter) => {
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  texture(0, gl.LINEAR);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
  texture(1, gl.NEAREST);
  gl.uniform1i(gl.getUniformLocation(prog, 'img'), 0);
  gl.uniform1i(gl.getUniformLocation(prog, 'lut'), 1);
  gl.viewport(0, 0, c.width, c.height);
  c.className = 'ready levels-gl';
  c.dataset.baked = '1'; // its pixels already carry the levels
  return {
    canvas: c,
    draw(lv) {
      gl.activeTexture(gl.TEXTURE1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, 256, 1, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, new Uint8Array(levelsLut(lv)));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    dispose() {
      const ext = gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
    },
  };
}

// 256-bin luminance histogram of the sample, through a table if given.
function lumaHist(d, t) {
  const bins = new Float64Array(256);
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = t ? t[d[i]] : d[i];
    const g = t ? t[d[i + 1]] : d[i + 1];
    const b = t ? t[d[i + 2]] : d[i + 2];
    bins[Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)]++;
    if (r === 0 && g === 0 && b === 0) lo++;
    if (r === 255 || g === 255 || b === 255) hi++;
  }
  const n = d.length / 4 || 1;
  return { bins, lo: lo / n, hi: hi / n };
}

// where the grey handle sits: the input that comes out as middle grey
const greyAt = (lv) => lv.b + (lv.w - lv.b) * Math.pow(0.5, lv.g);

function setLevelsHandle(h, v) {
  if (!LV) return;
  v = Math.round(v);
  if (h === 'b') LV.b = clamp(v, 0, LV.w - 2);
  else if (h === 'w') LV.w = clamp(v, LV.b + 2, 255);
  else {
    const t = clamp((v - LV.b) / (LV.w - LV.b), 0.01, 0.99);
    LV.g = clamp(Math.round((Math.log(t) / Math.log(0.5)) * 100) / 100, 0.1, 9.99);
  }
  scheduleLevels();
}

// However many pointer moves arrive, the picture and panel update once a frame.
let lvFrame = 0;
function scheduleLevels() {
  if (lvFrame) return;
  lvFrame = requestAnimationFrame(() => {
    lvFrame = 0;
    if (LV) updateLevels();
  });
}

let lvClipTimer = 0;
function updateLevels() {
  if (LV.gl) LV.gl.draw(LV);
  else {
    const f = document.getElementById('lv-live');
    if (f) setLevelsTable(f, LV);
  }
  drawLevels();
  // clipping warnings follow once you pause (recounting them is the slow part)
  if (TOOLS.clip && S.solo) {
    clearTimeout(lvClipTimer);
    lvClipTimer = setTimeout(() => {
      const node = $('#solo-frame').firstElementChild;
      if (LV && S.solo && node) applyOverlays($('#solo'), node, LV.id, 'card', { zoomed: false });
    }, 120);
  }
}

// The panel: the histogram after levels in ink over the one before it, faint;
// handles at their input levels; values under them; what clips at each end.
function drawLevels() {
  if (!LV) return;
  const c = $('#levels-hist');
  const W = Math.max(120, c.parentElement.clientWidth || 300);
  const H = 72;
  if (c.width !== Math.round(W * dpr()) || c.height !== Math.round(H * dpr())) {
    c.width = Math.round(W * dpr());
    c.height = Math.round(H * dpr());
    c.style.width = W + 'px';
    c.style.height = H + 'px';
  }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr(), 0, 0, dpr(), 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (LV.sample && LV.base) {
    const out = lumaHist(LV.sample, levelsLut(LV));
    let max = 1;
    for (const h of [LV.base.bins, out.bins]) for (let i = 2; i < 254; i++) max = Math.max(max, h[i]);
    const area = (bins, fill) => {
      ctx.beginPath();
      ctx.moveTo(0, H);
      for (let i = 0; i < 256; i++) ctx.lineTo((i / 255) * W, H - Math.min(1, bins[i] / max) * (H - 1));
      ctx.lineTo(W, H);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };
    area(LV.base.bins, 'rgba(233, 230, 223, 0.13)');
    area(out.bins, 'rgba(233, 230, 223, 0.62)');
    const pct = (v) => (v >= 0.0005 ? `${(v * 100).toFixed(v < 0.01 ? 2 : 1)}%` : null);
    const bits = [];
    if (pct(out.lo)) bits.push(`${pct(out.lo)} black`);
    if (pct(out.hi)) bits.push(`${pct(out.hi)} white`);
    $('#lv-clip').textContent = bits.length ? `clipped: ${bits.join(' · ')}` : 'nothing clipped';
  }
  const at = { b: LV.b, g: greyAt(LV), w: LV.w };
  for (const h of LV_HANDLES) {
    const x = `${(at[h] / 255) * 100}%`;
    const handle = $(`#levels-track .lv-${h}`);
    handle.style.left = x;
    handle.classList.toggle('sel', LV.sel === h);
    const num = $(`#lv-${h}`);
    num.style.left = x;
    num.textContent = h === 'g' ? LV.g.toFixed(2) : String(LV[h]);
    num.classList.toggle('sel', LV.sel === h);
  }
}

function bindLevels() {
  // the histogram and the strip under it are one big target: press anywhere
  // and the nearest point follows (on the point itself, it doesn't jump)
  const area = $('#levels-area');
  const track = $('#levels-track');
  let drag = null;
  let offset = 0;
  const valueAt = (x) => {
    const r = track.getBoundingClientRect();
    return ((x - r.left) / r.width) * 255;
  };
  area.addEventListener('pointerdown', (e) => {
    if (!LV) return;
    e.preventDefault();
    const v = valueAt(e.clientX);
    const at = { b: LV.b, g: greyAt(LV), w: LV.w };
    // nearest point; ties (points on top of each other) go the way you can move
    drag = LV_HANDLES.reduce((a, h) => {
      const d = Math.abs(at[h] - v) - Math.abs(at[a] - v);
      return d < -0.5 || (Math.abs(d) <= 0.5 && ((h === 'w' && v > at[h]) || (h === 'b' && v < at[h]))) ? h : a;
    }, 'g');
    const px = track.getBoundingClientRect().width / 255;
    offset = Math.abs(at[drag] - v) * px < 22 ? at[drag] - v : 0; // grabbed the point: keep it under the finger
    LV.sel = drag;
    area.setPointerCapture(e.pointerId);
    setLevelsHandle(drag, v + offset);
  });
  area.addEventListener('pointermove', (e) => drag && setLevelsHandle(drag, valueAt(e.clientX) + offset));
  const end = () => (drag = null);
  area.addEventListener('pointerup', end);
  area.addEventListener('pointercancel', end);
  $('#lv-reset').onclick = () => {
    if (!LV) return;
    Object.assign(LV, LV_NONE);
    scheduleLevels();
  };
  $('#lv-cancel').onclick = () => closeLevels(false);
  $('#lv-done').onclick = () => closeLevels(true);
}

// Keys while Levels is open; true when the key was used.
function levelsKey(e, k) {
  if (k === 'Escape') closeLevels(false);
  else if (k === 'Enter' || k === 'v' || k === 'V') closeLevels(true);
  else if (k === 'Tab') {
    const i = LV_HANDLES.indexOf(LV.sel);
    LV.sel = LV_HANDLES[(i + (e.shiftKey ? 2 : 1)) % 3];
    drawLevels();
  } else if (k === 'ArrowLeft' || k === 'ArrowRight') {
    const step = (k === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1);
    const at = LV.sel === 'g' ? greyAt(LV) : LV[LV.sel];
    setLevelsHandle(LV.sel, at + step);
  } else if (k === 'r' || k === 'R') $('#lv-reset').click();
  else if (k === 'f' || k === 'F') toggleFullscreen();
  else return false;
  return true;
}

/* ------------------------------------------------------------ touch */

// Phones and tablets: swipe to flip (left or up = next, like → and ↓), tap a
// look to pick it (again to unpick), double-tap to see it large.
let lastPointer = 'mouse';
let swipedAt = -1e9;
let lastTap = { pos: -1, t: -1e9 };

function tapLook(pos) {
  const now = performance.now();
  const double = lastTap.pos === pos && now - lastTap.t < 350;
  lastTap = { pos, t: now };
  const set = S.view[S.idx];
  if (!set) return;
  if (double) return openSolo(pos);
  const only = set.photos.filter((id) => S.flags.has(photo(id).key));
  if (only.length === 1 && only[0] === set.photos[pos]) clearSet();
  else selectOnly(pos);
}

// In the large view by touch: a tap goes back to the three looks, a double
// tap zooms to actual pixels and back (a tap while zoomed does nothing: you
// may be panning).
let soloTapTimer = 0;
let soloTapAt = -1e9;
function soloTap(e) {
  const now = performance.now();
  if (now - soloTapAt < 350) {
    clearTimeout(soloTapTimer);
    soloTapAt = -1e9;
    toggleZoom(e);
    return;
  }
  soloTapAt = now;
  clearTimeout(soloTapTimer);
  soloTapTimer = setTimeout(() => S.solo && !S.solo.zoom && !LV && closeSolo(), 350);
}

function bindTouch() {
  document.addEventListener('pointerdown', (e) => (lastPointer = e.pointerType), true);
  let t0 = null;
  const start = (e) => {
    if (e.pointerType === 'touch' && e.isPrimary && !(S.solo && S.solo.zoom)) t0 = { x: e.clientX, y: e.clientY, t: e.timeStamp };
  };
  const end = (e) => {
    if (!t0 || e.pointerType !== 'touch') return;
    const dx = e.clientX - t0.x;
    const dy = e.clientY - t0.y;
    const quick = e.timeStamp - t0.t < 800;
    t0 = null;
    if (!quick || Math.max(Math.abs(dx), Math.abs(dy)) < 40) return;
    const d = Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? 1 : -1) : dy < 0 ? 1 : -1;
    swipedAt = performance.now();
    go(d);
  };
  for (const id of ['#stage', '#solo']) {
    $(id).addEventListener('pointerdown', start);
    $(id).addEventListener('pointerup', end);
    $(id).addEventListener('pointercancel', () => (t0 = null));
  }
  // the tap that ends a swipe isn't a click
  document.addEventListener(
    'click',
    (e) => {
      if (performance.now() - swipedAt < 400 && e.target.closest && e.target.closest('#stage, #solo')) {
        e.stopPropagation();
        e.preventDefault();
      }
    },
    true
  );
}

/* ------------------------------------------------------------ chrome */

let toastTimer = null;
function toast(msg, opts = {}) {
  const t = $('#toast');
  t.textContent = msg;
  if (opts.action) {
    const b = el('button', 'toast-action', opts.label || 'Undo');
    b.onclick = () => {
      t.hidden = true;
      opts.action();
    };
    t.append(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), opts.ms || 1800);
}

/* ------------------------------------------------------------ delete from card */

const lastDeletes = []; // [{token, until, restore}], newest last; each undoable for a few seconds
let lastDelete = null; // (kept in step with the newest, for the Menu)

const LITE_NO = "Brackit Lite can't change the card. The desktop app can.";

async function deleteSet() {
  if (LITE) return toast(LITE_NO, { ms: 3000 });
  const set = S.view[S.idx];
  if (!set) return;
  const names = set.photos.map((id) => photo(id).name);
  let res;
  try {
    res = await api('POST', '/api/delete', { ids: set.photos });
  } catch (e) {
    return toast(e.message, { ms: 3500 });
  }
  const flagged = set.photos.map((id) => photo(id).key).filter((k) => S.flags.has(k));
  for (const k of flagged) S.flags.delete(k);
  if (flagged.length) saveFlags();
  const li = S.lib.sets.indexOf(set);
  S.lib.sets.splice(li, 1);
  const idx = S.idx;
  applyFilter(false);
  S.idx = clamp(idx, 0, Math.max(0, S.view.length - 1));
  if (S.solo) {
    const next = S.view[S.idx];
    if (!next || next.kind === 'video') closeSolo();
    else S.solo.pos = selectedPos(next) ?? Math.min(S.solo.pos, next.photos.length - 1);
  }
  pushDelete({
    token: res.token,
    until: Date.now() + res.undoMs,
    restore() {
      S.lib.sets.splice(Math.min(li, S.lib.sets.length), 0, set);
      for (const k of flagged) S.flags.add(k);
      if (flagged.length) saveFlags();
      applyFilter(false);
      const i = S.view.indexOf(set);
      if (i >= 0) S.idx = i;
    },
  });
  render();
  updateFlagsUi();
  const label = names.length > 1 ? `${names[0]} – ${names[names.length - 1]}` : names[0];
  toast(`Deleted ${label} from the card`, { action: undoDelete, label: 'Undo ⌘Z', ms: res.undoMs - 300 });
}

function pushDelete(d) {
  lastDeletes.push(d);
  lastDelete = d;
}

async function undoDelete() {
  if (LITE) return;
  while (lastDeletes.length && Date.now() > lastDeletes.at(-1).until) lastDeletes.pop();
  const d = lastDeletes.pop();
  lastDelete = lastDeletes.at(-1) || null;
  if (!d) return toast('Nothing to undo');
  try {
    await api('POST', '/api/undo-delete', { token: d.token });
  } catch (e) {
    return toast(e.message, { ms: 3500 });
  }
  if (d.card) {
    await openFolder(d.card); // read the card again: the days are back
    return toast('Restored');
  }
  d.restore();
  render();
  updateFlagsUi();
  if (!$('#staged').hidden) renderStaged();
  toast('Restored');
}

/* After an export: offer to delete, from the card, the looks you didn't pick
   in the sets you just exported. Picks and RAW files stay; 10 s undo. */
function unpickedIn(items) {
  const sets = new Set();
  for (const p of items) {
    const set = S.lib.sets.find((s) => s.photos.includes(p.id));
    if (set && set.photos.length > 1) sets.add(set);
  }
  const out = [];
  for (const set of sets) for (const id of set.photos) if (!S.flags.has(photo(id).key)) out.push({ set, id });
  return out;
}

async function cleanUpCard(items) {
  const doomed = unpickedIn(items);
  if (!doomed.length) return;
  let res;
  try {
    res = await api('POST', '/api/delete', { ids: doomed.map((d) => d.id), keepRaw: true });
  } catch (e) {
    return toast(e.message, { ms: 3500 });
  }
  const before = new Map(); // set -> its photo list, for undo
  for (const { set, id } of doomed) {
    if (!before.has(set)) before.set(set, set.photos.slice());
    set.photos = set.photos.filter((x) => x !== id);
  }
  pushDelete({
    token: res.token,
    until: Date.now() + res.undoMs,
    restore() {
      for (const [set, photos] of before) set.photos = photos;
    },
  });
  ticksChanged();
  render();
  drawTicks();
  toast(`Deleted ${fmtN(doomed.length)} unpicked look${doomed.length === 1 ? '' : 's'} from the card`, {
    action: undoDelete,
    label: 'Undo ⌘Z',
    ms: res.undoMs - 300,
  });
}

/* Full screen: in the app the native window goes full screen (the system
   WebView's element full screen is unreliable); in a browser, the page does. */
const inApp = () => S.server && S.server.shell === 'tauri';
let appFs = false;
const isFullscreen = () => (inApp() ? appFs : !!document.fullscreenElement);

function onFullscreenChange(on) {
  document.body.classList.toggle('fs', on);
  // leaving full screen (Esc, green button) also leaves an inspect view that entered it
  if (!on && S.solo && S.solo.ownsFs) closeSolo();
  setTimeout(() => window.dispatchEvent(new Event('resize')), 50);
}

let fsSettleUntil = 0; // macOS animates full screen; ignore stale window state meanwhile
async function setFullscreen(on) {
  if (on === isFullscreen()) return true;
  if (inApp()) {
    fsSettleUntil = Date.now() + 1500;
    await api('POST', '/api/window', { cmd: 'fullscreen', on }).catch(() => null);
    appFs = on;
    onFullscreenChange(on);
    return true;
  }
  try {
    if (on) await document.documentElement.requestFullscreen();
    else await document.exitFullscreen();
    return true;
  } catch {
    if (on) toast('Full screen unavailable');
    return false;
  }
}

// F: the full-screen switch. It never closes the inspect view: once you
// press F, full screen is yours, so leaving the inspect view keeps it.
function toggleFullscreen() {
  if (S.solo) S.solo.ownsFs = false;
  setFullscreen(!isFullscreen());
}

function videoEl() {
  return document.querySelector('#stage video');
}

function bindUi() {
  $('#choose').onclick = LITE
    ? () => LITE.pick(LITE.canPickFolder ? 'folder' : 'files')
    : async () => {
        const p = await chooseFolder('Choose your SD card or a folder of photos', '/Volumes');
        if (p) openFolder(p);
      };
  if (LITE) $('#lite-files').onclick = () => LITE.pick('files');
  $('#path-form').onsubmit = (e) => {
    e.preventDefault();
    const v = $('#path-input').value.trim();
    if (v) openFolder(v);
  };
  $('#folder').onclick = () => (S.lib ? openFolder(S.lib.root) : showWelcome());
  bindSurvey();
  bindTouch();
  bindLevels();
  $('#staged-btn').onclick = () => openStaged();
  $('#ov-btn').onclick = () => openOverview();
  $('#lib-btn').onclick = () => (LIB.open ? closeLibrary() : openLibrary());
  bindLibrary();
  $('#menu-btn').onclick = (e) => {
    e.stopPropagation();
    $('#menu').hidden ? openMenu() : closeMenu();
  };
  document.addEventListener('click', (e) => {
    if (!$('#menu').hidden && !e.target.closest('#menu')) closeMenu();
  });
  $('#eject-btn').onclick = () => S.lib && ejectCard(S.lib.root, S.lib.volume && S.lib.volume.name);
  $('#fs-btn').onclick = toggleFullscreen;
  $('#help-btn').onclick = () => ($('#help').hidden = !$('#help').hidden);
  $('#help').onclick = () => ($('#help').hidden = true);
  $('#staged-close').onclick = closeStaged;
  $('#export').onclick = doExport;
  try {
    $('#with-raw').checked = localStorage.getItem('brackit:withRaw') === '1';
  } catch {}
  $('#with-raw').onchange = () => {
    try {
      localStorage.setItem('brackit:withRaw', withRaw() ? '1' : '0');
    } catch {}
    renderStaged();
  };
  $('#clear-flags').onclick = () => {
    const items = stagedPhotos();
    const btn = $('#clear-flags');
    if (!items.length) return;
    if (!btn.dataset.armed) {
      // ask by relabelling the button rather than a modal dialog
      btn.dataset.armed = '1';
      btn.textContent = `Unstage all ${items.length}?`;
      setTimeout(() => {
        delete btn.dataset.armed;
        btn.textContent = 'Clear';
      }, 3000);
      return;
    }
    delete btn.dataset.armed;
    btn.textContent = 'Clear';
    for (const p of items) S.flags.delete(p.key);
    saveFlags();
    updateFlagsUi();
    renderStaged();
  };
  $('#dest').onclick = async () => {
    if (LITE) return LITE.chooseDest();
    const p = await chooseFolder('Export to…', folderDest());
    if (p) {
      S.dest = p;
      renderStaged();
    }
  };
  $('#to-photos').onclick = togglePhotos;
  $('#ticks').onclick = (e) => {
    const r = e.target.getBoundingClientRect();
    S.idx = clamp(Math.floor(((e.clientX - r.left) / r.width) * S.view.length), 0, S.view.length - 1);
    $('#peek').hidden = true;
    render();
  };
  $('#ticks').onmousemove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    TL.mx = e.clientX - r.left;
    if (TL.target === 0) {
      if (TL.strength === 0) TL.fx = TL.mx; // bulge appears under the cursor
      TL.target = 1;
    }
    animateTimeline();
    peekAt(e);
  };
  $('#ticks').onmouseleave = () => {
    $('#peek').hidden = true;
    peekIdx = -1;
    TL.target = 0;
    animateTimeline();
  };
  $('#solo-frame').onclick = (e) => !LV && (lastPointer === 'touch' ? soloTap(e) : toggleZoom(e));
  $('#solo-close').onclick = (e) => {
    e.stopPropagation();
    closeSolo();
  };
  $('#solo-frame').onmousemove = (e) => {
    if (!S.solo || !S.solo.zoom) return;
    const r = e.currentTarget.getBoundingClientRect();
    zoomTo(clamp((e.clientX - r.left) / r.width, 0, 1), clamp((e.clientY - r.top) / r.height, 0, 1));
  };

  // editor
  bindCropDrag();
  $('#angle').oninput = (e) => setAngle(parseFloat(e.target.value));
  $('#angle').onpointerdown = () => $('#editor').classList.add('rotating');
  window.addEventListener('pointerup', () => $('#editor').classList.remove('rotating'));
  $('#aspects').onclick = (e) => {
    const b = e.target.closest('button');
    if (b && b.dataset.a) setAspect(b.dataset.a);
  };
  $('#edit-reset').onclick = () => {
    if (!S.editor) return;
    S.editor.angle = 0;
    S.editor.crop = { ...IDENTITY.crop };
    $('#angle').value = 0;
    setAspect('orig');
  };
  $('#edit-cancel').onclick = () => closeEditor(false);
  $('#edit-done').onclick = () => closeEditor(true);

  // browser: Esc in full screen is swallowed by the browser itself
  document.addEventListener('fullscreenchange', () => onFullscreenChange(!!document.fullscreenElement));
  let chromeTimer = null;
  document.addEventListener('mousemove', (e) => {
    if (!document.body.classList.contains('fs')) return;
    const near = e.clientY < 70 || e.clientY > window.innerHeight - 80;
    document.body.classList.toggle('chrome', near);
    clearTimeout(chromeTimer);
    if (near) chromeTimer = setTimeout(() => document.body.classList.remove('chrome'), 2500);
  });

  let rt = null;
  const onResize = () => {
    clearTimeout(rt);
    rt = setTimeout(async () => {
      if (inApp() && Date.now() > fsSettleUntil) {
        // catch the green-button / menu full screen too
        const w = await api('POST', '/api/window', { cmd: 'state' }).catch(() => null);
        if (w && typeof w.fullscreen === 'boolean' && w.fullscreen !== appFs) {
          appFs = w.fullscreen;
          return onFullscreenChange(appFs);
        }
      }
      drawTicks();
      if (!$('#survey').hidden) drawSurveyChart();
      if (S.editor) layoutEditor();
      else if (!$('#viewer').hidden) render();
    }, 80);
  };
  window.addEventListener('resize', onResize);
  document.addEventListener('keydown', (e) => {
    // A clicked button keeps focus, and Space/Enter would press it again on top
    // of Brackit's own shortcut. Keys belong to Brackit, not to buttons.
    // (Someone who reached a button with Tab is using the keyboard on purpose:
    // there, Space/Enter press it as usual.)
    const t = e.target;
    if (t && t.dataset && t.dataset.mouse && (t.tagName === 'BUTTON' || (t.tagName === 'INPUT' && t.type === 'checkbox'))) {
      t.blur();
      if (e.key === ' ' || e.key === 'Enter') e.preventDefault();
    }
    if (t && t.tagName === 'BUTTON' && !t.dataset.mouse && (e.key === ' ' || e.key === 'Enter')) return;
    if (e.repeat && FLIP_KEYS[e.key]) holdFlip();
    onKey(e);
  });
  // remember which buttons got focus from the mouse (vs. Tab)
  document.addEventListener('mousedown', (e) => {
    const b = e.target.closest && e.target.closest('button, input[type=checkbox]');
    if (b) b.dataset.mouse = '1';
  });
  document.addEventListener('focusin', (e) => {
    const b = e.target;
    if (b && b.dataset && b.dataset.mouse) setTimeout(() => document.activeElement !== b && delete b.dataset.mouse, 0);
  });
  document.addEventListener('focusout', (e) => e.target && e.target.dataset && delete e.target.dataset.mouse);
  // and clicking a button shouldn't leave it holding focus at all
  document.addEventListener('mouseup', (e) => {
    const b = e.target.closest && e.target.closest('button');
    if (b) setTimeout(() => b.blur(), 0);
  });
  document.addEventListener('keyup', (e) => {
    if (FLIP_KEYS[e.key]) releaseFlip();
  });
}

/* ------------------------------------------------------------ histogram */

/* H: a small histogram of what's on screen. Luminance as a soft filled
   area, R G B as thin lines; amber marks at either end mean clipping
   (more than 0.2 % of pixels pure black or pure white). */
S.showHist = (() => {
  try {
    return localStorage.getItem('brackit:hist') === '1';
  } catch {
    return false;
  }
})();
const histCache = new WeakMap();
const BINS = 64;

function histogramOf(src) {
  if (src && src.classList && src.classList.contains('crop-view')) src = src.querySelector('img');
  if (!src) return null;
  if (histCache.has(src)) return histCache.get(src);
  const sw = srcW(src);
  const sh = srcH(src);
  if (!sw || !sh) return null;
  const w = 200;
  const h = Math.max(1, Math.round((w * sh) / sw));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, w, h);
  let data;
  try {
    data = ctx.getImageData(0, 0, w, h).data;
  } catch {
    return null;
  }
  const r = new Float64Array(BINS);
  const g = new Float64Array(BINS);
  const b = new Float64Array(BINS);
  const l = new Float64Array(BINS);
  let lo = 0;
  let hi = 0;
  const n = data.length / 4;
  for (let i = 0; i < data.length; i += 4) {
    const R = data[i];
    const G = data[i + 1];
    const B = data[i + 2];
    const L = 0.2126 * R + 0.7152 * G + 0.0722 * B;
    r[R >> 2]++;
    g[G >> 2]++;
    b[B >> 2]++;
    l[Math.min(63, L >> 2)]++;
    if (R <= 1 && G <= 1 && B <= 1) lo++;
    if (R >= 254 || G >= 254 || B >= 254) hi++;
  }
  const out = { r, g, b, l, clipLo: lo / n > 0.002, clipHi: hi / n > 0.002 };
  histCache.set(src, out);
  return out;
}

// A histogram as levels would leave it: each channel's bins moved through the
// same table (the luminance is approximate, the channels exact).
function leveledHist(hs, lv) {
  const t = levelsLut(lv);
  const move = (arr) => {
    const out = new Float64Array(BINS);
    for (let i = 0; i < BINS; i++) out[t[i * 4 + 2] >> 2] += arr[i];
    return out;
  };
  const n = hs.l.reduce((a, v) => a + v, 0) || 1;
  const l = move(hs.l);
  return { r: move(hs.r), g: move(hs.g), b: move(hs.b), l, clipLo: l[0] / n > 0.002, clipHi: l[BINS - 1] / n > 0.002 };
}

function histCanvas(src, W, H, cls, lv) {
  const c = document.createElement('canvas');
  c.className = 'hist' + (cls ? ' ' + cls : '');
  c.width = Math.round(W * dpr());
  c.height = Math.round(H * dpr());
  c.style.width = W + 'px';
  c.style.height = H + 'px';
  let hs = histogramOf(src);
  if (!hs) return c;
  if (lv) hs = leveledHist(hs, lv);
  const ctx = c.getContext('2d');
  ctx.scale(dpr(), dpr());
  // scale to the tallest interior bin so a spike at either end doesn't flatten the rest
  let max = 1;
  for (const arr of [hs.l, hs.r, hs.g, hs.b]) for (let i = 1; i < BINS - 1; i++) max = Math.max(max, arr[i]);
  const x = (i) => (i / (BINS - 1)) * W;
  const y = (v) => H - Math.min(1, v / max) * (H - 1);
  ctx.beginPath();
  ctx.moveTo(0, H);
  for (let i = 0; i < BINS; i++) ctx.lineTo(x(i), y(hs.l[i]));
  ctx.lineTo(W, H);
  ctx.closePath();
  ctx.fillStyle = 'rgba(233, 230, 223, 0.28)';
  ctx.fill();
  const line = (arr, color) => {
    ctx.beginPath();
    for (let i = 0; i < BINS; i++) (i ? ctx.lineTo : ctx.moveTo).call(ctx, x(i), y(arr[i]));
    ctx.strokeStyle = color;
    ctx.lineWidth = W > 100 ? 1 : 0.75;
    ctx.stroke();
  };
  line(hs.r, 'rgba(232, 96, 80, 0.75)');
  line(hs.g, 'rgba(110, 196, 110, 0.75)');
  line(hs.b, 'rgba(96, 140, 232, 0.75)');
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  ctx.fillStyle = accent;
  if (hs.clipLo) ctx.fillRect(0, 0, W > 100 ? 2 : 1.5, H);
  if (hs.clipHi) ctx.fillRect(W - (W > 100 ? 2 : 1.5), 0, W > 100 ? 2 : 1.5, H);
  return c;
}

function toggleHistogram() {
  S.showHist = !S.showHist;
  try {
    localStorage.setItem('brackit:hist', S.showHist ? '1' : '0');
  } catch {}
  if (!S.lib || $('#viewer').hidden) return;
  render();
  if (S.solo) renderSolo();
  toast(S.showHist ? 'Histogram on' : 'Histogram off');
}

/* ------------------------------------------------------------ menu */

/* Every tool, in one list. A menu item simply replays its key through the
   same handler, so the menu, the Mac menu bar and the keyboard can never
   disagree. `when` says when the item applies; `on` marks toggles. */
const inViewer = () => !!S.lib && !$('#viewer').hidden;
const curSet = () => S.view[S.idx];
const isPhotoSet = () => inViewer() && curSet() && curSet().kind !== 'video';
const MENU = [
  ['View', [
    { id: 'inspect', label: 'Inspect look', key: 'Space', press: { key: ' ' }, when: () => inViewer() && curSet(), on: () => !!S.solo },
    { id: 'zoom', label: 'Actual pixels', key: 'Z', press: { key: 'z' }, when: () => !!S.solo, on: () => !!(S.solo && S.solo.zoom) },
    { id: 'overview', label: 'Overview', key: 'G', press: { key: 'g' }, when: inViewer },
    { id: 'fullscreen', label: 'Full screen', key: 'F', press: { key: 'f' }, on: () => isFullscreen() },
    { id: 'info', label: 'Camera settings & recipe', key: 'I', press: { key: 'i' }, when: isPhotoSet, on: () => S.showInfo },
    { id: 'histogram', label: 'Histogram', key: 'H', press: { key: 'h' }, when: inViewer, on: () => S.showHist },
    { id: 'loupe', label: 'Loupe', key: '`', press: { key: '`', code: 'Backquote' }, when: () => !!S.lib || LIB.open, on: () => TOOLS.loupe },
    { id: 'clipping', label: 'Clipping (blown / crushed)', key: 'W', press: { key: 'w' }, when: () => !!S.lib || LIB.open, on: () => TOOLS.clip },
    { id: 'annotations', label: 'Annotations (focus, faces)', key: 'A', press: { key: 'a' }, when: () => !!S.lib || LIB.open, on: () => TOOLS.notes },
    { id: 'brackets', label: 'Brackets only', key: 'B', press: { key: 'b' }, when: inViewer, on: () => S.bracketsOnly },
  ]],
  ['Photo', [
    { id: 'pick1', label: 'Pick look 1', key: '1', press: { key: '1', code: 'Digit1' }, when: inViewer },
    { id: 'pick2', label: 'Pick look 2', key: '2', press: { key: '2', code: 'Digit2' }, when: () => inViewer() && curSet() && curSet().photos.length > 1 },
    { id: 'pick3', label: 'Pick look 3', key: '3', press: { key: '3', code: 'Digit3' }, when: () => inViewer() && curSet() && curSet().photos.length > 2 },
    { id: 'unpick', label: 'Unpick this shot', key: '0', press: { key: '0', code: 'Digit0' }, when: inViewer },
    { id: 'nextunpicked', label: 'Next unpicked shot', key: 'U', press: { key: 'u' }, when: inViewer },
    { id: 'crop', label: 'Crop & straighten…', key: 'C', press: { key: 'c' }, when: isPhotoSet },
    { id: 'levels', label: 'Levels…', key: 'V', press: { key: 'v' }, when: isPhotoSet, on: () => !!LV },
    { id: 'delete', label: 'Delete from card', key: '⌘⌫', press: { key: 'Backspace', metaKey: true }, when: () => inViewer() && !LITE },
    { id: 'undo', label: 'Undo delete', key: '⌘Z', press: { key: 'z', metaKey: true }, when: () => lastDeletes.some((d) => Date.now() < d.until) },
  ]],
  ['Card', [
    { id: 'open', label: 'Choose folder, dates or card…', key: 'O', press: { key: 'o' }, when: inViewer },
    { id: 'daydone', label: 'Mark day done / not done', key: 'D', press: { key: 'd' }, when: () => !$('#survey').hidden && !!(SV.data && SV.data.days) },
    { id: 'cleanup', label: 'Clean up done days…', key: 'X', press: { key: 'x' }, when: () => !$('#survey').hidden && !LITE && doneDays().length > 0 },
    { id: 'eject', label: 'Eject card', key: '⌘E', press: { key: 'e', metaKey: true }, when: () => !!(S.lib && S.lib.volume && S.lib.volume.ejectable) },
  ]],
  ['Library', [
    { id: 'library', label: 'Library of the export folder', key: 'L', press: { key: 'l' }, when: () => !!S.server && !LITE, on: () => LIB.open },
  ]],
  ['Export', [
    { id: 'staged', label: 'Show picks', key: 'S', press: { key: 's' }, when: inViewer },
    { id: 'export', label: 'Export picks', key: 'E', press: { key: 'e' }, when: () => inViewer() && stagedPhotos().length > 0 },
    { id: 'tophotos', label: 'Export to Apple Photos', key: 'P', press: { key: 'p' }, when: () => !$('#staged').hidden && !!S.server.canPhotos, on: () => S.dest === PHOTOS },
  ]],
  ['Help', [{ id: 'keys', label: 'Keyboard shortcuts', key: '?', press: { key: '?' } }]],
];

function runCommand(id) {
  const item = MENU.flatMap(([, items]) => items).find((i) => i.id === id);
  if (!item || (item.when && !item.when())) return;
  closeMenu();
  const pr = item.press;
  onKey({
    key: pr.key,
    code: pr.code || '',
    metaKey: !!pr.metaKey,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    target: document.body,
    preventDefault() {},
  });
}
window.brackitCommand = runCommand; // the Mac app's menu bar calls this

// A quiet reminder of the main keys under the photos, until the first pick
// (and never again once something has been exported).
function keysLearned() {
  try {
    return localStorage.getItem('brackit:keysLearned') === '1';
  } catch {
    return false;
  }
}
function learnKeys() {
  const h = $('#key-hint');
  if (h) h.hidden = true;
}

function openMenu(fromKey) {
  const box = $('#menu');
  box.replaceChildren();
  for (const [title, items] of MENU) {
    const sec = el('div', 'menu-sec');
    sec.append(el('div', 'menu-title', title));
    for (const it of items) {
      const b = el('button', 'menu-item');
      const ok = !it.when || it.when();
      b.disabled = !ok;
      if (it.on && it.on()) b.classList.add('on');
      b.append(el('span', 'menu-label', it.label), el('span', 'menu-key', it.key));
      b.onclick = () => runCommand(it.id);
      sec.append(b);
    }
    box.append(sec);
  }
  box.hidden = false;
  if (fromKey) menuStep(1);
}
// ↑ ↓ move through the enabled menu items; ↵ runs the focused one
function menuStep(d) {
  const items = [...document.querySelectorAll('#menu .menu-item:not(:disabled)')];
  if (!items.length) return;
  const i = items.indexOf(document.activeElement);
  const next = i === -1 ? (d > 0 ? 0 : items.length - 1) : (i + d + items.length) % items.length;
  items[next].focus();
}
function closeMenu() {
  $('#menu').hidden = true;
}

// Forward and back through the sets: → ↓ j and ← ↑ k (and . ,), all the same.
// While one is held, only what's on screen is loaded; letting go resumes the
// rest and sharpens the picture. (The release can be missed, say when another
// window comes up, so it also counts as let go once the repeats stop.)
let holdTimer = 0;
function holdFlip() {
  S.flipping = true;
  clearTimeout(holdTimer);
  holdTimer = setTimeout(releaseFlip, 700);
}
function releaseFlip() {
  clearTimeout(holdTimer);
  if (!S.flipping) return;
  S.flipping = false;
  if (S.lib && !$('#viewer').hidden) scheduleRender();
}
const FLIP_KEYS = { ArrowRight: 1, ArrowDown: 1, j: 1, J: 1, '.': 1, ArrowLeft: -1, ArrowUp: -1, k: -1, K: -1, ',': -1 };

function onKey(e) {
  if (e.target.tagName === 'INPUT' && e.target.type === 'text') return;
  // ⌘/Ctrl/Shift + digit = add to a multi-pick (browsers reserve ⌘1-9 for
  // tabs, so Shift works there too). Other modified keys belong to the system.
  const digit = /^Digit([0-9])$/.exec(e.code);
  const addMod = e.metaKey || e.ctrlKey || e.shiftKey;
  const cmd = e.metaKey || e.ctrlKey;
  const delKey = cmd && (e.key === 'Backspace' || e.key === 'Delete');
  const undoKey = cmd && !e.shiftKey && (e.key === 'z' || e.key === 'Z');
  const ejectKey = cmd && (e.key === 'e' || e.key === 'E');
  if ((e.metaKey || e.ctrlKey || e.altKey) && !digit && !delKey && !undoKey && !ejectKey) return;
  if (cleaning()) {
    // before anything else: no other key works while days are being deleted
    e.preventDefault();
    cleanupKey(e, digit ? digit[1] : e.key);
    return;
  }
  if (ejectKey) {
    e.preventDefault();
    if (S.lib && S.lib.volume && S.lib.volume.ejectable) ejectCard(S.lib.root, S.lib.volume.name);
    else if (!$('#survey').hidden && SV.data && SV.data.volume && SV.data.volume.ejectable) ejectCard(SV.data.root, SV.data.volume.name);
    return;
  }
  const k = digit ? digit[1] : delKey ? 'DeleteSet' : undoKey ? 'Undo' : e.key;

  // the Library takes the keys it knows; inspection tools still work there
  if (typeof libraryKey === 'function' && libraryKey(e, k)) return e.preventDefault();

  if (!$('#menu').hidden) {
    if (k === 'ArrowDown' || k === 'ArrowUp') {
      menuStep(k === 'ArrowDown' ? 1 : -1);
      return e.preventDefault();
    }
    if (k === 'Enter' && document.activeElement && document.activeElement.classList.contains('menu-item')) {
      document.activeElement.click();
      return e.preventDefault();
    }
    closeMenu();
    if (k === 'Escape' || k === 'm' || k === 'M') return e.preventDefault();
  } else if ((k === 'm' || k === 'M') && !S.editor) {
    openMenu(true);
    return e.preventDefault();
  }

  if (!$('#help').hidden) {
    $('#help').hidden = true;
    return e.preventDefault();
  }
  if (k === '?') {
    $('#help').hidden = false;
    return;
  }

  // inspection tools work wherever a photo is on screen
  if (!S.editor && (S.lib || LIB.open)) {
    if (k === '`' || e.code === 'Backquote') {
      toggleLoupe();
      return e.preventDefault();
    }
    if ((k === 'w' || k === 'W') && $('#survey').hidden) {
      toggleClipping();
      return e.preventDefault();
    }
    if (k === 'a' && $('#survey').hidden) {
      toggleNotes();
      return e.preventDefault();
    }
  }
  if (LIB.open) {
    if (k === 'f' || k === 'F') toggleFullscreen();
    return; // nothing else reaches the viewer behind the Library
  }

  if (S.editor) {
    if (k === 'Escape') closeEditor(false);
    else if (k === 'Enter') closeEditor(true);
    else if (k === '[' || k === '{') setAngle(S.editor.angle - (e.shiftKey ? 1 : 0.1));
    else if (k === ']' || k === '}') setAngle(S.editor.angle + (e.shiftKey ? 1 : 0.1));
    else if (k === 'r' || k === 'R') $('#edit-reset').click();
    else if (/^[1-6]$/.test(k)) setAspect(['free', 'orig', '1', '1.25', '1.7778', '2.39'][Number(k) - 1]);
    else if (k.startsWith('Arrow')) nudgeCrop(k, e.shiftKey ? 0.05 : 0.01);
    else if (k === '-' || k === '_') scaleCrop(e.shiftKey ? 0.9 : 0.98);
    else if (k === '=' || k === '+') scaleCrop(e.shiftKey ? 1.1 : 1.02);
    else return;
    return e.preventDefault();
  }

  if (LV) {
    // the photo stays put while Levels is open
    levelsKey(e, k);
    return e.preventDefault();
  }

  if (!$('#overview').hidden) {
    if (k === 'ArrowRight' || k === 'j' || k === 'J') moveOverviewCursor(OV.cursor + 1);
    else if (k === 'ArrowLeft' || k === 'k' || k === 'K') moveOverviewCursor(OV.cursor - 1);
    else if (k === 'ArrowDown') overviewVertical(1);
    else if (k === 'ArrowUp') overviewVertical(-1);
    else if (k === 'Home') moveOverviewCursor(0);
    else if (k === 'End') moveOverviewCursor(OV.tiles.length - 1);
    else if (k === 'Enter' || k === ' ') closeOverview(OV.cursor);
    else if (k === 'Escape' || k === 'g' || k === 'G') closeOverview();
    else if (k === 'f' || k === 'F') toggleFullscreen();
    else return;
    return e.preventDefault();
  }

  if (!$('#staged').hidden) {
    if (k === 'Escape' || k === 's' || k === 'S') closeStaged();
    else if (k === 'Enter' || k === 'e' || k === 'E') LITE && LITE.pendingShare ? LITE.pendingShare.click() : doExport();
    else if ((k === 'r' || k === 'R') && !$('#raw-opt').hidden) {
      $('#with-raw').checked = !$('#with-raw').checked;
      $('#with-raw').onchange();
    } else if (k === 'd' || k === 'D') $('#dest').click();
    else if (k === 'p' || k === 'P') togglePhotos();
    else if ((k === 'x' || k === 'X') && $('#export-result .cleanup')) $('#export-result .cleanup').click();
    else if (k === 'f' || k === 'F') toggleFullscreen();
    else return;
    return e.preventDefault();
  }

  if (!$('#survey').hidden) {
    if (k === 'Enter') openScoped();
    else if (k === 'Escape') (S.lib ? backToPhotos() : $('#survey-back').click());
    else if (k === 'a' || k === 'A') quickRange('all');
    else if (k === 'l' || k === 'L') quickRange('last');
    else if (k === 'w' || k === 'W') quickRange('week');
    else if (k === 'n' || k === 'N') quickRange('new');
    else if (k === 'd' || k === 'D') markDays();
    else if (k === 'x' || k === 'X') openCleanup();
    else if (k === 'Undo') undoDelete();
    else if (k === 'ArrowLeft' || k === 'ArrowRight') stepDay(k === 'ArrowRight' ? 1 : -1, e.shiftKey);
    else if (k === '[' || k === ']') stepSurveyFolder(k === ']' ? 1 : -1);
    else if (k === 'f' || k === 'F') toggleFullscreen();
    else return;
    return e.preventDefault();
  }

  if (!$('#welcome').hidden) {
    const n = /^[1-9]$/.test(k) && document.querySelector(`#volumes .volume[data-n="${k}"]`);
    if (n) n.click();
    else if (k === 'o' || k === 'O') $('#choose').click();
    else if (LITE && (k === 'p' || k === 'P')) $('#lite-files').click();
    else if (k === '/' && !LITE) $('#path-input').focus();
    else if (k === 'f' || k === 'F') toggleFullscreen();
    else return;
    return e.preventDefault();
  }

  if ($('#viewer').hidden) {
    if (k === 'f' || k === 'F') toggleFullscreen();
    return;
  }
  if (k === 'DeleteSet') {
    e.preventDefault();
    return deleteSet();
  }
  if (k === 'Undo') {
    e.preventDefault();
    return undoDelete();
  }

  const set = S.view[S.idx];
  if (FLIP_KEYS[k]) {
    go(FLIP_KEYS[k] * (e.shiftKey ? 10 : 1));
    return e.preventDefault();
  }
  switch (k) {
    case 'Home':
      S.idx = 0;
      render();
      break;
    case 'End':
      S.idx = S.view.length - 1;
      render();
      break;
    case '1':
    case '2':
    case '3':
    case '4':
    case '5':
    case '6':
    case '7':
    case '8':
    case '9': {
      if (!set) break;
      const pos = Number(k) - 1;
      if (pos >= set.photos.length) break;
      const multi = set.photos.filter((id) => S.flags.has(photo(id).key)).length > 1;
      if (digit && addMod) toggleFlag(pos);
      else if (S.solo && multi) {
        // looking around a multi-pick in the large view: switch, don't wipe picks
      } else selectOnly(pos);
      if (S.solo && S.solo.pos !== pos) {
        S.solo.pos = pos;
        renderSolo();
      }
      break;
    }
    case '0':
      clearSet();
      break;
    case ' ': {
      const v = videoEl();
      if (v) v.paused ? v.play() : v.pause();
      else if (S.solo) closeSolo();
      else if (set) openSolo(selectedPos(set) ?? S.hoverPos ?? 0, { fullscreen: true });
      break;
    }
    case 'Enter':
      if (!S.solo && set && set.kind !== 'video') openSolo(S.hoverPos ?? 0);
      break;
    case 'z':
    case 'Z':
      if (S.solo) toggleZoom();
      break;
    case 'i':
    case 'I':
      if (S.solo) toggleInfo();
      else if (set && set.kind !== 'video') {
        S.showInfo = false;
        openSolo(selectedPos(set) ?? S.hoverPos ?? 0);
        toggleInfo();
      }
      break;
    case 'c':
    case 'C':
      openEditor();
      break;
    case 'v':
    case 'V':
      if (set && set.kind !== 'video') openLevels(S.solo ? S.solo.pos : selectedPos(set) ?? S.hoverPos ?? 0);
      break;
    case 'Escape':
      if (S.solo) closeSolo();
      else if (isFullscreen()) setFullscreen(false);
      break;
    case 'f':
    case 'F':
      toggleFullscreen();
      break;
    case 's':
    case 'S':
      openStaged();
      break;
    case 'e':
    case 'E':
      exportAll();
      break;
    case 'b':
    case 'B':
      S.bracketsOnly = !S.bracketsOnly;
      applyFilter(true);
      toast(S.bracketsOnly ? 'Brackets only' : 'All photos & videos');
      render();
      break;
    case 'u':
    case 'U':
      nextUnflagged();
      break;
    case 'g':
    case 'G':
      openOverview();
      break;
    case 'h':
    case 'H':
      toggleHistogram();
      break;
    case 'l':
    case 'L':
      if (LITE) toast('The Library of your export folder is in the desktop app', { ms: 3000 });
      else openLibrary();
      break;
    case 'o':
    case 'O':
      if (S.solo) closeSolo();
      openFolder(S.lib.root);
      break;
    default:
      return;
  }
  e.preventDefault();
}

// Start once every script on the page has run (tools.js and library.js come
// after this one; Brackit Lite answers the first request instantly).
function start() {
  boot().catch((e) => {
    document.body.textContent = 'Brackit could not start: ' + e.message;
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
else start();
