# Token Launch Radar — joyboy-radar-2

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/agusslametbisnis-cell/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/agusslametbisnis-cell/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A token launch radar built for make.fun's
[token-radar-01 bounty](https://make.fun/bounty/token-radar-01) by Akun 2
(@joyboy-akun2). It ranks pre-token protocols from a sealed DefiLlama snapshot by
implied launch value, and gives every ranked protocol a farm plan.

## Run it

```
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json|directory>
```

Node 22.18+, standard library only, no install and no build step. The run writes
`board.json`, `data.js`, `dashboard/`, `screenshots/` and `dossier.json` to the
output directory. Open `out/dashboard/index.html` (with `out/data.js` beside it)
to read the radar; the page is fully static and works offline.

## The model (second edition)

The board ranks **every eligible pre-token protocol** in the snapshot — the
watchlist rule's eligibility (no wrapped/staked/bridged products of a live token,
no exchanges, no versioned pools) without its TVL floor: 40 watchlist + 158 early
= 198 rows on this snapshot, with above-floor protocols the watchlist left out
flagged. The other 560 protocols are accounted for in a coverage funnel on the
dashboard: 416 live-token (shown apart at market value, all of them) and 144
excluded with reasons. 40 + 158 + 416 + 144 = 758, the whole snapshot.

```
implied = TVL × calibrated category multiple × growth × maturity × breadth × size
```

- **Calibrated category multiple** — fitted from the snapshot's own live protocols
  (positive mcap and TVL, exchanges excluded, n=119): mcap/TVL winsorised at the
  5th/95th percentile, per-category median log-ratio shrunk toward the global
  median (×0.246) with weight n/(n+8). No hand-picked table; a category with one
  live member (Risk Curators, ×0.325) is mostly the global median and says n=1.
- **Held-out validation, printed on the dashboard** — fitted on 82 live protocols,
  scored on 37 held out by slug hash: median |log error| 1.897 (typical miss
  ×6.7), bootstrap interval coverage 57% (80% nominal), AUC 0.509 / Brier 0.271
  for "mcap/TVL above the training median". Market cap per TVL dollar is wildly
  dispersed, so every row carries a **p10–p90 bootstrap range** (500 seeded
  replicates: resample calibration set, refit, rescore, add a resampled residual)
  and the range — not the point value — is the claim.
- **Growth** — 7-day TVL change clamped to [−50%, +100%], weight 0.60.
- **Maturity** — 0.55 rising to 1.05 over 1,460 days of listed age.
- **Breadth / size** — +3% per extra chain up to 7; ×1.08/1.05/1.02 at
  TVL ≥ $1B/$250M/$50M. Missing 7d change or listing date is flagged per row.
- **Farm verdicts in $/hour** — each plan states expected value under explicit
  assumptions (airdrop pool 5% of implied value, pro-rata against an effective
  crowd of 1% of TVL, per-row launch probability, gas and hours counted):
  FARM ≥ $15/h, WATCH $5–15/h, SKIP below — sortable and filterable. On this
  snapshot: 3 FARM, 9 WATCH, 186 SKIP at the stated capital. Most farms are not
  worth the hours, and the board says which few are.

The dashboard leads with the validation evidence and funnel, then the board
(implied value with p10–p90 range and farm $/h per row), a detail view with the
factor breakdown and farm economics, filters (search, category, chain, TVL,
segment, verdict), sorting including farm $/hour, all 416 live tokens at market
value, and a sandbox that re-ranks in the browser without touching board.json.

## Layout

- `main.ts` — entry point: snapshot in, outputs out, dossier last.
- `lib/model.ts` — the scoring model, board builder, farm plans, gate check.
- `dashboard/` — the static page (`index.html`, `app.css`, `app.js`).
- `screenshots/` — the board, a detail view, and a filtered view.
- `vendor/makefun-board.ts` — make.fun's dossier library, vendored per the kit.

## License

MIT — see `LICENSE`.
