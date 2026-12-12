// Token Launch Radar — Akun 2's scoring model, second edition ("joyboy-radar-2").
//
// What changed from the first edition, and why:
//   1. The category multiple is no longer a hand-picked table. It is calibrated from the
//      snapshot itself: every protocol that already trades with a positive market cap and
//      TVL (exchanges excluded — an exchange token prices the business, not the reserves)
//      contributes its mcap/TVL ratio. Ratios are winsorised at the 5th/95th percentile,
//      each category takes the median of its log-ratios, and that median is shrunk toward
//      the global median with weight n/(n+8), so a category with two live members cannot
//      shout over one with fifteen. Categories with no live member use the global median.
//   2. The calibration is validated out of sample. Live protocols split 70/30 by a hash
//      of the slug (deterministic, no seed to tune); the model is fitted on the 70 and
//      scored on the held-out 30: median |log error|, bootstrap interval coverage, and
//      AUC/Brier for the event "this live protocol's mcap/TVL sits above the training
//      median ratio". The numbers are printed on the dashboard exactly as computed —
//      mcap/TVL is wildly dispersed in this snapshot, and the board says so.
//   3. Every row carries a p10–p90 implied-value range from 500 seeded bootstrap
//      replicates: resample the calibration set, refit the category multiples, rescore,
//      and add one resampled calibration residual, so the range carries both estimation
//      uncertainty and the model's own observed error.
//   4. The whole snapshot is accounted for in a funnel: watchlist, early ranked, live
//      token, excluded (with the reason). The four counts sum to the snapshot size.
//      Early rows are the strongest remaining rankable pre-token protocols by model
//      score — including any above the watchlist floor the watchlist rule left out,
//      flagged as such — not merely the largest below the floor.
//   5. Each farm plan carries an expected-value verdict in dollars per hour, from
//      assumptions stated on the dashboard, so a reader can sort by "worth my time"
//      instead of by implied value alone.
//
//   implied = TVL x calibrated category multiple x growth x maturity x breadth x size
//
// A protocol counts as pre-token when its record shows no token at all: no market cap,
// no CoinGecko id, no symbol. Protocols that already trade are never ranked; the
// dashboard shows all of them apart, at the market's own numbers. Missing 7d change or
// listing date is flagged on the row, never silently filled.

import { createHash } from 'node:crypto';

/** One protocol record, exactly as the sealed snapshot carries it. */
export interface SnapshotProtocol {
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

/** The snapshot document as a whole. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's tunable constants; the dashboard prints them and its sandbox can vary two. */
export interface ModelConstants {
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
  breadth_step: number;
  breadth_max_extra_chains: number;
  shrinkage_k: number;
  winsor_low: number;
  winsor_high: number;
  bootstrap_replicates: number;
  bootstrap_seed: number;
}

export const MODEL: ModelConstants = {
  growth_weight: 0.6,
  growth_floor: -50,
  growth_cap: 100,
  maturity_floor: 0.55,
  maturity_range: 0.5,
  maturity_days: 1460,
  unknown_age_days: 270,
  breadth_step: 0.03,
  breadth_max_extra_chains: 7,
  shrinkage_k: 8,
  winsor_low: 0.05,
  winsor_high: 0.95,
  bootstrap_replicates: 500,
  bootstrap_seed: 20261212,
};

/** This model's name, printed on the dashboard and quoted in the board's rows. */
export const MODEL_VERSION = 'joyboy-radar-2';

/** Rankable pre-token protocols beyond the watchlist that the early radar adds, by score. */
export const EARLY_ROWS = 170;

const DAY_MS = 86_400_000;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const round3 = (n: number): number => Math.round(n * 1e3) / 1e3;

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days between the listing date and the snapshot date; null when a date is missing. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const end = Date.parse(`${asOf}T00:00:00Z`);
  const start = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((end - start) / DAY_MS));
}

