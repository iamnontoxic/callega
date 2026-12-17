/**
 * Минималистичный генератор QR-кодов (ISO/IEC 18004, Byte mode, ECC Level L, v1..v10)
 * без внешних зависимостей. Поддерживает до 271 байта UTF-8 (хватает для pairing URL)
 * и автоматический выбор оптимальной маски 0..7 по штрафным правилам ISO/IEC 18004.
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

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function writeFormatInfo(modules: boolean[][], n: number, eccIndicator: number, mask: number): void {
  const fmt = computeFormatBits(eccIndicator, mask);
  for (let i = 0; i <= 5; i++) modules[8][i] = ((fmt >>> (14 - i)) & 1) === 1;
  modules[8][7] = ((fmt >>> 8) & 1) === 1;
  modules[8][8] = ((fmt >>> 7) & 1) === 1;
  modules[7][8] = ((fmt >>> 6) & 1) === 1;
  for (let i = 9; i <= 14; i++) modules[14 - i][8] = ((fmt >>> (14 - i)) & 1) === 1;

  for (let i = 0; i < 8; i++) modules[8][n - 1 - i] = ((fmt >>> i) & 1) === 1;
  for (let i = 8; i < 15; i++) modules[n - 15 + i][8] = ((fmt >>> i) & 1) === 1;
}

function evaluateLinePenalty(line: boolean[]): number {
  let score = 0;
  const n = line.length;

  // Rule N1: runs of 5+ same-colored modules
  let runColor = line[0];
  let runLen = 1;
  for (let i = 1; i < n; i++) {
    if (line[i] === runColor) {
      runLen++;
    } else {
      if (runLen >= 5) score += 3 + (runLen - 5);
      runColor = line[i];
      runLen = 1;
    }
  }
  if (runLen >= 5) score += 3 + (runLen - 5);

  // Rule N3: finder-like 1:1:3:1:1 with 4-light quiet zone on either side
  for (let i = 0; i <= n - 11; i++) {
    const matchA =
      line[i] &&
      !line[i + 1] &&
      line[i + 2] &&
      line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      !line[i + 7] &&
      !line[i + 8] &&
      !line[i + 9] &&
      !line[i + 10];
    const matchB =
      !line[i] &&
      !line[i + 1] &&
      !line[i + 2] &&
      !line[i + 3] &&
      line[i + 4] &&
      !line[i + 5] &&
      line[i + 6] &&
      line[i + 7] &&
      line[i + 8] &&
      !line[i + 9] &&
      line[i + 10];
    if (matchA || matchB) score += 40;
  }

  return score;
}

function evaluatePenalty(modules: boolean[][]): number {
  const n = modules.length;
  let score = 0;

  // Rules N1 & N3 for rows
  for (let r = 0; r < n; r++) {
    score += evaluateLinePenalty(modules[r]);
  }

  // Rules N1 & N3 for columns
  const col = new Array<boolean>(n);
  for (let c = 0; c < n; c++) {
    for (let r = 0; r < n; r++) col[r] = modules[r][c];
    score += evaluateLinePenalty(col);
  }

  // Rule N2: 2x2 same-colored blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Rule N4: balance of dark vs light modules
  let darkCount = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const darkPct = (darkCount * 100) / (n * n);
  const k = Math.floor(Math.abs(darkPct - 50) / 5);
  score += k * 10;

  return score;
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
  const baseModules: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));
  const isFunc: boolean[][] = Array.from({ length: n }, () => Array<boolean>(n).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      baseModules[r][c] = dark;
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

  // Place unmasked data bits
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
        baseModules[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 ISO/IEC 18004 masks (ECC L = 0b01) and pick the lowest penalty
  let bestModules = baseModules;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask++) {
    const candidate: boolean[][] = Array.from({ length: n }, (_, r) => {
      const row = baseModules[r].slice();
      for (let c = 0; c < n; c++) {
        if (!isFunc[r][c] && maskBit(mask, r, c)) {
          row[c] = !row[c];
        }
      }
      return row;
    });
    writeFormatInfo(candidate, n, 0b01, mask);
    const penalty = evaluatePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestModules = candidate;
    }
  }

  return { size: n, modules: bestModules };
}

export function qrMatrixToSvgPath(matrix: QrMatrix): string {
  const parts: string[] = [];
  for (let r = 0; r < matrix.size; r++) {
    const row = matrix.modules[r];
    let c = 0;
    while (c < matrix.size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < matrix.size && row[c]) c++;
      const len = c - start;
      parts.push(`M${start},${r}h${len}v1h-${len}z`);
    }
  }
  return parts.join('');
}
