/**
 * Compact, zero-dependency ISO/IEC 18004 Byte-Mode QR Code SVG Generator (Versions 1-6, ECC Level L).
 * Produces genuinely scannable QR codes for ZERO DAY BREACH room invite links (< 2.5 KB).
 */

// Version 1..6 ECC-L tables: [totalCodewords, ecCodewordsPerBlock, numBlocks, alignmentCoords]
const QR_VERSIONS: ReadonlyArray<{
  version: number;
  size: number;
  totalCodewords: number;
  ecPerBlock: number;
  blocks: number;
  align: readonly number[];
}> = [
  { version: 1, size: 21, totalCodewords: 26, ecPerBlock: 7, blocks: 1, align: [] },
  { version: 2, size: 25, totalCodewords: 44, ecPerBlock: 10, blocks: 1, align: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, ecPerBlock: 15, blocks: 1, align: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, ecPerBlock: 20, blocks: 1, align: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, ecPerBlock: 26, blocks: 1, align: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, ecPerBlock: 18, blocks: 2, align: [6, 34] },
];

// GF(256) tables with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array<ArrayBufferLike> = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]!;
      next[j + 1] ^= gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    for (let j = 0; j < ecLen; j++) {
      rem[j] ^= gfMul(gen[j + 1]!, factor);
    }
  }
  return rem;
}

function buildQrMatrix(text: string): { size: number; modules: Uint8Array } {
  const bytes = new TextEncoder().encode(text);
  // Select smallest version whose ECC-L data capacity fits Byte mode header (4 + 8 bits) + bytes
  const spec =
    QR_VERSIONS.find((v) => {
      const dataCap = v.totalCodewords - v.ecPerBlock * v.blocks;
      return bytes.length + 2 <= dataCap;
    }) ?? QR_VERSIONS[QR_VERSIONS.length - 1]!;

  const dataCap = spec.totalCodewords - spec.ecPerBlock * spec.blocks;
  const clampedBytes = bytes.subarray(0, Math.max(0, dataCap - 2));

  // Build bit buffer: Mode=0100 (Byte), Length (8-bit for v1..v9), payload, terminator, pad bytes
  const bitBuf: number[] = [];
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i--) bitBuf.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(clampedBytes.length, 8);
  for (let i = 0; i < clampedBytes.length; i++) pushBits(clampedBytes[i]!, 8);
  const maxBits = dataCap * 8;
  for (let i = 0; i < 4 && bitBuf.length < maxBits; i++) bitBuf.push(0);
  while (bitBuf.length % 8 !== 0) bitBuf.push(0);
  let padToggle = 0;
  while (bitBuf.length < maxBits) {
    pushBits(padToggle === 0 ? 0xec : 0x11, 8);
    padToggle ^= 1;
  }

  const dataCodewords = new Uint8Array(dataCap);
  for (let i = 0; i < dataCap; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bitBuf[i * 8 + j]!;
    dataCodewords[i] = b;
  }

  // Split into blocks, compute Reed-Solomon ECC, and interleave
  const blockDataLen = Math.floor(dataCap / spec.blocks);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = dataCodewords.subarray(b * blockDataLen, (b + 1) * blockDataLen);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
  }

  const finalCodewords: number[] = [];
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < spec.blocks; b++) finalCodewords.push(dataBlocks[b]![i]!);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) finalCodewords.push(ecBlocks[b]![i]!);
  }

  const size = spec.size;
  const modules = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);

  const setFunc = (x: number, y: number, dark: boolean): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y * size + x] = dark ? 1 : 0;
    isFunc[y * size + x] = 1;
  };

  // 1. Finder patterns + separators
  const drawFinder = (cx: number, cy: number): void => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        const dark = d !== 2 && d !== 4;
        setFunc(cx + dx, cy + dy, dark);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // 2. Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(i, 6, i % 2 === 0);
    setFunc(6, i, i % 2 === 0);
  }

  // 3. Alignment patterns (v2..v6)
  for (const ay of spec.align) {
    for (const ax of spec.align) {
      if (isFunc[ay * size + ax]) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const d = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(ax + dx, ay + dy, d !== 1);
        }
      }
    }
  }

  // 4. Reserve format information bits + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(size - 1 - i, 8, false);
    setFunc(8, size - 1 - i, false);
  }
  setFunc(8, size - 8, true); // Dark module

  // 5. Place data + ECC bits in standard upward/downward zigzag with Mask 0 ((x + y) % 2 === 0)
  let bitIdx = 0;
  const totalBits = finalCodewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (isFunc[y * size + x]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (finalCodewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        // Apply ISO Mask 0: invert if (x + y) % 2 === 0
        const masked = ((x + y) & 1) === 0 ? bit ^ 1 : bit;
        modules[y * size + x] = masked;
      }
    }
    upward = !upward;
  }

  // 6. Write BCH(15,5) format info for ECC Level L (01) + Mask 0 (000) -> 0x77C4
  const formatBits = 0x77c4;
  for (let i = 0; i <= 5; i++) setFunc(8, i, ((formatBits >>> i) & 1) === 1);
  setFunc(8, 7, ((formatBits >>> 6) & 1) === 1);
  setFunc(8, 8, ((formatBits >>> 7) & 1) === 1);
  setFunc(7, 8, ((formatBits >>> 8) & 1) === 1);
  for (let i = 9; i < 15; i++) setFunc(14 - i, 8, ((formatBits >>> i) & 1) === 1);

  for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, ((formatBits >>> i) & 1) === 1);
  for (let i = 8; i < 15; i++) setFunc(8, size - 15 + i, ((formatBits >>> i) & 1) === 1);

  return { size, modules };
}

/**
 * Creates a scannable ISO 18004 QR Code SVGElement for `text` (with 4-module quiet zone).
 */
export function createInviteQrSvg(text: string): SVGSVGElement {
  const { size, modules } = buildQrMatrix(text);
  const quiet = 4;
  const full = size + quiet * 2;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${full} ${full}`);
  svg.setAttribute('width', '104');
  svg.setAttribute('height', '104');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Scannable QR code for ${text}`);
  svg.classList.add('zdb-qr-svg');

  // High-contrast light background + dark modules for reliable mobile camera scanning
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', String(full));
  bg.setAttribute('height', String(full));
  bg.setAttribute('rx', '1.5');
  bg.setAttribute('fill', '#e8f6ff');
  svg.append(bg);

  const pathParts: string[] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (modules[y * size + x]) {
        pathParts.push(`M${x + quiet} ${y + quiet}h1v1h-1z`);
      }
    }
  }

  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', pathParts.join(''));
  path.setAttribute('fill', '#050812');
  svg.append(path);

  return svg;
}
