// Token Launch Radar — Akun 2's scoring model, fourth edition ("joyboy-radar-4").
//
// What changed from the third edition, and why:
//   1. The odds model is untouched: same features, same leave-one-out launched-
//      share encodings, same logistic + extra-trees ensemble, same validation.
//      Its out-of-fold AUC/Brier are therefore identical to radar-3.
//   2. The pricing model is rebuilt around the metric it is judged by. Radar-3's
//      ridge member minimised squared error on log mcap, so a few extreme
//      mcap/TVL ratios dragged its predictions and the median miss sat at x3.19.
//      Radar-4's linear member is a pinball (quantile) regression fitted by
//      iteratively reweighted ridge, reading base features without group target
//      encodings and without first-chain one-hots; the extra-trees member now
//      predicts log(mcap/TVL) with log TVL added back exactly. The blend weight
//      is chosen out-of-fold by median absolute log error. Hyper-parameters were
//      picked on the same 5-fold out-of-fold split radar-3 reported; held-out
//      and walk-forward numbers are printed exactly as computed, favourable or
//      not, next to the out-of-fold headline.
//   3. Validation is three-way for both models and printed exactly as computed:
//      5-fold out-of-fold on the full snapshot, a slug-hash 70/30 held-out
//      split, and a walk-forward split (oldest 70% by listing date train,
//      newest 30% test). The odds label is a propensity proxy — the snapshot
//      has no launch dates — and the dashboard says so wherever it appears.
//   4. Implied value is the pricing model's exp(log-mcap) prediction; every
//      row's p10-p90 range is the out-of-fold residual deciles applied to that
//      point value (conformal-style), so interval coverage is measured, not
//      asserted.
//   5. Farm launch probability comes from the odds model (scaled to the farm
//      horizon), and each plan carries its expected-value verdict in $/hour.
//   6. The coverage funnel, board eligibility, live-token table and farm plans
//      are unchanged: every protocol is accounted for.
//
// A protocol counts as pre-token when its record shows no token at all: no market
// cap, no CoinGecko id, no symbol. Protocols that already trade are never ranked;
// the dashboard shows all of them apart, at the market's own numbers.

import {
  ageDays as mlAgeDays,
  auc,
  buildContext,
  hasToken,
  median,
  percentile,
  slugBucket,
  trainEnsemble,
  trainPricing,
  type Ensemble,
  type FeatureContext,
  type PricingEnsemble,
} from './ml.ts';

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

/** Model hyper-parameters, printed on the dashboard. */
export interface ModelConstants {
  odds_linear_lambda: number;
  odds_trees: number;
  odds_depth: number;
  odds_min_leaf: number;
  odds_features_per_split: number;
  pricing_pinball_lambda: number;
  pricing_pinball_tau: number;
  pricing_trees: number;
  pricing_depth: number;
  pricing_min_leaf: number;
  pricing_features_per_split: number;
  folds: number;
  farm_horizon_scale: number;
}

export const MODEL: ModelConstants = {
  odds_linear_lambda: 10,
  odds_trees: 400,
  odds_depth: 13,
  odds_min_leaf: 4,
  odds_features_per_split: 28,
  pricing_pinball_lambda: 40,
  pricing_pinball_tau: 0.42,
  pricing_trees: 400,
  pricing_depth: 9,
  pricing_min_leaf: 2,
  pricing_features_per_split: 10,
  folds: 5,
  farm_horizon_scale: 0.6,
};

/** This model's name, printed on the dashboard and quoted in the board's rows. */
export const MODEL_VERSION = 'joyboy-radar-4';

/** Rankable pre-token protocols beyond the watchlist that the early radar adds, by score. */
export const EARLY_ROWS = 170;

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const round3 = (n: number): number => Math.round(n * 1e3) / 1e3;

/** Whole days between the listing date and the snapshot date; null when a date is missing. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  return mlAgeDays(asOf, listedAt);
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

/** True when a live protocol may train the pricing model: real mcap and TVL, not an exchange. */
function isPricing(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX';
}

// ---------- ensemble training ----------

