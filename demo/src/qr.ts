/**
 * Pure TypeScript zero-dependency QR Code encoder (ISO/IEC 18004, Versions 1–10).
 * Ported directly from tapgrant/qr.py for crisp, genuinely scannable inline SVG QR codes.
 */

export type EccLevel = "L" | "M";

const ECC_FORMAT_BITS: Record<EccLevel, number> = {
  L: 0b01,
  M: 0b00,
};

const ALIGNMENT_POSITIONS: Record<number, readonly number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

// [ec_cw_per_block, g1_blocks, g1_data_cw, g2_blocks, g2_data_cw]
const EC_TABLE: Record<string, readonly [number, number, number, number, number]> = {
  "1:L": [7, 1, 19, 0, 0],
  "2:L": [10, 1, 34, 0, 0],
  "3:L": [15, 1, 55, 0, 0],
  "4:L": [20, 1, 80, 0, 0],
  "5:L": [26, 1, 108, 0, 0],
  "6:L": [18, 2, 68, 0, 0],
  "7:L": [20, 2, 78, 0, 0],
  "8:L": [24, 2, 97, 0, 0],
  "9:L": [30, 2, 116, 0, 0],
  "10:L": [18, 2, 68, 2, 69],
  "1:M": [10, 1, 16, 0, 0],
  "2:M": [16, 1, 28, 0, 0],
  "3:M": [26, 1, 44, 0, 0],
  "4:M": [18, 2, 32, 0, 0],
  "5:M": [24, 2, 43, 0, 0],
  "6:M": [16, 4, 27, 0, 0],
  "7:M": [18, 4, 31, 0, 0],
  "8:M": [22, 2, 38, 2, 39],
  "9:M": [22, 3, 36, 2, 37],
  "10:M": [26, 4, 43, 1, 44],
};

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let val = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = val;
    GF_LOG[val] = i;
    val <<= 1;
    if (val & 0x100) {
      val ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
}

const rsGenerators = new Map<number, number[]>();
const textEncoder = new TextEncoder();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGenerator(degree: number): number[] {
  const cached = rsGenerators.get(degree);
  if (cached) return cached;
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const root = GF_EXP[i]!;
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      const coeff = poly[j]!;
      next[j] = next[j]! ^ coeff;
      next[j + 1] = next[j + 1]! ^ gfMul(coeff, root);
    }
    poly = next;
  }
  rsGenerators.set(degree, poly);
  return poly;
}

function rsRemainder(data: number[], ecCount: number): number[] {
  const gen = rsGenerator(ecCount);
  const rem = new Array<number>(ecCount).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.shift();
    rem.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++) {
        rem[i] = rem[i]! ^ gfMul(gen[i + 1]!, factor);
      }
    }
  }
  return rem;
}

function formatInfoBits(ecc: EccLevel, mask: number): number {
  const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) {
      rem ^= 0x537 << i;
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionInfoBits(version: number): number {
  const data = version << 12;
  let rem = data;
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) {
      rem ^= 0x1f25 << i;
    }
  }
  return data | rem;
}

function selectVersion(byteLen: number, ecc: EccLevel): number {
  for (let version = 1; version <= 10; version++) {
    const [, g1b, g1d, g2b, g2d] = EC_TABLE[`${version}:${ecc}`]!;
    const totalDataCw = g1b * g1d + g2b * g2d;
    const countBits = version <= 9 ? 8 : 16;
    const maxBytes = Math.floor((totalDataCw * 8 - 4 - countBits) / 8);
    if (byteLen <= maxBytes) {
      return version;
    }
  }
  throw new RangeError(`Payload of ${byteLen} bytes exceeds QR Version 10 capacity (${ecc})`);
}

