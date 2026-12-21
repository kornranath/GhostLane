// Shared numeric helpers. Pure TS, no DOM.

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Median absolute deviation, scaled to be a consistent estimator of σ for Gaussian data. */
export function mad(values: readonly number[]): number {
  const m = median(values);
  return 1.4826 * median(values.map((v) => Math.abs(v - m)));
}

/** Index i such that xs[i] <= x < xs[i+1], clamped to [0, n-2]. xs must be sorted ascending. */
export function bracket(xs: ArrayLike<number>, x: number): number {
  const n = xs.length;
  if (n < 2) return 0;
  if (x <= xs[0]) return 0;
  if (x >= xs[n - 1]) return n - 2;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Linear interpolation on sorted xs, clamped at the ends. */
export function interp(xs: ArrayLike<number>, ys: ArrayLike<number>, x: number): number {
  const n = xs.length;
  if (n === 0) return NaN;
  if (n === 1 || x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  const i = bracket(xs, x);
  const x0 = xs[i];
  const x1 = xs[i + 1];
  const u = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
  return ys[i] + u * (ys[i + 1] - ys[i]);
}

/** Bisection root of a monotone-bracketed function. Throws if the bracket has no sign change. */
export function bisect(fn: (x: number) => number, lo: number, hi: number, tol = 1e-12, maxIter = 200): number {
  let flo = fn(lo);
  const fhi = fn(hi);
  if (flo === 0) return lo;
  if (fhi === 0) return hi;
  if (Math.sign(flo) === Math.sign(fhi)) throw new Error('bisect: no sign change in bracket');
  for (let i = 0; i < maxIter && hi - lo > tol; i++) {
    const mid = 0.5 * (lo + hi);
    const fm = fn(mid);
    if (fm === 0) return mid;
    if (Math.sign(fm) === Math.sign(flo)) {
      lo = mid;
      flo = fm;
    } else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** Solve A x = b for small dense symmetric systems (Gaussian elimination, partial pivoting). */
export function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-300) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

export interface LMOptions {
  maxIter?: number;
  /** Per-parameter lower/upper bounds (projected after each step). */
  lower?: number[];
  upper?: number[];
  /** Parameters with fixed[i] = true are not optimised. */
  fixed?: boolean[];
  tol?: number;
}

export interface LMResult {
  params: number[];
  cost: number;
  residuals: number[];
  iterations: number;
  converged: boolean;
}

/**
 * Levenberg–Marquardt on a residual function r(p) (already weighted).
 * Jacobian by central finite differences, scaled to the parameter magnitude.
 */
export function levenbergMarquardt(
  residualFn: (p: number[]) => number[],
  p0: number[],
  opts: LMOptions = {},
): LMResult {
  const maxIter = opts.maxIter ?? 200;
  const tol = opts.tol ?? 1e-12;
  const n = p0.length;
  const fixed = opts.fixed ?? new Array<boolean>(n).fill(false);
  const project = (p: number[]) =>
    p.map((v, i) => clamp(v, opts.lower?.[i] ?? -Infinity, opts.upper?.[i] ?? Infinity));
  let p = project([...p0]);
  let r = residualFn(p);
  let cost = sumSq(r);
  let lambda = 1e-3;
  let converged = false;
  let it = 0;
  for (; it < maxIter; it++) {
    const J: number[][] = r.map(() => new Array<number>(n).fill(0));
    for (let j = 0; j < n; j++) {
      if (fixed[j]) continue;
      const h = 1e-6 * Math.max(1e-3, Math.abs(p[j]));
      const pp = [...p];
      const pm = [...p];
      pp[j] += h;
      pm[j] -= h;
      const rp = residualFn(pp);
      const rm = residualFn(pm);
      for (let i = 0; i < r.length; i++) J[i][j] = (rp[i] - rm[i]) / (2 * h);
    }
    const JtJ: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    const Jtr = new Array<number>(n).fill(0);
    for (let i = 0; i < r.length; i++) {
      for (let a = 0; a < n; a++) {
        Jtr[a] += J[i][a] * r[i];
        for (let b = a; b < n; b++) JtJ[a][b] += J[i][a] * J[i][b];
      }
    }
    for (let a = 0; a < n; a++) for (let b = 0; b < a; b++) JtJ[a][b] = JtJ[b][a];
    let improved = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const A = JtJ.map((row, a) => row.map((v, b) => (a === b ? v + lambda * Math.max(v, 1e-12) : v)));
      for (let j = 0; j < n; j++) {
        if (!fixed[j]) continue;
        A[j] = A[j].map((_, b) => (b === j ? 1 : 0));
        for (let a = 0; a < n; a++) if (a !== j) A[a][j] = 0;
      }
      const g = Jtr.map((v, j) => (fixed[j] ? 0 : -v));
      const step = solveLinear(A, g);
      if (!step) {
        lambda *= 10;
        continue;
      }
      const pNew = project(p.map((v, j) => v + step[j]));
      const rNew = residualFn(pNew);
      const costNew = sumSq(rNew);
      if (Number.isFinite(costNew) && costNew < cost) {
        const rel = (cost - costNew) / Math.max(cost, 1e-300);
        p = pNew;
        r = rNew;
        cost = costNew;
        lambda = Math.max(lambda / 3, 1e-12);
        improved = true;
        if (rel < tol) converged = true;
        break;
      }
      lambda *= 4;
    }
    if (!improved || converged) {
      converged = true;
      break;
    }
  }
  return { params: p, cost, residuals: r, iterations: it, converged };
}

export function sumSq(r: readonly number[]): number {
  let s = 0;
  for (const v of r) s += v * v;
  return s;
}

/** Deterministic PRNG (mulberry32) for reproducible tests and demo noise. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal from a uniform PRNG (Box–Muller). */
export function gaussian(rand: () => number): number {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
