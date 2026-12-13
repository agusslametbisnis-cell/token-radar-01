// Token Launch Radar — machine-learning core for joyboy-radar-4.
//
// Everything here is trained inside main.ts from the sealed snapshot alone, with
// fixed seeds, so two runs write identical bytes. No dependencies, no network.
//
// Two models:
//   * Odds model — P(protocol already records a token: gecko_id or symbol set).
//     The snapshot carries no launch dates, so this is a propensity proxy, not a
//     launch forecast; the dashboard labels it as such. 416 of 758 protocols carry
//     a token record on this snapshot. Ensemble of L2 logistic regression and
//     extra-trees over aggressive features (log-TVL polynomial, age, momentum,
//     breadth, name shape/keywords, ranks, one-hots) plus group target encodings
//     (launched-share) computed leave-one-out on training rows: a row never sees
//     its own label through its encoding, which is the anti-leak step that makes
//     brand/category encodings honest on a table this small. Blended by
//     out-of-fold Brier, Platt-calibrated.
//   * Pricing model — log market cap for the 119 live protocols with mcap > 0 and
//     TVL > 0 outside exchanges; applied to pre-token rows as implied value.
//     Fourth edition replaces the ridge member with a pinball (quantile) linear
//     model fitted by iteratively reweighted ridge: the headline pricing metric
//     is median |log error|, and a squared-error fit lets a handful of extreme
//     mcap/TVL ratios (0.0003x to 400x on this snapshot) drag the whole surface.
//     The pinball member reads base features without the group encodings and
//     without first-chain one-hots — on 119 rows those columns mostly memorise;
//     the extra-trees member predicts log(mcap/TVL) instead of log mcap, so TVL
//     scale is added back exactly rather than relearned. Blend weight is chosen
//     out-of-fold by median absolute log error, the metric being reported.
//     LightGBM-style boosting is deliberately absent — on ~500 rows it overfits;
//     randomised trees plus a linear model generalise better here.

import { createHash } from 'node:crypto';

