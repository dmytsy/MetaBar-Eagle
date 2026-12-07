import { t, fmtInt, esc } from './i18n.js';
import { numAt, forEachCat, catLabels, fmt, quantile, taxonomyOptions, numRange, schema, stableTop } from './data.js';

const PAL8 = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const OTHER = '#8c8c8c', MISS = '#4d4d4d', MONO = '#d9d9d9';
const INK2 = '#9c9c9c', GRID = '#262626', AXIS = '#474747';
const MAX_GROUPS = 30, MAX_BOX = 15, MAX_POINTS = 10000;
const PREF_X = ['sample_class', 'habitat_class', 'lat_zone', 'country', 'primer_family', 'marker', 'metabarcode', 'study_cluster', 'study_id'];
const PREF_NUM = ['n_vt', 'n_sh', 'vt_reads', 'sh_reads', 'ph_sg_0_20_q50', 'chelsa_bio01', 'chelsa_bio12'];
const NODATA = `<p class="muted">${esc(t('ch_nodata'))}</p>`;
const FONT = '"Times New Roman", Times, serif';
let mctx;
const textW = (s, px) => { mctx ||= document.createElement('canvas').getContext('2d'); mctx.font = `${px}px ${FONT}`; return mctx.measureText(s).width; };

const label = (x, y, s, anchor) => `<text x="${x}" y="${y}" fill="${INK2}" font-size="12"${anchor ? ` text-anchor="${anchor}"` : ''}>${s}</text>`;
const axisTitle = (x, y, c, log) => label(x, y, `${esc(c.name)}${log ? ' (log)' : ''}`, 'end');
const xTick = (x, y1, y2, s) => `<line x1="${x}" x2="${x}" y1="${y1}" y2="${y2}" stroke="${GRID}"/>` + label(x, y2 + 16, s, 'middle');
const yTick = (x1, x2, y, s, stroke = GRID) => `<line x1="${x1}" x2="${x2}" y1="${y}" y2="${y}" stroke="${stroke}"/>` + label(x1 - 6, y + 4, s, 'end');
const rowLabel = (x, y, s, chars) => `<text x="${x}" y="${y}" fill="#fff" font-size="13" text-anchor="end"><title>${esc(s)}</title>${esc(trunc(s, chars))}</text>`;
const hit = (x, y, w, h, tip, f) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="transparent" class="hit" data-tip="${esc(tip)}" data-f="${esc(JSON.stringify(f))}"/>`;
const catFilter = (c, miss, val) => [miss ? { col: c.name, op: 'missing', val: '' } : { col: c.name, op: 'eq', val }];
const addNote = (el, s) => { el.textContent = (el.textContent ? el.textContent + ' · ' : '') + s; };
const clickTip = () => `<span class="muted">${esc(t('ch_click_filter'))}</span>`;

function niceTicks(min, max, count) {
  if (!(max > min)) { const d = Math.abs(min) || 1; min -= d * 0.5; max += d * 0.5; }
  const raw = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const e = raw / mag;
  const step = (e >= 7.5 ? 10 : e >= 3.5 ? 5 : e >= 1.5 ? 2 : 1) * mag;
  const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 1e-9; v += step) ticks.push(+v.toPrecision(12));
  return { lo, hi, ticks };
}

function axis(min, max, log, count) {
  if (log) {
    const f = (v) => Math.log10(1 + v);
    const hiExp = Math.max(1, Math.ceil(f(max)));
    const ticks = [0];
    for (let k = 0; k <= hiExp; k++) { const v = 10 ** k; if (f(v) <= hiExp + 1e-9) ticks.push(v); }
    return { f, lo: 0, hi: hiExp, ticks: ticks.filter((v, i, a) => a.indexOf(v) === i) };
  }
  return { f: (v) => v, ...niceTicks(min, max, count) };
}

function trunc(s, n) { s = String(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

const opt = (x, value) => `<option value="${esc(x.v)}"${x.v === value ? ' selected' : ''}>${esc(x.l)}</option>`;
const sel = (name, value, options) => `<select name="${name}">${options.map((o) => (o.group !== undefined
  ? `<optgroup label="${esc(o.group)}">${o.items.map((x) => opt(x, value)).join('')}</optgroup>`
  : opt(o, value))).join('')}</select>`;

export class Charts {
  constructor(el, opts) {
    this.opts = opts;
    this.state = new Map();
    const head = (h) => `<div class="ph"><h2>${h}</h2><button data-save>${esc(t('save_png'))}</button></div>`;
    el.innerHTML = `
      <section class="panel" data-p="a">${head(esc(t('ch_title_a')))}<div class="ctl"></div><div class="legend"></div><div class="plot"></div><div class="note muted"></div></section>
      <section class="panel" data-p="b">${head(esc(t('ch_title_b')))}<div class="ctl"></div><div class="legend"></div><div class="plot"></div><div class="note muted"></div></section>`;
    this.pa = el.querySelector('[data-p="a"]');
    this.pb = el.querySelector('[data-p="b"]');
    el.addEventListener('change', (e) => this.onChange(e));
    el.addEventListener('click', (e) => {
      const sv = e.target.closest('[data-save]');
      if (sv) { this.save(sv.closest('.panel')).catch(this.opts.onError); return; }
      const f = e.target.closest('[data-f]');
      if (f) { this.opts.onFilter(JSON.parse(f.dataset.f)); return; }
      const r = e.target.closest('[data-row]');
      if (r) this.opts.onRow(+r.dataset.row);
    });
    let w = 0;
    new ResizeObserver(() => { const nw = el.clientWidth; if (this.ds && nw !== w && !el.closest('[hidden]')) { w = nw; this.render(this.ds, this.datasets); } }).observe(el);
  }

  st(ds) {
    let s = this.state.get(ds.id);
    if (s) return s;
    const cats = this.catCols(ds);
    const pick = (pref, list) => (pref.map((n) => list.find((c) => c.name === n)).find(Boolean) || list[0] || null);
    const x = pick(PREF_X, cats.filter((c) => c.distinct <= 60)) || cats[0];
    const bx = pick(PREF_NUM, this.numCols(ds).filter((c) => c.group === 'main' && c !== ds.lat && c !== ds.lon)) || this.numCols(ds)[0];
    s = {
      a: { x: x ? x.name : '', split: '', value: 'rows', share: false },
      b: { x: bx ? bx.name : '', y: '', g: x && x.distinct <= 60 ? x.name : '', logx: false, logy: false },
    };
    const mg = ds.groups.find((g) => g.matrix);
    if (mg) {
      const tax = taxonomyOptions(this.datasets, ds, mg);
      const fam = ['family', 'genus_maarjam', 'genus', 'order'].map((r) => tax.find((o) => o.rank === r)).find(Boolean);
      Object.assign(s.a, { split: fam ? `t:${mg.key}:${fam.id}` : `m:${mg.key}`, value: 'mmean', share: true });
    }
    this.state.set(ds.id, s);
    return s;
  }

  catCols(ds) { return ds.cols.filter((c) => c.type === 'str' && c.distinct >= 2 && c.distinct <= 5000); }
  numCols(ds) { return ds.cols.filter((c) => c.type === 'num'); }

  numOptions(ds, withNone) {
    const out = withNone ? [{ v: '', l: t('none') }] : [];
    for (const g of ds.groups) {
      const items = g.numCols.map((c) => ({ v: c.name, l: c.name }));
      if (items.length) out.push({ group: t('grp_' + g.key), items });
    }
    return out;
  }

  onChange(e) {
    const p = e.target.closest('.panel');
    if (!p || !this.ds) return;
    const s = this.st(this.ds)[p.dataset.p];
    const n = e.target.name;
    s[n] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    if (p.dataset.p === 'a' && n === 'split') {
      const m = s.split.startsWith('m:') || s.split.startsWith('t:');
      if (m && !['msum', 'mmean'].includes(s.value)) { s.value = 'mmean'; s.share = true; }
      if (!m && ['msum', 'mmean'].includes(s.value)) s.value = 'rows';
    }
    if (p.dataset.p === 'a') this.renderA(this.ds, s); else this.renderB(this.ds, s);
    this.canSave();
  }

  render(ds, datasets) {
    this.ds = ds;
    this.datasets = datasets;
    const s = this.st(ds);
    this.renderA(ds, s.a);
    this.renderB(ds, s.b);
    this.canSave();
  }

  canSave() {
    for (const p of [this.pa, this.pb]) p.querySelector('[data-save]').disabled = !p.querySelector('.plot svg');
  }

  figTitle(p) {
    const v = (n) => { const s = p.querySelector(`.ctl [name="${n}"]`); return s && s.value ? s.selectedOptions[0].text : ''; };
    return p === this.pa ? t('fig_a', v('value'), v('x'), v('split'), p.querySelector('.ctl [name="share"]')?.checked) : t('fig_b', v('x'), v('y'), v('g'));
  }

  async save(p) {
    const svg = p.querySelector('.plot svg');
    if (!svg) return;
    const W = +svg.getAttribute('width'), H = +svg.getAttribute('height'), PAD = 16;
    const out = [`<rect width="100%" height="100%" fill="#000"/>`, `<text x="${PAD}" y="${PAD + 14}" fill="#fff" font-size="16">${esc(trunc(this.figTitle(p), Math.floor(W / 7)))}</text>`];
    let y = PAD + 28, x = PAD;
    const items = p.querySelectorAll('.legend span');
    for (const sp of items) {
      const s = sp.textContent.trim(), w = 15 + textW(s, 13) + 14;
      if (x + w > W + PAD && x > PAD) { x = PAD; y += 18; }
      out.push(`<rect x="${x}" y="${y + 3}" width="10" height="10" rx="2" fill="${sp.querySelector('i').style.background}"/><text x="${x + 15}" y="${y + 12}" fill="#fff" font-size="13">${esc(s)}</text>`);
      x += w;
    }
    if (items.length) y += 26;
    const body = svg.cloneNode(true);
    body.querySelectorAll('rect.hit').forEach((e) => e.remove());
    body.querySelectorAll('.hit').forEach((e) => { e.removeAttribute('class'); e.removeAttribute('data-tip'); e.removeAttribute('data-row'); });
    body.setAttribute('x', PAD);
    body.setAttribute('y', y);
    const TW = W + 2 * PAD, TH = y + H + PAD, K = 2;
    const xml = `<svg xmlns="http://www.w3.org/2000/svg" width="${TW}" height="${TH}" font-family='${FONT}'>${out.join('')}${new XMLSerializer().serializeToString(body)}</svg>`;
    const url = URL.createObjectURL(new Blob([xml.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')], { type: 'image/svg+xml' }));
    const img = new Image();
    try { await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('e_png')); img.src = url; }); } finally { URL.revokeObjectURL(url); }
    const c = Object.assign(document.createElement('canvas'), { width: TW * K, height: TH * K });
    c.getContext('2d').drawImage(img, 0, 0, TW * K, TH * K);
    const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
    if (!blob) throw new Error('e_png');
    this.opts.onSave(blob, p === this.pa ? 'groups' : 'numeric');
  }

  renderA(ds, a) {
    const cats = this.catCols(ds);
    const splitOpts = [{ v: '', l: t('none') }];
    const catSmall = cats.filter((c) => c.distinct <= 300).map((c) => ({ v: `c:${c.name}`, l: c.name }));
    if (catSmall.length) splitOpts.push({ group: t('grp_main'), items: catSmall });
    for (const g of ds.groups.filter((x) => x.matrix)) {
      const gl = t('grp_' + g.key);
      const items = [{ v: `m:${g.key}`, l: t('ch_cols_of', gl) }];
      for (const o of taxonomyOptions(this.datasets, ds, g)) items.push({ v: `t:${g.key}:${o.id}`, l: t('ch_rank', gl, o.rank) });
      splitOpts.push({ group: gl, items });
    }
    const isMat = a.split.startsWith('m:') || a.split.startsWith('t:');
    const valOpts = isMat
      ? [{ v: 'mmean', l: t('ch_mat_mean') }, { v: 'msum', l: t('ch_mat_sum', t('grp_' + a.split.split(':')[1])) }]
      : [{ v: 'rows', l: t('ch_rows') }, ...this.numCols(ds).filter((c) => c.group === 'main').map((c) => ({ v: `sum:${c.name}`, l: t('ch_sum', c.name) }))];
    this.pa.querySelector('.ctl').innerHTML =
      `<label>${esc(t('ch_group_by'))} ${sel('x', a.x, cats.map((c) => ({ v: c.name, l: c.name })))}</label>` +
      `<label>${esc(t('ch_split'))} ${sel('split', a.split, splitOpts)}</label>` +
      `<label>${esc(t('ch_value'))} ${sel('value', a.value, valOpts)}</label>` +
      `<label class="chk"><input type="checkbox" name="share"${a.share ? ' checked' : ''}> ${esc(t('ch_share'))}</label>`;
    const plot = this.pa.querySelector('.plot'), legend = this.pa.querySelector('.legend'), note = this.pa.querySelector('.note');
    const X = ds.byName.get(a.x);
    const res = X && this.computeA(ds, a, X);
    if (!res || !res.groups.length) { plot.innerHTML = NODATA; legend.innerHTML = ''; note.textContent = ''; return; }
    legend.innerHTML = res.series.length > 1
      ? res.series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('')
      : '';
    note.textContent = res.nGroups > res.groups.length ? t('ch_shown_groups', res.groups.length, fmtInt(res.nGroups)) : '';
    plot.innerHTML = this.barsSVG(plot.clientWidth || 600, res, a, X);
  }

  computeA(ds, a, X) {
    const xl = catLabels(X);
    const view = ds.view;
    const nG = xl.length + 1, gMiss = xl.length;
    let nS = 1, sLabels = [''], contrib, splitCol = null, perRowShare = false;
    const valCol = a.value.startsWith('sum:') ? ds.byName.get(a.value.slice(4)) : null;
    const val = valCol ? (i) => numAt(valCol, i) : () => 1;
    if (a.split.startsWith('c:')) {
      splitCol = ds.byName.get(a.split.slice(2));
      if (!splitCol) return null;
      const labs = catLabels(splitCol), miss = labs.length;
      nS = labs.length + 1;
      sLabels = [...labs, t('missing')];
      contrib = (i, add) => { const v = val(i); if (v === v) forEachCat(splitCol, i, (k) => add(k < 0 ? miss : k, v)); };
    } else if (a.split.startsWith('m:') || a.split.startsWith('t:')) {
      const parts = a.split.split(':');
      const g = ds.groups.find((x) => x.key === parts[1]);
      if (!g) return null;
      const cols = g.numCols;
      let map = cols.map((_, j) => j);
      sLabels = cols.map((c) => c.name);
      const tax = parts[0] === 't' && taxonomyOptions(this.datasets, ds, g).find((o) => o.id === parts.slice(2).join(':'));
      if (tax) {
        const idx = new Map();
        sLabels = [];
        map = tax.map.map((lab) => {
          const l = lab == null ? 'N/V' : lab;
          let k = idx.get(l);
          if (k === undefined) { k = sLabels.length; sLabels.push(l); idx.set(l, k); }
          return k;
        });
      }
      nS = sLabels.length;
      const datas = cols.map((c) => c.data), reas = cols.map((c) => c.reasons), m = Int32Array.from(map), nc = cols.length;
      perRowShare = a.value === 'mmean';
      contrib = (i, add) => {
        let tot = 0;
        if (perRowShare) { for (let j = 0; j < nc; j++) { const R = reas[j]; if (R && R[i]) continue; const v = datas[j][i]; if (v > 0) tot += v; } if (!(tot > 0)) return false; }
        for (let j = 0; j < nc; j++) { const R = reas[j]; if (R && R[i]) continue; const v = datas[j][i]; if (v > 0) add(m[j], perRowShare ? v / tot : v); }
        return true;
      };
    } else {
      contrib = (i, add) => { const v = val(i); if (v === v) add(0, v); };
    }

    const sums = new Map();
    const gRows = new Float64Array(nG), gDen = new Float64Array(nG);
    for (let j = 0; j < view.length; j++) {
      const i = view[j];
      forEachCat(X, i, (gk) => {
        const g = gk < 0 ? gMiss : gk;
        gRows[g]++;
        let arr = sums.get(g);
        if (!arr) sums.set(g, (arr = new Float64Array(nS)));
        if (contrib(i, (s, v) => { arr[s] += v; }) !== false) gDen[g]++;
      });
    }
    const key = `_ord:${a.split}:${a.value}`;
    let order = ds[key];
    if (!order) {
      const all = new Float64Array(nS);
      for (let i = 0; i < ds.n; i++) contrib(i, (s, v) => { all[s] += v; });
      order = ds[key] = [...all.keys()].filter((s) => all[s] > 0).sort((p, q) => all[q] - all[p]);
    }
    const missS = splitCol ? nS - 1 : -1;
    const ordered = order.filter((s) => s !== missS);
    const top = ordered.slice(0, nS === 1 ? 1 : 8);
    const series = nS === 1
      ? [{ label: valCol ? t('ch_sum', valCol.name) : t('ch_rows'), color: MONO, idx: [0] }]
      : top.map((s, k) => ({ label: sLabels[s], color: PAL8[k], idx: [s], s }));
    const rest = ordered.filter((s) => !top.includes(s));
    if (nS > 1 && rest.length) series.push({ label: `${t('other')} (${rest.length})`, color: OTHER, idx: rest });
    if (order.includes(missS)) series.push({ label: t('missing'), color: MISS, idx: [missS] });

    let groups = [...sums.entries()].map(([g, arr]) => {
      const parts = series.map((s) => { let v = 0; for (const k of s.idx) v += arr[k]; return perRowShare ? v / (gDen[g] || 1) : v; });
      return { g, label: g === gMiss ? t('missing') : xl[g], rows: gRows[g], parts, total: parts.reduce((p, q) => p + q, 0) };
    }).filter((x) => x.total > 0 || x.rows > 0);
    const nGroups = groups.length;
    groups.sort((p, q) => (a.share ? q.rows - p.rows : q.total - p.total) || (q.rows - p.rows));
    groups = groups.slice(0, MAX_GROUPS);
    if (a.share) for (const gr of groups) { const tot = gr.total || 1; gr.shares = gr.parts.map((v) => v / tot); }
    return { groups, series, nGroups, splitCol, perRowShare };
  }

  barsSVG(W, res, a, X) {
    const { groups, series, splitCol } = res;
    const LW = Math.min(220, Math.max(90, Math.round(W * 0.28)));
    const RW = 64, PITCH = 22, BAR = 14, TOP = 6, BOT = 28;
    const x0 = LW + 8, x1 = Math.max(x0 + 60, W - RW);
    const max = a.share ? 1 : Math.max(...groups.map((g) => g.total), 0);
    const ax = a.share ? { lo: 0, hi: 1, ticks: [0, 0.25, 0.5, 0.75, 1] } : niceTicks(0, max || 1, Math.max(2, Math.floor((x1 - x0) / 90)));
    const sx = (v) => x0 + ((v - ax.lo) / (ax.hi - ax.lo)) * (x1 - x0);
    const H = TOP + groups.length * PITCH + BOT;
    const out = [`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img">`];
    for (const tk of ax.ticks) {
      const x = sx(tk);
      out.push(`<line x1="${x}" x2="${x}" y1="${TOP}" y2="${H - BOT}" stroke="${tk === 0 ? AXIS : GRID}" stroke-width="1"/>`);
      out.push(label(x, H - BOT + 16, a.share ? Math.round(tk * 100) + '%' : esc(fmt(tk)), 'middle'));
    }
    const chars = Math.floor(LW / 6.6);
    groups.forEach((g, r) => {
      const y = TOP + r * PITCH + (PITCH - BAR) / 2;
      const vals = a.share ? g.shares : g.parts;
      const tot = vals.reduce((p, q) => p + q, 0);
      const xe = sx(tot);
      const fx = catFilter(X, g.label === t('missing'), g.label);
      out.push(rowLabel(LW, y + BAR - 3, g.label, chars));
      const rr = Math.min(4, (xe - x0) / 2);
      out.push(`<clipPath id="cb${r}"><path d="M${x0} ${y}H${xe - rr}Q${xe} ${y} ${xe} ${y + rr}V${y + BAR - rr}Q${xe} ${y + BAR} ${xe - rr} ${y + BAR}H${x0}Z"/></clipPath><g clip-path="url(#cb${r})">`);
      let acc = 0;
      const hits = [];
      vals.forEach((v, k) => {
        if (!(v > 0)) return;
        const xa = sx(acc), xb = sx(acc + v);
        acc += v;
        out.push(`<rect x="${xa}" y="${y}" width="${Math.max(0, xb - xa - (acc < tot - 1e-12 ? 2 : 0))}" height="${BAR}" fill="${series[k].color}"/>`);
        const raw = g.parts[k], share = g.total > 0 ? raw / g.total : 0;
        const tip = `<b>${esc(g.label)}</b>${series.length > 1 ? `<br>${esc(series[k].label)}` : ''}<br>` +
          (res.perRowShare ? `${(raw * 100).toFixed(1)} %` : `${esc(fmt(raw))}${series.length > 1 ? ` · ${(share * 100).toFixed(1)} %` : ''}`) +
          `<br><span class="muted">n = ${fmtInt(g.rows)} · ${esc(t('ch_click_filter'))}</span>`;
        const f = splitCol && series[k].s !== undefined ? fx.concat([{ col: splitCol.name, op: 'eq', val: series[k].label }]) : fx;
        hits.push(hit(xa, y - (PITCH - BAR) / 2, Math.max(2, xb - xa), PITCH, tip, f));
      });
      out.push('</g>', ...hits);
      out.push(label(Math.min(xe, x1) + 6, y + BAR - 3, esc(a.share ? `n=${fmtInt(g.rows)}` : fmt(g.total))));
    });
    out.push('</svg>');
    return out.join('');
  }

  renderB(ds, b) {
    const cats = this.catCols(ds).filter((c) => c.distinct <= 300);
    const X = ds.byName.get(b.x), Y = b.y ? ds.byName.get(b.y) : null, G = b.g ? ds.byName.get(b.g) : null;
    const rx = X ? numRange(X, ds.view) : null, ry = Y ? numRange(Y, ds.view) : null;
    const canLogX = rx && rx.min >= 0, canLogY = ry && ry.min >= 0;
    const logBox = (name, on, can, axisName) => `<label class="chk"><input type="checkbox" name="${name}"${on ? ' checked' : ''}${can ? '' : ' disabled'}> ${esc(t('ch_log'))} ${axisName}</label>`;
    this.pb.querySelector('.ctl').innerHTML =
      `<label>${esc(t('ch_x'))} ${sel('x', b.x, this.numOptions(ds, false))}</label>` +
      `<label>${esc(t('ch_y'))} ${sel('y', b.y, this.numOptions(ds, true))}</label>` +
      `<label>${esc(t(Y ? 'ch_color' : 'ch_group_by'))} ${sel('g', b.g, [{ v: '', l: t('none') }, ...cats.map((c) => ({ v: c.name, l: c.name }))])}</label>` +
      logBox('logx', b.logx, canLogX, 'X') + (Y ? logBox('logy', b.logy, canLogY, 'Y') : '');
    const plot = this.pb.querySelector('.plot'), legend = this.pb.querySelector('.legend'), note = this.pb.querySelector('.note');
    legend.innerHTML = '';
    note.textContent = '';
    if (!X || !rx) { plot.innerHTML = NODATA; return; }
    const W = plot.clientWidth || 600;
    const logx = b.logx && canLogX, logy = b.logy && canLogY;
    const sc = schema.get(X.name);
    if (sc && sc.description) note.textContent = `${X.name}: ${sc.description}`;
    if (Y && ry) plot.innerHTML = this.scatterSVG(W, ds, X, Y, G, rx, ry, logx, logy, legend, note);
    else if (G) plot.innerHTML = this.boxSVG(W, ds, X, G, rx, logx, note);
    else plot.innerHTML = this.histSVG(W, ds, X, rx, logx);
  }

  histSVG(W, ds, X, rx, logx) {
    const v = ds.view;
    const ax0 = axis(rx.min, rx.max, logx, 6), f = ax0.f;
    const fmin = logx ? f(rx.min) : rx.min, fmax = logx ? f(rx.max) : rx.max;
    const nb = Math.max(8, Math.min(40, Math.ceil(Math.sqrt(rx.n))));
    const span = fmax - fmin || 1, bw = span / nb;
    const cnt = new Float64Array(nb);
    for (let j = 0; j < v.length; j++) {
      const x = numAt(X, v[j]);
      if (x === x) cnt[Math.max(0, Math.min(nb - 1, Math.floor((f(x) - fmin) / bw)))]++;
    }
    const L = 56, R = 16, T = 10, B = 34, H = 300;
    const xa = logx ? ax0 : niceTicks(fmin, fmin + span, Math.max(3, Math.floor((W - L - R) / 90)));
    const sx = (u) => L + ((u - xa.lo) / (xa.hi - xa.lo)) * (W - L - R);
    const ya = niceTicks(0, Math.max(...cnt), 5);
    const sy = (c) => H - B - (c / ya.hi) * (H - B - T);
    const out = [`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`];
    for (const tk of ya.ticks) out.push(yTick(L, W - R, sy(tk), esc(fmt(tk)), tk ? GRID : AXIS));
    for (const tk of xa.ticks) {
      const u = logx ? f(tk) : tk;
      if (!(u < xa.lo - 1e-9 || u > xa.hi + 1e-9)) out.push(label(sx(u), H - B + 16, esc(fmt(tk)), 'middle'));
    }
    out.push(axisTitle(W - R, H - 4, X, logx));
    const inv = (u) => (logx ? 10 ** u - 1 : u);
    for (let k = 0; k < nb; k++) {
      if (!cnt[k]) continue;
      const ua = fmin + k * bw, ub = ua + bw;
      const xa1 = sx(ua), xb1 = sx(ub), y = sy(cnt[k]);
      const w = Math.max(1, xb1 - xa1 - 2), r = Math.min(4, w / 2, H - B - y);
      out.push(`<path d="M${xa1} ${H - B}V${y + r}Q${xa1} ${y} ${xa1 + r} ${y}H${xa1 + w - r}Q${xa1 + w} ${y} ${xa1 + w} ${y + r}V${H - B}Z" fill="${MONO}"/>`);
      const lo = inv(ua), hi = inv(ub), last = k === nb - 1;
      const tip = `<b>${esc(X.name)}</b><br>${esc(fmt(lo))} … ${esc(fmt(hi))}<br>n = ${fmtInt(cnt[k])}<br>${clickTip()}`;
      out.push(hit(xa1, T, Math.max(2, xb1 - xa1), H - B - T, tip, [{ col: X.name, op: 'ge', val: String(lo) }, { col: X.name, op: last ? 'le' : 'lt', val: String(last ? rx.max : hi) }]));
    }
    out.push('</svg>');
    return out.join('');
  }

  boxSVG(W, ds, X, G, rx, logx, note) {
    const labels = catLabels(G);
    const vals = new Map();
    const v = ds.view;
    for (let j = 0; j < v.length; j++) {
      const i = v[j], x = numAt(X, i);
      if (x === x) forEachCat(G, i, (k) => { let a = vals.get(k); if (!a) vals.set(k, (a = [])); a.push(x); });
    }
    let groups = [...vals.entries()].map(([k, a]) => {
      const s = Float64Array.from(a).sort();
      return { k, label: k < 0 ? t('missing') : labels[k], n: s.length, q1: quantile(s, 0.25), med: quantile(s, 0.5), q3: quantile(s, 0.75), min: s[0], max: s[s.length - 1], s };
    });
    const total = groups.length;
    groups.sort((p, q) => q.n - p.n);
    groups = groups.slice(0, MAX_BOX);
    if (total > groups.length) addNote(note, t('ch_shown_groups', groups.length, total));
    const LW = Math.min(200, Math.max(90, Math.round(W * 0.25))), R = 70, T = 6, B = 34, PITCH = 26, BOX = 14;
    const H = T + groups.length * PITCH + B;
    const ax = axis(rx.min, rx.max, logx, Math.max(3, Math.floor((W - LW - R) / 90)));
    const x0 = LW + 8, x1 = W - R;
    const sx = (val) => x0 + ((ax.f(val) - ax.lo) / (ax.hi - ax.lo)) * (x1 - x0);
    const out = [`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`];
    for (const tk of ax.ticks) out.push(xTick(sx(tk), T, H - B, esc(fmt(tk))));
    out.push(axisTitle(x1, H - 4, X, logx));
    const chars = Math.floor(LW / 6.6);
    groups.forEach((g, r) => {
      const y = T + r * PITCH + (PITCH - BOX) / 2, ym = y + BOX / 2;
      const iqr = g.q3 - g.q1;
      const lo = Math.max(g.min, g.q1 - 1.5 * iqr), hi = Math.min(g.max, g.q3 + 1.5 * iqr);
      out.push(rowLabel(LW, y + BOX - 2, g.label, chars));
      out.push(`<line x1="${sx(lo)}" x2="${sx(hi)}" y1="${ym}" y2="${ym}" stroke="${INK2}"/>`);
      out.push(`<line x1="${sx(lo)}" x2="${sx(lo)}" y1="${y + 3}" y2="${y + BOX - 3}" stroke="${INK2}"/><line x1="${sx(hi)}" x2="${sx(hi)}" y1="${y + 3}" y2="${y + BOX - 3}" stroke="${INK2}"/>`);
      out.push(`<rect x="${sx(g.q1)}" y="${y}" width="${Math.max(1, sx(g.q3) - sx(g.q1))}" height="${BOX}" fill="#3a3a3a" stroke="${MONO}" rx="2"/>`);
      out.push(`<line x1="${sx(g.med)}" x2="${sx(g.med)}" y1="${y - 1}" y2="${y + BOX + 1}" stroke="#fff" stroke-width="2"/>`);
      for (const val of g.s) if (val < lo || val > hi) out.push(`<circle cx="${sx(val)}" cy="${ym}" r="2" fill="${INK2}"/>`);
      out.push(label(x1 + 6, y + BOX - 2, `n=${fmtInt(g.n)}`));
      const tip = `<b>${esc(g.label)}</b><br>n = ${fmtInt(g.n)}<br>${esc(t('ch_median'))}: ${esc(fmt(g.med))}<br>${esc(t('ch_iqr'))}: ${esc(fmt(g.q1))} … ${esc(fmt(g.q3))}<br>${esc(t('ch_range'))}: ${esc(fmt(g.min))} … ${esc(fmt(g.max))}<br>${clickTip()}`;
      out.push(hit(0, T + r * PITCH, W, PITCH, tip, catFilter(G, g.k < 0, g.label)));
    });
    out.push('</svg>');
    return out.join('');
  }

  scatterSVG(W, ds, X, Y, G, rx, ry, logx, logy, legend, note) {
    const v = ds.view;
    const idx = [];
    for (let j = 0; j < v.length; j++) { const i = v[j]; const a = numAt(X, i), b = numAt(Y, i); if (a === a && b === b) idx.push(i); }
    const total = idx.length;
    let pts = idx;
    if (total > MAX_POINTS) { const step = total / MAX_POINTS; pts = []; for (let k = 0; k < MAX_POINTS; k++) pts.push(idx[Math.floor(k * step)]); }
    addNote(note, t('ch_points', fmtInt(pts.length), fmtInt(total)));
    let colorOf = () => MONO;
    if (G) {
      const labels = catLabels(G), top = stableTop(G, ds, 3);
      const slot = new Map(top.map((x, k) => [x, k]));
      colorOf = (i) => { let c = MISS; forEachCat(G, i, (x) => { if (c === MISS || c === OTHER) c = x < 0 ? MISS : slot.has(x) ? PAL8[slot.get(x)] : OTHER; }); return c; };
      legend.innerHTML = top.map((x, k) => `<span><i style="background:${PAL8[k]}"></i>${esc(labels[x])}</span>`).join('') +
        `<span><i style="background:${OTHER}"></i>${esc(t('other'))}</span><span><i style="background:${MISS}"></i>${esc(t('missing'))}</span>`;
    }
    const L = 60, R = 16, T = 26, B = 36, H = Math.max(280, Math.min(460, Math.round(W * 0.62)));
    const ax = axis(rx.min, rx.max, logx, Math.max(3, Math.floor((W - L - R) / 90)));
    const ay = axis(ry.min, ry.max, logy, 6);
    const sx = (val) => L + ((ax.f(val) - ax.lo) / (ax.hi - ax.lo)) * (W - L - R);
    const sy = (val) => H - B - ((ay.f(val) - ay.lo) / (ay.hi - ay.lo)) * (H - B - T);
    const out = [`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`];
    for (const tk of ax.ticks) out.push(xTick(sx(tk), T, H - B, esc(fmt(tk))));
    for (const tk of ay.ticks) out.push(yTick(L, W - R, sy(tk), esc(fmt(tk))));
    out.push(axisTitle(W - R, H - 4, X, logx), label(L, 12, `${esc(Y.name)}${logy ? ' (log)' : ''}`));
    const id = ds.cols[0];
    const grey = (c) => (c === MISS || c === OTHER ? 0 : 1);
    const order = G ? pts.slice().sort((p, q) => grey(colorOf(p)) - grey(colorOf(q))) : pts;
    for (const i of order) {
      const a = numAt(X, i), b = numAt(Y, i);
      const tip = `<b>${esc(id.type === 'str' && id.codes[i] >= 0 ? id.dict[id.codes[i]] : String(i + 1))}</b><br>${esc(X.name)}: ${esc(fmt(a))}<br>${esc(Y.name)}: ${esc(fmt(b))}` +
        (G ? `<br>${esc(G.name)}: ${esc(G.codes[i] >= 0 ? G.dict[G.codes[i]] : t('missing'))}` : '');
      out.push(`<circle cx="${sx(a).toFixed(1)}" cy="${sy(b).toFixed(1)}" r="4" fill="${colorOf(i)}" stroke="#000" stroke-width="1" class="hit" data-tip="${esc(tip)}" data-row="${i}"/>`);
    }
    out.push('</svg>');
    return out.join('');
  }
}