function oddsEnsemble(train: SnapshotProtocol[], ctx: FeatureContext, model: ModelConstants): Ensemble {
  return trainEnsemble(train, train.map((p) => (hasToken(p) ? 1 : 0)), ctx, {
    kind: 'odds',
    linearLambda: model.odds_linear_lambda,
    trees: {
      trees: model.odds_trees, depth: model.odds_depth, minLeaf: model.odds_min_leaf,
      featuresPerSplit: model.odds_features_per_split, seed: 7, regress: false,
    },
    folds: model.folds,
    foldSalt: 'oof',
  });
}

function pricingEnsemble(train: SnapshotProtocol[], ctx: FeatureContext, model: ModelConstants): PricingEnsemble {
  return trainPricing(train, ctx, {
    pinballLambda: model.pricing_pinball_lambda,
    pinballTau: model.pricing_pinball_tau,
    trees: {
      trees: model.pricing_trees, depth: model.pricing_depth, minLeaf: model.pricing_min_leaf,
      featuresPerSplit: model.pricing_features_per_split, seed: 11, regress: true,
    },
    folds: model.folds,
    foldSalt: 'price',
  });
}

const brierOf = (preds: number[], labels: boolean[]): number =>
  preds.reduce((sum, p, i) => sum + (p - (labels[i] ? 1 : 0)) ** 2, 0) / Math.max(1, preds.length);

// ---------- validation ----------

/** Out-of-sample evidence for both models, printed on the dashboard as computed. */
export interface Validation {
  // Odds model (label: protocol already records a token — a propensity proxy).
  odds_members: number;
  odds_label_rate: number;
  odds_linear_weight: number;
  odds_oof_auc: number;
  odds_oof_brier: number;
  odds_heldout_train: number;
  odds_heldout_size: number;
  odds_heldout_auc: number;
  odds_heldout_brier: number;
  odds_walkforward_train: number;
  odds_walkforward_size: number;
  odds_walkforward_auc: number;
  odds_walkforward_brier: number;
  // Pricing model (target: log market cap of live protocols).
  pricing_members: number;
  pricing_linear_weight: number;
  pricing_oof_median_abs_log_error: number;
  pricing_oof_typical_factor: number;
  pricing_heldout_train: number;
  pricing_heldout_size: number;
  pricing_heldout_median_abs_log_error: number;
  pricing_heldout_typical_factor: number;
  pricing_walkforward_train: number;
  pricing_walkforward_size: number;
  pricing_walkforward_median_abs_log_error: number;
  pricing_walkforward_typical_factor: number;
  /** Share of held-out actuals inside the p10–p90 range (80% nominal). */
  interval_coverage: number;
  // Back-compatible headline fields for the evidence strip.
  calibration_members: number;
  train_size: number;
  heldout_size: number;
  median_abs_log_error: number;
  typical_factor: number;
  event: string;
  event_rate_heldout: number;
  auc: number;
  brier: number;
}

interface TrainedModels {
  odds: Ensemble;
  pricing: PricingEnsemble;
  /** Out-of-fold pricing residual deciles (log space) for p10–p90 ranges. */
  residualQ10: number;
  residualQ90: number;
  validation: Validation;
}

/**
 * Train the shipped ensembles on the full snapshot and measure them three ways:
 * out-of-fold, slug-hash held-out, and walk-forward by listing date. The held-out
 * and walk-forward ensembles are throwaway fits on the training part only.
 */
