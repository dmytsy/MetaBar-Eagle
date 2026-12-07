const Q = new URL(import.meta.url).search;
const libs = Promise.all([import(`./md5.js${Q}`), import(`./zip.js${Q}`)]);
let MD5, entryRaw, inflateEntry;

const GUARD_RE = /^# \S+ md5=([0-9a-f]{32}) rows=(\d+)\s*$/;
const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const INT_RE = /^[-+]?\d+$/;
const GEN_MISSING = new Set(['NA', 'NaN', 'nan', 'NAN', 'null', 'NULL', 'None', '#N/A', '<NA>']);

const cancelled = new Set();

self.onmessage = ({ data: m }) => {
  if (m.cmd === 'cancel') cancelled.add(m.id);
  else if (m.cmd === 'parse') run(m);
};

async function run(m) {
  try {
    if (!MD5) [{ MD5 }, { entryRaw, inflateEntry }] = await libs;
    const res = await parse(m);
    const transfer = [];
    for (const c of res.columns || []) for (const k of ['data', 'codes', 'reasons']) if (c[k]) transfer.push(c[k].buffer);
    postMessage({ id: m.id, type: 'done', ...res }, transfer);
  } catch (err) {
    postMessage({ id: m.id, type: 'error', error: err instanceof RangeError ? 'e_memory' : err?.message || String(err) });
  } finally {
    cancelled.delete(m.id);
  }
}

async function* readAll(stream, st) {
  const r = stream.getReader();
  let done = false;
  try {
    for (;;) {
      const x = await r.read();
      if (x.done) { done = true; return; }
      if (st) st.read += x.value.length;
      yield x.value;
    }
  } catch (e) {
    throw e instanceof TypeError ? new Error('e_gzip') : e;
  } finally {
    if (!done) try { await r.cancel(); } catch {}
  }
}

async function* fflateGunzip(iter) {
  const { Gunzip } = await import(`./vendor/fflate.js${Q}`);
  let out = [];
  const g = new Gunzip((d) => { out.push(d); });
  const push = (ch, end) => { try { g.push(ch, end); } catch { throw new Error('e_gzip'); } };
  for await (const ch of iter) {
    push(ch, false);
    if (out.length) { const o = out; out = []; yield* o; }
  }
  push(new Uint8Array(0), true);
  yield* out;
}

function guMemberSize(h) {
  if (h.length < 12 || h[0] !== 0x1f || h[1] !== 0x8b || h[2] !== 8 || !(h[3] & 4)) return 0;
  const end = Math.min(12 + (h[10] | (h[11] << 8)), h.length);
  for (let p = 12; p + 4 <= end;) {
    const len = h[p + 2] | (h[p + 3] << 8);
    if (h[p] === 0x47 && h[p + 1] === 0x55 && len >= 12 && p + 8 <= h.length) {
      return (h[p + 4] | (h[p + 5] << 8) | (h[p + 6] << 16) | (h[p + 7] << 24)) >>> 0;
    }
    p += 4 + len;
  }
  return 0;
}

async function* guMembers(blob, st) {
  let off = 0;
  st.members = 0;
  while (off < blob.size) {
    const size = guMemberSize(new Uint8Array(await blob.slice(off, Math.min(blob.size, off + 1024)).arrayBuffer()));
    if (!size) {
      st.read = off;
      yield* fflateGunzip(readAll(blob.slice(off).stream(), st));
      return;
    }
    yield* readAll(blob.slice(off, off + size).stream().pipeThrough(new DecompressionStream('gzip')));
    off += size;
    st.read = off;
    st.members++;
  }
}

async function* prepend(first, iter) { yield first; yield* iter; }

async function* sniffGunzip(iter, st) {
  const first = await iter.next();
  if (first.done) return;
  const b = first.value, all = prepend(b, iter);
  if (b[0] === 0x1f && b[1] === 0x8b) { st.gz = true; yield* fflateGunzip(all); } else yield* all;
}

