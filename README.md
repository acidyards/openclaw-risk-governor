# openclaw-risk-governor

[Русская версия](README.ru.md)

**Daily and weekly loss limits and a strategy kill switch for automated or paper trading and betting agents, enforced by code rather than by the model.**

| Stop | Triggers | Clears |
|---|---|---|
| day | day P/L ≤ limit, or N losses in a row today | automatically at local midnight |
| week | P/L since Monday ≤ limit | manual reset |
| kill | last N trades: ROI < limit, or hit rate below the odds-implied break-even minus a margin | manual reset |

While a stop is active, your worker keeps going but tags new trades as **shadow**, so they are left out of the main P/L and you can see what the stop saved or cost. For real money, skip the trade instead. Alerts go to Telegram through `openclaw message send`, or exactly once through the outbox of [openclaw-telegram-triggers](https://github.com/acidyards/openclaw-telegram-triggers).

```bash
node skills/risk-governor/scripts/risk_governor.mjs evaluate --config governor.json   # every tick
node skills/risk-governor/scripts/risk_governor.mjs check --config governor.json      # exit 0 trade / 10 stopped
node skills/risk-governor/scripts/risk_governor.mjs reset --config governor.json --scope week
```

- Works with any ledger: a folder of JSON files or a JSONL file, with field names mapped by dot paths.
- Uses time zones correctly (IANA names, DST-safe midnight and week start).
- Only trades created after deployment, or after the last reset of that scope, count.
- Node 22+, no dependencies. Config template: [governor.example.json](skills/risk-governor/templates/governor.example.json). Agent instructions: [SKILL.md](skills/risk-governor/SKILL.md).

```bash
node --test tests/*.test.mjs   # 6 tests
```

Extracted from a production paper-trading agent, where it runs every minute next to the strategy worker.

## More OpenClaw tools

- [openclaw-telegram-triggers](https://github.com/acidyards/openclaw-telegram-triggers): run scripts on Telegram channel messages and slash commands with zero LLM tokens
- [openclaw-browser-maintenance](https://github.com/acidyards/openclaw-browser-maintenance): scheduled, job-safe restart and cleanup of the OpenClaw browser
- [openclaw-risk-governor](https://github.com/acidyards/openclaw-risk-governor): daily and weekly loss limits and a kill switch for trading and betting agents
- [openclaw-token-audit](https://github.com/acidyards/openclaw-token-audit): find what makes an idle agent spend tokens
- [openclaw-mac-mini-server](https://github.com/acidyards/openclaw-mac-mini-server): health check for a Mac that runs OpenClaw 24/7

## License

[MIT-0](LICENSE)