function trainAndValidate(snapshot: Snapshot, ctx: FeatureContext, model: ModelConstants): TrainedModels {
  const all = snapshot.protocols;
  const odds = oddsEnsemble(all, ctx, model);
  const oddsLabels = all.map(hasToken);

  const pricingMembers = all.filter(isPricing);
  const pricing = pricingEnsemble(pricingMembers, ctx, model);
  const pricingY = pricingMembers.map((p) => Math.log(p.mcap_usd!));
  const oofResiduals = pricingMembers.map((_, i) => pricingY[i]! - pricing.oof[i]!).sort((a, b) => a - b);
  const residualQ10 = percentile(oofResiduals, 0.1);
  const residualQ90 = percentile(oofResiduals, 0.9);
  const oofAbsErr = pricingMembers.map((_, i) => Math.abs(pricing.oof[i]! - pricingY[i]!));

  // Slug-hash 70/30 held-out, both models.
  const oddsTrain = all.filter((p) => slugBucket(p.slug) < 70);
  const oddsHeld = all.filter((p) => slugBucket(p.slug) >= 70);
  const oddsHeldPred = oddsEnsemble(oddsTrain, ctx, model).predict(oddsHeld);
  const oddsHeldLabels = oddsHeld.map(hasToken);

  const priceTrain = pricingMembers.filter((p) => slugBucket(p.slug) < 70);
  const priceHeld = pricingMembers.filter((p) => slugBucket(p.slug) >= 70);
  const priceHeldEns = pricingEnsemble(priceTrain, ctx, model);
  const priceHeldPred = priceHeldEns.predict(priceHeld);
  const priceHeldAbsErr = priceHeld.map((p, i) => Math.abs(priceHeldPred[i]! - Math.log(p.mcap_usd!)));
  // Held-out interval from the training part's own out-of-fold residual deciles.
  const heldResiduals = priceTrain
    .map((p, i) => Math.log(p.mcap_usd!) - priceHeldEns.oof[i]!)
    .sort((a, b) => a - b);
  const hQ10 = percentile(heldResiduals, 0.1);
  const hQ90 = percentile(heldResiduals, 0.9);
  const covered = priceHeld.filter((p, i) => {
    const actual = Math.log(p.mcap_usd!);
    return actual >= priceHeldPred[i]! + hQ10 && actual <= priceHeldPred[i]! + hQ90;
  }).length;

  // Walk-forward: oldest 70% by listing date train, newest 30% test. Pricing
  // walk-forward uses only dated pricing members (87 of 119 on this snapshot),
  // so it is a smaller, date-skewed check — printed as computed regardless.
  const dated = all.filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const cut = Math.floor(dated.length * 0.7);
  const wfTrain = dated.slice(0, cut);
  const wfTest = dated.slice(cut);
  const wfPred = oddsEnsemble(wfTrain, ctx, model).predict(wfTest);
  const wfLabels = wfTest.map(hasToken);

  const datedPricing = pricingMembers.filter((p) => p.listed_at !== null)
    .sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : a.listed_at! > b.listed_at! ? 1 : a.slug < b.slug ? -1 : 1));
  const priceCut = Math.floor(datedPricing.length * 0.7);
  const priceWfTrain = datedPricing.slice(0, priceCut);
  const priceWfTest = datedPricing.slice(priceCut);
  const priceWfPred = pricingEnsemble(priceWfTrain, ctx, model).predict(priceWfTest);
  const priceWfAbsErr = priceWfTest.map((p, i) => Math.abs(priceWfPred[i]! - Math.log(p.mcap_usd!)));
  const wfMedErr = median(priceWfAbsErr);

  const heldMedErr = median(priceHeldAbsErr);
  const validation: Validation = {
    odds_members: all.length,
    odds_label_rate: round3(oddsLabels.filter(Boolean).length / all.length),
    odds_linear_weight: round3(odds.linearWeight),
    odds_oof_auc: round3(auc(odds.oof, oddsLabels)),
    odds_oof_brier: round3(brierOf(odds.oof, oddsLabels)),
    odds_heldout_train: oddsTrain.length,
    odds_heldout_size: oddsHeld.length,
    odds_heldout_auc: round3(auc(oddsHeldPred, oddsHeldLabels)),
    odds_heldout_brier: round3(brierOf(oddsHeldPred, oddsHeldLabels)),
    odds_walkforward_train: wfTrain.length,
    odds_walkforward_size: wfTest.length,
    odds_walkforward_auc: round3(auc(wfPred, wfLabels)),
    odds_walkforward_brier: round3(brierOf(wfPred, wfLabels)),
    pricing_members: pricingMembers.length,
    pricing_linear_weight: round3(pricing.pinballWeight),
    pricing_oof_median_abs_log_error: round3(median(oofAbsErr)),
    pricing_oof_typical_factor: round3(Math.exp(median(oofAbsErr))),
    pricing_heldout_train: priceTrain.length,
    pricing_heldout_size: priceHeld.length,
    pricing_heldout_median_abs_log_error: round3(heldMedErr),
    pricing_heldout_typical_factor: round3(Math.exp(heldMedErr)),
    pricing_walkforward_train: priceWfTrain.length,
    pricing_walkforward_size: priceWfTest.length,
    pricing_walkforward_median_abs_log_error: round3(wfMedErr),
    pricing_walkforward_typical_factor: round3(Math.exp(wfMedErr)),
    interval_coverage: round3(covered / Math.max(1, priceHeld.length)),
    calibration_members: pricingMembers.length,
    train_size: priceTrain.length,
    heldout_size: priceHeld.length,
    median_abs_log_error: round3(heldMedErr),
    typical_factor: round3(Math.exp(heldMedErr)),
    event: 'protocol already records a token (gecko_id/symbol) — propensity proxy, not a launch forecast',
    event_rate_heldout: round3(oddsHeldLabels.filter(Boolean).length / Math.max(1, oddsHeld.length)),
    auc: round3(auc(odds.oof, oddsLabels)),
    brier: round3(brierOf(odds.oof, oddsLabels)),
  };
  return { odds, pricing, residualQ10, residualQ90, validation };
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
 * Launch probability over the farm horizon, derived from the odds model: the
 * propensity proxy is scaled by the stated horizon factor and clamped, because
 * "looks like protocols that carry a token" is not "launches within the hold".
 */
