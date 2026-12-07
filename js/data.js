const REASON_TXT = ['', 'N/F', 'N/A', 'N/V', '', 'NA'];

const GROUP_RULES = [
  { key: 'vt', re: /^VTX\d+$|^amf_novt$/, matrix: true },
  { key: 'sh', re: /^SH\d+\.\d+FU$/, matrix: true },
  { key: 'taxa', re: /^[dkpcofgs]:\S/, matrix: true },
  { key: 'sg', re: /_sg_\d/ },
  { key: 'chelsa', re: /^chelsa_/ },
  { key: 'wx', re: /^wx_/ },
];

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

let seq = 0;

export function groupKey(name, skip) {
  for (const r of GROUP_RULES) if (r.key !== skip && r.re.test(name)) return r.key;
  return 'main';
}

export function makeDataset(res, label) {
  const cols = res.columns.map((c, i) => ({ ...c, i, group: groupKey(c.name) }));
  const ds = {
    id: ++seq, label, res, n: res.rows, cols,
    byName: new Map(cols.map((c) => [c.name, c])),
    filters: [], search: '', sort: null, view: null, hidden: new Set(),
  };
  const gmap = new Map();
  for (const c of cols) {
    if (!gmap.has(c.group)) gmap.set(c.group, { key: c.group, cols: [] });
    gmap.get(c.group).cols.push(c);
  }
  for (const g of gmap.values()) {
    g.numCols = g.cols.filter((c) => c.type === 'num');
    g.matrix = !!GROUP_RULES.find((r) => r.key === g.key)?.matrix && g.numCols.length >= 2;
  }
  ds.groups = [...gmap.values()];
  if (cols.length > 60) for (const g of ds.groups) if (g.key !== 'main') ds.hidden.add(g.key);
  ds.lat = findCoord(cols, /^(lat|latitude|decimal_?latitude|lat_dd|latitude_dd|lat_deg)$/i, 90);
  ds.lon = findCoord(cols, /^(lon|lng|long|longitude|decimal_?longitude|lon_dd|longitude_dd|lon_deg)$/i, 180);
  return ds;
}

function findCoord(cols, re, lim) {
  const c = cols.find((x) => x.type === 'num' && re.test(x.name));
  const r = c && numRange(c, null);
  return r && r.min >= -lim && r.max <= lim ? c : null;
}

function isMiss(c, i) {
  return c.type === 'num' ? !!(c.reasons && c.reasons[i]) : c.codes[i] < 0;
}

export function reasonAt(c, i) {
  if (c.type === 'num') return c.reasons ? c.reasons[i] : 0;
  return c.codes[i] < 0 ? -c.codes[i] : 0;
}

export function numAt(c, i) {
  return c.reasons && c.reasons[i] ? NaN : c.data[i];
}

export function cellText(c, i) {
  if (c.type === 'num') {
    const r = c.reasons && c.reasons[i];
    return r ? REASON_TXT[r] : String(c.data[i]);
  }
  const k = c.codes[i];
  return k >= 0 ? c.dict[k] : REASON_TXT[-k];
}

const nf4 = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4 });
export function fmt(v) {
  return isFinite(v) ? nf4.format(Math.abs(v) >= 1e4 ? Math.round(v) : v) : '';
}

export function numRange(c, view) {
  let min = Infinity, max = -Infinity, n = 0;
  const d = c.data, R = c.reasons;
  const len = view ? view.length : d.length;
  for (let j = 0; j < len; j++) {
    const i = view ? view[j] : j;
    if (R && R[i]) continue;
    const v = d[i];
    if (v !== v) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    n++;
  }
  return n ? { min, max, n } : null;
}

export function catLabels(c) {
  if (!c.list) return c.dict;
  if (!c._itemsOf) {
    const lab = [], idx = new Map();
    c._itemsOf = c.dict.map((v) => v.split(' | ').map((s) => {
      let k = idx.get(s);
      if (k === undefined) { k = lab.length; lab.push(s); idx.set(s, k); }
      return k;
    }));
    c._itemLabels = lab;
  }
  return c._itemLabels;
}

export function forEachCat(c, i, fn) {
  const k = c.codes[i];
  if (k < 0) fn(-1);
  else if (!c.list) fn(k);
  else for (const x of c._itemsOf[k]) fn(x);
}

