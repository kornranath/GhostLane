// The crowd on the demo's grandstand: 14 rows of small coloured blocks. Looking along the stand (start and finish of the
// panning clip) there are some 18,000 of them, most narrower than a pixel, and drawing each as a path took a browser about
// 100 ms per frame. For playback they are drawn here, into one image that the canvas then copies.
// No DOM: the caller hands over the canvas used in between.

import type { SyntheticScene } from './syntheticScene';

/** Row r of column i: from i·colM, blockW columns wide; from z0 + r·rowM up, blockH rows high. */
export const CROWD = { rows: 14, colM: 0.7, blockW: 0.75, z0: 1, rowM: 0.9, blockH: 0.7 };
export const STAND_COLOR = '#5b6170';
/** Distance of the grandstand from the camera. */
export const standW = (sc: SyntheticScene) => sc.cfg.L + 42;
const TONES = ['#c94b4b', '#e7d36b', '#3d6fb6', '#f0f0f0', '#2b2f38', '#8a7a68'];

export function hash2(i: number, j: number): number {
  let h = (i * 374761393 + j * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function crowdTone(col: number, row: number): string {
  const h = hash2(col, row);
  return TONES[h < 0.18 ? 0 : h < 0.33 ? 1 : h < 0.5 ? 2 : h < 0.62 ? 3 : h < 0.8 ? 4 : 5];
}

/** '#rrggbb' as one opaque pixel of an ImageData (bytes R, G, B, A; every machine browsers run on is little-endian). */
const pixelOf = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return (0xff000000 | ((n & 0xff) << 16) | (n & 0xff00) | (n >> 16)) >>> 0;
};
const TONE_PIXEL = new Map(TONES.map((t) => [t, pixelOf(t)]));
const STAND_PIXEL = pixelOf(STAND_COLOR);

/** `over` covering `cover`/256 of the pixel `under`; both opaque. Red and blue are mixed in one multiplication. */
function mix(under: number, over: number, cover: number): number {
  const rest = 256 - cover;
  const rb = ((Math.imul(under & 0xff00ff, rest) + Math.imul(over & 0xff00ff, cover) + 0x800080) >>> 8) & 0xff00ff;
  const g = ((((under >>> 8) & 0xff) * rest + ((over >>> 8) & 0xff) * cover + 0x80) >>> 8) << 8;
  return 0xff000000 | rb | g;
}

const EDGES = CROWD.rows * 2;
/** Far away, where 2 or 4 columns share a pixel, they are drawn as one in their average colour. */
const GROUPS = [4, 2, 1] as const;

export class CrowdPainter {
  private readonly image: ImageData;
  private readonly px: Uint32Array;
  /** Its size, as plain numbers: asking an ImageData thousands of times per frame is slow. */
  private readonly W: number;
  private readonly H: number;
  private readonly firstCol: number;
  /** Colours by group size: [column group][row]. */
  private readonly colours: Record<(typeof GROUPS)[number], Uint32Array>;
  /** The column in hand: x and y of its two sides, at the lower and upper edge of each row. */
  private readonly x1 = new Float64Array(EDGES);
  private readonly y1 = new Float64Array(EDGES);
  private readonly x2 = new Float64Array(EDGES);
  private readonly y2 = new Float64Array(EDGES);
  /** Part of the image that is not empty. */
  private used = { x0: 0, y0: 0, x1: 0, y1: 0 };

  /** @param layer  a canvas of the scene's size, used by nobody else */
  constructor(
    private readonly sc: SyntheticScene,
    private readonly layer: CanvasRenderingContext2D,
  ) {
    const { width, height, s0 } = sc.cfg;
    this.image = layer.createImageData(width, height);
    this.px = new Uint32Array(this.image.data.buffer);
    this.W = width;
    this.H = height;
    // Every column any camera heading can reach (the visible range ends 1.5 rad from the perpendicular).
    const reach = standW(sc) * Math.tan(1.5);
    this.firstCol = Math.floor((s0 - reach) / CROWD.colM / 4) * 4 - 4;
    const cols = Math.ceil((s0 + reach) / CROWD.colM) + 8 - this.firstCol;
    const single = new Uint32Array(cols * CROWD.rows);
    for (let i = 0; i < single.length; i++) single[i] = TONE_PIXEL.get(crowdTone(this.firstCol + Math.floor(i / CROWD.rows), i % CROWD.rows))!;
    const average = (g: number) => {
      const out = new Uint32Array(Math.floor(cols / g) * CROWD.rows);
      for (let i = 0; i < out.length; i++) {
        const sum = [0, 0, 0];
        for (let k = 0; k < g; k++) {
          const p = single[(Math.floor(i / CROWD.rows) * g + k) * CROWD.rows + (i % CROWD.rows)];
          for (let c = 0; c < 3; c++) sum[c] += (p >>> (8 * c)) & 0xff;
        }
        out[i] = 0xff000000 | (Math.round(sum[2] / g) << 16) | (Math.round(sum[1] / g) << 8) | Math.round(sum[0] / g);
      }
      return out;
    };
    this.colours = { 1: single, 2: average(2), 4: average(4) };
  }

  /** Draw the columns between track distances sa and sb onto the stand (already painted). */
  paint(ctx: CanvasRenderingContext2D, tv: number, sa: number, sb: number): void {
    const { f, dir, s0, cameraHeightM } = this.sc.cfg;
    const { W, H, x1, y1, x2, y2 } = this;
    const { colM, blockW, z0, rowM, blockH } = CROWD;
    const w = standW(this.sc);
    const { theta, pitch } = this.sc.headingAt(tv);
    const ct = Math.cos(theta);
    const st = Math.sin(theta);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    // Same projection as SyntheticScene.projector, for one s and all row edges. False: behind the camera.
    const side = (s: number, xs: Float64Array, ys: Float64Array): boolean => {
      const u = dir * (s - s0);
      const xc = u * ct - w * st;
      const zc0 = u * st + w * ct;
      for (let e = 0; e < EDGES; e++) {
        const yc0 = cameraHeightM - (z0 + (e >> 1) * rowM + (e & 1) * rowM * blockH);
        const zc = yc0 * sp + zc0 * cp;
        if (zc < 0.3) return false;
        xs[e] = W / 2 + (f * xc) / zc;
        ys[e] = H / 2 + (f * (yc0 * cp - zc0 * sp)) / zc;
      }
      return true;
    };
    /** Width of one column on screen, about. */
    const pitchPx = (s: number) => {
      const z = dir * (s - s0) * st + w * ct;
      return z > 0.3 ? (f * w * colM) / (z * z) : Infinity;
    };

    this.clear();
    let left = W;
    let right = 0;
    let top = H;
    let bottom = 0;
    const last = Math.ceil(sb / colM);
    for (let col = Math.floor(sa / colM / 4) * 4, g: (typeof GROUPS)[number] = 1; col <= last; col += g) {
      const pitchHere = pitchPx(col * colM);
      g = GROUPS.find((n) => col % n === 0 && (n === 1 || n * pitchHere <= 1))!;
      // A group is as wide as its columns with the gaps between them, and covers that much less.
      const from = g === 1 ? col : col - (1 - blockW) / 2;
      if (!side(from * colM, x1, y1)) continue;
      // Out of the picture (a block is far narrower than the 40 px allowed for).
      if (Math.max(x1[0], x1[EDGES - 1]) < -40 || Math.min(x1[0], x1[EDGES - 1]) > W + 40) continue;
      if (!side((from + (g === 1 ? blockW : g)) * colM, x2, y2)) continue;
      // Track running right to left: the second side is the left one.
      const flip = x1[0] > x2[0];
      const lx = flip ? x2 : x1;
      const ly = flip ? y2 : y1;
      const rx = flip ? x1 : x2;
      const ry = flip ? y1 : y2;
      const x0 = Math.max(0, Math.floor(Math.min(lx[0], lx[EDGES - 1])));
      const xEnd = Math.min(W, Math.ceil(Math.max(rx[0], rx[EDGES - 1])));
      if (x0 >= xEnd) continue;
      const colours = this.colours[g];
      const first = ((col - this.firstCol) / g) * CROWD.rows;
      const narrow = rx[0] - lx[0] <= 1;
      for (let r = 0; r < CROWD.rows; r++) {
        if (narrow) this.narrowBlock(colours[first + r], g === 1 ? 256 : 256 * blockW, 2 * r, lx, ly, rx, ry);
        else this.wideBlock(colours[first + r], 2 * r, lx, ly, rx, ry);
      }
      if (x0 < left) left = x0;
      if (xEnd > right) right = xEnd;
      top = Math.min(top, ly[EDGES - 1], ry[EDGES - 1]);
      bottom = Math.max(bottom, ly[0], ry[0]);
    }
    top = Math.max(0, Math.floor(top));
    bottom = Math.min(H, Math.ceil(bottom));
    if (right <= left || bottom <= top) return;
    this.used = { x0: left, y0: top, x1: right, y1: bottom };
    this.layer.putImageData(this.image, 0, 0, left, top, right - left, bottom - top);
    ctx.drawImage(this.layer.canvas, left, top, right - left, bottom - top, left, top, right - left, bottom - top);
  }

  // The sides of a block are nearly upright and its edges nearly level, so what it covers of a pixel is the share of the
  // width times the share of the height there. `lo` is the index of its lower edge, lo + 1 that of the upper one.

  /** At most a pixel wide: touches one or two pixel columns. `full` = 256ths covered where nothing is cut off. */
  private narrowBlock(colour: number, full: number, lo: number, lx: Float64Array, ly: Float64Array, rx: Float64Array, ry: Float64Array) {
    const { px, W, H } = this;
    const left = (lx[lo] + lx[lo + 1]) / 2;
    const right = (rx[lo] + rx[lo + 1]) / 2;
    const top = (ly[lo + 1] + ry[lo + 1]) / 2;
    const bottom = (ly[lo] + ry[lo]) / 2;
    const x = Math.floor(left);
    const inFirst = (right < x + 1 ? right - left : x + 1 - left) * full;
    const inSecond = right > x + 1 ? (right - x - 1) * full : 0;
    const showFirst = x >= 0 && x < W;
    const showSecond = inSecond > 0 && x + 1 >= 0 && x + 1 < W;
    const yEnd = bottom < H ? bottom : H;
    for (let y = top > 0 ? Math.floor(top) : 0; y < yEnd; y++) {
      const share = (y + 1 < bottom ? y + 1 : bottom) - (y > top ? y : top);
      const i = y * W + x;
      if (showFirst) px[i] = mix(px[i] || STAND_PIXEL, colour, (inFirst * share + 0.5) | 0);
      if (showSecond) px[i + 1] = mix(px[i + 1] || STAND_PIXEL, colour, (inSecond * share + 0.5) | 0);
    }
  }

  private wideBlock(colour: number, lo: number, lx: Float64Array, ly: Float64Array, rx: Float64Array, ry: Float64Array) {
    const { px, W, H } = this;
    const hi = lo + 1;
    const left = (lx[lo] + lx[hi]) / 2;
    const right = (rx[lo] + rx[hi]) / 2;
    const topSlope = (ry[hi] - ly[hi]) / (right - left);
    const bottomSlope = (ry[lo] - ly[lo]) / (right - left);
    const lean = (lx[lo] - lx[hi]) / (ly[lo] - ly[hi]); // of the sides, in pixels per row
    const innerLeft = Math.max(lx[lo], lx[hi]);
    const innerRight = Math.min(rx[lo], rx[hi]);
    const x0 = Math.max(0, Math.floor(Math.min(lx[lo], lx[hi])));
    const xEnd = Math.min(W, Math.ceil(Math.max(rx[lo], rx[hi])));
    for (let x = x0; x < xEnd; x++) {
      // Top and bottom in the middle of what this pixel column shows of the block.
      const mid = ((x > left ? x : left) + (x + 1 < right ? x + 1 : right)) / 2 - left;
      const top = ly[hi] + topSlope * mid;
      const bottom = ly[lo] + bottomSlope * mid;
      const y0 = top > 0 ? Math.floor(top) : 0;
      const yEnd = bottom < H ? bottom : H;
      if (x >= innerLeft && x + 1 <= innerRight) {
        // Between the sides: a cut pixel, whole ones, a cut pixel.
        const solid = top > 0 ? Math.ceil(top) : 0;
        const solidEnd = Math.floor(yEnd);
        let i = y0 * W + x;
        if (y0 < solid) {
          px[i] = mix(px[i] || STAND_PIXEL, colour, (((solid < bottom ? solid : bottom) - top) * 256 + 0.5) | 0);
          i += W;
        }
        for (let y = solid; y < solidEnd; y++, i += W) px[i] = colour;
        if (solidEnd >= solid && solidEnd < yEnd) px[i] = mix(px[i] || STAND_PIXEL, colour, ((bottom - solidEnd) * 256 + 0.5) | 0);
        continue;
      }
      for (let y = y0, i = y * W + x; y < yEnd; y++, i += W) {
        const shift = lean * (y + 0.5 - (top + bottom) / 2);
        const l = left + shift;
        const r = right + shift;
        const share = ((y + 1 < bottom ? y + 1 : bottom) - (y > top ? y : top)) * ((x + 1 < r ? x + 1 : r) - (x > l ? x : l));
        if (share > 0) px[i] = mix(px[i] || STAND_PIXEL, colour, (share * 256 + 0.5) | 0);
      }
    }
  }

  private clear() {
    const { x0, y0, x1, y1 } = this.used;
    const { W } = this;
    for (let y = y0; y < y1; y++) this.px.fill(0, y * W + x0, y * W + x1);
    this.used = { x0: 0, y0: 0, x1: 0, y1: 0 };
  }
}
