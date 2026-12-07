import { t, fmtInt, esc } from './i18n.js';
import { listZip, entryText } from './zip.js';
import {
  makeDataset, computeView, cellText, reasonAt, numAt, schema, applyDatapackage, applyFieldsTable,
  exportTSV, fmt, catLabels, forEachCat, taxonomyOptions, groupKey,
} from './data.js';
import { Grid } from './table.js';
import { MapView } from './map.js';
import { Charts } from './charts.js';

const $ = (s) => document.querySelector(s);
const TABLE_RE = /\.(tsv|csv|tab|txt)(\.gz)?$/i;
const ZIP_RE = /\.(zip|qza|qzv)$/i;
const OK_RE = /\.(tsv|csv|tab|txt|gz|zip|qza|qzv)$/i;
const DP_RE = /(^|\/)datapackage\.json$/i;
const BIG = (Number(new URLSearchParams(location.search).get('big')) || 300) * 1024 * 1024;
const OP_SYM = { eq: '=', ne: '≠', contains: '∋', gt: '>', ge: '≥', lt: '<', le: '≤', missing: '∅', present: '≠ ∅' };

const state = { datasets: [], cur: null, tab: 'table' };

const jobs = new Map();
let worker = null, jobSeq = 0;
function settle(id, err, m) {
  const j = jobs.get(id);
  if (!j) return;
  jobs.delete(id);
  if (err) j.reject(err); else j.resolve(m);
}
function spawn() {
  const w = new Worker(new URL('./worker.js' + new URL(import.meta.url).search, import.meta.url), { type: 'module' });
  w.onmessage = ({ data: m }) => { if (m.type === 'progress') jobs.get(m.id)?.onProgress?.(m); else settle(m.id, m.type === 'error' && new Error(m.error), m); };
  const fail = (e) => {
    e.preventDefault();
    if (worker === w) stopWorker();
    for (const id of [...jobs.keys()]) settle(id, new Error('e_worker'));
  };
  w.addEventListener('error', fail);
  w.addEventListener('messageerror', fail);
  return (worker = w);
}
function stopWorker() { worker?.terminate(); worker = null; }

function runJob(msg, onProgress) {
  const id = ++jobSeq;
  const p = new Promise((resolve, reject) => { jobs.set(id, { resolve, reject, onProgress }); });
  (worker || spawn()).postMessage({ ...msg, cmd: 'parse', id });
  p.id = id;
  return p;
}

function cancelJob(id) {
  if (jobs.size === 1 && jobs.has(id)) stopWorker(); else worker?.postMessage({ cmd: 'cancel', id });
  settle(id, new Error('cancelled'));
}

const MB = (b) => (b / 1048576).toLocaleString(undefined, { maximumFractionDigits: b < 1048576 * 10 ? 1 : 0 });

function showProgress(label, m, id) {
  const el = $('#progress');
  el.hidden = false;
  const pct = m && m.total ? Math.min(100, (100 * m.read) / m.total) : 0;
  el.innerHTML = `<div class="bar" style="width:${pct}%"></div><span>${esc(t('reading'))} ${esc(label)}` +
    (m ? ` · ${MB(m.read)} / ${MB(m.total)} MB · ${fmtInt(m.rows)} ${esc(t('rows'))}` : '') +
    `</span>${id ? `<button data-cancel="${id}">${esc(t('cancel'))}</button>` : ''}`;
}
function hideProgress() { $('#progress').hidden = true; }

function note(msg, kind = '') {
  const d = document.createElement('div');
  d.className = 'note-item ' + kind;
  d.innerHTML = (kind === 'err' ? '<b>!</b> ' : '') + esc(msg) + ' <button aria-label="×">×</button>';
  d.querySelector('button').onclick = () => d.remove();
  $('#notes').appendChild(d);
  if (kind !== 'err') setTimeout(() => d.remove(), 6000);
}
const noteErr = (name, err) => note([t('err'), name, t(err?.message || String(err))].filter(Boolean).join(': '), 'err');
addEventListener('error', (e) => { if (e.error) noteErr('', e.error); });
addEventListener('unhandledrejection', (e) => noteErr('', e.reason));

