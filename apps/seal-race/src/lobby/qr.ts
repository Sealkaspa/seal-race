/**
 * A small QR code encoder (ISO/IEC 18004): byte mode, error correction level
 * M, versions 1-10 (up to 213 bytes, plenty for an invite link). Runs locally;
 * nothing is sent anywhere.
 *
 *   const m = qrMatrix('https://.../?room=ABC123');  // boolean[row][col], true = dark
 */

// block layout per version at level M: EC codewords per block, then [block count, data codewords per block] groups
const BLOCKS_M: [number, [number, number][]][] = [
  [10, [[1, 16]]], [16, [[1, 28]]], [26, [[1, 44]]], [18, [[2, 32]]], [24, [[2, 43]]],
  [16, [[4, 27]]], [18, [[4, 31]]], [22, [[2, 38], [2, 39]]], [22, [[3, 36], [2, 37]]], [26, [[4, 43], [1, 44]]],
];
const ALIGN: number[][] = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

// ---- GF(256) arithmetic (primitive polynomial 0x11D) ----
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
}
const mul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!);

function rsGenerator(degree: number): number[] {
  // coefficients, highest power first (leading 1 omitted)
  let g = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] = next[j]! ^ g[j]!;
      next[j + 1] = next[j + 1]! ^ mul(g[j]!, EXP[i]!);
    }
    g = next;
  }
  return g.slice(1);
}

function rsRemainder(data: number[], gen: number[]): number[] {
  const rem = new Array<number>(gen.length).fill(0);
  for (const b of data) {
    const f = b ^ rem.shift()!;
    rem.push(0);
    for (let i = 0; i < gen.length; i++) rem[i] = rem[i]! ^ mul(gen[i]!, f);
  }
  return rem;
}

function utf8(s: string): number[] {
  return Array.from(new TextEncoder().encode(s));
}

/** Data + EC codewords, interleaved, for the smallest version that fits. */
function codewords(bytes: number[]): { version: number; words: number[] } {
  for (let v = 1; v <= 10; v++) {
    const [ec, groups] = BLOCKS_M[v - 1]!;
    const capacity = groups.reduce((n, [c, d]) => n + c * d, 0);
    const lenBits = v < 10 ? 8 : 16;
    const needBits = 4 + lenBits + bytes.length * 8;
    if (needBits > capacity * 8) continue;
    // bit stream: mode 0100 (byte), length, data, terminator, pad
    const bits: number[] = [];
    const put = (val: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
    put(4, 4);
    put(bytes.length, lenBits);
    for (const b of bytes) put(b, 8);
    put(0, Math.min(4, capacity * 8 - bits.length));
    while (bits.length % 8) bits.push(0);
    const data: number[] = [];
    for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
    for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);
    // blocks, EC per block, then interleave
    const gen = rsGenerator(ec);
    const blocks: { d: number[]; e: number[] }[] = [];
    let k = 0;
    for (const [count, size] of groups) {
      for (let c = 0; c < count; c++) {
        const d = data.slice(k, k + size);
        k += size;
        blocks.push({ d, e: rsRemainder(d, gen) });
      }
    }
    const words: number[] = [];
    const maxD = Math.max(...blocks.map((b) => b.d.length));
    for (let i = 0; i < maxD; i++) for (const b of blocks) if (i < b.d.length) words.push(b.d[i]!);
    for (let i = 0; i < ec; i++) for (const b of blocks) words.push(b.e[i]!);
    return { version: v, words };
  }
  throw new Error('qr: text too long');
}

