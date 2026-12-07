import { cellText, reasonAt, schema } from './data.js';
import { t, fmtInt, esc } from './i18n.js';

const ROW = 26, HEAD = 32;
const cap = (s) => (s.length > 1000 ? s.slice(0, 1000) + '…' : s);

function colWidth(c, ds) {
  if (c.w) return c.w;
  const lens = [];
  for (let i = 0, n = Math.min(ds.n, 300); i < n; i++) lens.push(cellText(c, i).length);
  lens.sort((a, b) => a - b);
  const p90 = lens.length ? lens[Math.floor((lens.length - 1) * 0.9)] : 0;
  return (c.w = Math.max(52, Math.min(320, Math.round(Math.max(c.name.length * 1.05, p90) * 8 + 18))));
}

export class Grid {
  constructor(el, opts) {
    this.opts = opts;
    el.innerHTML = '<div class="grid-tools"></div><div class="grid-scroll"><div class="grid-inner"><div class="grid-layer"></div></div></div>';
    this.tools = el.querySelector('.grid-tools');
    this.scroll = el.querySelector('.grid-scroll');
    this.inner = el.querySelector('.grid-inner');
    this.layer = el.querySelector('.grid-layer');
    this.scroll.addEventListener('scroll', () => this.paint(), { passive: true });
    new ResizeObserver(() => { if (this.ds) this.layout(); }).observe(this.scroll);
    this.layer.addEventListener('click', (e) => this.onClick(e));
    this.tools.addEventListener('click', (e) => this.onTools(e));
  }

  setData(ds) {
    if (this.ds !== ds) { this.scroll.scrollTop = 0; this.scroll.scrollLeft = 0; }
    this.ds = ds;
    this.pin = ds.cols[0];
    this.cols = ds.cols.filter((c) => c !== this.pin && !ds.hidden.has(c.group));
    this.pinW = colWidth(this.pin, ds);
    this.lefts = new Float64Array(this.cols.length + 1);
    for (let k = 0; k < this.cols.length; k++) this.lefts[k + 1] = this.lefts[k] + colWidth(this.cols[k], ds);
    this.renderTools();
    this.layout();
  }

  renderTools() {
    const ds = this.ds;
    const toggles = ds.groups.length > 1
      ? `<span class="muted">${esc(t('groups'))}</span>` + ds.groups.map((g) =>
        `<button class="tog${ds.hidden.has(g.key) ? '' : ' on'}" data-g="${esc(g.key)}" aria-pressed="${!ds.hidden.has(g.key)}">${esc(t('grp_' + g.key))} <span class="muted">${g.cols.length}</span></button>`).join('')
      : '';
    this.tools.innerHTML = `${toggles}<span class="sp"></span><button data-act="export">${esc(t('export_tsv'))}</button>`;
  }

  onTools(e) {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.g) {
      const g = b.dataset.g, ds = this.ds;
      if (ds.hidden.has(g)) ds.hidden.delete(g); else ds.hidden.add(g);
      this.setData(ds);
    } else if (b.dataset.act === 'export') this.opts.onExport([this.pin, ...this.cols]);
  }

  layout() {
    const n = this.ds.view.length;
    this.inner.style.width = `${this.pinW + this.lefts[this.cols.length]}px`;
    this.inner.style.height = `${HEAD + n * ROW}px`;
    this.layer.style.width = this.layer.style.height = '0';
    this.W = this.scroll.clientWidth;
    this.H = this.scroll.clientHeight;
    this.layer.style.width = `${this.W}px`;
    this.layer.style.height = `${this.H}px`;
    this.paint();
  }

  paint() {
    const ds = this.ds;
    if (!ds || !this.W) return;
    const sl = this.scroll.scrollLeft, st = this.scroll.scrollTop;
    const v = ds.view, W = this.W, pinW = this.pinW, lefts = this.lefts, cols = this.cols;
    const r0 = Math.max(0, Math.floor(st / ROW));
    const r1 = Math.min(v.length, Math.ceil((st + this.H - HEAD) / ROW) + 1);
    let c0 = 0, hi = cols.length;
    while (c0 < hi) { const m = (c0 + hi) >> 1; if (lefts[m + 1] <= sl) c0 = m + 1; else hi = m; }
    let c1 = c0;
    while (c1 < cols.length && lefts[c1] < sl + W - pinW) c1++;
    const h = [];
    for (let r = r0; r < r1; r++) {
      const i = v[r];
      h.push(`<div class="gr${r & 1 ? ' odd' : ''}" style="top:${HEAD + r * ROW - st}px" data-r="${i}">`);
      for (let k = c0; k < c1; k++) h.push(this.cell(cols[k], i, pinW + lefts[k] - sl, cols[k].w));
      h.push(this.cell(this.pin, i, 0, pinW, ' pin'), '</div>');
    }
    h.push('<div class="gh">');
    for (let k = c0; k < c1; k++) h.push(this.head(cols[k], pinW + lefts[k] - sl));
    h.push(this.head(this.pin, 0, ' pin'), '</div>');
    if (!v.length) h.push(`<div class="grid-empty">${esc(t('shown', 0, fmtInt(ds.n)))}</div>`);
    this.layer.innerHTML = h.join('');
  }

  cell(c, i, x, w, extra = '') {
    const txt = cap(cellText(c, i)), r = reasonAt(c, i);
    let cls = 'gc' + extra;
    if (c.type === 'num') cls += txt === '0' ? ' n z' : ' n';
    if (r) cls += ' m';
    const tip = r ? t('tip_missing')[r] : txt.length * 7 > w - 12 ? txt : '';
    return `<div class="${cls}" style="left:${x}px;width:${w}px"${tip ? ` title="${esc(tip)}"` : ''}>${esc(r === 4 ? '∅' : txt)}</div>`;
  }

  head(c, x, extra = '') {
    const s = this.ds.sort;
    const mark = s && s.col === c.name ? (s.dir > 0 ? ' ↑' : ' ↓') : '';
    const sc = schema.get(c.name);
    const tip = [c.name, sc && sc.description, sc && sc.unit ? `[${sc.unit}]` : ''].filter(Boolean).join('\n');
    return `<div class="gc hc${extra}${c.type === 'num' ? ' n' : ''}" style="left:${x}px;width:${c.w}px" data-c="${esc(c.name)}" title="${esc(cap(tip))}">${esc(cap(c.name))}${mark}</div>`;
  }

  onClick(e) {
    const hc = e.target.closest('.hc');
    if (hc) {
      const name = hc.dataset.c, ds = this.ds;
      if (!ds.sort || ds.sort.col !== name) ds.sort = { col: name, dir: 1 };
      else if (ds.sort.dir > 0) ds.sort.dir = -1;
      else ds.sort = null;
      this.opts.onSort();
      return;
    }
    const row = e.target.closest('.gr');
    if (row) this.opts.onRow(+row.dataset.r);
  }
}