export function stableTop(c, ds, k) {
  const key = `_top${k}`;
  if (c[key]) return c[key];
  const cnt = new Float64Array(catLabels(c).length);
  for (let i = 0; i < ds.n; i++) forEachCat(c, i, (x) => { if (x >= 0) cnt[x]++; });
  return (c[key] = [...cnt.keys()].filter((x) => cnt[x] > 0).sort((a, b) => cnt[b] - cnt[a]).slice(0, k));
}

function lowerDict(c) {
  return (c._lower ||= c.dict.map((v) => v.toLowerCase()));
}

function compileFilter(ds, f) {
  const c = ds.byName.get(f.col);
  if (!c) return () => true;
  const op = f.op;
  if (op === 'missing') return (i) => isMiss(c, i);
  if (op === 'present') return (i) => !isMiss(c, i);
  if (c.type === 'num') {
    const v = parseFloat(String(f.val).replace(',', '.'));
    const d = c.data, R = c.reasons;
    switch (op) {
      case 'eq': return (i) => !(R && R[i]) && d[i] === v;
      case 'ne': return (i) => !(!(R && R[i]) && d[i] === v);
      case 'gt': return (i) => !(R && R[i]) && d[i] > v;
      case 'ge': return (i) => !(R && R[i]) && d[i] >= v;
      case 'lt': return (i) => !(R && R[i]) && d[i] < v;
      case 'le': return (i) => !(R && R[i]) && d[i] <= v;
      case 'contains': { const s = String(f.val); return (i) => !(R && R[i]) && String(d[i]).includes(s); }
      default: return () => true;
    }
  }
  const nd = c.dict.length, mask = new Uint8Array(nd), val = String(f.val);
  if (op === 'eq' || op === 'ne') {
    for (let k = 0; k < nd; k++) mask[k] = c.dict[k] === val || (c.list && c.dict[k].split(' | ').includes(val)) ? 1 : 0;
  } else if (op === 'contains') {
    const q = val.toLowerCase(), low = lowerDict(c);
    for (let k = 0; k < nd; k++) mask[k] = low[k].includes(q) ? 1 : 0;
  } else {
    for (let k = 0; k < nd; k++) {
      const r = collator.compare(c.dict[k], val);
      mask[k] = (op === 'gt' ? r > 0 : op === 'ge' ? r >= 0 : op === 'lt' ? r < 0 : r <= 0) ? 1 : 0;
    }
  }
  const codes = c.codes;
  if (op === 'ne') return (i) => { const k = codes[i]; return !(k >= 0 && mask[k]); };
  return (i) => { const k = codes[i]; return k >= 0 && mask[k] === 1; };
}

function compileSearch(ds, q) {
  q = q.trim().toLowerCase();
  if (!q) return null;
  const parts = [];
  for (const c of ds.cols) {
    if (c.type !== 'str') continue;
    const low = lowerDict(c);
    let m = null;
    for (let k = 0; k < low.length; k++) if (low[k].includes(q)) (m ||= new Uint8Array(low.length))[k] = 1;
    if (m) parts.push([c.codes, m]);
  }
  if (!parts.length) return () => false;
  return (i) => {
    for (let p = 0; p < parts.length; p++) { const k = parts[p][0][i]; if (k >= 0 && parts[p][1][k]) return true; }
    return false;
  };
}

export function computeView(ds) {
  const preds = ds.filters.map((f) => compileFilter(ds, f));
  const sp = compileSearch(ds, ds.search);
  if (sp) preds.push(sp);
  const out = new Uint32Array(ds.n), np = preds.length;
  let k = 0;
  for (let i = 0; i < ds.n; i++) {
    let ok = true;
    for (let p = 0; p < np; p++) if (!preds[p](i)) { ok = false; break; }
    if (ok) out[k++] = i;
  }
  const view = np ? out.slice(0, k) : out;
  if (ds.sort) sortView(ds, view);
  ds.view = view;
}

function dictRank(c) {
  if (c._rank) return c._rank;
  const idx = c.dict.map((_, k) => k);
  idx.sort((a, b) => collator.compare(c.dict[a], c.dict[b]));
  const rank = new Uint32Array(c.dict.length);
  idx.forEach((k, r) => { rank[k] = r; });
  return (c._rank = rank);
}