$('#progress').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cancel]');
  if (b) cancelJob(+b.dataset.cancel);
});

async function openTable(blob, entry, label) {
  const size = entry ? entry.usize : blob.size;
  const est = /\.gz$/i.test(label) ? size * 8 : size;
  let opts = { verify: true };
  try {
    if (est > BIG) {
      const peek = runJob({ blob, entry, peek: true });
      showProgress(label, null, peek.id);
      const head = await peek;
      hideProgress();
      opts = await bigDialog(label, head, est);
      if (!opts) return;
    }
    const job = runJob({ blob, entry, ...opts }, (m) => showProgress(label, m, job.id));
    showProgress(label, { read: 0, total: entry ? entry.csize : blob.size, rows: 0 }, job.id);
    const res = await job;
    hideProgress();
    let name = label.split('/').pop();
    const same = state.datasets.filter((d) => d.label === name || d.label.startsWith(name + ' (')).length;
    if (same) name += ` (${same + 1})`;
    const ds = makeDataset(res, name);
    const nf = applyFieldsTable(ds);
    if (nf) note(t('schema_loaded', nf));
    state.datasets.push(ds);
    selectDataset(ds);
  } catch (err) {
    hideProgress();
    if (err.message === 'cancelled') note(t('err_cancelled'));
    else noteErr(label, err instanceof RangeError ? new Error('e_memory') : err);
  }
}

async function openZip(file) {
  let entries;
  try { entries = await listZip(file); } catch (err) { noteErr(file.name, err instanceof RangeError ? new Error('e_zip') : err); return; }
  const dp = entries.find((e) => DP_RE.test(e.name));
  if (dp) {
    try { const n = applyDatapackage(JSON.parse(await entryText(file, dp))); if (n) note(t('schema_loaded', n)); } catch (err) { noteErr(dp.name, err); }
  }
  const tables = entries.filter((e) => TABLE_RE.test(e.name));
  if (!tables.length) { note(t('zip_empty', file.name), 'err'); return; }
  if (tables.length === 1) { await openTable(file, tables[0], tables[0].name); return; }
  picker(`${t('zip_title')}: ${file.name}`, tables.map((e) => ({ label: e.name, size: e.usize, open: () => openTable(file, e, e.name) })));
}

async function openInputs(inputs, folder) {
  for (const x of inputs) {
    if (!DP_RE.test(x.path)) continue;
    try {
      const n = applyDatapackage(JSON.parse(await x.file.text()));
      if (n) { note(t('schema_loaded', n)); rerender(); }
    } catch (err) { noteErr(x.path, err); }
  }
  const skip = inputs.filter((x) => !OK_RE.test(x.path) && !DP_RE.test(x.path)).map((x) => x.path);
  if (skip.length) note(t('skipped', skip), folder ? '' : 'err');
  const tables = inputs.filter((x) => OK_RE.test(x.path) && !ZIP_RE.test(x.path));
  if (folder && tables.length > 3) {
    picker(t('folder_title'), tables.map((x) => ({ label: x.path, size: x.file.size, open: () => openTable(x.file, null, x.path) })));
  } else {
    for (const x of tables) await openTable(x.file, null, x.path);
  }
  for (const x of inputs) if (ZIP_RE.test(x.path)) await openZip(x.file);
}

$('#open-btn').onclick = $('#empty-pick').onclick = () => $('#file-input').click();
$('#file-input').onchange = (e) => {
  const files = [...e.target.files].map((f) => ({ file: f, path: f.name }));
  e.target.value = '';
  openInputs(files, false);
};