/** The size band multiplier: deep books are harder to fake and cheaper to exit. */
export function sizeMultiplier(tvlUsd: number): number {
  if (tvlUsd >= 1_000_000_000) return 1.08;
  if (tvlUsd >= 250_000_000) return 1.05;
  if (tvlUsd >= 50_000_000) return 1.02;
  return 1.0;
}

const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Categories that are products of a token that already trades, not launch candidates. */
const PRODUCT_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX',
]);
const PRODUCT_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_NAMES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** Why a pre-token protocol is not a launch candidate, or null when it is one. */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (p.category === 'CEX') return 'pre-token exchange (CEX), not a launch candidate';
  if (p.category !== null && PRODUCT_CATEGORIES.has(p.category))
    return 'wrapped/bridged/staked product category, token already trades elsewhere';
  if (PRODUCT_WORD.test(p.name) || EXCHANGE_NAMES.some((n) => p.name.startsWith(n)))
    return 'wrapped/staked or exchange-branded product of a live token';
  if (VERSIONED_NAME.test(p.name)) return 'versioned pool/release of another protocol';
  return null;
}

/** True when the record shows no token: no market cap, no CoinGecko id, no symbol. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/**
 * True when a protocol may be ranked: pre-token and a plausible launch candidate —
 * the watchlist rule's own eligibility (no wrapped/staked/bridged products, no
 * exchanges, no versioned pools), without its TVL floor.
 */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && exclusionReason(p) === null;
}

/** True when a live protocol may calibrate the model: real mcap and TVL, not an exchange. */
function isCalibration(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX';
}

// ---------- small deterministic statistics ----------

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const at = (sorted.length - 1) * q;
  const lo = Math.floor(at);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

const median = (values: number[]): number => percentile([...values].sort((a, b) => a - b), 0.5);

/** mulberry32: a tiny seeded PRNG, so every run of the program writes the same bytes. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic 0–99 bucket from the slug alone; the validation split reads nothing else. */
function slugBucket(slug: string): number {
  return createHash('sha256').update(slug).digest().readUInt32BE(0) % 100;
}

// ---------- calibration ----------

export interface Calibration {
  byCategory: Map<string, number>;
  counts: Map<string, number>;
  global: number;
  members: number;
  winsorLowRatio: number;
  winsorHighRatio: number;
}

/**
 * Fit category multiples on live protocols: winsorise mcap/TVL, take each category's
 * median log-ratio, shrink it toward the global median log-ratio with weight n/(n+k).
 */
export function fitCalibration(members: SnapshotProtocol[], model: ModelConstants = MODEL): Calibration {
  const ratios = members.map((p) => p.mcap_usd! / p.tvl_usd).sort((a, b) => a - b);
  const lo = percentile(ratios, model.winsor_low);
  const hi = percentile(ratios, model.winsor_high);
  const logRatio = (p: SnapshotProtocol): number =>
    Math.log(Math.min(hi, Math.max(lo, p.mcap_usd! / p.tvl_usd)));
  const globalLog = median(members.map(logRatio));
  const grouped = new Map<string, number[]>();
  for (const p of members) {
    const key = p.category ?? '(none)';
    const list = grouped.get(key);
    if (list) list.push(logRatio(p));
    else grouped.set(key, [logRatio(p)]);
  }
  const byCategory = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const [category, logs] of grouped) {
    const w = logs.length / (logs.length + model.shrinkage_k);
    byCategory.set(category, Math.exp(w * median(logs) + (1 - w) * globalLog));
    counts.set(category, logs.length);
  }
  return { byCategory, counts, global: Math.exp(globalLog), members: members.length, winsorLowRatio: lo, winsorHighRatio: hi };
}

/** The calibrated multiple a category earns; the global median with no live member. */
export function categoryMultiple(category: string | null, calibration: Calibration): number {
  return calibration.byCategory.get(category ?? '(none)') ?? calibration.global;
}

