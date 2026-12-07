// Token Launch Radar — Akun 2's scoring model ("joyboy-radar-1").
//
// One sealed DefiLlama snapshot goes in; one ranked board of pre-token protocols comes out.
// A protocol counts as pre-token when its snapshot record shows no token at all: no market cap,
// no CoinGecko id, no symbol. Protocols that already trade are never ranked by the model — the
// dashboard shows them apart, at the market's own numbers.
//
// Every watchlist slug is always on the board (the watchlist is a floor, not a ceiling), and the
// board adds the strongest pre-token protocols below the watchlist floor: the early rows are the
// whole point of a launch radar.
//
// The implied value of one protocol, from the snapshot's figures only:
//
//   categoryBase = a TVL multiple per category (lending books are worth more per TVL dollar
//                  than bridge flow; see CATEGORY_BASE below)
//   growthMult   = 1 + clamp(change_7d, -50, +100) / 100 x 0.60
//   maturityMult = 0.55 + min(age_days, 1460) / 1460 x 0.50   (unknown age counts as 270 days)
//   breadthMult  = 1 + min(extra chains beyond the first, 7) x 0.03
//   sizeMult     = 1.08 / 1.05 / 1.02 / 1.00 by TVL band (>= $1B / $250M / $50M / below)
//   implied      = max(1, round(tvl_usd x categoryBase x growthMult x maturityMult
//                               x breadthMult x sizeMult))
//
// The same function scores every row. No protocol is ever singled out by name; categories and
// chains are properties of the record, not of the protocol's identity.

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

/** The model's tunable constants; the dashboard prints them and its sandbox can vary two of them. */
export interface ModelConstants {
  base_multiple: number;
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
  breadth_step: number;
  breadth_max_extra_chains: number;
}

export const MODEL: ModelConstants = {
  base_multiple: 0.25,
  growth_weight: 0.6,
  growth_floor: -50,
  growth_cap: 100,
  maturity_floor: 0.55,
  maturity_range: 0.5,
  maturity_days: 1460,
  unknown_age_days: 270,
  breadth_step: 0.03,
  breadth_max_extra_chains: 7,
};

/** This model's name, printed on the dashboard and quoted in the board's rows. */
export const MODEL_VERSION = 'joyboy-radar-1';

/** Pre-token protocols below the watchlist floor that the early radar adds, strongest TVL first. */
export const EARLY_ROWS = 170;

/** Live-token protocols the dashboard's live view carries, by market cap. */
export const LIVE_ROWS = 24;

/**
 * TVL multiple per category, matched on a lowercase substring of the category name.
 * Liquid staking and lending keep durable fee books, so a TVL dollar there supports a higher
 * implied value than a TVL dollar passing through a bridge. Anything unmatched uses the model's
 * base multiple.
 */
export const CATEGORY_BASE: ReadonlyArray<readonly [string, number]> = [
  ['liquid staking', 0.34],
  ['restaking', 0.33],
  ['lending', 0.3],
  ['cdp', 0.3],
  ['rwa', 0.29],
  ['dexs', 0.27],
  ['dex', 0.27],
  ['aggregator', 0.27],
  ['yield', 0.26],
  ['derivatives', 0.24],
  ['perpetual', 0.24],
  ['options', 0.24],
  ['bridge', 0.21],
];

/** The TVL multiple a category earns; the model's base multiple when no row matches. */
export function categoryBase(category: string | null, model: ModelConstants = MODEL): number {
  if (category === null) return model.base_multiple;
  const c = category.toLowerCase();
  for (const [needle, multiple] of CATEGORY_BASE) if (c.includes(needle)) return multiple;
  return model.base_multiple;
}

/** One step of a farm plan: do this, it costs this, it takes this long. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** One row of board.json. */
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
  age_days: number | null;
  implied_value_usd: number;
  model: {
    base_multiple: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    breadth_multiplier: number;
    size_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** The dashboard's per-row record: everything the page renders, farm plan included. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  base_multiple: number;
  growth_pct: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  breadth_multiplier: number;
  size_multiplier: number;
  watchlist: boolean;
  farm_steps: string[];
}

/** A protocol that already has a token: shown at market value, never model value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** The whole dataset data.js hands to the dashboard. */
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
  rows: RadarRow[];
  live: LiveRow[];
}

/** Raised when the snapshot is not a document this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

/** `value` when it is a finite number, otherwise `fallback`. */
function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days between the listing date and the snapshot date; null when a date is missing or bad. */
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

/** Every factor of one protocol's implied value, and the value itself. */
export function impliedValue(
  protocol: SnapshotProtocol,
  asOf: string,
  model: ModelConstants = MODEL,
): {
  implied: number;
  baseMultiple: number;
  growthPct: number;
  growthMult: number;
  maturityMult: number;
  breadthMult: number;
  sizeMult: number;
  age: number | null;
} {
  const age = ageDays(asOf, protocol.listed_at);
  const baseMultiple = categoryBase(protocol.category, model);
  const growthPct = Math.min(model.growth_cap, Math.max(model.growth_floor, num(protocol.change_7d, 0)));
  const growthMult = 1 + (growthPct / 100) * model.growth_weight;
  const effectiveAge = Math.min(Math.max(age ?? model.unknown_age_days, 0), model.maturity_days);
  const maturityMult = model.maturity_floor + (effectiveAge / model.maturity_days) * model.maturity_range;
  const extraChains = Math.min(Math.max(protocol.chains.length - 1, 0), model.breadth_max_extra_chains);
  const breadthMult = 1 + extraChains * model.breadth_step;
  const sizeMult = sizeMultiplier(protocol.tvl_usd);
  const implied = Math.max(
    1,
    Math.round(protocol.tvl_usd * baseMultiple * growthMult * maturityMult * breadthMult * sizeMult),
  );
  return { implied, baseMultiple, growthPct, growthMult, maturityMult, breadthMult, sizeMult, age };
}