type Grid = boolean[][];

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penalty(m: Grid): number {
  const n = m.length;
  let p = 0;
  // runs of 5+ in rows and columns, and finder-like 1:1:3:1:1 patterns
  const line = (get: (i: number) => boolean) => {
    let run = 1;
    let s = 0;
    for (let i = 1; i <= n; i++) {
      if (i < n && get(i) === get(i - 1)) run++;
      else { if (run >= 5) s += run - 2; run = 1; }
    }
    for (let i = 0; i + 10 < n + 0 || i + 6 < n; i++) {
      if (i + 6 >= n) break;
      const core = get(i) && !get(i + 1) && get(i + 2) && get(i + 3) && get(i + 4) && !get(i + 5) && get(i + 6);
      if (!core) continue;
      const before = i >= 4 && !get(i - 1) && !get(i - 2) && !get(i - 3) && !get(i - 4);
      const after = i + 10 < n && !get(i + 7) && !get(i + 8) && !get(i + 9) && !get(i + 10);
      if (before || after) s += 40;
    }
    return s;
  };
  for (let r = 0; r < n; r++) p += line((i) => m[r]![i]!);
  for (let c = 0; c < n; c++) p += line((i) => m[i]![c]!);
  // 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = m[r]![c]!;
      if (v === m[r]![c + 1] && v === m[r + 1]![c] && v === m[r + 1]![c + 1]) p += 3;
    }
  }
  // balance of dark modules
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  p += Math.floor(Math.abs((dark * 20) / (n * n) - 10)) * 10;
  return p;
}

/** The QR code for `text` as a square of modules (true = dark), without the quiet zone. */
export function qrMatrix(text: string, forceMask = -1): Grid {
  const { version, words } = codewords(utf8(text));
  const n = version * 4 + 17;
  const mod: Grid = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const fn: Grid = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const set = (r: number, c: number, v: boolean) => { mod[r]![c] = v; fn[r]![c] = true; };

  // finders + separators
  for (const [fr, fc] of [[0, 0], [0, n - 7], [n - 7, 0]] as const) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = fr + r, cc = fc + c;
        if (rr < 0 || cc < 0 || rr >= n || cc >= n) continue;
        const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        set(rr, cc, ring !== 2 && ring !== 4);
      }
    }
  }
  // timing
  for (let i = 8; i < n - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  // alignment
  const al = ALIGN[version - 1]!;
  for (const r of al) {
    for (const c of al) {
      if ((r === 6 && c === 6) || (r === 6 && c === al[al.length - 1]) || (r === al[al.length - 1] && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }
  // version info (7+)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const b = ((bits >>> i) & 1) === 1;
      const a = n - 11 + (i % 3), c = Math.floor(i / 3);
      set(c, a, b);
      set(a, c, b);
    }
  }
  // format areas reserved (written after masking)
  const writeFormat = (mask: number) => {
    let rem = mask; // level M = 00
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((mask << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(i, 8, bit(i));
    set(7, 8, bit(6));
    set(8, 8, bit(7));
    set(8, 7, bit(8));
    for (let i = 9; i < 15; i++) set(8, 14 - i, bit(i));
    for (let i = 0; i < 8; i++) set(8, n - 1 - i, bit(i));
    for (let i = 8; i < 15; i++) set(n - 15 + i, 8, bit(i));
    set(n - 8, 8, true); // dark module
  };
  writeFormat(0);

  // data, zigzag from the bottom right, two columns at a time
  let i = 0;
  const total = words.length * 8;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const up = ((right + 1) & 2) === 0;
        const r = up ? n - 1 - vert : vert;
        if (fn[r]![c]) continue;
        if (i < total) mod[r]![c] = ((words[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
    }
  }

  const masked = (mask: number): Grid => {
    const g = mod.map((row, r) => row.map((v, c) => (fn[r]![c] ? v : v !== maskBit(mask, r, c))));
    return g;
  };
  let best = forceMask;
  if (best < 0) {
    let bestP = Infinity;
    for (let mk = 0; mk < 8; mk++) {
      writeFormat(mk);
      const p = penalty(masked(mk));
      if (p < bestP) { bestP = p; best = mk; }
    }
  }
  writeFormat(best);
  return masked(best);
}

/** SVG path data for the dark modules (1 unit per module, offset by the quiet zone). */
export function qrPath(m: Grid, quiet = 2): string {
  let d = '';
  for (let r = 0; r < m.length; r++) {
    for (let c = 0; c < m.length; c++) if (m[r]![c]) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
  }
  return d;
}