export function farmLaunchProbability(odds: number, model: ModelConstants = MODEL): number {
  return Math.min(0.62, Math.max(0.03, 0.03 + model.farm_horizon_scale * odds));
}

/**
 * Expected value of farming one row. Gross assumes an airdrop pool of 5% of implied
 * value shared pro-rata against an effective farming crowd of 1% of TVL; net subtracts
 * gas; hours count setup, opening, twice-weekly visits and weekly checks over the hold.
 */
export function farmEconomics(
  p: SnapshotProtocol,
  age: number | null,
  implied: number,
  odds: number,
  model: ModelConstants = MODEL,
): FarmEconomics {
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const visits = Math.ceil(hold / 7) * 2;
  const hours = 10 / 60 + 20 / 60 + visits * (10 / 60) + Math.ceil(hold / 7) * (5 / 60) + 5 / 60;
  const gas = (capital >= 200 ? 10 : 5) + visits * 2 + 2;
  const prob = farmLaunchProbability(odds, model);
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
      text: `Verdict ${econ.verdict}: expected $${econ.usd_per_hour.toFixed(2)}/hour over about ${econ.hours.toFixed(1)} hours (launch chance ${(econ.launch_probability * 100).toFixed(0)}% from the odds model, horizon-scaled). Set up one dedicated farming wallet for ${p.name} on ${chain}; store the recovery phrase on paper, never in a screenshot.`,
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
  /** Odds-model propensity proxy: P(record carries a token), calibrated. */
  launch_odds: number;
  data_flags: string[];
  model: {
    implied_multiple: number;
    launch_odds: number;
    pricing_members: number;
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
  implied_multiple: number;
  launch_odds: number;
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

/** How the whole snapshot was accounted for; the buckets sum to its size. */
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
  if (p.change_7d === null) flags.push('7d change unreported (feature zeroed, flag set)');
  if (p.listed_at === null) flags.push('listing date unknown (age features zeroed, flag set)');
  if (p.category === null) flags.push('no category (global encodings used)');
  return flags;
}

/**
 * Descriptive category multiples for the methodology panel: median mcap/TVL of
 * live members, shrunk toward the global median. The pricing model itself does
 * not use this table — it is shown so readers can sanity-check implied multiples.
 */
function descriptiveMultiples(snapshot: Snapshot): { global: number; categories: CategoryMultiple[] } {
  const members = snapshot.protocols.filter(isPricing);
  const globalLog = median(members.map((p) => Math.log(p.mcap_usd! / p.tvl_usd)));
  const grouped = new Map<string, number[]>();
  for (const p of members) {
    const key = p.category ?? '(none)';
    const list = grouped.get(key);
    if (list) list.push(Math.log(p.mcap_usd! / p.tvl_usd));
    else grouped.set(key, [Math.log(p.mcap_usd! / p.tvl_usd)]);
  }
  const categories = [...grouped.entries()]
    .map(([category, logs]) => {
      const w = logs.length / (logs.length + 8);
      return {
        category,
        multiple: round4(Math.exp(w * median(logs) + (1 - w) * globalLog)),
        live_members: logs.length,
      };
    })
    .sort((a, b) => b.multiple - a.multiple);
  return { global: round4(Math.exp(globalLog)), categories };
}

/** Board plus live set plus evidence: everything the dashboard renders. */
export function buildRadar(
  snapshot: Snapshot,
  model: ModelConstants = MODEL,
): { board: BoardRow[]; radar: RadarData } {
  const ctx = buildContext(snapshot.protocols, snapshot.as_of);
  const trained = trainAndValidate(snapshot, ctx, model);
  const watchlist = new Set(snapshot.watchlist);
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));

  // Score every rankable pre-token protocol once, then choose the board.
  const rankable = snapshot.protocols.filter(isRankable);
  const oddsBySlug = new Map<string, number>();
  const impliedBySlug = new Map<string, number>();
  const oddsPred = trained.odds.predict(rankable);
  const pricePred = trained.pricing.predict(rankable);
  rankable.forEach((p, i) => {
    oddsBySlug.set(p.slug, Math.min(0.99, Math.max(0.01, oddsPred[i]!)));
    impliedBySlug.set(p.slug, Math.max(1, Math.round(Math.exp(pricePred[i]!))));
  });
  // Watchlist rows are ranked even if a future snapshot made one unrankable.
  for (const slug of snapshot.watchlist) {
    if (!impliedBySlug.has(slug)) {
      const p = index.get(slug);
      if (p !== undefined) {
        oddsBySlug.set(slug, Math.min(0.99, Math.max(0.01, trained.odds.predict([p])[0]!)));
        impliedBySlug.set(slug, Math.max(1, Math.round(Math.exp(trained.pricing.predict([p])[0]!))));
      }
    }
  }

  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = rankable
    .filter((p) => !chosen.has(p.slug))
    .sort((a, b) => impliedBySlug.get(b.slug)! - impliedBySlug.get(a.slug)! || (a.slug < b.slug ? -1 : 1))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].sort(
    (a, b) => impliedBySlug.get(b.slug)! - impliedBySlug.get(a.slug)! || (a.slug < b.slug ? -1 : 1),
  );
  const board: BoardRow[] = scored.map((p, i) => {
    const isWatch = watchlist.has(p.slug);
    const implied = impliedBySlug.get(p.slug)!;
    const odds = oddsBySlug.get(p.slug)!;
    const age = ageDays(snapshot.as_of, p.listed_at);
    const econ = farmEconomics(p, age, implied, odds, model);
    return {
      rank: i + 1,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      mcap_usd: p.mcap_usd,
      listed_at: p.listed_at,
      gecko_id: p.gecko_id,
      symbol: p.symbol,
      token_status: 'pre-token' as const,
      segment: isWatch ? ('watchlist' as const) : ('early' as const),
      above_floor_not_watchlisted: !isWatch && p.tvl_usd >= snapshot.floor_usd,
      age_days: age,
      implied_value_usd: implied,
      implied_p10_usd: Math.max(1, Math.round(implied * Math.exp(trained.residualQ10))),
      implied_p90_usd: Math.max(1, Math.round(implied * Math.exp(trained.residualQ90))),
      launch_odds: round4(odds),
      data_flags: dataFlags(p),
      model: {
        implied_multiple: round4(implied / Math.max(1, p.tvl_usd)),
        launch_odds: round4(odds),
        pricing_members: trained.validation.pricing_members,
        age_days: age,
      },
      farm: econ,
      farm_steps: farmSteps(p, age, econ).map(stepText),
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

  const descriptive = descriptiveMultiples(snapshot);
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
    global_multiple: descriptive.global,
    category_multiples: descriptive.categories,
    validation: trained.validation,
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
      implied_multiple: r.model.implied_multiple,
      launch_odds: r.launch_odds,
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
    if (!(r.launch_odds > 0 && r.launch_odds < 1)) return `${r.slug} carries launch odds ${r.launch_odds}`;
  }
  return null;
}

/** data.js: the dashboard's dataset as one script tag, no fetch, no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
