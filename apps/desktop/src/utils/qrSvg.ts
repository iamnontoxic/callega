/**
 * Минималистичный генератор QR-кодов (ISO/IEC 18004, Byte mode, ECC Level L, v1..v10)
 * без внешних зависимостей. Поддерживает до 271 байта UTF-8 (хватает для pairing URL).
 */

interface QrVersionSpec {
  version: number;
  size: number;
  blocks: Array<{ count: number; dataCw: number; eccCw: number }>;
  align: number[];
  charCountBits: number;
  maxBytes: number;
}

const VERSION_SPECS: QrVersionSpec[] = [
  { version: 1, size: 21, blocks: [{ count: 1, dataCw: 19, eccCw: 7 }], align: [], charCountBits: 8, maxBytes: 17 },
  { version: 2, size: 25, blocks: [{ count: 1, dataCw: 34, eccCw: 10 }], align: [6, 18], charCountBits: 8, maxBytes: 32 },
  { version: 3, size: 29, blocks: [{ count: 1, dataCw: 55, eccCw: 15 }], align: [6, 22], charCountBits: 8, maxBytes: 53 },
  { version: 4, size: 33, blocks: [{ count: 1, dataCw: 80, eccCw: 20 }], align: [6, 26], charCountBits: 8, maxBytes: 78 },
  { version: 5, size: 37, blocks: [{ count: 1, dataCw: 108, eccCw: 26 }], align: [6, 30], charCountBits: 8, maxBytes: 106 },
  { version: 6, size: 41, blocks: [{ count: 2, dataCw: 68, eccCw: 18 }], align: [6, 34], charCountBits: 8, maxBytes: 134 },
  { version: 7, size: 45, blocks: [{ count: 2, dataCw: 78, eccCw: 20 }], align: [6, 22, 38], charCountBits: 8, maxBytes: 154 },
  { version: 8, size: 49, blocks: [{ count: 2, dataCw: 97, eccCw: 24 }], align: [6, 24, 42], charCountBits: 8, maxBytes: 192 },
  { version: 9, size: 53, blocks: [{ count: 2, dataCw: 116, eccCw: 30 }], align: [6, 26, 46], charCountBits: 8, maxBytes: 230 },
  {
    version: 10,
    size: 57,
    blocks: [
      { count: 2, dataCw: 68, eccCw: 18 },
      { count: 2, dataCw: 69, eccCw: 18 },
    ],
    align: [6, 28, 50],
    charCountBits: 16,
    maxBytes: 271,
  },
];

// GF(256) with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, eccLen: number): Uint8Array {
  const gen = rsGeneratorPoly(eccLen);
  const rem = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function computeFormatBits(eccIndicator: number, mask: number): number {
  const data = (eccIndicator << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

export interface QrMatrix {
  size: number;
  modules: boolean[][];
}

export function encodeQrMatrix(text: string): QrMatrix | null {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((v) => bytes.length <= v.maxBytes);
  if (!spec) return null;

  const totalDataCw = spec.blocks.reduce((sum, b) => sum + b.count * b.dataCw, 0);
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Mode 0100 (Byte), length, payload, terminator
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.charCountBits);
  for (const b of bytes) pushBits(b, 8);
  const maxDataBits = totalDataCw * 8;
  const termLen = Math.min(4, maxDataBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(totalDataCw);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    dataBytes[byteIdx++] = v;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < totalDataCw) {
    dataBytes[byteIdx++] = padBytes[padIdx++ & 1];
  }

  // Split into RS blocks and interleave
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  for (const group of spec.blocks) {
    for (let i = 0; i < group.count; i++) {
      const block = dataBytes.subarray(offset, offset + group.dataCw);
      offset += group.dataCw;
      dataBlocks.push(block);
      eccBlocks.push(rsComputeEcc(block, group.eccCw));
    }
  }

  const interleaved: number[] = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const b of dataBlocks) if (i < b.length) interleaved.push(b[i]);
  }
  const maxEccLen = Math.max(...eccBlocks.map((b) => b.length));
  for (let i = 0; i < maxEccLen; i++) {
    for (const b of eccBlocks) if (i < b.length) interleaved.push(b[i]);
  }

  const n = spec.size;
  const modules: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  const isFunc: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      modules[r][c] = dark;
      isFunc[r][c] = true;
    }
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const dark =
          r >= 0 &&
          r <= 6 &&
          c >= 0 &&
          c <= 6 &&
          (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setFunc(top + r, left + c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if (isFunc[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, n - 1 - i, false);
    setFunc(n - 1 - i, 8, false);
  }
  setFunc(n - 8, 8, true);

  // Version info for v >= 7
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = n - 11 + (i % 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  // Place data bits (mask 0: (r + c) % 2 === 0)
  let bitPos = 0;
  const totalBits = interleaved.length * 8;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunc[r][c]) continue;
        let bit = false;
        if (bitPos < totalBits) {
          bit = ((interleaved[bitPos >>> 3] >>> (7 - (bitPos & 7))) & 1) === 1;
          bitPos++;
        }
        if ((r + c) % 2 === 0) bit = !bit;
        modules[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Write format info (ECC L = 0b01, Mask = 0)
  const fmt = computeFormatBits(0b01, 0);
  for (let i = 0; i <= 5; i++) setFunc(8, i, ((fmt >>> (14 - i)) & 1) === 1);
  setFunc(8, 7, ((fmt >>> 8) & 1) === 1);
  setFunc(8, 8, ((fmt >>> 7) & 1) === 1);
  setFunc(7, 8, ((fmt >>> 6) & 1) === 1);
  for (let i = 9; i <= 14; i++) setFunc(14 - i, 8, ((fmt >>> (14 - i)) & 1) === 1);

  for (let i = 0; i < 8; i++) setFunc(8, n - 1 - i, ((fmt >>> i) & 1) === 1);
  for (let i = 8; i < 15; i++) setFunc(n - 15 + i, 8, ((fmt >>> i) & 1) === 1);

  return { size: n, modules };
}

export function qrMatrixToSvgPath(matrix: QrMatrix): string {
  const parts: string[] = [];
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.modules[r][c]) {
        parts.push(`M${c},${r}h1v1h-1z`);
      }
    }
  }
  return parts.join('');
}
