'use strict';
/* Days done with, and cleaning them off the card.

   On the card screen each day says how much of it was exported. A day is
   "likely done" when something of it was exported, no pick is waiting and
   nothing was shot after your last export; D marks a day done, or not done,
   by hand. X opens the clean-up: tick days, look at what would go, type the
   number of files. Nothing is ticked for you, and there's a minute to undo. */

/* ------------------------------------------------------------ which days are done */

const dayInfo = (day) => (SV.data && SV.data.days && SV.data.days[day]) || null;

// 'done' (marked by hand), 'likely' or null
function dayStatus(day) {
  const d = dayInfo(day);
  if (!d) return null;
  const m = (SV.data.marks || {})[day];
  if (m && !m.done) return null;
  if (m && m.done && m.n === d.total) return 'done'; // (a day that has grown isn't)
  return d.exported && !d.waiting && !d.newer ? 'likely' : null;
}
const doneDays = () => Object.keys((SV.data && SV.data.days) || {}).filter(dayStatus).sort();
const plural = (n, one, many) => `${fmtN(n)} ${n === 1 ? one : many || one + 's'}`;

// Under the chart: what the marks mean, the chosen day in words, the way on.
function renderDays() {
  const row = $('#survey-days');
  const days = SV.data.days;
  row.hidden = !days;
  if (!days) return;
  const st = Object.keys(days).map(dayStatus);
  const likely = st.filter((x) => x === 'likely').length;
  const done = st.filter((x) => x === 'done').length;
  const some = Object.values(days).some((d) => d.exported);
  const legend = $('#days-legend');
  legend.innerHTML = '';
  if (some) legend.append(el('i', 'mark-exported'), 'exported');
  if (likely) legend.append(el('i', 'mark-likely'), plural(likely, 'day') + ' likely done');
  if (done) legend.append(el('i', 'mark-done'), plural(done, 'day') + ' marked done');
  // the chosen day (or days)
  const sel = SV.from || SV.to ? selectedDays().map((d) => d.day) : [];
  const btn = $('#day-mark');
  btn.hidden = !sel.length || !!SV.after;
  if (!btn.hidden) {
    const all = sel.every(dayStatus);
    btn.innerHTML = '';
    btn.append(all ? 'Mark not done' : 'Mark done', ' ', el('kbd', '', 'D'));
  }
  const words = $('#day-words');
  words.textContent = '';
  if (sel.length === 1 && !SV.after) {
    const d = days[sel[0]];
    const s = dayStatus(sel[0]);
    const bits = [`${fmtN(d.exported)} of ${fmtN(d.total)} exported`];
    if (d.waiting) bits.push(plural(d.waiting, 'pick') + ' not exported yet');
    if (d.newer && d.exported) bits.push('photos taken after your last export');
    if (s) bits.push(s === 'done' ? 'marked done' : 'likely done');
    words.textContent = bits.join(' · ');
  }
  $('#clean-open').hidden = LITE || !(likely + done);
}

async function markDays() {
  const sel = SV.from || SV.to ? selectedDays().map((d) => d.day) : [];
  if (!SV.data.days || !sel.length || SV.after) return toast('Choose a day first (← →)', { ms: 2500 });
  const done = !sel.every(dayStatus);
  const days = {};
  for (const day of sel) days[day] = { done, n: SV.data.days[day].total };
  try {
    SV.data.marks = (await api('PUT', '/api/days', { days })).marks;
  } catch (e) {
    return toast(e.message, { ms: 3500 });
  }
  renderSurvey();
}

/* ------------------------------------------------------------ cleaning up */

const CL = { step: null, root: '', plan: null, ticked: new Set(), cursor: 0, busy: false, ok: false, token: 0 };
const cleaning = () => !$('#cleanup').hidden;
const cardName = () => `“${$('#survey-name').textContent}”`;