let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if ([...e.dataTransfer.types].includes('Files')) { dragDepth++; $('#drop-overlay').hidden = false; } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#drop-overlay').hidden = true; });
window.addEventListener('dragover', (e) => { e.preventDefault(); });
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#drop-overlay').hidden = true;
  const dt = e.dataTransfer;
  const entries = [...(dt.items || [])].filter((it) => it.kind === 'file').map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null));
  if (!entries.length || entries.some((x) => !x)) { openInputs([...dt.files].map((f) => ({ file: f, path: f.name })), false); return; }
  const out = [];
  let folder = false;
  const walk = async (en, path) => {
    if (en.isFile) { const f = await new Promise((res, rej) => en.file(res, rej)); out.push({ file: f, path: path + f.name }); return; }
    if (!en.isDirectory) return;
    folder = true;
    const r = en.createReader();
    for (let batch; (batch = await new Promise((res, rej) => r.readEntries(res, rej))).length;) {
      for (const x of batch) await walk(x, path + en.name + '/');
    }
  };
  try { for (const en of entries) await walk(en, ''); } catch (err) { noteErr('', err); }
  out.sort((a, b) => a.path.localeCompare(b.path));
  openInputs(out, folder);
});

let onModalClose = null;
function modal(html, onClose) {
  closeModal();
  const m = $('#modal');
  m.innerHTML = `<div class="dlg" role="dialog" aria-modal="true">${html}</div>`;
  m.hidden = false;
  onModalClose = onClose;
  return m.querySelector('.dlg');
}
function closeModal() {
  const f = onModalClose;
  onModalClose = null;
  $('#modal').hidden = true;
  $('#modal').innerHTML = '';
  f?.();
}
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
const dlgBtns = (ok) => `<div class="dlg-btns"><button data-act="cancel">${esc(t('cancel'))}</button><button data-act="ok" class="primary">${esc(t(ok))}</button></div>`;

function picker(title, items) {
  const pre = items.length <= 3;
  const d = modal(`<h2>${esc(title)}</h2><p class="muted">${esc(t('zip_hint'))}</p><div class="pick-list">` +
    items.map((x, k) => `<label><input type="checkbox" value="${k}"${pre ? ' checked' : ''}> ${esc(x.label)} <span class="muted">${MB(x.size)} MB</span></label>`).join('') +
    `</div>${dlgBtns('zip_open')}`);
  d.querySelector('[data-act="cancel"]').onclick = closeModal;
  d.querySelector('[data-act="ok"]').onclick = async () => {
    const chosen = [...d.querySelectorAll('input:checked')].map((x) => items[+x.value]);
    closeModal();
    for (const x of chosen) await x.open();
  };
}

function bigDialog(label, peek, est) {
  return new Promise((resolve) => {
    const groups = new Map();
    peek.header.forEach((h, i) => {
      const g = groupKey(h, 'taxa');
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push([h, i]);
    });
    const d = modal(`<h2>${esc(t('big_title'))}: ${esc(label)}</h2><p class="muted">${esc(t('big_hint'))} (~${MB(est)} MB)</p>` +
      `<div class="big-cols">${[...groups].map(([g, cols]) => `<fieldset><legend>${esc(t('grp_' + g))} <button data-all="${g}">${esc(t('big_all'))}</button> <button data-none="${g}">${esc(t('big_none'))}</button></legend>` +
        cols.map(([h, i]) => `<label data-g="${g}"><input type="checkbox" value="${esc(h)}"${g === 'main' || i === 0 ? ' checked' : ''}> ${esc(h)}</label>`).join('') + '</fieldset>').join('')}</div>` +
      `<p><label>${esc(t('big_maxrows'))} <input type="number" min="1" step="1" name="maxrows"></label> ` +
      (peek.guard ? `<label class="chk"><input type="checkbox" name="verify"> ${esc(t('big_verify'))}</label>` : '') + '</p>' +
      dlgBtns('big_read'), () => resolve(null));
    d.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.all || b.dataset.none) {
        e.preventDefault();
        d.querySelectorAll(`label[data-g="${b.dataset.all || b.dataset.none}"] input`).forEach((x) => { x.checked = !!b.dataset.all; });
      } else if (b.dataset.act === 'cancel') closeModal();
      else if (b.dataset.act === 'ok') {
        const columns = [...d.querySelectorAll('.big-cols input:checked')].map((x) => x.value);
        if (!columns.includes(peek.header[0])) columns.unshift(peek.header[0]);
        const maxRows = Math.max(0, parseInt(d.querySelector('[name="maxrows"]').value, 10) || 0);
        const v = d.querySelector('[name="verify"]');
        resolve({ columns: columns.length === peek.header.length ? null : columns, maxRows, verify: v ? v.checked : false });
        closeModal();
      }
    });
  });
}