function encodeDataCodewords(payload: Uint8Array, version: number, ecc: EccLevel): number[] {
  const [, g1b, g1d, g2b, g2d] = EC_TABLE[`${version}:${ecc}`]!;
  const totalDataCw = g1b * g1d + g2b * g2d;
  const capacityBits = totalDataCw * 8;
  const bits: number[] = [];

  const appendBits = (value: number, count: number): void => {
    for (let shift = count - 1; shift >= 0; shift--) {
      bits.push((value >> shift) & 1);
    }
  };

  appendBits(0b0100, 4);
  appendBits(payload.length, version <= 9 ? 8 : 16);
  for (const byte of payload) {
    appendBits(byte, 8);
  }
  const terminator = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) {
      val = (val << 1) | bits[i + j]!;
    }
    codewords.push(val);
  }

  const padCycle = [0xec, 0x11] as const;
  let padIdx = 0;
  while (codewords.length < totalDataCw) {
    codewords.push(padCycle[padIdx & 1]!);
    padIdx++;
  }
  return codewords;
}

function interleaveBlocks(dataCw: number[], version: number, ecc: EccLevel): number[] {
  const [ecCw, g1b, g1d, g2b, g2d] = EC_TABLE[`${version}:${ecc}`]!;
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;

  for (let i = 0; i < g1b; i++) {
    const block = dataCw.slice(offset, offset + g1d);
    offset += g1d;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecCw));
  }
  for (let i = 0; i < g2b; i++) {
    const block = dataCw.slice(offset, offset + g2d);
    offset += g2d;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecCw));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]!);
    }
  }
  for (let i = 0; i < ecCw; i++) {
    for (const block of ecBlocks) {
      out.push(block[i]!);
    }
  }
  return out;
}

function buildFunctionMatrix(version: number): { matrix: boolean[][]; isFunc: boolean[][] } {
  const size = 21 + 4 * (version - 1);
  const matrix = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const isFunc = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));

  const setFunc = (r: number, c: number, dark: boolean): void => {
    matrix[r]![c] = dark;
    isFunc[r]![c] = true;
  };

  const drawFinder = (top: number, left: number): void => {
    for (let dr = -1; dr <= 7; dr++) {
      const r = top + dr;
      if (r < 0 || r >= size) continue;
      for (let dc = -1; dc <= 7; dc++) {
        const c = left + dc;
        if (c < 0 || c >= size) continue;
        let dark = false;
        if (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) {
          const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          dark = dist === 0 || dist === 1 || dist === 3;
        }
        setFunc(r, c, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  const centers = ALIGNMENT_POSITIONS[version]!;
  for (const cr of centers) {
    for (const cc of centers) {
      if ((cr < 9 && cc < 9) || (cr < 9 && cc >= size - 8) || (cr >= size - 8 && cc < 9)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist === 0 || dist === 2);
        }
      }
    }
  }

  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  if (version >= 7) {
    const verBits = versionInfoBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((verBits >> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, bit);
      setFunc(a, b, bit);
    }
  }

  return { matrix, isFunc };
}

function placeCodewords(matrix: boolean[][], isFunc: boolean[][], codewords: number[]): void {
  const size = matrix.length;
  const bits: boolean[] = [];
  for (const cw of codewords) {
    for (let shift = 7; shift >= 0; shift--) {
      bits.push(Boolean((cw >> shift) & 1));
    }
  }

  let bitIdx = 0;
  let right = size - 1;
  let upward = true;

  while (right >= 1) {
    if (right === 6) right--;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (!isFunc[r]![c]) {
          matrix[r]![c] = bitIdx < bits.length ? bits[bitIdx]! : false;
          bitIdx++;
        }
      }
    }
    right -= 2;
    upward = !upward;
  }
}

