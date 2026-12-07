const K = new Int32Array(64);
for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];

export class MD5 {
  h = new Int32Array([0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]);
  buf = new Uint8Array(64);
  w = new Int32Array(16);
  bl = 0;
  len = 0;

  block(b, o) {
    const w = this.w, h = this.h;
    for (let i = 0; i < 16; i++) {
      const p = o + i * 4;
      w[i] = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
    }
    let a = h[0], bb = h[1], c = h[2], d = h[3];
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (bb & c) | (~bb & d); g = i; }
      else if (i < 32) { f = (d & bb) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = bb ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (bb | ~d); g = (7 * i) & 15; }
      const s = S[(i >> 4) * 4 + (i & 3)];
      const x = (a + f + K[i] + w[g]) | 0;
      a = d; d = c; c = bb;
      bb = (bb + ((x << s) | (x >>> (32 - s)))) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + bb) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
  }

  update(data) {
    let i = 0;
    const n = data.length;
    this.len += n;
    if (this.bl) {
      i = Math.min(64 - this.bl, n);
      this.buf.set(data.subarray(0, i), this.bl);
      this.bl += i;
      if (this.bl < 64) return;
      this.block(this.buf, 0);
      this.bl = 0;
    }
    for (; i + 64 <= n; i += 64) this.block(data, i);
    if (i < n) { this.buf.set(data.subarray(i), 0); this.bl = n - i; }
  }

  hex() {
    const lo = (this.len % 0x20000000) * 8, hi = Math.floor(this.len / 0x20000000);
    const pad = new Uint8Array((this.bl < 56 ? 56 : 120) - this.bl + 8);
    pad[0] = 0x80;
    const p = pad.length - 8;
    for (let k = 0; k < 4; k++) { pad[p + k] = (lo >>> (8 * k)) & 255; pad[p + 4 + k] = (hi >>> (8 * k)) & 255; }
    this.update(pad);
    let out = '';
    for (let k = 0; k < 4; k++) for (let j = 0; j < 4; j++) out += ((this.h[k] >>> (8 * j)) & 255).toString(16).padStart(2, '0');
    return out;
  }
}
