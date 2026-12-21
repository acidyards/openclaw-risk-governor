import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { activeStops, evaluate, loadConfig, loadState, localDate, localMidnightMs, localWeekStart, readLedger } from "../skills/risk-governor/scripts/risk_governor.mjs";

const TZ = "Europe/Moscow";
const NOW = Date.parse("2026-12-23T12:00:00Z"); // Wednesday, 15:00 MSK

async function setup(trades, limits) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gov-"));
  await mkdir(path.join(dir, "trades"));
  for (const [i, t] of trades.entries()) await writeFile(path.join(dir, "trades", `${i}.json`), JSON.stringify(t));
  const cfgFile = path.join(dir, "governor.json");
  await writeFile(cfgFile, JSON.stringify({ stateDir: "state", timezone: TZ, ledger: { dir: "trades", fields: { profit: "pnl", stake: "stake", odds: "odds" } }, limits }));
  const config = loadConfig(cfgFile);
  const state = loadState(config, Date.parse("2026-12-01T00:00:00Z"));
  return { config, state, rows: readLedger(config) };
}

const trade = (status, pnl, at, extra = {}) => ({ status, pnl, stake: 10, odds: 2, created_at: at, resolved_at: at, ...extra });

test("time helpers are timezone-correct", () => {
  assert.equal(localDate(Date.parse("2026-12-22T21:30:00Z"), TZ), "2026-12-23"); // 00:30 MSK
  assert.equal(new Date(localMidnightMs("2026-12-23", TZ)).toISOString(), "2026-12-22T21:00:00.000Z");
  assert.equal(localWeekStart(NOW, TZ), "2026-12-21");
  assert.equal(new Date(localMidnightMs("2026-03-29", "Europe/Berlin")).toISOString(), "2026-03-28T23:00:00.000Z"); // DST day
});

test("day stop on loss limit, ignores shadow trades and old trades", async () => {
  const { config, state, rows } = await setup(
    [
      trade("LOSS", -100, "2026-12-23T08:00:00Z"),
      trade("WIN", 10, "2026-12-23T09:00:00Z"),
      trade("LOSS", -60, "2026-12-23T10:00:00Z"),
      trade("LOSS", -500, "2026-12-23T10:30:00Z", { shadow_tags: ["SHADOW_STOPPER"] }),
      trade("LOSS", -500, "2026-11-20T10:30:00Z"),
    ],
    { dayLoss: -140 },
  );
  const notes = evaluate(config, state, rows, NOW);
  assert.ok(state.active_stops.day);
  assert.equal(state.last_evaluation.day.pl, -150);
  assert.equal(notes.length, 1);
});

test("day stop on consecutive losses, expires next day", async () => {
  const { config, state, rows } = await setup(
    [trade("WIN", 10, "2026-12-23T07:00:00Z"), trade("LOSS", -10, "2026-12-23T08:00:00Z"), trade("LOSS", -10, "2026-12-23T09:00:00Z")],
    { dayConsecutiveLosses: 2 },
  );
  evaluate(config, state, rows, NOW);
  assert.equal(state.active_stops.day?.date, "2026-12-23");
  const notes = evaluate(config, state, rows, NOW + 24 * 3600_000);
  assert.equal(state.active_stops.day, null);
  assert.match(notes[0], /cleared/);
});

test("week stop stays until reset; kill switch on ROI and on hit rate", async () => {
  const losses = Array.from({ length: 30 }, (_, i) => trade(i % 3 === 0 ? "WIN" : "LOSS", i % 3 === 0 ? 10 : -10, `2026-12-${String(2 + (i % 20)).padStart(2, "0")}T10:00:00Z`));
  const { config, state, rows } = await setup(losses, { weekLoss: -50, killWindow: 30, killRoi: -0.1, killHitMarginPp: 5 });
  evaluate(config, state, rows, NOW);
  assert.ok(state.active_stops.kill, "ROI -33% triggers kill");
  assert.match(state.active_stops.kill.reason, /ROI/);
});

test("hit-rate kill without ROI limit", async () => {
  const t = Array.from({ length: 10 }, (_, i) => trade(i < 3 ? "WIN" : "LOSS", i < 3 ? 10 : -10, `2026-12-1${i}T10:00:00Z`));
  const { config, state, rows } = await setup(t, { killWindow: 10, killHitMarginPp: 5 });
  evaluate(config, state, rows, NOW);
  assert.match(state.active_stops.kill.reason, /hit rate 30.0% < break-even 50.0%/);
});

test("activeStops is fail-open and respects day date", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gov-"));
  assert.deepEqual(activeStops(path.join(dir, "missing.json"), TZ, NOW), []);
  const f = path.join(dir, "state.json");
  await writeFile(f, JSON.stringify({ active_stops: { day: { date: "2026-12-22" }, week: { reason: "x" }, kill: null } }));
  assert.deepEqual(activeStops(f, TZ, NOW), ["week"]);
});