async function openSource(m, st) {
  if (m.entry) {
    const raw = await entryRaw(m.blob, m.entry);
    st.total = raw.size;
    const counted = raw.stream().pipeThrough(new TransformStream({ transform(ch, c) { st.read += ch.length; c.enqueue(ch); } }));
    return sniffGunzip(readAll(inflateEntry(counted, m.entry)), st);
  }
  const blob = m.blob;
  st.total = blob.size;
  const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) {
    st.gz = true;
    return guMemberSize(head) ? guMembers(blob, st) : fflateGunzip(readAll(blob.stream(), st));
  }
  return readAll(blob.stream(), st);
}

function concat(list) {
  const out = new Uint8Array(list.reduce((n, b) => n + b.length, 0));
  let p = 0;
  for (const b of list) { out.set(b, p); p += b.length; }
  return out;
}

function unq(v) {
  return v.length > 1 && v.charCodeAt(0) === 34 && v.charCodeAt(v.length - 1) === 34 ? v.slice(1, -1).replace(/""/g, '"') : v;
}

function uniq(names) {
  const seen = new Set(), next = new Map();
  return names.map((x, i) => {
    const b = x.trim() || `V${i + 1}`;
    let y = b, k = next.get(b) || 2;
    while (seen.has(y)) y = `${b}_${k++}`;
    next.set(b, k);
    seen.add(y);
    return y;
  });
}

class CsvTokenizer {
  field = ''; row = []; inQ = false; qPend = false; skipLF = false; fieldStart = true;
  constructor(d, onRow) { this.D = d.charCodeAt(0); this.onRow = onRow; }
  emit() {
    const r = this.row;
    this.row = [];
    return (r.length !== 1 || r[0] !== '') && this.onRow(r);
  }
  feed(s) {
    const n = s.length, D = this.D;
    let i = 0, start = 0;
    if (this.skipLF) { this.skipLF = false; if (n && s.charCodeAt(0) === 10) { i = 1; start = 1; } }
    if (this.qPend && i < n) {
      this.qPend = false;
      if (s.charCodeAt(i) === 34) { this.field += '"'; this.inQ = true; i++; start = i; }
    }
    while (i < n) {
      const c = s.charCodeAt(i);
      if (this.inQ) {
        if (c === 34) {
          if (i + 1 < n) {
            if (s.charCodeAt(i + 1) === 34) { this.field += s.slice(start, i + 1); i += 2; start = i; continue; }
            this.field += s.slice(start, i); this.inQ = false; i++; start = i; continue;
          }
          this.field += s.slice(start, i); this.inQ = false; this.qPend = true; i++; start = i; continue;
        }
        i++; continue;
      }
      if (c === 34 && this.fieldStart && i === start && this.field === '') { this.inQ = true; this.fieldStart = false; i++; start = i; continue; }
      this.fieldStart = false;
      if (c === D) { this.row.push(this.field + s.slice(start, i)); this.field = ''; i++; start = i; this.fieldStart = true; continue; }
      if (c === 10 || c === 13) {
        this.row.push(this.field + s.slice(start, i)); this.field = '';
        if (this.emit()) return;
        i++;
        if (c === 13) { if (i < n) { if (s.charCodeAt(i) === 10) i++; } else this.skipLF = true; }
        start = i; this.fieldStart = true;
        continue;
      }
      i++;
    }
    this.field += s.slice(start, n);
  }
  end() {
    if (this.field !== '' || this.row.length) { this.row.push(this.field); this.field = ''; this.emit(); }
  }
}

class ColBuilder {
  map = new Map(); dict = []; n = 0; last = null; lastCode = -1;
  constructor(cap) { this.codes = new Int32Array(cap); }
  push(v) {
    let c;
    if (v === this.last) c = this.lastCode;
    else {
      c = this.map.get(v);
      if (c === undefined) { c = this.dict.length; this.dict.push(v); this.map.set(v, c); }
      this.last = v; this.lastCode = c;
    }
    if (this.n === this.codes.length) { const nc = new Int32Array(this.codes.length * 2); nc.set(this.codes); this.codes = nc; }
    this.codes[this.n++] = c;
  }
}

function reasonOf(v, guard) {
  if (v === 'N/F') return 1;
  if (v === 'N/A') return 2;
  if (v === 'N/V') return 3;
  if (v === '') return 4;
  return !guard && GEN_MISSING.has(v) ? 5 : 0;
}