/** Every factor of one protocol's implied value, and the value itself. */
export function impliedValue(
  protocol: SnapshotProtocol,
  asOf: string,
  calibration: Calibration,
  model: ModelConstants = MODEL,
): { implied: number; baseMultiple: number; growthPct: number; growthMult: number; maturityMult: number; breadthMult: number; sizeMult: number; age: number | null } {
  const age = ageDays(asOf, protocol.listed_at);
  const baseMultiple = categoryMultiple(protocol.category, calibration);
  const growthPct = Math.min(model.growth_cap, Math.max(model.growth_floor, num(protocol.change_7d, 0)));
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const effectiveAge = Math.min(Math.max(age ?? model.unknown_age_days, 0), model.maturity_days);
  const maturityMult = model.maturity_floor + (effectiveAge / model.maturity_days) * model.maturity_range;
  const extraChains = Math.min(Math.max(protocol.chains.length - 1, 0), model.breadth_max_extra_chains);
  const breadthMult = 1 + extraChains * model.breadth_step;
  const sizeMult = sizeMultiplier(protocol.tvl_usd);
  const implied = Math.max(1, Math.round(protocol.tvl_usd * baseMultiple * growthMult * maturityMult * breadthMult * sizeMult));
  return { implied, baseMultiple, growthPct, growthMult, maturityMult, breadthMult, sizeMult, age };
}

// ---------- held-out validation ----------

/** Out-of-sample evidence for the calibration, printed on the dashboard as computed. */
export interface Validation {
  calibration_members: number;
  train_size: number;
  heldout_size: number;
  median_abs_log_error: number;
  mean_abs_log_error: number;
  /** exp(median |log error|): the typical multiplicative miss. */
  typical_factor: number;
  /** Share of held-out actuals inside their bootstrap p10–p90 prediction range. */
  interval_coverage: number;
  event: string;
  event_rate_heldout: number;
  auc: number;
  brier: number;
}