function sortView(ds, view) {
  const c = ds.byName.get(ds.sort.col);
  if (!c) return;
  const dir = ds.sort.dir;
  if (c.type === 'num') {
    const d = c.data, R = c.reasons;
    view.sort((a, b) => {
      const ma = R && R[a], mb = R && R[b];
      if (ma || mb) return ma && mb ? a - b : ma ? 1 : -1;
      const x = d[a], y = d[b];
      return x === y ? a - b : x < y ? -dir : dir;
    });
  } else {
    const rank = dictRank(c), codes = c.codes;
    view.sort((a, b) => {
      const ka = codes[a], kb = codes[b];
      if (ka < 0 || kb < 0) return ka < 0 && kb < 0 ? a - b : ka < 0 ? 1 : -1;
      const r = rank[ka] - rank[kb];
      return r ? r * dir : a - b;
    });
  }
}

export function quantile(sorted, q) {
  const n = sorted.length;
  if (!n) return NaN;
  const p = (n - 1) * q, lo = Math.floor(p), hi = Math.ceil(p);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (p - lo);
}

export const schema = new Map();

const arr = (v) => (Array.isArray(v) ? v : []), str = (v) => (typeof v === 'string' ? v : '');

export function applyDatapackage(json) {
  let n = 0;
  for (const r of arr(json?.resources)) {
    for (const f of arr(r?.schema?.fields)) {
      if (!f?.name) continue;
      const name = String(f.name);
      if (!schema.has(name)) n++;
      schema.set(name, { description: str(f.description), unit: str(f.unit || f.constraints?.unit) });
    }
  }
  return n;
}

export function applyFieldsTable(ds) {
  const f = ds.byName.get('field'), d = ds.byName.get('description'), u = ds.byName.get('unit');
  if (!f || !d || f.type !== 'str' || d.type !== 'str') return 0;
  let n = 0;
  for (let i = 0; i < ds.n; i++) {
    const name = cellText(f, i);
    if (!name) continue;
    if (!schema.has(name)) n++;
    schema.set(name, { description: cellText(d, i), unit: u ? cellText(u, i) : '' });
  }
  return n;
}

export function taxonomyOptions(datasets, ds, group) {
  const names = group.numCols.map((c) => c.name);
  const nameSet = new Set(names);
  const out = [];
  for (const o of datasets) {
    if (o === ds) continue;
    const key = o.cols.find((c) => {
      if (c.type !== 'str' || !c.dict.length || c.list || c.dict.length < o.n * 0.95) return false;
      let hit = 0;
      for (const v of c.dict) if (nameSet.has(v)) hit++;
      return hit >= Math.max(1, Math.min(names.length, c.dict.length) * 0.5);
    });
    if (!key) continue;
    const rowOf = new Map();
    for (let i = 0; i < o.n; i++) { const k = key.codes[i]; if (k >= 0) rowOf.set(key.dict[k], i); }
    for (const r of o.cols) {
      if (r === key || r.type !== 'str' || r.list || r.dict.length < 2 || r.dict.length > 200) continue;
      const map = names.map((nm) => { const i = rowOf.get(nm); return i === undefined ? null : cellText(r, i) || null; });
      out.push({ id: `${o.id}:${r.name}`, ds: o, rank: r.name, map });
    }
  }
  return out;
}

export function exportTSV(ds, cols) {
  const clean = (s) => s.replace(/[\t\r\n]+/g, ' ');
  const get = cols.map((c) => {
    const d = c.type === 'str' && c.dict.some((x) => /[\t\r\n]/.test(x)) && c.dict.map(clean);
    return d ? (i) => (c.codes[i] >= 0 ? d[c.codes[i]] : cellText(c, i)) : (i) => cellText(c, i);
  });
  const parts = [cols.map((c) => clean(c.name)).join('\t') + '\n'];
  const v = ds.view;
  for (let s = 0; s < v.length; s += 5000) {
    const lines = [];
    for (let j = s, e = Math.min(v.length, s + 5000); j < e; j++) lines.push(get.map((f) => f(v[j])).join('\t'));
    parts.push(lines.join('\n') + '\n');
  }
  return new Blob(parts, { type: 'text/tab-separated-values;charset=utf-8' });
}
