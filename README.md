# Token Launch Radar — joyboy-radar-1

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

## The model

Every watchlist slug is on the board, plus the 170 strongest pre-token protocols
below the watchlist floor (the early radar). Protocols that already have a token
are never scored; the dashboard shows them apart at market value.

```
implied = TVL × category base × growth × maturity × breadth × size
```

- **Category base** — a TVL multiple per category: 0.34 liquid staking, 0.30
  lending/CDP, 0.29 RWA, 0.27 DEX/yield, 0.24 derivatives, 0.21 bridges,
  0.25 default.
- **Growth** — 7-day TVL change clamped to [−50%, +100%], weight 0.60.
- **Maturity** — 0.55 rising to 1.05 over 1,460 days of listed age
  (unknown age counts as 270 days).
- **Breadth** — +3% per extra chain beyond the first, up to 7.
- **Size** — ×1.08 / 1.05 / 1.02 at TVL ≥ $1B / $250M / $50M.

The dashboard states the model, breaks every row's score into these factors,
and carries a sandbox that re-ranks the board in the browser with the base
scale and growth weight changed. Farm plans are generated from each protocol's
own record (category, first chain, TVL band, age) — five steps each, with a
cost and a time.

## Layout

- `main.ts` — entry point: snapshot in, outputs out, dossier last.
- `lib/model.ts` — the scoring model, board builder, farm plans, gate check.
- `dashboard/` — the static page (`index.html`, `app.css`, `app.js`).
- `screenshots/` — the board, a detail view, and a filtered view.
- `vendor/makefun-board.ts` — make.fun's dossier library, vendored per the kit.

## License

MIT — see `LICENSE`.