/** Rank AUC with ties counted half, by the Mann–Whitney statistic. */
function auc(scores: number[], labels: boolean[]): number {
  const pos = scores.filter((_, i) => labels[i]);
  const neg = scores.filter((_, i) => !labels[i]);
  if (pos.length === 0 || neg.length === 0) return 0.5;
  let wins = 0;
  for (const p of pos) for (const n of neg) wins += p > n ? 1 : p === n ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

/**
 * Fit on the slug-hash 70, score the held-out 30. The event probability comes from a
 * one-variable logistic fit on the training split (score = log predicted ratio minus
 * log training-median ratio); interval coverage uses the same seeded bootstrap the
 * board ranges use, refitted on training members only.
 */
export function validate(snapshot: Snapshot, model: ModelConstants = MODEL): Validation {
  const members = snapshot.protocols.filter(isCalibration);
  const train = members.filter((p) => slugBucket(p.slug) < 70);
  const held = members.filter((p) => slugBucket(p.slug) >= 70);
  const fit = fitCalibration(train, model);
  const trainMedianRatio = median(train.map((p) => p.mcap_usd! / p.tvl_usd));
  const predict = (p: SnapshotProtocol, cal: Calibration): number =>
    impliedValue(p, snapshot.as_of, cal, model).implied;

  const absErr = held.map((p) => Math.abs(Math.log(predict(p, fit) / p.mcap_usd!)));
  const labels = held.map((p) => p.mcap_usd! / p.tvl_usd > trainMedianRatio);
  const scoreOf = (p: SnapshotProtocol): number =>
    Math.log(predict(p, fit) / p.tvl_usd) - Math.log(trainMedianRatio);

  // Logistic regression on the training split by Newton steps (intercept + slope).
  const trainX = train.map((p) => Math.log(predict(p, fit) / p.tvl_usd) - Math.log(trainMedianRatio));
  const trainY = train.map((p) => (p.mcap_usd! / p.tvl_usd > trainMedianRatio ? 1 : 0));
  let b0 = 0;
  let b1 = 0;
  for (let iter = 0; iter < 50; iter++) {
    let g0 = 0, g1 = 0, h00 = 1e-6, h01 = 0, h11 = 1e-6;
    for (let i = 0; i < trainX.length; i++) {
      const x = trainX[i]!;
      const pr = 1 / (1 + Math.exp(-(b0 + b1 * x)));
      const r = trainY[i]! - pr;
      const w = Math.max(pr * (1 - pr), 1e-9);
      g0 += r; g1 += r * x; h00 += w; h01 += w * x; h11 += w * x * x;
    }
    const det = h00 * h11 - h01 * h01;
    if (Math.abs(det) < 1e-12) break;
    b0 += (h11 * g0 - h01 * g1) / det;
    b1 += (h00 * g1 - h01 * g0) / det;
  }
  const probs = held.map((p) => 1 / (1 + Math.exp(-(b0 + b1 * scoreOf(p)))));
  const brier = probs.reduce((sum, pr, i) => sum + (pr - (labels[i] ? 1 : 0)) ** 2, 0) / Math.max(held.length, 1);

  // Bootstrap prediction ranges for the held-out set, training members only.
  const residuals = train.map((p) => Math.log(p.mcap_usd! / predict(p, fit)));
  const rand = rng(model.bootstrap_seed + 1);
  const draws: number[][] = held.map(() => []);
  for (let rep = 0; rep < model.bootstrap_replicates; rep++) {
    const sample = train.map(() => train[Math.floor(rand() * train.length)]!);
    const refit = fitCalibration(sample, model);
    held.forEach((p, i) => {
      const residual = residuals[Math.floor(rand() * residuals.length)]!;
      draws[i]!.push(predict(p, refit) * Math.exp(residual));
    });
  }
  let covered = 0;
  held.forEach((p, i) => {
    const sorted = draws[i]!.sort((a, b) => a - b);
    if (p.mcap_usd! >= percentile(sorted, 0.1) && p.mcap_usd! <= percentile(sorted, 0.9)) covered++;
  });

  const medErr = median(absErr);
  return {
    calibration_members: members.length,
    train_size: train.length,
    heldout_size: held.length,
    median_abs_log_error: round3(medErr),
    mean_abs_log_error: round3(absErr.reduce((a, b) => a + b, 0) / Math.max(absErr.length, 1)),
    typical_factor: round3(Math.exp(medErr)),
    interval_coverage: round3(covered / Math.max(held.length, 1)),
    event: 'held-out mcap/TVL above the training median ratio',
    event_rate_heldout: round3(labels.filter(Boolean).length / Math.max(labels.length, 1)),
    auc: round3(auc(held.map(scoreOf), labels)),
    brier: round3(brier),
  };
}

// ---------- farm expected value ----------

export type FarmVerdict = 'FARM' | 'WATCH' | 'SKIP';

export interface FarmEconomics {
  capital_usd: number;
  hold_days: number;
  hours: number;
  gas_usd: number;
  launch_probability: number;
  expected_gross_usd: number;
  expected_net_usd: number;
  usd_per_hour: number;
  verdict: FarmVerdict;
}

function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 2_000_000_000) return 300;
  if (p.tvl_usd >= 500_000_000) return 200;
  if (p.tvl_usd >= 100_000_000) return 120;
  if (p.tvl_usd >= 25_000_000) return 75;
  return 40;
}

function holdDaysFor(age: number | null): number {
  if (age === null) return 35;
  if (age < 120) return 75;
  if (age < 300) return 50;
  return 35;
}

/**
 * Launch probability over the farm horizon — an explicit assumption, not a forecast:
 * watchlist protocols start higher, age and 7d growth nudge it, hard-clamped.
 */