function finalize(b, name, guard, decimalComma) {
  const n = b.n, dict = b.dict, nd = dict.length, codes = b.codes;
  const miss = new Uint8Array(nd), nums = new Float64Array(nd), missing = [0, 0, 0, 0, 0, 0];
  let present = 0, allNum = true, allInt = true, list = false;
  for (let k = 0; k < nd; k++) {
    const v = dict[k];
    const r = reasonOf(v, guard);
    if (r) { miss[k] = r; continue; }
    present++;
    if (allNum) {
      const w = decimalComma ? v.replace(',', '.') : v;
      if (NUM_RE.test(w)) {
        const x = +w;
        nums[k] = x;
        if (allInt && (!INT_RE.test(v) || x > 2147483647 || x < -2147483648)) allInt = false;
      } else allNum = false;
    }
    if (!list && v.includes(' | ')) list = true;
  }
  if (present && allNum) {
    const data = allInt ? new Int32Array(n) : new Float64Array(n);
    let reasons = null;
    for (let i = 0; i < n; i++) {
      const c = codes[i], r = miss[c];
      if (r) { (reasons ||= new Uint8Array(n))[i] = r; missing[r]++; if (!allInt) data[i] = NaN; }
      else data[i] = nums[c];
    }
    return { name, type: 'num', data, reasons, missing, distinct: present };
  }
  const remap = new Int32Array(nd), dict2 = [];
  for (let k = 0; k < nd; k++) {
    if (miss[k]) remap[k] = -miss[k];
    else { remap[k] = dict2.length; dict2.push(dict[k]); }
  }
  const out = new Int32Array(n);
  for (let i = 0; i < n; i++) { const c = remap[codes[i]]; out[i] = c; if (c < 0) missing[-c]++; }
  return { name, type: 'str', codes: out, dict: dict2, list, missing, distinct: dict2.length };
}

class TableParser {
  td = new TextDecoder(); left = ''; pre = []; preLen = 0; sniff = 0;
  guard = null; md5 = null; header = null; delim = '\t';
  rows = 0; badRows = 0; stop = false; truncated = false; bad8 = false; openQuote = false;
  constructor(opts) { this.opts = opts; }

  bytes(b) {
    if (this.stop) return;
    if (this.sniff < 65536) {
      if (b.subarray(0, 65536 - this.sniff).includes(0)) throw new Error('e_binary');
      this.sniff += b.length;
    }
    if (this.pre) {
      const i = b.indexOf(10);
      if (i < 0 && this.preLen + b.length < 65536) { this.pre.push(b); this.preLen += b.length; return; }
      this.pre.push(i < 0 ? b : b.subarray(0, i + 1));
      const s1 = this.td.decode(concat(this.pre), { stream: true }), m = i >= 0 && GUARD_RE.exec(s1);
      this.pre = null;
      if (m) {
        this.guard = { md5: m[1], rows: +m[2] };
        if (this.opts.verify) this.md5 = new MD5();
      } else this.text(s1);
      b = b.subarray(i < 0 ? b.length : i + 1);
    }
    if (this.md5) this.md5.update(b);
    this.text(this.td.decode(b, { stream: true }));
  }

  end() {
    if (this.pre) this.text(this.td.decode(concat(this.pre), { stream: true }));
    this.text(this.td.decode());
    if (this.csv) { this.openQuote = this.csv.inQ; this.csv.end(); return; }
    if (this.left.length && !this.stop) { const l = this.left; this.left = ''; this.line(l.endsWith('\r') ? l.slice(0, -1) : l); }
  }

  text(s) {
    if (this.stop || !s) return;
    if (!this.bad8 && s.includes('\uFFFD')) this.bad8 = true;
    if (this.csv) { this.csv.feed(s); return; }
    const nl = s.indexOf('\n');
    if (nl < 0) { this.left += s; return; }
    const buf = this.left + s;
    let start = 0;
    for (let e = nl + this.left.length; e !== -1; e = buf.indexOf('\n', start)) {
      this.line(buf.slice(start, e > start && buf.charCodeAt(e - 1) === 13 ? e - 1 : e));
      start = e + 1;
      if (this.stop) { this.left = ''; return; }
      if (this.csv) { this.left = ''; this.csv.feed(buf.slice(start)); return; }
    }
    this.left = buf.slice(start);
  }