async function openCleanup() {
  if (LITE) return toast(LITE_NO, { ms: 3000 });
  if (exporting) return toast('Wait for the export to finish', { ms: 2500 });
  if (!SV.data || !doneDays().length) return toast('No days are done yet: export from a day, or mark it done (D)', { ms: 3500 });
  Object.assign(CL, { root: SV.data.root, plan: null, cursor: 0, ok: false });
  CL.ticked.clear(); // nothing is chosen for you
  $('#survey').hidden = true;
  $('#cleanup').hidden = false;
  await planFor(doneDays(), 'days');
}
function closeCleanup() {
  CL.token++;
  CL.busy = false;
  $('#cleanup').hidden = true;
  $('#survey').hidden = false;
  renderSurvey();
}

// Ask the server what deleting `days` would take away, then show `step`.
async function planFor(days, step, look) {
  const token = ++CL.token;
  const from = CL.step;
  CL.busy = true;
  cleanStatus('Checking your copies…');
  if (!CL.plan) $('#clean-body').innerHTML = '';
  try {
    const plan = await api('POST', '/api/cleanup/plan', { path: CL.root, days, look });
    if (token !== CL.token) return;
    CL.plan = plan;
    CL.step = step;
    CL.ok = false;
    CL.busy = false;
    cleanStatus('');
    renderCleanup();
  } catch (e) {
    if (token !== CL.token) return;
    CL.busy = false;
    CL.step = from;
    cleanStatus(e.message);
  }
}
const cleanStatus = (t) => ($('#clean-status').textContent = t);

function renderCleanup() {
  const p = CL.plan;
  const body = $('#clean-body');
  const go = $('#clean-go');
  body.innerHTML = '';
  $('#clean-step').textContent = { days: '1 of 3 · Choose days', look: '2 of 3 · Look at what goes', type: '3 of 3 · Confirm' }[CL.step];
  $('#clean-back').textContent = CL.step === 'days' ? 'Cancel' : 'Back';
  go.className = 'btn';
  if (CL.step === 'days') cleanDays(p, body, go);
  else if (CL.step === 'look') cleanLook(p, body, go);
  else cleanType(p, body, go);
}

/* 1. The days, as a table of what is safe elsewhere and what isn't. */
function cleanDays(p, body, go) {
  body.append(el('p', 'clean-lede', 'Tick the days to delete from the card. The copies in your export folders stay.'));
  const t = el('table', 'clean-table');
  const head = el('tr');
  for (const [text, title] of [
    ['', ''],
    ['Day', ''],
    ['Shots', 'A bracket counts as one shot'],
    ['Copied', 'Shots with a copy found in your export folders just now'],
    ['Copy not found', 'Exported once, but the copy isn’t in the folders below any more'],
    ...(p.days.some((d) => d.inPhotos.length) ? [['Sent to Photos', 'Added to Apple Photos, which Brackit can’t look into']] : []),
    ['Never exported', 'These exist only on the card'],
    ['RAW, no copy', 'RAW files without a copy'],
    ['Size', 'On the card'],
  ]) {
    const th = el('th', '', text);
    if (title) th.title = title;
    head.append(th);
  }
  t.append(head);
  const num = (n, bad) => el('td', n ? (bad ? 'num bad' : 'num') : 'num none', n ? fmtN(n) : '–');
  p.days.forEach((d, i) => {
    const tr = el('tr', d.waiting ? 'off' : '');
    tr.dataset.day = d.day;
    if (i === CL.cursor) tr.classList.add('at');
    const box = el('input');
    box.type = 'checkbox';
    box.tabIndex = -1;
    box.checked = CL.ticked.has(d.day);
    box.disabled = !!d.waiting;
    const c0 = el('td');
    c0.append(box);
    const name = el('td', 'day', niceDay(d.day));
    if (d.waiting) name.append(el('span', 'muted', `  ${plural(d.waiting, 'pick')} not exported yet`));
    tr.append(c0, name, num(d.shots), num(d.saved), num(d.gone.length, true), ...(p.days.some((x) => x.inPhotos.length) ? [num(d.inPhotos.length, true)] : []), num(d.never.length, true), num(d.rawsNoCopy, true), el('td', 'num', fmtBytes(d.bytes)));
    tr.onclick = (e) => {
      e.preventDefault();
      CL.cursor = i;
      tickDay(d);
    };
    t.append(tr);
  });
  body.append(t);
  const look = el('p', 'muted clean-where', 'Copies looked for in ');
  look.append(p.looked.length ? p.looked.map(homeless).join(', ') : 'no folder yet', '. ');
  const add = el('button', 'link', 'Another folder… ');
  add.append(el('kbd', '', 'O'));
  add.onclick = lookElsewhere;
  look.append(add);
  body.append(look);
  const files = p.days.filter((d) => CL.ticked.has(d.day)).reduce((a, d) => a + d.files, 0);
  go.textContent = files ? `Look at ${plural(files, 'file')}` : 'Tick a day';
  go.append(' ', el('kbd', '', '↵'));
  go.disabled = !files;
}
function tickDay(d) {
  if (CL.busy) return;
  if (d.waiting) return toast('Export or unpick this day’s picks first', { ms: 2500 });
  CL.ticked.has(d.day) ? CL.ticked.delete(d.day) : CL.ticked.add(d.day);
  renderCleanup();
}
async function lookElsewhere() {
  if (CL.busy) return;
  const dir = await chooseFolder('Where are your exported photos?', folderDest());
  if (dir && cleaning()) planFor(CL.plan.days.map((d) => d.day), 'days', dir);
}