function launchProbability(p: SnapshotProtocol, age: number | null, watchlist: boolean): number {
  let prob = watchlist ? 0.34 : 0.18;
  const a = age ?? 270;
  prob += a < 120 ? 0.06 : a > 730 ? -0.05 : 0;
  prob += Math.min(50, Math.max(-30, num(p.change_7d, 0))) / 1000;
  if (p.tvl_usd >= 500_000_000) prob += 0.04;
  return Math.min(0.6, Math.max(0.05, prob));
}

/**
 * Expected value of farming one row. Gross assumes an airdrop pool of 5% of implied
 * value shared pro-rata against an effective farming crowd of 1% of TVL; net subtracts
 * gas; hours count setup, opening, twice-weekly visits and weekly checks over the hold.
 */
export function farmEconomics(p: SnapshotProtocol, age: number | null, implied: number, watchlist: boolean): FarmEconomics {
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const visits = Math.ceil(hold / 7) * 2;
  const hours = 10 / 60 + 20 / 60 + visits * (10 / 60) + Math.ceil(hold / 7) * (5 / 60) + 5 / 60;
  const gas = (capital >= 200 ? 10 : 5) + visits * 2 + 2;
  const prob = launchProbability(p, age, watchlist);
  const share = capital / (capital + 0.01 * p.tvl_usd);
  const gross = prob * 0.05 * implied * share;
  const net = gross - gas;
  const perHour = net / hours;
  return {
    capital_usd: capital,
    hold_days: hold,
    hours: round3(hours),
    gas_usd: gas,
    launch_probability: round3(prob),
    expected_gross_usd: Math.round(gross),
    expected_net_usd: Math.round(net),
    usd_per_hour: round3(perHour),
    verdict: perHour >= 15 ? 'FARM' : perHour >= 5 ? 'WATCH' : 'SKIP',
  };
}

export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Repeat weekly while the position is open.`;
  return s;
}

function firstChain(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'the protocol\u2019s home chain';
}

/** The one position-opening action a category calls for, in plain words. */
function openingAction(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp')) return `Lend $${capital} of USDC on ${name} (${chain}) and leave the deposit untouched.`;
  if (c.includes('liquid staking') || c.includes('restaking') || c.includes('staking')) return `Stake $${capital} worth of the native asset through ${name} on ${chain} and keep the liquid receipt token.`;
  if (c.includes('dex') || c.includes('aggregator')) return `Add $${capital} of liquidity to ${name}\u2019s busiest pool on ${chain} and hold the LP position.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} with ${name}, then make one deposit with the bridged funds.`;
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) return `Post $${capital} of USDC margin on ${name} and run one small hedged trade.`;
  if (c.includes('yield') || c.includes('allocator') || c.includes('curator')) return `Deposit $${capital} into ${name}\u2019s main vault on ${chain} and keep the vault shares.`;
  if (c.includes('rwa')) return `Buy $${capital} of ${name}\u2019s tokenised yield asset on ${chain} and hold it in the farming wallet.`;
  if (c.includes('prediction')) return `Fund the wallet with $${capital} and take one position in a liquid market on ${name}.`;
  if (c.includes('insurance')) return `Purchase $${capital} of coverage from ${name} on ${chain} and keep the policy active.`;
  if (c.includes('stable')) return `Deposit $${capital} into ${name}\u2019s stable vault on ${chain} and hold the shares.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/** The repeat action that keeps a wallet reading as an active user, by category. */
function repeatAction(p: SnapshotProtocol): string {
  const c = (p.category ?? '').toLowerCase();
  if (c.includes('lend') || c.includes('cdp')) return 'a small borrow-and-repay against the deposit';
  if (c.includes('dex') || c.includes('aggregator')) return 'a swap through the pool you supplied';
  if (c.includes('bridge')) return 'a small bridge transfer in either direction';
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('options')) return 'one small hedged trade, opened and closed';
  if (c.includes('staking') || c.includes('restaking')) return 'a reward claim or a small top-up stake';
  if (c.includes('yield') || c.includes('allocator') || c.includes('curator')) return 'a vault top-up or a partial withdraw-and-redeposit';
  return 'a top-up, a claim, or one real use of the product';
}