  line(l) {
    if (this.header === null) this.preHeader(l);
    else if (l.length) this.row(l.split('\t'));
  }

  preHeader(l) {
    if (!l.length) return;
    if (!this.guard && l.charCodeAt(0) === 35) {
      if (/^#(q2:|\s)/.test(l) || !/[\t,;]/.test(l)) return;
      l = l.slice(1);
    }
    let delim = '\t';
    if (!l.includes('\t')) {
      const c = l.split(',').length - 1, s = l.split(';').length - 1;
      if (c || s) delim = c >= s ? ',' : ';';
    }
    this.delim = delim;
    this.unquote = !this.guard;
    let names;
    if (delim === '\t') names = l.split('\t').map(unq);
    else {
      const tok = new CsvTokenizer(delim, (f) => { names = f; });
      tok.feed(l);
      tok.end();
      this.csv = new CsvTokenizer(delim, (f) => this.row(f));
    }
    this.header = uniq(names);
  }

  init(nfields) {
    if (nfields === this.header.length + 1) this.header = uniq(['row_name', ...this.header]);
    this.ncol = this.header.length;
    const want = this.opts.columns && new Set(this.opts.columns);
    this.keep = this.header.map((h, i) => (!want || want.has(h) ? i : -1)).filter((i) => i >= 0);
    const cap = Math.max(64, Math.min(4096, (4e6 / (this.keep.length || 1)) | 0));
    this.builders = this.keep.map(() => new ColBuilder(cap));
  }

  row(f) {
    if (this.stop) return true;
    if (!this.builders) this.init(f.length);
    if (this.opts.peek) return (this.stop = true);
    if (f.length !== this.ncol) this.badRows++;
    const keep = this.keep, B = this.builders, uq = this.unquote && this.delim === '\t';
    for (let j = 0; j < keep.length; j++) {
      let v = f[keep[j]];
      if (v === undefined) v = '';
      else if (uq && v.charCodeAt(0) === 34) v = unq(v);
      B[j].push(v);
    }
    this.rows++;
    if (this.opts.maxRows && this.rows >= this.opts.maxRows) this.stop = this.truncated = true;
    return this.stop;
  }
}

async function parse(m) {
  const t0 = performance.now();
  const st = { read: 0, total: 0, gz: false, members: 0 };
  const src = await openSource(m, st);
  const P = new TableParser(m);
  let lastPost = 0, lastYield = performance.now();
  for await (const chunk of src) {
    P.bytes(chunk);
    if (P.stop) break;
    const now = performance.now();
    if (now - lastPost > 120) { lastPost = now; postMessage({ id: m.id, type: 'progress', read: st.read, total: st.total, rows: P.rows }); }
    if (now - lastYield > 60) { lastYield = now; await new Promise((r) => setTimeout(r, 0)); }
    if (cancelled.has(m.id)) throw new Error('cancelled');
  }
  if (!P.stop) P.end();
  if (!P.header) throw new Error('e_noheader');
  const base = { header: P.header, delim: P.delim, guard: P.guard, gz: st.gz, members: st.members };
  if (m.peek) return base;
  if (!P.builders) P.init(P.header.length);
  const columns = P.builders.map((b, j) => finalize(b, P.header[P.keep[j]], !!P.guard, P.delim === ';'));
  return {
    ...base,
    columns,
    rows: P.rows,
    md5: P.md5 && !P.stop ? P.md5.hex() === P.guard.md5 : null,
    rowsOk: P.guard && !P.stop ? P.guard.rows === P.rows : null,
    badRows: P.badRows,
    emptyCells: P.guard ? columns.reduce((s, c) => s + c.missing[4], 0) : 0,
    notUtf8: P.bad8,
    openQuote: P.openQuote,
    truncated: P.truncated,
    ms: performance.now() - t0,
  };
}
