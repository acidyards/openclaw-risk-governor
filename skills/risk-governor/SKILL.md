---
name: risk-governor
description: Add daily and weekly loss limits and a kill switch to an automated or paper trading or betting agent. The governor reads finished trades from a JSON or JSONL ledger, and while a stop is active new trades go to a shadow ledger instead of stopping the worker. Alerts go to Telegram. Use it when a user wants stop-losses, a "stop for today after N losses" rule or a strategy kill switch for an OpenClaw automation.
version: 0.1.0
metadata:
  openclaw:
    emoji: "🛑"
    os: ["darwin", "linux"]
    requires:
      bins: ["node"]
    envVars:
      - name: RISK_GOVERNOR_CONFIG
        required: false
        description: Path to governor.json when --config is not passed.
      - name: OPENCLAW_BIN
        required: false
        description: openclaw CLI used for Telegram alerts when no outbox is configured.
      - name: NOTIFY_DRY_RUN
        required: false
        description: Set to 1 to print alerts instead of sending them.
    homepage: https://github.com/acidyards/openclaw-risk-governor
---

# Risk governor (stop-losses and kill switch for trading agents)

Use this skill when an automation opens trades, bets or orders and the user wants hard limits that do not depend on the model's judgement. The governor is a plain Node script with no dependencies. Run it every minute from the same scheduler as the rest of the automation. Do **not** run it as an LLM cron job.

## What it enforces

| Stop | Triggers when | Clears |
|---|---|---|
| `day` | today's P/L ≤ `limits.dayLoss`, **or** the last `dayConsecutiveLosses` trades today were all losses | automatically at local midnight (`timezone`) |
| `week` | P/L since Monday 00:00 local ≤ `limits.weekLoss` | only with `reset --scope week` |
| `kill` | over the last `killWindow` trades: ROI < `killRoi`, **or** hit rate < average break-even (1/odds) − `killHitMarginPp` points | only with `reset --scope kill` |

Set any limit to `null` or leave it out to turn it off. Only trades **created after** the governor was deployed, or after the last reset of that scope, count. Trades with a non-empty `shadow_tags` array never count.

## Design: shadow, not halt

The governor does not kill the worker. The worker checks before each new trade:

```js
import { isStopped, activeStops } from "./risk_governor.mjs";
const scopes = activeStops("state/risk-governor/state.json", "Europe/Moscow");
// paper trading: still run the trade but tag it, so you can see what the stop saved or cost
trade.shadow_tags = scopes.length ? ["SHADOW_STOPPER"] : [];
// live money: skip instead
if (scopes.length) return skip("risk stop active: " + scopes.join(","));
```

Or from a shell: `node risk_governor.mjs check --config governor.json`. Exit code 0 means trade, 10 means stopped.

`activeStops` is **fail-open**: a missing or corrupt state file returns no stops, so a governor bug cannot silently halt a paper strategy. For real money, flip it so that an error counts as stopped.

## Setup steps

1. Ask the user where finished trades are stored: a folder of JSON files, one per trade, or a JSONL file. Ask which field holds status, profit, stake, odds, created and resolved time. Nested fields use dot paths like `financials.profit`.
2. Copy `templates/governor.example.json` next to the scripts and fill in `ledger`, `limits`, `timezone` (an IANA name such as `Europe/Moscow` or `America/New_York`), `currency` and `notify`.
   - `notify.outbox` hands alerts to `notify.mjs` from the [telegram-signal-pipeline](https://github.com/acidyards/openclaw-telegram-triggers) skill, which sends each one exactly once. Without an outbox, the governor calls `openclaw message send` directly and keeps failed alerts for the next run.
   - Relative paths are resolved from the config file's folder.
3. Dry run: `NOTIFY_DRY_RUN=1 node risk_governor.mjs evaluate --config governor.json`, then `node risk_governor.mjs status --config governor.json`. Check that `last_evaluation.day.pl` matches the user's own numbers for today.
4. Add `node risk_governor.mjs evaluate --config governor.json` as a step of the scheduled tick, before the worker step.
5. Wire the worker as shown above. Add shadow tagging first, and test that tagged trades are left out of the main P/L.
6. Optional: expose `/risk_status` in Telegram without the LLM through the telegram-triggers plugin, with `argv: ["$NODE", "risk_governor.mjs", "status", "--config", "governor.json", "--notify"]`. Keep resets manual on the machine.

## Choosing limits

- Express limits in units of the base stake R. A sensible starting point for a flat-stake strategy: day = −2R, or 2 full losses in a row; week = −5R; kill window = 30 trades, ROI < −10%.
- The kill switch's hit-rate rule compares the real win rate with the bookmaker's implied break-even (the mean of 1/odds). A strategy that wins less often than the odds imply has no edge, however good the run looked.
- Warn the user that limits picked after looking at past results overfit. Decide them before going live and write them down.

## Files

- `state/risk-governor/state.json`: active stops, resets, `deployed_at`, the last evaluation and pending alerts. It is written atomically.
- `state/risk-governor/events.jsonl`: `DEPLOYED`, `STOP_TRIGGERED`, `STOP_EXPIRED`, `STOP_RESET` and notification results.

## Commands

```bash
node risk_governor.mjs evaluate --config governor.json            # every tick
node risk_governor.mjs status   --config governor.json [--notify] # read-only summary
node risk_governor.mjs check    --config governor.json            # exit 0 trade / 10 stopped
node risk_governor.mjs reset    --config governor.json --scope day|week|kill|all
```