function showWorkspace(on) {
  $('#empty').hidden = on;
  $('#workspace').hidden = !on;
  $('#dsbar').hidden = !on;
  if (!on) setFull(false);
}

function setFull(on) {
  document.body.classList.toggle('full', on);
  $('#full-btn').setAttribute('aria-pressed', String(on));
  $('#full-btn').textContent = t(on ? 'show_header' : 'hide_header');
}
$('#full-btn').onclick = () => setFull(!document.body.classList.contains('full'));

function closeOverlays() {
  closeRecord();
  $('#filter-pop').hidden = true;
  $('#filter-pop').innerHTML = '';
  $('#tip').hidden = true;
  mapView.map?.closePopup();
}

function selectDataset(ds) {
  if (state.cur !== ds) closeOverlays();
  clearTimeout(searchTimer);
  state.cur = ds;
  showWorkspace(true);
  $('#ds-select').innerHTML = state.datasets.map((d) => `<option value="${d.id}"${d === ds ? ' selected' : ''}>${esc(d.label)}</option>`).join('');
  $('#search').value = ds.search;
  if (!ds.view) computeView(ds);
  renderMeta();
  renderChips();
  rerender();
}

$('#ds-select').onchange = (e) => { const ds = state.datasets.find((d) => d.id === +e.target.value); if (ds) selectDataset(ds); };
$('#ds-close').onclick = () => {
  const ds = state.cur;
  if (!ds) return;
  closeOverlays();
  state.datasets.splice(state.datasets.indexOf(ds), 1);
  if (grid.ds === ds) grid.ds = grid.pin = grid.cols = null;
  if (mapView.ds === ds) { mapView.ds = mapView.sites = null; mapView.layer?.clearLayers(); }
  if (charts.ds === ds) charts.ds = null;
  if (state.datasets.length) selectDataset(state.datasets.at(-1));
  else { state.cur = null; showWorkspace(false); }
};

function renderMeta() {
  const ds = state.cur, r = ds.res;
  const parts = [`${fmtInt(ds.n)} ${t('n_rows', ds.n)} × ${fmtInt(ds.cols.length)} ${t('n_cols', ds.cols.length)}`];
  if (r.header.length !== ds.cols.length) parts.push(t('projected', fmtInt(ds.cols.length), fmtInt(r.header.length)));
  parts.push(r.delim === '\t' ? 'TSV' : r.delim === ',' ? 'CSV' : 'CSV ;');
  if (r.gz) parts.push(r.members ? t('gz_members', fmtInt(r.members)) : t('gz_stream'));
  if (r.guard) parts.push('GUARD');
  parts.push(t('parsed_in', (r.ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 2 })));
  const ok = [], warn = [];
  if (r.md5 !== null) (r.md5 ? ok : warn).push(t(r.md5 ? 'md5_ok' : 'md5_bad'));
  if (r.rowsOk === true) ok.push(t('rows_ok'));
  if (r.rowsOk === false) warn.push(t('rows_bad', fmtInt(r.guard.rows), fmtInt(r.rows)));
  if (r.badRows) warn.push(t('bad_rows', fmtInt(r.badRows)));
  if (r.emptyCells) warn.push(t('empty_cells', fmtInt(r.emptyCells)));
  if (r.truncated) warn.push(t('truncated', fmtInt(r.rows)));
  if (r.notUtf8) warn.push(t('not_utf8'));
  if (r.openQuote) warn.push(t('open_quote'));
  $('#ds-meta').innerHTML = esc(parts.join(' · ')) +
    ok.map((x) => ` · <span class="ok">✓ ${esc(x)}</span>`).join('') +
    warn.map((x) => ` · <span class="warn">! ${esc(x)}</span>`).join('');
}

