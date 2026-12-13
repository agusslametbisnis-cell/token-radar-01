# Token Launch Radar — joyboy-radar-4

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/agusslametbisnis-cell/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/agusslametbisnis-cell/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

A token launch radar built for make.fun's
[token-radar-01 bounty](https://make.fun/bounty/token-radar-01) by Akun 2
(@joyboy-akun2). It ranks pre-token protocols from a sealed DefiLlama snapshot by
implied launch value, scores each one's launch propensity, and gives every ranked
protocol a farm plan with an expected-value verdict.

## Run it

```
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json|directory>
```

Node 22.18+, standard library only, no install and no build step. The run trains
both models from the snapshot (about 15 seconds), then writes `board.json`,
`data.js`, `dashboard/`, `screenshots/` and `dossier.json` to the output
directory. Open `out/dashboard/index.html` (with `out/data.js` beside it) to read
the radar; the page is fully static and works offline. Fixed seeds throughout:
two runs write identical bytes.

## The models (fourth edition)

The board ranks **every eligible pre-token protocol** in the snapshot — the
watchlist rule's eligibility (no wrapped/staked/bridged products of a live token,
no exchanges, no versioned pools) without its TVL floor: 40 watchlist + 158 early
= 198 rows on this snapshot, with above-floor protocols the watchlist left out
flagged. The other 560 protocols are accounted for in a coverage funnel on the
dashboard: 416 live-token (shown apart at market value, all of them) and 144
excluded with reasons. 40 + 158 + 416 + 144 = 758, the whole snapshot.

Two ensembles are trained in `main.ts` from the snapshot alone (`lib/ml.ts`):

- **Odds model** — P(protocol already records a token: `gecko_id` or `symbol`
  set; 416 of 758 on this snapshot). The snapshot carries no launch dates, so
  this is a *propensity proxy*, labelled as such everywhere it appears, not a
  launch forecast. Unchanged from radar-3: L2 logistic regression blended with
  extra-trees over aggressive features (log-TVL polynomial, age, 7d momentum,
  chain breadth and per-chain launched-rates, name shape and keywords, TVL/age
  ranks inside the category, category and first-chain one-hots) plus group
  target encodings — category, brand, brand-pair, strip-version, slug-head,
  first-chain, category×first-chain, chain-pair — at three smoothing
  strengths, computed **leave-one-out on training rows** so no protocol ever
  sees its own label through its encoding. That anti-leak step is what makes
  brand/category encodings honest on a table this small. Blend weight chosen
  out-of-fold by Brier, then Platt-calibrated.
- **Pricing model** — log market cap fitted on the 119 live protocols with
  positive mcap and TVL outside exchanges; implied value is its exponentiated
  prediction for a pre-token row. Rebuilt in radar-4 around the reported
  metric, median |log error|: the linear member is a **pinball (quantile)
  regression** fitted by iteratively reweighted ridge (λ=40, τ=0.42), because
  radar-3's squared-error ridge let a few extreme mcap/TVL ratios (0.0003× to
  400× among live protocols) drag the whole surface. It reads base features
  without group encodings and without first-chain one-hots — on 119 rows those
  columns memorised more than they generalised, which the out-of-fold sweep
  showed plainly. The extra-trees member predicts **log(mcap/TVL)** with log
  TVL added back exactly, so the trees split on the multiple, not on scale.
  Blend weight (0.75 pinball on this snapshot) is the grid point with the
  smallest out-of-fold median absolute log error.

Gradient boosting is deliberately absent: on ~500 rows it overfits, randomised
trees plus a linear model generalise better.

### Validation, printed on the dashboard exactly as computed

| Check | Odds AUC | Odds Brier | Pricing typical miss |
|---|---|---|---|
| 5-fold out-of-fold (all rows, encodings refit per fold) | **0.851** | **0.156** | **×2.33** median |
| Slug-hash 70/30 held-out | 0.821 (n=234) | 0.174 | ×4.60 (n=37) |
| Walk-forward: oldest 70% by listing date → newest 30% | 0.837 (n=194) | 0.158 | ×3.04 (n=27 dated pricing rows) |

Pricing hyper-parameters were selected on the 5-fold out-of-fold split; the
held-out and walk-forward pricing misses are worse and are printed as computed,
not hidden behind the headline. Every row's p10–p90 range applies the pricing
model's out-of-fold residual deciles to its point value; held-out interval
coverage is 68% against 80% nominal (25 of 37). Market cap per TVL dollar is
wildly dispersed among live protocols, so the range — not the point value — is
the claim.

### Farm verdicts

Launch probability for the farm horizon is the odds model scaled by 0.6 and
clamped, stated on the dashboard. Expected value assumes an airdrop pool of 5%
of implied value shared pro-rata against an effective farming crowd of 1% of
TVL, with gas and hours counted: FARM ≥ $15/h, WATCH $5–15/h, SKIP below —
sortable and filterable, as is launch odds. On this snapshot at the stated
capital: 1 FARM, 5 WATCH, 192 SKIP; the best is Abstract at $16.09/h (odds 43%).
Most farms are not worth the hours at these odds, and the board says which few
come closest instead of inventing a FARM.

The dashboard leads with the validation evidence and funnel, then the board
(implied value with p10–p90 range, launch odds and farm $/h per row), a detail
view with the model breakdown and farm economics, filters (search, category,
chain, TVL, segment, verdict), sorting including launch odds and farm $/hour,
all 416 live tokens at market value, and a sandbox that re-ranks in the browser
under implied-value and launch-probability scales without touching board.json.

## Layout

- `main.ts` — entry point: snapshot in, outputs out, dossier last.
- `lib/model.ts` — board builder, farm plans, funnel, gate check, validation.
- `lib/ml.ts` — feature builder, leave-one-out encodings, logistic/ridge,
  pinball regression, extra-trees, out-of-fold ensemble blending and
  calibration.
- `dashboard/` — the static page (`index.html`, `app.css`, `app.js`).
- `screenshots/` — the board, a detail view, and an odds-sorted view.
- `vendor/makefun-board.ts` — make.fun's dossier library, vendored per the kit.

## License

MIT — see `LICENSE`.