/**
 * A five-step farm plan built from the protocol's own record and its farm economics:
 * the verdict and expected dollars per hour open the plan, so a SKIP row says so.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null, econ: FarmEconomics): FarmStep[] {
  const chain = firstChain(p);
  const capital = econ.capital_usd;
  const hold = econ.hold_days;
  return [
    {
      text: `Verdict ${econ.verdict}: expected $${econ.usd_per_hour.toFixed(2)}/hour over about ${econ.hours.toFixed(1)} hours (launch chance ${(econ.launch_probability * 100).toFixed(0)}% assumed). Set up one dedicated farming wallet for ${p.name} on ${chain}; store the recovery phrase on paper, never in a screenshot.`,
      cost: 'one small transfer fee, under $2 on most chains',
      time: '10 minutes',
    },
    {
      text: openingAction(p, capital, chain),
      cost: `$${capital} of working capital plus roughly $${capital >= 200 ? 10 : 5} of gas and fees`,
      time: '20 minutes',
    },
    {
      text: `Return twice a week and make one real action each visit — ${repeatAction(p)} — so the wallet reads as an active user, not a one-off.`,
      cost: 'about $2 of gas per visit',
      time: '10 minutes per visit',
    },
    {
      text: `Keep the position open at least ${hold} days and check ${p.name}\u2019s official points or rewards page once a week; only ever follow links that page itself publishes, and re-check the verdict if TVL moves 30% either way.`,
      cost: `the $${capital} stays deployed; checking costs nothing`,
      time: `${hold} days, with a 5-minute weekly check`,
    },
    {
      text: `Log every action with its date and transaction hash in a farm diary for ${chain}, and unwind only after a snapshot or season end ${p.name} announces; if no points program appears within ${hold} days, exit and redeploy the $${capital}.`,
      cost: 'nothing',
      time: '5 minutes per entry',
    },
  ];
}

// ---------- board, funnel, dashboard data ----------

export interface BoardRow {
  rank: number;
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
  token_status: 'pre-token';
  segment: 'watchlist' | 'early';
  above_floor_not_watchlisted: boolean;
  age_days: number | null;
  implied_value_usd: number;
  implied_p10_usd: number;
  implied_p90_usd: number;
  data_flags: string[];
  model: {
    base_multiple: number;
    category_calibration_members: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    breadth_multiplier: number;
    size_multiplier: number;
    age_days: number | null;
  };
  farm: FarmEconomics;
  farm_steps: string[];
}

export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  implied_p10_usd: number;
  implied_p90_usd: number;
  base_multiple: number;
  calibration_members: number;
  growth_pct: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  breadth_multiplier: number;
  size_multiplier: number;
  watchlist: boolean;
  above_floor_not_watchlisted: boolean;
  data_flags: string[];
  farm: FarmEconomics;
  farm_steps: string[];
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** How the whole snapshot was accounted for; the four buckets sum to its size. */
export interface Funnel {
  total: number;
  watchlist: number;
  early_ranked: number;
  live_token: number;
  excluded: number;
  excluded_reasons: { reason: string; count: number }[];
}