/* 2. What would go; every shot without a copy is shown. */
function cleanLook(p, body, go) {
  const dates = p.days.map((d) => niceDay(d.day, false)).join(', ');
  body.append(el('p', 'clean-lede', `${dates}: ${plural(p.files, 'file')}, ${fmtBytes(p.bytes)}, would be deleted from ${cardName()}.`));
  const saved = p.days.reduce((a, d) => a + d.saved, 0);
  if (saved) body.append(el('p', '', `${plural(saved, 'shot')} ${saved === 1 ? 'has' : 'have'} a copy in your export folders. Looks you didn’t export go too.`));
  const videos = new Set(p.videos);
  const strip = (title, ids) => {
    if (!ids.length) return;
    body.append(el('h3', '', title));
    const g = el('div', 'clean-grid');
    for (const id of ids) {
      if (videos.has(id)) {
        g.append(el('span', 'clean-video', 'video'));
        continue;
      }
      const im = new Image();
      im.loading = 'lazy';
      im.src = `/api/img/${id}?thumb=1&src=clean`;
      g.append(im);
    }
    body.append(g);
  };
  const gone = p.days.flatMap((d) => d.gone);
  const inPhotos = p.days.flatMap((d) => d.inPhotos);
  const never = p.days.flatMap((d) => d.never);
  strip(`${plural(never.length, 'shot')} never exported: ${never.length === 1 ? 'this exists' : 'these exist'} only on the card`, never);
  strip(`${plural(inPhotos.length, 'shot')} sent to Apple Photos: Brackit can’t check it’s still there, so please look`, inPhotos);
  strip(`${plural(gone.length, 'shot')} exported before, but the copy can’t be found`, gone);
  if (p.rawNoCopy) body.append(el('h3', '', `${plural(p.rawNoCopy, 'RAW file')} with no copy`));
  const risky = p.noCopy || p.rawNoCopy;
  if (risky) {
    const l = el('label', 'clean-ack');
    const box = el('input');
    box.type = 'checkbox';
    box.id = 'clean-ack';
    box.checked = CL.ok;
    box.onchange = () => {
      CL.ok = box.checked;
      box.blur();
      go.disabled = !CL.ok;
    };
    l.append(box, ' I’ve looked. These can be deleted. ', el('kbd', '', 'Y'));
    body.append(l);
  } else body.append(el('p', '', 'Every shot has a copy.'));
  go.textContent = 'Continue ';
  go.append(el('kbd', '', '↵'));
  go.disabled = !!risky && !CL.ok;
}