function maskCondition(mask: number, r: number, c: number): boolean {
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

function writeFormatBits(matrix: boolean[][], ecc: EccLevel, mask: number): void {
  const size = matrix.length;
  const fmt = formatInfoBits(ecc, mask);

  for (let i = 0; i < 6; i++) {
    matrix[i]![8] = Boolean((fmt >> i) & 1);
  }
  matrix[7]![8] = Boolean((fmt >> 6) & 1);
  matrix[8]![8] = Boolean((fmt >> 7) & 1);
  matrix[8]![7] = Boolean((fmt >> 8) & 1);
  for (let i = 9; i < 15; i++) {
    matrix[8]![14 - i] = Boolean((fmt >> i) & 1);
  }
  for (let i = 0; i < 8; i++) {
    matrix[8]![size - 1 - i] = Boolean((fmt >> i) & 1);
  }
  for (let i = 8; i < 15; i++) {
    matrix[size - 15 + i]![8] = Boolean((fmt >> i) & 1);
  }
}

function applyMask(
  base: boolean[][],
  isFunc: boolean[][],
  ecc: EccLevel,
  mask: number,
): boolean[][] {
  const size = base.length;
  const grid = Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) =>
      !isFunc[r]![c] && maskCondition(mask, r, c) ? !base[r]![c] : base[r]![c]!,
    ),
  );
  writeFormatBits(grid, ecc, mask);
  return grid;
}

function penaltyScore(grid: boolean[][]): number {
  const size = grid.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules
  for (let r = 0; r < size; r++) {
    const row = grid[r]!;
    let runColor = row[0]!;
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (row[c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = row[c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  for (let c = 0; c < size; c++) {
    let runColor = grid[0]![c]!;
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (grid[r]![c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = grid[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r++) {
    const row0 = grid[r]!;
    const row1 = grid[r + 1]!;
    for (let c = 0; c < size - 1; c++) {
      const color = row0[c]!;
      if (row0[c + 1] === color && row1[c] === color && row1[c + 1] === color) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns
  const patA = [true, false, true, true, true, false, true, false, false, false, false];
  const patB = [false, false, false, false, true, false, true, true, true, false, true];
  const matches = (fn: (i: number) => boolean, pat: boolean[]): boolean => {
    for (let i = 0; i < 11; i++) {
      if (fn(i) !== pat[i]) return false;
    }
    return true;
  };
  for (let r = 0; r < size; r++) {
    const row = grid[r]!;
    for (let c = 0; c <= size - 11; c++) {
      if (matches((i) => row[c + i]!, patA) || matches((i) => row[c + i]!, patB)) {
        penalty += 40;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      if (matches((i) => grid[r + i]![c]!, patA) || matches((i) => grid[r + i]![c]!, patB)) {
        penalty += 40;
      }
    }
  }

  // Rule 4: dark/light ratio
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r]![c]) dark++;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function encodeQr(text: string, ecc: EccLevel = "L"): boolean[][] {
  const payload = textEncoder.encode(text);
  const version = selectVersion(payload.length, ecc);
  const dataCw = encodeDataCodewords(payload, version, ecc);
  const finalCw = interleaveBlocks(dataCw, version, ecc);

  const { matrix: base, isFunc } = buildFunctionMatrix(version);
  placeCodewords(base, isFunc, finalCw);

  let bestGrid: boolean[][] | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(base, isFunc, ecc, mask);
    const score = penaltyScore(candidate);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestGrid = candidate;
    }
  }
  return bestGrid!;
}

export function renderQrSvg(
  text: string,
  options: { moduleSize?: number; quiet?: number; ecc?: EccLevel } = {},
): string {
  const moduleSize = options.moduleSize ?? 5;
  const quiet = options.quiet ?? 2;
  const ecc = options.ecc ?? "L";

  const matrix = encodeQr(text, ecc);
  const size = matrix.length;
  const dim = (size + 2 * quiet) * moduleSize;

  const parts: string[] = [];
  for (let r = 0; r < size; r++) {
    const row = matrix[r]!;
    const y = (r + quiet) * moduleSize;
    let c = 0;
    while (c < size) {
      if (row[c]) {
        const startC = c;
        while (c < size && row[c]) c++;
        const x = (startC + quiet) * moduleSize;
        const w = (c - startC) * moduleSize;
        parts.push(`M${x},${y}h${w}v${moduleSize}h-${w}z`);
      } else {
        c++;
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" ` +
    `role="img" aria-label="TapGrant approval QR code" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path d="${parts.join("")}" fill="#0f172a"/>` +
    `</svg>`
  );
}