function renderChips() {
  const ds = state.cur;
  $('#chips').innerHTML = ds.filters.map((f, k) =>
    `<span class="chip">${esc(f.col)} ${esc(OP_SYM[f.op])}${f.op === 'missing' || f.op === 'present' ? '' : ' ' + esc(f.val)} <button data-k="${k}" aria-label="×">×</button></span>`).join('');
  $('#count').textContent = t('shown', fmtInt(ds.view.length), fmtInt(ds.n));
}

$('#chips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-k]');
  if (!b) return;
  state.cur.filters.splice(+b.dataset.k, 1);
  refresh();
});

function addFilters(list) {
  const ds = state.cur;
  for (const f of list) if (!ds.filters.some((x) => x.col === f.col && x.op === f.op && x.val === f.val)) ds.filters.push(f);
  refresh();
}

let searchTimer = 0;
$('#search').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { if (!state.cur) return; state.cur.search = e.target.value; refresh(); }, 220);
});

$('#add-filter').onclick = () => {
  const ds = state.cur;
  if (!ds) return;
  const pop = $('#filter-pop');
  if (!pop.hidden) { pop.hidden = true; return; }
  const groups = ds.groups.map((g) => `<optgroup label="${esc(t('grp_' + g.key))}">${g.cols.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('')}</optgroup>`).join('');
  pop.innerHTML = `<select name="col" aria-label="${esc(t('column'))}">${groups}</select><select name="op"></select>` +
    `<input name="val" list="filter-vals" placeholder="${esc(t('value'))}" autocomplete="off"><datalist id="filter-vals"></datalist>` +
    `<button class="primary" data-act="add">${esc(t('add'))}</button><button data-act="cancel">${esc(t('cancel'))}</button>`;
  pop.hidden = false;
  const colSel = pop.querySelector('[name="col"]'), opSel = pop.querySelector('[name="op"]'), val = pop.querySelector('[name="val"]');
  const noVal = () => opSel.value === 'missing' || opSel.value === 'present';
  const update = () => {
    const c = ds.byName.get(colSel.value);
    const ops = c.type === 'num' ? ['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'missing', 'present'] : ['eq', 'ne', 'contains', 'gt', 'lt', 'missing', 'present'];
    opSel.innerHTML = ops.map((o) => `<option value="${o}">${esc(t('op_' + o))}</option>`).join('');
    let opts = [];
    if (c.type === 'str') {
      const labels = catLabels(c);
      const cnt = new Uint32Array(labels.length);
      for (let j = 0; j < ds.view.length; j++) forEachCat(c, ds.view[j], (x) => { if (x >= 0) cnt[x]++; });
      opts = [...cnt.keys()].filter((k) => cnt[k]).sort((a, b) => cnt[b] - cnt[a]).slice(0, 200).map((k) => labels[k]);
    }
    pop.querySelector('datalist').innerHTML = opts.map((o) => `<option value="${esc(o)}">`).join('');
    val.value = '';
  };
  colSel.onchange = update;
  opSel.onchange = () => { val.disabled = noVal(); };
  update();
  const add = () => {
    if (!noVal() && val.value === '') { val.focus(); return; }
    pop.hidden = true;
    addFilters([{ col: colSel.value, op: opSel.value, val: val.value }]);
  };
  val.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  pop.querySelector('[data-act="add"]').onclick = add;
  pop.querySelector('[data-act="cancel"]').onclick = () => { pop.hidden = true; };
  colSel.focus();
};

function refresh() {
  computeView(state.cur);
  renderChips();
  rerender();
}

function download(blob, suffix) {
  const base = state.cur.label.replace(/\.(tsv|csv|txt|tab)(\.gz)?(?=( \(\d+\))?$)/i, '').replace(/[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, '_');
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: base + suffix });
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

const grid = new Grid($('#view-table'), { onRow: openRecord, onSort: refresh, onExport: (cols) => download(exportTSV(state.cur, cols), '_selection.tsv') });
const mapView = new MapView($('#view-map'), { onSite: (a, b) => { const ds = state.cur; addFilters([{ col: ds.lat.name, op: 'eq', val: String(a) }, { col: ds.lon.name, op: 'eq', val: String(b) }]); } });
const charts = new Charts($('#view-charts'), { onFilter: addFilters, onRow: openRecord, onSave: (blob, kind) => download(blob, `_${kind}.png`), onError: (err) => noteErr(t('save_png'), err) });

document.querySelectorAll('.tabs [data-tab]').forEach((b) => {
  b.onclick = () => { if (state.tab !== b.dataset.tab) closeOverlays(); state.tab = b.dataset.tab; rerender(); };
});

function rerender() {
  const ds = state.cur;
  document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === state.tab)));
  for (const k of ['table', 'map', 'charts']) $(`#view-${k}`).hidden = k !== state.tab;
  if (!ds) return;
  if (state.tab === 'table') grid.setData(ds);
  else if (state.tab === 'map') mapView.render(ds);
  else charts.render(ds, state.datasets);
}