/* 3. Type the number. */
function cleanType(p, body, go) {
  body.append(el('p', 'clean-lede', `This deletes ${plural(p.files, 'file')} from ${cardName()}.`));
  const bad = [];
  if (p.noCopy) bad.push(plural(p.noCopy, 'shot'));
  if (p.rawNoCopy) bad.push(plural(p.rawNoCopy, 'RAW file'));
  if (bad.length) body.append(el('p', '', `${bad.join(' and ')} ${p.noCopy + p.rawNoCopy === 1 ? 'has' : 'have'} no copy Brackit can find. After the undo minute, nothing brings ${p.noCopy + p.rawNoCopy === 1 ? 'it' : 'them'} back.`));
  const l = el('label', 'clean-type', `Type ${p.files} to confirm `);
  const input = el('input');
  input.type = 'text';
  input.id = 'clean-number';
  input.inputMode = 'numeric';
  input.autocomplete = 'off';
  const right = () => input.value.trim() === String(p.files);
  input.oninput = () => (go.disabled = !right());
  input.onkeydown = (e) => {
    if (e.key === 'Escape') cleanBack();
    else if (e.key === 'Enter' && right() && !e.repeat) cleanNext();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  l.append(input);
  body.append(l, el('p', 'muted', 'You’ll have a minute to undo it (⌘Z), unless you quit or eject the card.'));
  go.textContent = `Delete ${plural(p.files, 'file')} from the card`;
  go.className = 'btn danger';
  go.disabled = true;
  input.focus();
}

function cleanNext() {
  if (CL.busy || $('#clean-go').disabled) return;
  if (CL.step === 'days') planFor([...CL.ticked], 'look');
  else if (CL.step === 'look') {
    CL.step = 'type';
    renderCleanup();
  } else runCleanup();
}
function cleanBack() {
  if (CL.deleting) return;
  if (CL.step === 'type') {
    CL.step = 'look';
    CL.ok = false; // look again, tick again
    renderCleanup();
  } else if (CL.step === 'look') {
    planFor(doneDays(), 'days');
  } else closeCleanup();
}

async function runCleanup() {
  const p = CL.plan;
  CL.busy = CL.deleting = true;
  $('#clean-go').disabled = true;
  cleanStatus('Checking once more…');
  let res;
  try {
    res = await api('POST', '/api/cleanup', { plan: p.plan, files: p.files, noCopy: p.noCopy, rawNoCopy: p.rawNoCopy });
  } catch (e) {
    CL.busy = CL.deleting = false;
    CL.ticked.clear();
    await planFor(doneDays(), 'days');
    return cleanStatus(e.message);
  }
  CL.busy = CL.deleting = false;
  // the photos that were open may be among those gone
  if (S.lib && (S.lib.root.startsWith(CL.root) || CL.root.startsWith(S.lib.root))) {
    S.lib = null;
    S.view = [];
    $('#stage').innerHTML = '';
  }
  const root = CL.root;
  pushDelete({ token: res.token, until: Date.now() + res.undoMs, card: root });
  $('#cleanup').hidden = true;
  await openFolder(root);
  toast(`Deleted ${plural(res.files, 'file')} from the card`, { action: undoDelete, label: 'Undo ⌘Z', ms: res.undoMs - 500 });
}

// Keys while cleaning up. True when used.
function cleanupKey(e, k) {
  if (!cleaning()) return false;
  if (k === 'Escape') cleanBack();
  else if (CL.busy || !CL.plan) return true;
  else if (k === 'Enter') {
    if (!e.repeat && CL.step !== 'type') cleanNext(); // the last step is typed, or clicked
  } else if (CL.step === 'days') {
    const n = CL.plan.days.length;
    if (k === 'ArrowDown' || k === 'j') CL.cursor = Math.min(n - 1, CL.cursor + 1);
    else if (k === 'ArrowUp' || k === 'k') CL.cursor = Math.max(0, CL.cursor - 1);
    else if (k === ' ') return tickDay(CL.plan.days[CL.cursor]), true;
    else if (k === 'o' || k === 'O') return lookElsewhere(), true;
    else return true;
    renderCleanup();
    const at = document.querySelector('#clean-body tr.at');
    if (at) at.scrollIntoView({ block: 'nearest' });
  } else if (CL.step === 'look') {
    const ack = $('#clean-ack');
    if ((k === 'y' || k === 'Y') && ack) ack.click();
    else if (k === 'ArrowDown' || k === 'ArrowUp' || k === ' ') $('#clean-body').scrollBy({ top: k === 'ArrowUp' ? -160 : 160 });
  }
  return true; // nothing reaches the screens behind
}

$('#clean-go').onclick = cleanNext;
$('#clean-back').onclick = cleanBack;
$('#clean-open').onclick = openCleanup;
$('#day-mark').onclick = markDays;
