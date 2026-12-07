const td = new TextDecoder();
const bytes = async (blob, start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer());

export async function listZip(blob) {
  const tail = await bytes(blob, blob.size - Math.min(blob.size, 65557), blob.size);
  const dv = new DataView(tail.buffer);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('e_zip');
  let count = dv.getUint16(eocd + 10, true);
  let cdSize = dv.getUint32(eocd + 12, true);
  let cdOff = dv.getUint32(eocd + 16, true);
  const loc = eocd - 20;
  if ((count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) && loc >= 0 && dv.getUint32(loc, true) === 0x07064b50) {
    const z64 = Number(dv.getBigUint64(loc + 8, true));
    const z = new DataView((await bytes(blob, z64, z64 + 56)).buffer);
    if (z.getUint32(0, true) === 0x06064b50) {
      count = Number(z.getBigUint64(32, true));
      cdSize = Number(z.getBigUint64(40, true));
      cdOff = Number(z.getBigUint64(48, true));
    }
  }
  const cd = await bytes(blob, cdOff, cdOff + cdSize);
  const cv = new DataView(cd.buffer);
  const entries = [];
  for (let k = 0, p = 0; k < count && p + 46 <= cd.length && cv.getUint32(p, true) === 0x02014b50; k++) {
    let csize = cv.getUint32(p + 20, true), usize = cv.getUint32(p + 24, true), off = cv.getUint32(p + 42, true);
    const nlen = cv.getUint16(p + 28, true);
    const name = td.decode(cd.subarray(p + 46, p + 46 + nlen));
    const xend = p + 46 + nlen + cv.getUint16(p + 30, true);
    for (let x = p + 46 + nlen; x + 4 <= xend; x += 4 + cv.getUint16(x + 2, true)) {
      if (cv.getUint16(x, true) !== 1) continue;
      let q = x + 4;
      if (usize === 0xffffffff) { usize = Number(cv.getBigUint64(q, true)); q += 8; }
      if (csize === 0xffffffff) { csize = Number(cv.getBigUint64(q, true)); q += 8; }
      if (off === 0xffffffff) off = Number(cv.getBigUint64(q, true));
    }
    if (!name.endsWith('/')) entries.push({ name, method: cv.getUint16(p + 10, true), csize, usize, off, encrypted: !!(cv.getUint16(p + 8, true) & 1) });
    p = xend + cv.getUint16(p + 32, true);
  }
  return entries;
}

export async function entryRaw(blob, e) {
  const h = new DataView((await bytes(blob, e.off, e.off + 30)).buffer);
  if (h.byteLength < 30 || h.getUint32(0, true) !== 0x04034b50) throw new Error('e_zip');
  const start = e.off + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  return blob.slice(start, start + e.csize);
}

export function inflateEntry(stream, e) {
  if (e.encrypted) throw new Error('e_zip_crypt');
  if (e.method === 0) return stream;
  if (e.method === 8) return stream.pipeThrough(new DecompressionStream('deflate-raw'));
  throw new Error('e_zip_method');
}

export async function entryText(blob, e) {
  return new Response(inflateEntry((await entryRaw(blob, e)).stream(), e)).text();
}