function openRecord(i) {
  const ds = state.cur;
  const el = $('#record');
  const parts = [];
  for (const g of ds.groups) {
    const items = [];
    if (g.matrix) {
      const tax = taxonomyOptions(state.datasets, ds, g);
      const fam = tax.find((o) => o.rank === 'family');
      const gen = tax.find((o) => o.rank === 'genus_maarjam') || tax.find((o) => o.rank === 'genus');
      const nz = g.numCols.map((c, j) => [c, j, numAt(c, i)]).filter((x) => x[2] > 0).sort((a, b) => b[2] - a[2]);
      const tot = nz.reduce((s, x) => s + x[2], 0);
      items.push(`<div class="muted">${esc(t('nonzero', fmtInt(nz.length)))}</div>`);
      for (const [c, j, v] of nz.slice(0, 300)) {
        const tx = [fam && fam.map[j], gen && gen.map[j]].filter(Boolean).join(' · ');
        items.push(`<div class="kv"><span>${esc(c.name)}${tx ? ` <span class="muted">${esc(tx)}</span>` : ''}</span><b>${esc(fmt(v))} <span class="muted">${(100 * v / tot).toFixed(1)}%</span></b></div>`);
      }
    } else {
      for (const c of g.cols) {
        const r = reasonAt(c, i);
        items.push(`<div class="kv"><span title="${esc(schema.get(c.name)?.description || '')}">${esc(c.name)}</span><b class="${r ? 'm' : ''}">${esc(r === 4 ? '∅' : cellText(c, i))}</b></div>`);
      }
    }
    parts.push(`<details${g.matrix || g.key === 'main' ? ' open' : ''}><summary>${esc(t('grp_' + g.key))} <span class="muted">${g.cols.length}</span></summary>${items.join('')}</details>`);
  }
  el.innerHTML = `<div class="rec-head"><h2>${esc(cellText(ds.cols[0], i))}</h2><button data-act="close" aria-label="${esc(t('close'))}">×</button></div><div class="rec-body">${parts.join('')}</div>`;
  el.hidden = false;
  el.querySelector('[data-act="close"]').onclick = closeRecord;
}
function closeRecord() { $('#record').hidden = true; }

const tip = $('#tip');
document.addEventListener('mousemove', (e) => {
  const h = e.target.closest && e.target.closest('[data-tip]');
  if (!h) { tip.hidden = true; return; }
  tip.innerHTML = h.dataset.tip;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = e.clientX + 14, y = e.clientY + 14;
  if (x + r.width > window.innerWidth - 8) x = e.clientX - r.width - 14;
  if (y + r.height > window.innerHeight - 8) y = e.clientY - r.height - 14;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, y)}px`;
});
document.addEventListener('click', () => { tip.hidden = true; }, true);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const pop = $('#filter-pop'), rec = $('#record');
  if (!$('#modal').hidden) closeModal();
  else if (!pop.hidden && (rec.hidden || pop.contains(document.activeElement))) pop.hidden = true;
  else if (!rec.hidden) closeRecord();
  else mapView.map?.closePopup();
});