/** Names that end in a version marker are pools or releases of another protocol, not launches. */
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** True when the record shows no token: no market cap, no CoinGecko id, no symbol. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** True when a protocol may be ranked: pre-token, not an exchange, not a versioned pool. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && p.category !== 'CEX' && !VERSIONED_NAME.test(p.name);
}

/** Board headline counts. */
export interface BoardSummary {
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** The ranked board: every watchlist slug plus the early radar rows, best implied value first. */
export function buildBoard(snapshot: Snapshot, model: ModelConstants = MODEL): BoardRow[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isRankable(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, EARLY_ROWS);
  for (const p of early) chosen.set(p.slug, p);

  const scored = [...chosen.values()].map((p) => ({ p, v: impliedValue(p, snapshot.as_of, model) }));
  scored.sort((a, b) => b.v.implied - a.v.implied || (a.p.slug < b.p.slug ? -1 : 1));
  return scored.map((s, i) => ({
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
    age_days: s.v.age,
    implied_value_usd: s.v.implied,
    model: {
      base_multiple: s.v.baseMultiple,
      growth_pct: s.v.growthPct,
      growth_multiplier: round4(s.v.growthMult),
      maturity_multiplier: round4(s.v.maturityMult),
      breadth_multiplier: round4(s.v.breadthMult),
      size_multiplier: round4(s.v.sizeMult),
      age_days: s.v.age,
    },
    farm_steps: farmSteps(s.p, s.v.age).map(stepText),
  }));
}

/** One farm step as a single line: the action, then its cost, then its time. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Repeat weekly while the position is open.`;
  return s;
}

/** The chain a plan names first: the protocol's first listed chain, or a neutral phrase. */
function firstChain(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'the protocol\u2019s home chain';
}

/** Working capital for one farm position, scaled to the protocol's own depth. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 2_000_000_000) return 300;
  if (p.tvl_usd >= 500_000_000) return 200;
  if (p.tvl_usd >= 100_000_000) return 120;
  if (p.tvl_usd >= 25_000_000) return 75;
  return 40;
}

/** Days a position should stay open, from the protocol's age: younger launches reward patience. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 35;
  if (age < 120) return 75;
  if (age < 300) return 50;
  return 35;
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
  if (c.includes('yield')) return `Deposit $${capital} into ${name}\u2019s main vault on ${chain} and keep the vault shares.`;
  if (c.includes('rwa')) return `Buy $${capital} of ${name}\u2019s tokenised yield asset on ${chain} and hold it in the farming wallet.`;
  if (c.includes('prediction')) return `Fund the wallet with $${capital} and take one position in a liquid market on ${name}.`;
  if (c.includes('insurance')) return `Purchase $${capital} of coverage from ${name} on ${chain} and keep the policy active.`;
  if (c.includes('stable')) return `Deposit $${capital} into ${name}\u2019s stable vault on ${chain} and hold the shares.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/**
 * A five-step farm plan built from the protocol's own record — category, first chain, TVL band
 * and age — so every row's plan fits the protocol it belongs to and no plan is copied by hand.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = firstChain(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  return [
    {
      text: `Set up one dedicated farming wallet, fund it from your main wallet, and store the recovery phrase on paper, never in a screenshot or a cloud note.`,
      cost: 'one small transfer fee, under $2 on most chains',
      time: '10 minutes',
    },
    {
      text: openingAction(p, capital, chain),
      cost: `$${capital} of working capital plus roughly $${capital >= 200 ? 10 : 5} of gas and fees`,
      time: '20 minutes',
    },
    {
      text: `Return twice a week and make one real action each visit — a top-up, a borrow-and-repay, a swap or a claim — so the wallet reads as an active user, not a one-off.`,
      cost: 'about $2 of gas per visit',
      time: '10 minutes per visit',
    },
    {
      text: `Keep the position open at least ${hold} days and check the protocol\u2019s official points or rewards page once a week; only ever follow links that page itself publishes.`,
      cost: `the $${capital} stays deployed; checking costs nothing`,
      time: `${hold} days, with a 5-minute weekly check`,
    },
    {
      text: `Log every action with its date and transaction hash in a simple farm diary, and unwind the position only after a snapshot or season end the protocol announces.`,
      cost: 'nothing',
      time: '5 minutes per entry',
    },
  ];
}

/** Live-token protocols for the dashboard's live view, biggest market cap first. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** A board row in the dashboard's shape. */
export function radarRow(row: BoardRow, watchlist: ReadonlySet<string>): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    base_multiple: row.model.base_multiple,
    growth_pct: row.model.growth_pct,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    breadth_multiplier: row.model.breadth_multiplier,
    size_multiplier: row.model.size_multiplier,
    watchlist: watchlist.has(row.slug),
    farm_steps: row.farm_steps,
  };
}

/** Board plus live set plus model: everything the dashboard renders. */
export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot, model);
  const live = liveRows(snapshot);
  const watchlist = new Set(snapshot.watchlist);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    protocols_size: snapshot.protocols.length,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: board.filter((r) => !watchlist.has(r.slug)).length,
    live_size: live.length,
    rows: board.map((r) => radarRow(r, watchlist)),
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

/** Why this board fails the gate, or null when it passes: coverage, ranks, order, spread, plans. */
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
  }
  return null;
}

/** data.js: the dashboard's dataset as one script tag, no fetch, no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