/** Structural view of a snapshot protocol; lib/model.ts owns the full type. */
export interface Proto {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

const DAY_MS = 86_400_000;

/** Whole days between listing and snapshot date; null when a date is missing. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const end = Date.parse(`${asOf}T00:00:00Z`);
  const start = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((end - start) / DAY_MS));
}

/** The odds label: the record already carries a token (CoinGecko id or symbol). */
export function hasToken(p: Proto): boolean {
  return p.gecko_id !== null || p.symbol !== null;
}

/** mulberry32: a tiny seeded PRNG, so every run of the program writes the same bytes. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic 0–99 bucket from the slug (plus an optional salt for fold splits). */
export function slugBucket(slug: string, salt = ''): number {
  return createHash('sha256').update(slug + salt).digest().readUInt32BE(0) % 100;
}

export function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

export const median = (values: number[]): number =>
  percentile([...values].sort((a, b) => a - b), 0.5);

/** Rank AUC with ties counted half, by the Mann–Whitney statistic. */
export function auc(scores: number[], labels: boolean[]): number {
  const pos = scores.filter((_, i) => labels[i]);
  const neg = scores.filter((_, i) => !labels[i]);
  if (pos.length === 0 || neg.length === 0) return 0.5;
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

// ---------- feature context: unsupervised ranks over the whole snapshot ----------
// Ranks and category sizes read features only, never labels, so computing them on
// the full snapshot leaks nothing into validation.

export interface FeatureContext {
  asOf: string;
  tvlRank: Map<string, number>;
  ageRank: Map<string, number>;
  catTvlRank: Map<string, number>;
  catAgeRank: Map<string, number>;
  catSize: Map<string, number>;
  categories: string[]; // categories with >= 10 members, for one-hot
  firstChains: string[]; // first chains with >= 10 members, for one-hot
}

function pctRanks(values: number[]): number[] {
  const order = values.map((_, i) => i).sort((a, b) => values[a]! - values[b]!);
  const ranks = new Array<number>(values.length).fill(0);
  order.forEach((idx, rank) => {
    ranks[idx] = rank / Math.max(1, values.length - 1);
  });
  return ranks;
}

export function buildContext(protocols: Proto[], asOf: string): FeatureContext {
  const tvl = pctRanks(protocols.map((p) => p.tvl_usd));
  const age = pctRanks(protocols.map((p) => ageDays(asOf, p.listed_at) ?? -1));
  const tvlRank = new Map<string, number>();
  const ageRank = new Map<string, number>();
  protocols.forEach((p, i) => {
    tvlRank.set(p.slug, tvl[i]!);
    ageRank.set(p.slug, age[i]!);
  });
  const byCat = new Map<string, number[]>();
  protocols.forEach((p, i) => {
    const key = p.category ?? '(none)';
    const list = byCat.get(key);
    if (list) list.push(i);
    else byCat.set(key, [i]);
  });
  const catTvlRank = new Map<string, number>();
  const catAgeRank = new Map<string, number>();
  const catSize = new Map<string, number>();
  for (const [cat, idx] of byCat) {
    catSize.set(cat, idx.length);
    const rt = pctRanks(idx.map((i) => protocols[i]!.tvl_usd));
    const ra = pctRanks(idx.map((i) => ageDays(asOf, protocols[i]!.listed_at) ?? -1));
    idx.forEach((pi, j) => {
      catTvlRank.set(protocols[pi]!.slug, rt[j]!);
      catAgeRank.set(protocols[pi]!.slug, ra[j]!);
    });
  }
  const firstCount = new Map<string, number>();
  for (const p of protocols) {
    const c = p.chains[0] ?? '(none)';
    firstCount.set(c, (firstCount.get(c) ?? 0) + 1);
  }
  return {
    asOf,
    tvlRank,
    ageRank,
    catTvlRank,
    catAgeRank,
    catSize,
    categories: [...byCat.entries()].filter(([, v]) => v.length >= 10).map(([k]) => k).sort(),
    firstChains: [...firstCount.entries()].filter(([, v]) => v >= 10).map(([k]) => k).sort(),
  };
}

const KEYWORDS = [
  'finance', 'protocol', 'labs', 'network', 'chain', 'swap', 'stake', 'staking', 'bridge',
  'wrapped', 'liquid', 'yield', 'vault', 'perp', 'dex', 'lend', 'lending', 'rwa', 'btc',
  'bitcoin', 'eth', 'ethereum', 'sol', 'ai', 'prediction', 'market', 'capital', 'fund',
  'restak', 'stable', 'options', 'derivative', 'aggregator', 'curator', 'allocator', 'index',
  'privacy', 'payments', 'launchpad', 'farm', 'locker', 'insurance', 'synthetic', 'basis',
  'leveraged', 'money', 'credit', 'gold', 'dollar', 'reserve', 'exchange', 'wallet', 'gaming',
  'nft', 'social', 'oracle', 'data', 'compute', 'cloud',
];
const CHAIN_FLAGS = [
  'Ethereum', 'Solana', 'Bitcoin', 'Base', 'Arbitrum', 'Binance', 'Hyperliquid L1', 'Monad',
  'Avalanche', 'Polygon', 'Optimism', 'Tron', 'Sui', 'Robinhood Chain', 'Linea',
];

/**
 * Base features for one protocol: log-TVL polynomial, age, momentum, breadth,
 * snapshot/category ranks, name shape and keywords, chain presence, one-hots.
 * Missing age is its own flag with the age terms zeroed — protocols with no
 * listing date in this snapshot are mostly old, token-carrying records, and the
 * model should learn that from the flag instead of an imputed age.
 */
export function baseFeatures(p: Proto, ctx: FeatureContext): number[] {
  const age = ageDays(ctx.asOf, p.listed_at);
  const lt = Math.log(Math.max(p.tvl_usd, 1)) - 16;
  const la = age === null ? 0 : Math.log1p(age) / 2 - 2.5;
  const ch = p.change_7d;
  const low = p.name.toLowerCase();
  const tokens = low.match(/[a-z0-9]+/g) ?? [];
  const breadth = Math.log1p(p.chains.length);
  const f: number[] = [
    lt, (lt * lt) / 4, (lt * lt * lt) / 16,
    la, age === null ? 1 : 0, age === null ? 0 : Math.min(age, 2000) / 1000, la * la,
    Math.max(-50, Math.min(100, ch ?? 0)) / 50, ch === null ? 1 : 0,
    Math.min(Math.abs(ch ?? 0), 100) / 50,
    (Math.sign(ch ?? 0) * Math.log1p(Math.abs(ch ?? 0))) / 3,
    breadth, Math.min(p.chains.length, 10) / 5,
    (ctx.tvlRank.get(p.slug) ?? 0.5) * 2 - 1,
    (ctx.ageRank.get(p.slug) ?? 0.5) * 2 - 1,
    (ctx.catTvlRank.get(p.slug) ?? 0.5) * 2 - 1,
    (ctx.catAgeRank.get(p.slug) ?? 0.5) * 2 - 1,
    Math.log1p(ctx.catSize.get(p.category ?? '(none)') ?? 1) / 2,
    p.name.length / 20, tokens.length / 3,
    (p.name.match(/\d/g) ?? []).length / 3,
    (p.name.match(/[A-Z]/g) ?? []).length / Math.max(1, p.name.length),
    /\bv\d/.test(low) ? 1 : 0, /\d/.test(p.name) ? 1 : 0,
    p.slug.length / 20, (p.slug.match(/-/g) ?? []).length / 3,
    lt * la, lt * breadth, la * breadth,
    p.tvl_usd >= 50_000_000 ? 1 : 0, p.tvl_usd >= 250_000_000 ? 1 : 0, p.tvl_usd >= 1_000_000_000 ? 1 : 0,
  ];
  for (const k of KEYWORDS) f.push(low.includes(k) ? 1 : 0);
  for (const c of CHAIN_FLAGS) f.push(p.chains.includes(c) ? 1 : 0);
  f.push(p.chains[0] === 'Ethereum' ? 1 : 0, p.chains[0] === 'Bitcoin' ? 1 : 0, p.chains[0] === 'Solana' ? 1 : 0);
  for (const c of ctx.categories) f.push((p.category ?? '(none)') === c ? 1 : 0);
  for (const c of ctx.firstChains) f.push((p.chains[0] ?? '(none)') === c ? 1 : 0);
  return f;
}

// ---------- group target encodings, leave-one-out on training rows ----------

function nameTokens(p: Proto): string[] {
  return p.name.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}
const firstChain = (p: Proto): string => p.chains[0] ?? '(none)';

/** The eight grouping keys whose launched-share / mean-log-ratio is encoded. */
export const ENCODING_KEYS: { name: string; key: (p: Proto) => string }[] = [
  { name: 'category', key: (p) => p.category ?? '(none)' },
  { name: 'brand', key: (p) => nameTokens(p)[0] ?? '' },
  { name: 'brand-pair', key: (p) => nameTokens(p).slice(0, 2).join(' ') },
  { name: 'strip-version', key: (p) => p.name.toLowerCase().replace(/\s+(v\d+(\.\d+)?|\d+\.\d+)$/, '') },
  { name: 'slug-head', key: (p) => p.slug.split('-')[0] ?? '' },
  { name: 'first-chain', key: firstChain },
  { name: 'category×first-chain', key: (p) => `${p.category ?? '(none)'}|${firstChain(p)}` },
  { name: 'chain-pair', key: (p) => [...p.chains.slice(0, 2)].sort().join('|') || '(none)' },
];

export interface Encodings {
  prior: number;
  /** Per key: group -> [sum, count] over the training rows. */
  groups: Map<string, [number, number]>[];
  chainGroups: Map<string, [number, number]>;
}

export function fitEncodings(train: Proto[], y: number[]): Encodings {
  const prior = y.reduce((a, b) => a + b, 0) / Math.max(1, y.length);
  const groups = ENCODING_KEYS.map(({ key }) => {
    const map = new Map<string, [number, number]>();
    train.forEach((p, i) => {
      const k = key(p);
      const cell = map.get(k);
      if (cell) { cell[0] += y[i]!; cell[1] += 1; }
      else map.set(k, [y[i]!, 1]);
    });
    return map;
  });
  const chainGroups = new Map<string, [number, number]>();
  train.forEach((p, i) => {
    for (const c of p.chains) {
      const cell = chainGroups.get(c);
      if (cell) { cell[0] += y[i]!; cell[1] += 1; }
      else chainGroups.set(c, [y[i]!, 1]);
    }
  });
  return { prior, groups, chainGroups };
}

/**
 * Encoding features for one row at three smoothing strengths plus log group size,
 * then mean/max/min chain rate. When `looY` is the row's own training label, the
 * row is subtracted from its groups first — leave-one-out, the anti-leak step.
 */
export function encodingFeatures(enc: Encodings, p: Proto, looY: number | null): number[] {
  const out: number[] = [];
  ENCODING_KEYS.forEach(({ key }, gi) => {
    const cell = enc.groups[gi]!.get(key(p)) ?? [0, 0];
    const sum = cell[0] - (looY ?? 0);
    const count = cell[1] - (looY === null ? 0 : 1);
    for (const m of [2, 8, 32]) out.push(((sum + m * enc.prior) / (count + m) - enc.prior) * 2);
    out.push(Math.log1p(Math.max(0, count)));
  });
  const rates = p.chains.map((c) => {
    const cell = enc.chainGroups.get(c) ?? [0, 0];
    const sum = cell[0] - (looY ?? 0);
    const count = cell[1] - (looY === null ? 0 : 1);
    return (sum + 8 * enc.prior) / (count + 8);
  });
  if (rates.length === 0) rates.push(enc.prior);
  out.push(
    (rates.reduce((a, b) => a + b, 0) / rates.length - enc.prior) * 2,
    (Math.max(...rates) - enc.prior) * 2,
    (Math.min(...rates) - enc.prior) * 2,
  );
  return out;
}

/** Full design row: base + encodings + encoding×(logTVL, logAge) interactions. */
export function designRow(enc: Encodings, p: Proto, ctx: FeatureContext, looY: number | null): number[] {
  const base = baseFeatures(p, ctx);
  const encF = encodingFeatures(enc, p, looY);
  const lt = base[0]!;
  const la = base[3]!;
  const interactions: number[] = [];
  for (let g = 0; g < ENCODING_KEYS.length; g++) {
    const v = encF[g * 4 + 1]!; // the m=8 encoding of this key
    interactions.push(v * lt, v * la);
  }
  return [...base, ...encF, ...interactions];
}

// ---------- linear models ----------

interface Standardiser { mu: number[]; sd: number[] }

function standardiseFit(X: number[][]): Standardiser {
  const d = X[0]!.length;
  const mu = new Array<number>(d).fill(0);
  for (const row of X) for (let j = 0; j < d; j++) mu[j]! += row[j]!;
  for (let j = 0; j < d; j++) mu[j]! /= X.length;
  const sd = new Array<number>(d).fill(0);
  for (const row of X) for (let j = 0; j < d; j++) sd[j]! += (row[j]! - mu[j]!) ** 2;
  for (let j = 0; j < d; j++) sd[j] = Math.max(Math.sqrt(sd[j]! / X.length), 1e-9);
  return { mu, sd };
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

export interface LogisticModel { std: Standardiser; beta: number[] }

/** L2 logistic regression by Adam on standardised features; deterministic. */
export function fitLogistic(X: number[][], y: number[], lambda = 10, iterations = 900): LogisticModel {
  const std = standardiseFit(X);
  const n = X.length;
  const d = X[0]!.length;
  const Z = X.map((row) => row.map((v, j) => (v - std.mu[j]!) / std.sd[j]!));
  const beta = new Array<number>(d + 1).fill(0);
  const m = new Array<number>(d + 1).fill(0);
  const v = new Array<number>(d + 1).fill(0);
  const lr = 0.06;
  for (let iter = 1; iter <= iterations; iter++) {
    const grad = new Array<number>(d + 1).fill(0);
    for (let i = 0; i < n; i++) {
      let z = beta[0]!;
      const row = Z[i]!;
      for (let j = 0; j < d; j++) z += beta[j + 1]! * row[j]!;
      const r = sigmoid(z) - y[i]!;
      grad[0]! += r;
      for (let j = 0; j < d; j++) grad[j + 1]! += r * row[j]!;
    }
    for (let j = 0; j <= d; j++) {
      let g = grad[j]! / n;
      if (j > 0) g += (lambda / n) * beta[j]!;
      m[j] = 0.9 * m[j]! + 0.1 * g;
      v[j] = 0.999 * v[j]! + 0.001 * g * g;
      const mHat = m[j]! / (1 - 0.9 ** iter);
      const vHat = v[j]! / (1 - 0.999 ** iter);
      beta[j]! -= (lr * mHat) / (Math.sqrt(vHat) + 1e-8);
    }
  }
  return { std, beta };
}

export function predictLogistic(model: LogisticModel, X: number[][]): number[] {
  return X.map((row) => {
    let z = model.beta[0]!;
    for (let j = 0; j < row.length; j++) z += model.beta[j + 1]! * ((row[j]! - model.std.mu[j]!) / model.std.sd[j]!);
    return sigmoid(z);
  });
}

export interface RidgeModel { std: Standardiser; beta: number[]; yMean: number }

/** Ridge regression via the normal equations with Gaussian elimination. */
export function fitRidge(X: number[][], y: number[], lambda = 30): RidgeModel {
  const std = standardiseFit(X);
  const n = X.length;
  const d = X[0]!.length;
  const yMean = y.reduce((a, b) => a + b, 0) / n;
  const A: number[][] = Array.from({ length: d }, () => new Array<number>(d).fill(0));
  const b = new Array<number>(d).fill(0);
  for (let i = 0; i < n; i++) {
    const row = X[i]!.map((val, j) => (val - std.mu[j]!) / std.sd[j]!);
    const yc = y[i]! - yMean;
    for (let j = 0; j < d; j++) {
      b[j]! += row[j]! * yc;
      for (let k = j; k < d; k++) A[j]![k]! += row[j]! * row[k]!;
    }
  }
  for (let j = 0; j < d; j++) {
    for (let k = 0; k < j; k++) A[j]![k] = A[k]![j]!;
    A[j]![j]! += lambda;
  }
  // Gaussian elimination with partial pivoting.
  for (let col = 0; col < d; col++) {
    let pivot = col;
    for (let r = col + 1; r < d; r++) if (Math.abs(A[r]![col]!) > Math.abs(A[pivot]![col]!)) pivot = r;
    if (pivot !== col) {
      [A[col], A[pivot]] = [A[pivot]!, A[col]!];
      [b[col], b[pivot]] = [b[pivot]!, b[col]!];
    }
    const diag = A[col]![col]! || 1e-12;
    for (let r = col + 1; r < d; r++) {
      const factor = A[r]![col]! / diag;
      if (factor === 0) continue;
      for (let k = col; k < d; k++) A[r]![k]! -= factor * A[col]![k]!;
      b[r]! -= factor * b[col]!;
    }
  }
  const beta = new Array<number>(d).fill(0);
  for (let r = d - 1; r >= 0; r--) {
    let sum = b[r]!;
    for (let k = r + 1; k < d; k++) sum -= A[r]![k]! * beta[k]!;
    beta[r] = sum / (A[r]![r]! || 1e-12);
  }
  return { std, beta, yMean };
}

export function predictRidge(model: RidgeModel, X: number[][]): number[] {
  return X.map((row) => {
    let out = model.yMean;
    for (let j = 0; j < row.length; j++) out += model.beta[j]! * ((row[j]! - model.std.mu[j]!) / model.std.sd[j]!);
    return out;
  });
}

// ---------- extra-trees ----------

export interface ExtraTreesOptions {
  trees: number;
  depth: number;
  minLeaf: number;
  featuresPerSplit: number;
  seed: number;
  regress: boolean;
}

type TreeNode =
  | { leaf: number }
  | { feature: number; threshold: number; left: TreeNode; right: TreeNode };

export interface ExtraTreesModel { roots: TreeNode[] }

/**
 * Extra-trees: bootstrap rows, at each node try a random subset of features with
 * a random threshold each, keep the split with the best impurity drop (Gini for
 * classification, variance for regression). Seeded end to end.
 */
export function fitExtraTrees(X: number[][], y: number[], opts: ExtraTreesOptions): ExtraTreesModel {
  const rand = rng(opts.seed);
  const n = X.length;
  const d = X[0]!.length;
  const impurity = (idx: number[]): number => {
    if (idx.length === 0) return 0;
    let sum = 0;
    for (const i of idx) sum += y[i]!;
    const mean = sum / idx.length;
    if (!opts.regress) return idx.length * mean * (1 - mean);
    let sq = 0;
    for (const i of idx) sq += (y[i]! - mean) ** 2;
    return sq;
  };
  const build = (idx: number[], depth: number): TreeNode => {
    let sum = 0;
    for (const i of idx) sum += y[i]!;
    const mean = sum / idx.length;
    if (depth >= opts.depth || idx.length <= opts.minLeaf * 2) return { leaf: mean };
    let allSame = true;
    for (const i of idx) if (y[i] !== y[idx[0]!]) { allSame = false; break; }
    if (allSame) return { leaf: mean };
    const base = impurity(idx);
    let best: { score: number; feature: number; threshold: number; left: number[]; right: number[] } | null = null;
    const tried = new Set<number>();
    for (let t = 0; t < opts.featuresPerSplit; t++) {
      const feature = Math.floor(rand() * d);
      if (tried.has(feature)) continue;
      tried.add(feature);
      let lo = Infinity;
      let hi = -Infinity;
      for (const i of idx) {
        const val = X[i]![feature]!;
        if (val < lo) lo = val;
        if (val > hi) hi = val;
      }
      if (hi - lo < 1e-12) continue;
      const threshold = lo + rand() * (hi - lo);
      const left: number[] = [];
      const right: number[] = [];
      for (const i of idx) (X[i]![feature]! <= threshold ? left : right).push(i);
      if (left.length < opts.minLeaf || right.length < opts.minLeaf) continue;
      const score = impurity(left) + impurity(right);
      if (best === null || score < best.score) best = { score, feature, threshold, left, right };
    }
    if (best === null || best.score >= base - 1e-12) return { leaf: mean };
    return {
      feature: best.feature,
      threshold: best.threshold,
      left: build(best.left, depth + 1),
      right: build(best.right, depth + 1),
    };
  };
  const roots: TreeNode[] = [];
  for (let t = 0; t < opts.trees; t++) {
    const idx = Array.from({ length: n }, () => Math.floor(rand() * n));
    roots.push(build(idx, 0));
  }
  return { roots };
}

export function predictExtraTrees(model: ExtraTreesModel, X: number[][]): number[] {
  return X.map((row) => {
    let sum = 0;
    for (const root of model.roots) {
      let node = root;
      while (!('leaf' in node)) node = row[node.feature]! <= node.threshold ? node.left : node.right;
      sum += node.leaf;
    }
    return sum / model.roots.length;
  });
}

// ---------- ensemble with out-of-fold blending and calibration ----------

export interface EnsembleOptions {
  /** 'odds' blends by Brier and Platt-calibrates; 'pricing' blends by squared error. */
  kind: 'odds' | 'pricing';
  linearLambda: number;
  trees: ExtraTreesOptions;
  folds: number;
  foldSalt: string;
}

export interface Ensemble {
  /** Weight on the linear model, chosen out-of-fold. */
  linearWeight: number;
  /** Out-of-fold predictions on the training rows (calibrated for odds). */
  oof: number[];
  predict: (rows: Proto[]) => number[];
}

/**
 * Train the ensemble on `train` with labels `y`. The design matrix is rebuilt per
 * fold so encodings never see held-out labels; training rows always use
 * leave-one-out encodings. `predict` scores new rows with full-training encodings.
 */
export function trainEnsemble(
  train: Proto[],
  y: number[],
  ctx: FeatureContext,
  opts: EnsembleOptions,
): Ensemble {
  const design = (fitRows: Proto[], fitY: number[], rows: Proto[], looY: (number | null)[]): number[][] => {
    const enc = fitEncodings(fitRows, fitY);
    return rows.map((p, i) => designRow(enc, p, ctx, looY[i] ?? null));
  };
  const fitLinear = (X: number[][], yy: number[]) =>
    opts.kind === 'odds' ? fitLogistic(X, yy, opts.linearLambda) : fitRidge(X, yy, opts.linearLambda);
  const predLinear = (model: LogisticModel | RidgeModel, X: number[][]): number[] =>
    opts.kind === 'odds' ? predictLogistic(model as LogisticModel, X) : predictRidge(model as RidgeModel, X);

  // Out-of-fold predictions from both members.
  const foldOf = train.map((p) => slugBucket(p.slug, opts.foldSalt) % opts.folds);
  const oofLinear = new Array<number>(train.length).fill(0);
  const oofTrees = new Array<number>(train.length).fill(0);
  for (let fold = 0; fold < opts.folds; fold++) {
    const fitIdx = train.map((_, i) => i).filter((i) => foldOf[i] !== fold);
    const testIdx = train.map((_, i) => i).filter((i) => foldOf[i] === fold);
    if (testIdx.length === 0) continue;
    const fitRows = fitIdx.map((i) => train[i]!);
    const fitY = fitIdx.map((i) => y[i]!);
    const XFit = design(fitRows, fitY, fitRows, fitY);
    const XTest = design(fitRows, fitY, testIdx.map((i) => train[i]!), testIdx.map(() => null));
    const linear = fitLinear(XFit, fitY);
    const trees = fitExtraTrees(XFit, fitY, { ...opts.trees, trees: Math.max(60, Math.floor(opts.trees.trees / 2)), seed: opts.trees.seed + 100 + fold });
    const pL = predLinear(linear, XTest);
    const pT = predictExtraTrees(trees, XTest);
    testIdx.forEach((rowIdx, j) => {
      oofLinear[rowIdx] = pL[j]!;
      oofTrees[rowIdx] = pT[j]!;
    });
  }

  // Blend weight by out-of-fold loss.
  let linearWeight = 0.5;
  let bestLoss = Infinity;
  for (let w = 0; w <= 20; w++) {
    const weight = w / 20;
    let loss = 0;
    for (let i = 0; i < train.length; i++) {
      const pred = weight * oofLinear[i]! + (1 - weight) * oofTrees[i]!;
      loss += (pred - y[i]!) ** 2;
    }
    if (loss < bestLoss) { bestLoss = loss; linearWeight = weight; }
  }
  const oofRaw = train.map((_, i) => linearWeight * oofLinear[i]! + (1 - linearWeight) * oofTrees[i]!);

  // Platt calibration for odds, fitted on the out-of-fold blend.
  let platt: LogisticModel | null = null;
  if (opts.kind === 'odds') {
    const logits = oofRaw.map((p) => {
      const clipped = Math.min(1 - 1e-6, Math.max(1e-6, p));
      return [Math.log(clipped / (1 - clipped))];
    });
    platt = fitLogistic(logits, y, 0.01, 400);
  }
  const calibrate = (preds: number[]): number[] => {
    if (platt === null) return preds;
    const logits = preds.map((p) => {
      const clipped = Math.min(1 - 1e-6, Math.max(1e-6, p));
      return [Math.log(clipped / (1 - clipped))];
    });
    return predictLogistic(platt, logits);
  };

  // Final members on all training rows.
  const XAll = design(train, y, train, y);
  const linear = fitLinear(XAll, y);
  const trees = fitExtraTrees(XAll, y, opts.trees);
  const predict = (rows: Proto[]): number[] => {
    const X = design(train, y, rows, rows.map(() => null));
    const pL = predLinear(linear, X);
    const pT = predictExtraTrees(trees, X);
    const blended = rows.map((_, i) => linearWeight * pL[i]! + (1 - linearWeight) * pT[i]!);
    return calibrate(blended);
  };

  return { linearWeight, oof: calibrate(oofRaw), predict };
}

// ---------- pricing ensemble: pinball linear + ratio extra-trees ----------

/**
 * Pricing features: the base row minus its first-chain one-hots. The layout of
 * baseFeatures ends with category one-hots then first-chain one-hots, so the
 * pricing row is everything before those two blocks plus the category block.
 * Group target encodings are deliberately absent here: with 119 training rows
 * they cost more variance than they return, which the out-of-fold sweep showed
 * plainly (encoding designs scored worse than base features alone).
 */
export function pricingFeatures(p: Proto, ctx: FeatureContext): number[] {
  const base = baseFeatures(p, ctx);
  const prefix = base.length - ctx.categories.length - ctx.firstChains.length;
  return [...base.slice(0, prefix), ...base.slice(prefix, prefix + ctx.categories.length)];
}

interface WeightedRidgeModel { std: Standardiser; beta: number[]; yMean: number }

/** Ridge with per-row weights, same normal-equation solver shape as fitRidge. */
function fitWeightedRidge(X: number[][], y: number[], lambda: number, w: number[]): WeightedRidgeModel {
  const std = standardiseFit(X);
  const n = X.length;
  const d = X[0]!.length;
  const wSum = w.reduce((a, b) => a + b, 0);
  const yMean = y.reduce((sum, v, i) => sum + w[i]! * v, 0) / wSum;
  const A: number[][] = Array.from({ length: d }, () => new Array<number>(d).fill(0));
  const b = new Array<number>(d).fill(0);
  for (let i = 0; i < n; i++) {
    const row = X[i]!.map((val, j) => (val - std.mu[j]!) / std.sd[j]!);
    const yc = y[i]! - yMean;
    for (let j = 0; j < d; j++) {
      b[j]! += w[i]! * row[j]! * yc;
      for (let k = j; k < d; k++) A[j]![k]! += w[i]! * row[j]! * row[k]!;
    }
  }
  for (let j = 0; j < d; j++) {
    for (let k = 0; k < j; k++) A[j]![k] = A[k]![j]!;
    A[j]![j]! += lambda;
  }
  for (let col = 0; col < d; col++) {
    let pivot = col;
    for (let r = col + 1; r < d; r++) if (Math.abs(A[r]![col]!) > Math.abs(A[pivot]![col]!)) pivot = r;
    if (pivot !== col) {
      [A[col], A[pivot]] = [A[pivot]!, A[col]!];
      [b[col], b[pivot]] = [b[pivot]!, b[col]!];
    }
    const diag = A[col]![col]! || 1e-12;
    for (let r = col + 1; r < d; r++) {
      const factor = A[r]![col]! / diag;
      if (factor === 0) continue;
      for (let k = col; k < d; k++) A[r]![k]! -= factor * A[col]![k]!;
      b[r]! -= factor * b[col]!;
    }
  }
  const beta = new Array<number>(d).fill(0);
  for (let r = d - 1; r >= 0; r--) {
    let sum = b[r]!;
    for (let k = r + 1; k < d; k++) sum -= A[r]![k]! * beta[k]!;
    beta[r] = sum / (A[r]![r]! || 1e-12);
  }
  return { std, beta, yMean };
}

function predictWeightedRidge(model: WeightedRidgeModel, X: number[][]): number[] {
  return X.map((row) => {
    let out = model.yMean;
    for (let j = 0; j < row.length; j++) out += model.beta[j]! * ((row[j]! - model.std.mu[j]!) / model.std.sd[j]!);
    return out;
  });
}

export interface PinballModel { inner: WeightedRidgeModel }

/**
 * Pinball (quantile) linear regression by iteratively reweighted ridge: each
 * round weights a row by |tau - 1(residual < 0)| / max(|residual|, eps), which
 * is the standard IRLS step for the pinball loss. Tau sits a little below the
 * median because the ridge penalty pulls predictions up toward the mean of a
 * right-skewed target; the value is chosen out-of-fold and printed.
 */
export function fitPinball(X: number[][], y: number[], lambda: number, tau: number): PinballModel {
  const eps = 0.05;
  let w = y.map(() => 1);
  let inner = fitWeightedRidge(X, y, lambda, w);
  for (let iter = 0; iter < 12; iter++) {
    inner = fitWeightedRidge(X, y, lambda, w);
    const fitted = predictWeightedRidge(inner, X);
    w = y.map((v, i) => {
      const r = v - fitted[i]!;
      return Math.abs(tau - (r < 0 ? 1 : 0)) / Math.max(Math.abs(r), eps);
    });
  }
  return { inner };
}

export function predictPinball(model: PinballModel, X: number[][]): number[] {
  return predictWeightedRidge(model.inner, X);
}

export interface PricingOptions {
  pinballLambda: number;
  pinballTau: number;
  trees: ExtraTreesOptions;
  folds: number;
  foldSalt: string;
}

export interface PricingEnsemble {
  /** Weight on the pinball member, chosen out-of-fold by median |log error|. */
  pinballWeight: number;
  /** Out-of-fold log-mcap predictions on the training rows. */
  oof: number[];
  predict: (rows: Proto[]) => number[];
}

/**
 * Train the pricing ensemble on live protocols (mcap > 0, TVL > 0). The pinball
 * member targets log mcap directly; the extra-trees member targets
 * log(mcap / TVL) and log TVL is added back, so the trees spend their splits on
 * the multiple rather than on re-deriving scale. Blend weight is the grid point
 * (step 0.05) with the smallest out-of-fold median absolute log error.
 */
export function trainPricing(train: Proto[], ctx: FeatureContext, opts: PricingOptions): PricingEnsemble {
  const y = train.map((p) => Math.log(p.mcap_usd!));
  const ratio = train.map((p, i) => y[i]! - Math.log(p.tvl_usd));
  const X = train.map((p) => pricingFeatures(p, ctx));

  const foldOf = train.map((p) => slugBucket(p.slug, opts.foldSalt) % opts.folds);
  const oofPinball = new Array<number>(train.length).fill(0);
  const oofTrees = new Array<number>(train.length).fill(0);
  for (let fold = 0; fold < opts.folds; fold++) {
    const fitIdx = train.map((_, i) => i).filter((i) => foldOf[i] !== fold);
    const testIdx = train.map((_, i) => i).filter((i) => foldOf[i] === fold);
    if (testIdx.length === 0) continue;
    const pinball = fitPinball(
      fitIdx.map((i) => X[i]!), fitIdx.map((i) => y[i]!), opts.pinballLambda, opts.pinballTau,
    );
    const trees = fitExtraTrees(
      fitIdx.map((i) => X[i]!), fitIdx.map((i) => ratio[i]!),
      { ...opts.trees, trees: Math.max(60, Math.floor(opts.trees.trees / 2)), seed: opts.trees.seed + 100 },
    );
    const pP = predictPinball(pinball, testIdx.map((i) => X[i]!));
    const pT = predictExtraTrees(trees, testIdx.map((i) => X[i]!));
    testIdx.forEach((rowIdx, j) => {
      oofPinball[rowIdx] = pP[j]!;
      oofTrees[rowIdx] = Math.log(train[rowIdx]!.tvl_usd) + pT[j]!;
    });
  }

  let pinballWeight = 0.5;
  let bestMedian = Infinity;
  for (let step = 0; step <= 20; step++) {
    const weight = step / 20;
    const errors = train.map((_, i) => Math.abs(weight * oofPinball[i]! + (1 - weight) * oofTrees[i]! - y[i]!));
    const med = median(errors);
    if (med < bestMedian) { bestMedian = med; pinballWeight = weight; }
  }
  const oof = train.map((_, i) => pinballWeight * oofPinball[i]! + (1 - pinballWeight) * oofTrees[i]!);

  const pinball = fitPinball(X, y, opts.pinballLambda, opts.pinballTau);
  const trees = fitExtraTrees(X, ratio, opts.trees);
  const predict = (rows: Proto[]): number[] => {
    const rowsX = rows.map((p) => pricingFeatures(p, ctx));
    const pP = predictPinball(pinball, rowsX);
    const pT = predictExtraTrees(trees, rowsX);
    return rows.map((p, i) =>
      pinballWeight * pP[i]! + (1 - pinballWeight) * (Math.log(Math.max(p.tvl_usd, 1)) + pT[i]!));
  };
  return { pinballWeight, oof, predict };
}