export interface CategoryMultiple {
  category: string;
  multiple: number;
  live_members: number;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  protocols_size: number;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  global_multiple: number;
  category_multiples: CategoryMultiple[];
  validation: Validation;
  funnel: Funnel;
  rows: RadarRow[];
  live: LiveRow[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

/** Missing-data flags a row carries instead of silent defaults. */
function dataFlags(p: SnapshotProtocol): string[] {
  const flags: string[] = [];
  if (p.change_7d === null) flags.push('7d change unreported (treated as 0%)');
  if (p.listed_at === null) flags.push('listing date unknown (age assumed 270d)');
  if (p.category === null) flags.push('no category (global multiple used)');
  return flags;
}

/**
 * Bootstrap p10/p90 implied ranges: resample the calibration set, refit, rescore, add
 * one resampled calibration residual. Seeded, so two runs write identical bytes.
 */
function bootstrapRanges(
  snapshot: Snapshot,
  chosen: SnapshotProtocol[],
  model: ModelConstants,
): Map<string, { p10: number; p90: number }> {
  const members = snapshot.protocols.filter(isCalibration);
  const full = fitCalibration(members, model);
  const residuals = members.map(
    (p) => Math.log(p.mcap_usd! / impliedValue(p, snapshot.as_of, full, model).implied),
  );
  const rand = rng(model.bootstrap_seed);
  const draws = new Map<string, number[]>(chosen.map((p) => [p.slug, []]));
  for (let rep = 0; rep < model.bootstrap_replicates; rep++) {
    const sample = members.map(() => members[Math.floor(rand() * members.length)]!);
    const refit = fitCalibration(sample, model);
    for (const p of chosen) {
      const residual = residuals[Math.floor(rand() * residuals.length)]!;
      draws.get(p.slug)!.push(impliedValue(p, snapshot.as_of, refit, model).implied * Math.exp(residual));
    }
  }
  const ranges = new Map<string, { p10: number; p90: number }>();
  for (const [slug, values] of draws) {
    values.sort((a, b) => a - b);
    ranges.set(slug, {
      p10: Math.max(1, Math.round(percentile(values, 0.1))),
      p90: Math.max(1, Math.round(percentile(values, 0.9))),
    });
  }
  return ranges;
}

/** Board plus live set plus evidence: everything the dashboard renders. */
export function buildRadar(
  snapshot: Snapshot,
  model: ModelConstants = MODEL,
): { board: BoardRow[]; radar: RadarData } {
  const calibration = fitCalibration(snapshot.protocols.filter(isCalibration), model);
  const watchlist = new Set(snapshot.watchlist);
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));

  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // Early rows: strongest remaining rankable pre-token protocols by model score,
  // above or below the floor; the floor is the watchlist's, not the radar's.
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p))
    .map((p) => ({ p, implied: impliedValue(p, snapshot.as_of, calibration, model).implied }))
    .sort((a, b) => b.implied - a.implied || (a.p.slug < b.p.slug ? -1 : 1))
    .slice(0, EARLY_ROWS);
  for (const e of early) chosen.set(e.p.slug, e.p);

  const ranges = bootstrapRanges(snapshot, [...chosen.values()], model);
  const scored = [...chosen.values()].map((p) => ({ p, v: impliedValue(p, snapshot.as_of, calibration, model) }));
  scored.sort((a, b) => b.v.implied - a.v.implied || (a.p.slug < b.p.slug ? -1 : 1));
  const board: BoardRow[] = scored.map((s, i) => {
    const isWatch = watchlist.has(s.p.slug);
    const econ = farmEconomics(s.p, s.v.age, s.v.implied, isWatch);
    const range = ranges.get(s.p.slug)!;
    return {
      rank: i + 1,
      slug: s.p.slug,
      name: s.p.name,
      category: s.p.category,
      chains: s.p.chains,
      tvl_usd: s.p.tvl_usd,
      change_7d: s.p.change_7d,
      mcap_usd: s.p.mcap_usd,
      listed_at: s.p.listed_at,
      gecko_id: s.p.gecko_id,
      symbol: s.p.symbol,
      token_status: 'pre-token' as const,
      segment: isWatch ? ('watchlist' as const) : ('early' as const),
      above_floor_not_watchlisted: !isWatch && s.p.tvl_usd >= snapshot.floor_usd,
      age_days: s.v.age,
      implied_value_usd: s.v.implied,
      implied_p10_usd: range.p10,
      implied_p90_usd: range.p90,
      data_flags: dataFlags(s.p),
      model: {
        base_multiple: round4(s.v.baseMultiple),
        category_calibration_members: calibration.counts.get(s.p.category ?? '(none)') ?? 0,
        growth_pct: s.v.growthPct,
        growth_multiplier: round4(s.v.growthMult),
        maturity_multiplier: round4(s.v.maturityMult),
        breadth_multiplier: round4(s.v.breadthMult),
        size_multiplier: round4(s.v.sizeMult),
        age_days: s.v.age,
      },
      farm: econ,
      farm_steps: farmSteps(s.p, s.v.age, econ).map(stepText),
    };
  });

  // Funnel: every protocol in exactly one bucket.
  let liveCount = 0;
  const reasons = new Map<string, number>();
  const bump = (reason: string): void => {
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  };
  for (const p of snapshot.protocols) {
    if (chosen.has(p.slug)) continue;
    if (!isPreToken(p)) liveCount++;
    else bump(exclusionReason(p) ?? 'rankable pre-token, below the early-radar score cutoff');
  }
  const excluded = [...reasons.values()].reduce((a, b) => a + b, 0);
  const funnel: Funnel = {
    total: snapshot.protocols.length,
    watchlist: board.filter((r) => r.segment === 'watchlist').length,
    early_ranked: board.filter((r) => r.segment === 'early').length,
    live_token: liveCount,
    excluded,
    excluded_reasons: [...reasons.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count),
  };

  const live: LiveRow[] = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && !isPreToken(p))
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    protocols_size: snapshot.protocols.length,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: funnel.early_ranked,
    live_size: live.length,
    global_multiple: round4(calibration.global),
    category_multiples: [...calibration.byCategory.entries()]
      .map(([category, multiple]) => ({
        category,
        multiple: round4(multiple),
        live_members: calibration.counts.get(category) ?? 0,
      }))
      .sort((a, b) => b.multiple - a.multiple),
    validation: validate(snapshot, model),
    funnel,
    rows: board.map((r) => ({
      rank: r.rank,
      slug: r.slug,
      name: r.name,
      category: r.category,
      chains: r.chains,
      tvl_usd: r.tvl_usd,
      change_7d: r.change_7d,
      listed_at: r.listed_at,
      age_days: r.age_days,
      implied_value_usd: r.implied_value_usd,
      implied_p10_usd: r.implied_p10_usd,
      implied_p90_usd: r.implied_p90_usd,
      base_multiple: r.model.base_multiple,
      calibration_members: r.model.category_calibration_members,
      growth_pct: r.model.growth_pct,
      growth_multiplier: r.model.growth_multiplier,
      maturity_multiplier: r.model.maturity_multiplier,
      breadth_multiplier: r.model.breadth_multiplier,
      size_multiplier: r.model.size_multiplier,
      watchlist: r.segment === 'watchlist',
      above_floor_not_watchlisted: r.above_floor_not_watchlisted,
      data_flags: r.data_flags,
      farm: r.farm,
      farm_steps: r.farm_steps,
    })),
    live,
  };
  return { board, radar };
}

/** Parse and validate a snapshot document; anything off-shape is refused with the reason. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json carries no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json carries no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json carries no usable floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json carries no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json carries no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why this board fails the gate, or null when it passes. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const onBoard = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !onBoard.has(s));
  if (missing.length > 0) return `board misses ${missing.length} watchlist slug(s): ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `ranks are not 1..n: position ${i + 1} holds rank ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) {
    if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} is ranked above row ${i} with a smaller implied value`;
  }
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return 'every row carries the same implied value: the board ranks nothing';
  }
  for (const r of board) {
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} carries ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} carries a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} carries implied value ${r.implied_value_usd}`;
    if (!(r.implied_p10_usd <= r.implied_p90_usd)) return `${r.slug} carries an inverted implied range`;
  }
  return null;
}

/** data.js: the dashboard's dataset as one script tag, no fetch, no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
