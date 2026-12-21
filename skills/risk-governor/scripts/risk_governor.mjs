#!/usr/bin/env node
// Risk governor ("stopper") for automated or paper trading / betting.
//
// It reads finished trades from a ledger and keeps three independent stops:
//   day   - daily P/L <= limit, or N full losses in a row today. Clears itself at local midnight.
//   week  - P/L since Monday (local time) <= limit. Cleared only by a manual reset.
//   kill  - over the last N trades: ROI < limit, or hit rate below the odds-implied
//           break-even minus a margin. Cleared only by a manual reset.
//
// The governor never stops your worker. Your worker asks `isStopped()` (or runs
// `risk_governor.mjs check`) before opening a new trade, and while a stop is active
// it either skips the trade or keeps running it in a *shadow* ledger, so you still
// see what the strategy would have done. Trades created before `deployed_at`
// (or before a reset of that scope) are ignored.
//
// Usage:
//   node risk_governor.mjs evaluate --config governor.json   (every tick)
//   node risk_governor.mjs status   --config governor.json [--notify]
//   node risk_governor.mjs check    --config governor.json   (exit 0 = trade, 10 = stopped)
//   node risk_governor.mjs reset    --config governor.json --scope day|week|kill|all
//
// See ../templates/governor.example.json for the config format.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const SCOPES = ["day", "week", "kill"];
export const STOPPED_EXIT_CODE = 10;

// ---------------------------------------------------------------------------
// Config and helpers
// ---------------------------------------------------------------------------

export function loadConfig(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const base = path.dirname(path.resolve(file));
  const abs = (p) => (p ? (path.isAbsolute(p) ? p : path.resolve(base, p)) : null);
  const ledger = raw.ledger ?? {};
  const limits = raw.limits ?? {};
  const config = {
    stateDir: abs(raw.stateDir ?? "state/risk-governor"),
    timezone: raw.timezone ?? "UTC",
    currency: raw.currency ?? "",
    ledger: {
      dir: abs(ledger.dir),
      file: abs(ledger.file),
      fields: {
        status: "status",
        profit: "profit",
        stake: "stake",
        createdAt: "created_at",
        resolvedAt: "resolved_at",
        odds: "odds",
        shadowTags: "shadow_tags",
        ...(ledger.fields ?? {}),
      },
      terminalStatuses: ledger.terminalStatuses ?? ["WIN", "LOSS"],
      winStatus: ledger.winStatus ?? "WIN",
      lossStatus: ledger.lossStatus ?? "LOSS",
    },
    limits: {
      dayLoss: num(limits.dayLoss),
      dayConsecutiveLosses: num(limits.dayConsecutiveLosses),
      weekLoss: num(limits.weekLoss),
      killWindow: num(limits.killWindow),
      killRoi: num(limits.killRoi),
      killHitMarginPp: num(limits.killHitMarginPp),
    },
    notify: raw.notify ?? null,
  };
  if (!config.ledger.dir && !config.ledger.file) throw new Error("config.ledger.dir or config.ledger.file is required");
  return config;
}

function num(v) {
  return v === undefined || v === null || v === "" ? null : Number(v);
}

function get(obj, dotted) {
  return String(dotted)
    .split(".")
    .reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** YYYY-MM-DD of `ms` in `timeZone`. */
export function localDate(ms, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/** UTC ms of 00:00 local time on `date` (YYYY-MM-DD) in `timeZone`. DST-safe. */
export function localMidnightMs(date, timeZone) {
  const guess = Date.parse(`${date}T00:00:00Z`);
  let ms = guess;
  for (let i = 0; i < 3; i += 1) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
        .formatToParts(new Date(ms))
        .map((p) => [p.type, p.value]),
    );
    const asUtc = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
    ms += guess - asUtc;
  }
  return ms;
}

/** Monday (local) of the week containing `ms`, as YYYY-MM-DD. */
export function localWeekStart(ms, timeZone) {
  const today = localDate(ms, timeZone);
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

export function readLedger(config) {
  const { dir, file, fields, terminalStatuses } = config.ledger;
  const records = [];
  if (dir && fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) if (name.endsWith(".json")) records.push(readJson(path.join(dir, name)));
  }
  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // skip broken line
      }
    }
  }
  const terminal = new Set(terminalStatuses);
  const rows = [];
  for (const r of records) {
    if (!r || !terminal.has(String(get(r, fields.status)))) continue;
    const tags = get(r, fields.shadowTags);
    if (Array.isArray(tags) && tags.length > 0) continue; // shadow trades never count
    const created = Date.parse(get(r, fields.createdAt) ?? "");
    const resolved = Date.parse(get(r, fields.resolvedAt) ?? "");
    if (!Number.isFinite(created) || !Number.isFinite(resolved)) continue;
    rows.push({
      status: String(get(r, fields.status)),
      created,
      resolved,
      profit: Number(get(r, fields.profit) ?? 0),
      stake: Number(get(r, fields.stake) ?? 0),
      odds: Number(get(r, fields.odds) ?? NaN),
    });
  }
  return rows.sort((a, b) => a.resolved - b.resolved);
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

const statePath = (config) => path.join(config.stateDir, "state.json");
const eventsPath = (config) => path.join(config.stateDir, "events.jsonl");

export function loadState(config, now = Date.now()) {
  const state = readJson(statePath(config), null) ?? {
    schema_version: 1,
    deployed_at: new Date(now).toISOString(),
    active_stops: { day: null, week: null, kill: null },
    resets: { day: null, week: null, kill: null },
    pending_notifications: [],
  };
  state.active_stops ??= { day: null, week: null, kill: null };
  state.resets ??= { day: null, week: null, kill: null };
  state.pending_notifications ??= [];
  return state;
}

function logEvent(config, event) {
  fs.mkdirSync(config.stateDir, { recursive: true });
  fs.appendFileSync(eventsPath(config), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
}

const money = (v, cur) => `${v > 0 ? "+" : ""}${Math.round(v * 100) / 100}${cur ? ` ${cur}` : ""}`;
const sum = (rows, key) => rows.reduce((acc, r) => acc + r[key], 0);

/** Pure evaluation: mutates `state`, returns notification texts. */
export function evaluate(config, state, rows, now = Date.now()) {
  const { limits, timezone: tz, currency: cur } = config;
  const notes = [];
  const since = (scope) => Math.max(Date.parse(state.deployed_at), Date.parse(state.resets[scope] ?? 0) || 0);
  const eligible = (scope) => rows.filter((r) => r.created >= since(scope));
  const today = localDate(now, tz);

  // day
  if (state.active_stops.day && state.active_stops.day.date !== today) {
    logEvent(config, { event: "STOP_EXPIRED", scope: "day", stop: state.active_stops.day });
    state.active_stops.day = null;
    notes.push(`🟢 Daily stop cleared (new day ${today}). New trades count again.`);
  }
  const dayStart = Math.max(localMidnightMs(today, tz), since("day"));
  const dayRows = eligible("day").filter((r) => r.resolved >= dayStart);
  const dayPl = sum(dayRows, "profit");
  const n = limits.dayConsecutiveLosses;
  const lastN = n ? dayRows.slice(-n) : [];
  const streak = Boolean(n) && lastN.length === n && lastN.every((r) => r.status === config.ledger.lossStatus);
  const dayHit = limits.dayLoss !== null && dayPl <= limits.dayLoss;
  if (!state.active_stops.day && (dayHit || streak)) {
    const reason = dayHit ? `day P/L ${money(dayPl, cur)} <= ${limits.dayLoss}` : `${n} losses in a row`;
    state.active_stops.day = { date: today, triggered_at: new Date(now).toISOString(), reason, pl: dayPl, trades: dayRows.length };
    logEvent(config, { event: "STOP_TRIGGERED", scope: "day", stop: state.active_stops.day });
    notes.push(`⛔ DAILY STOP: ${reason}. New trades go to shadow until 00:00 (${tz}).`);
  }

  // week
  const week = localWeekStart(now, tz);
  const weekStart = Math.max(localMidnightMs(week, tz), since("week"));
  const weekRows = eligible("week").filter((r) => r.resolved >= weekStart);
  const weekPl = sum(weekRows, "profit");
  if (!state.active_stops.week && limits.weekLoss !== null && weekPl <= limits.weekLoss) {
    const reason = `week P/L (since ${week}) ${money(weekPl, cur)} <= ${limits.weekLoss}`;
    state.active_stops.week = { week_start: week, triggered_at: new Date(now).toISOString(), reason, pl: weekPl, trades: weekRows.length };
    logEvent(config, { event: "STOP_TRIGGERED", scope: "week", stop: state.active_stops.week });
    notes.push(`⛔ WEEKLY STOP: ${reason}. Shadow until manual reset: risk_governor.mjs reset --scope week`);
  }

  // kill switch
  let kill = { n: 0, evaluated: false };
  if (limits.killWindow) {
    const window = eligible("kill").slice(-limits.killWindow);
    kill = { n: window.length, evaluated: window.length >= limits.killWindow };
    if (kill.evaluated) {
      const roi = sum(window, "profit") / Math.max(1e-9, sum(window, "stake"));
      const priced = window.filter((r) => Number.isFinite(r.odds) && r.odds > 1);
      const hit = priced.length ? priced.filter((r) => r.status === config.ledger.winStatus).length / priced.length : null;
      const breakeven = priced.length ? priced.reduce((a, r) => a + 1 / r.odds, 0) / priced.length : null;
      Object.assign(kill, { roi, hit_rate: hit, breakeven });
      const roiBad = limits.killRoi !== null && roi < limits.killRoi;
      const hitBad = limits.killHitMarginPp !== null && hit !== null && hit < breakeven - limits.killHitMarginPp / 100;
      if (!state.active_stops.kill && (roiBad || hitBad)) {
        const reason = roiBad
          ? `ROI of last ${window.length} trades ${(roi * 100).toFixed(1)}% < ${(limits.killRoi * 100).toFixed(1)}%`
          : `hit rate ${(hit * 100).toFixed(1)}% < break-even ${(breakeven * 100).toFixed(1)}% - ${limits.killHitMarginPp} pp`;
        state.active_stops.kill = { triggered_at: new Date(now).toISOString(), reason, ...kill };
        logEvent(config, { event: "STOP_TRIGGERED", scope: "kill", stop: state.active_stops.kill });
        notes.push(`⛔ KILL SWITCH: ${reason}. Strategy is in shadow until manual reset: risk_governor.mjs reset --scope kill`);
      }
    }
  }

  state.last_evaluation = {
    at: new Date(now).toISOString(),
    trades_since_deploy: rows.filter((r) => r.created >= Date.parse(state.deployed_at)).length,
    day: { date: today, trades: dayRows.length, pl: dayPl, streak_trigger: streak },
    week: { week_start: week, trades: weekRows.length, pl: weekPl },
    kill,
  };
  return notes;
}

/**
 * For workers: active stop scopes right now. Fail-open on purpose: a missing or
 * broken state file returns [] so a governor bug cannot silently halt trading.
 * Flip it (treat errors as stopped) if you trade real money.
 */
export function activeStops(stateFile, timeZone = "UTC", now = Date.now()) {
  try {
    const stops = JSON.parse(fs.readFileSync(stateFile, "utf8"))?.active_stops ?? {};
    const scopes = [];
    if (stops.day && stops.day.date === localDate(now, timeZone)) scopes.push("day");
    if (stops.week) scopes.push("week");
    if (stops.kill) scopes.push("kill");
    return scopes;
  } catch {
    return [];
  }
}

export const isStopped = (stateFile, timeZone, now) => activeStops(stateFile, timeZone, now).length > 0;

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

function flushNotifications(config, state) {
  if (!config.notify || state.pending_notifications.length === 0) {
    state.pending_notifications = config.notify ? state.pending_notifications : [];
    return 0;
  }
  const remaining = [];
  let sent = 0;
  for (const text of state.pending_notifications) {
    try {
      deliver(config.notify, text);
      sent += 1;
      logEvent(config, { event: "NOTIFICATION_SENT" });
    } catch (error) {
      remaining.push(text);
      logEvent(config, { event: "NOTIFICATION_FAILED", error: String(error.message).slice(0, 300) });
    }
  }
  state.pending_notifications = remaining;
  return sent;
}

function deliver(notify, text) {
  if (notify.outbox) {
    // Hand off to notify.mjs from the telegram-signal-pipeline skill (exactly-once sending).
    fs.mkdirSync(notify.outbox, { recursive: true });
    const key = `governor-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    writeAtomic(path.join(notify.outbox, `${key}.json`), { key, target: notify.target, text, channel: notify.channel ?? "telegram", silent: notify.silent ?? false });
    return;
  }
  const bin = notify.openclawBin || process.env.OPENCLAW_BIN || "openclaw";
  const args = ["message", "send", "--channel", notify.channel ?? "telegram", "--target", String(notify.target), "--message", text, "--json"];
  if (process.env.NOTIFY_DRY_RUN === "1") {
    console.error(`[dry-run] ${text}`);
    return;
  }
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: 60_000 });
  if (r.error || r.status !== 0) throw new Error(`openclaw message send failed: ${String(r.stderr || r.error?.message).slice(0, 300)}`);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main() {
  const [command = "evaluate", ...args] = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : null;
  };
  const configFile = opt("--config") ?? process.env.RISK_GOVERNOR_CONFIG;
  if (!configFile) {
    console.error("usage: risk_governor.mjs evaluate|status|check|reset --config governor.json [--scope day|week|kill|all] [--notify]");
    process.exit(2);
  }
  const config = loadConfig(configFile);
  const state = loadState(config);
  const firstRun = !fs.existsSync(statePath(config));

  if (command === "check") {
    const scopes = activeStops(statePath(config), config.timezone);
    console.log(JSON.stringify({ stopped: scopes.length > 0, scopes }));
    process.exit(scopes.length ? STOPPED_EXIT_CODE : 0);
  }

  if (command === "status") {
    const ev = state.last_evaluation ?? {};
    const active = Object.entries(state.active_stops).filter(([, v]) => v);
    const lines = [
      "ℹ️ Risk governor status",
      active.length ? active.map(([k, v]) => `⛔ ${k}: ${v.reason}`).join("\n") : "No active stops.",
      `Day ${ev.day?.date ?? "-"}: ${ev.day?.trades ?? 0} trades, P/L ${money(ev.day?.pl ?? 0, config.currency)} (limit ${config.limits.dayLoss ?? "off"})`,
      `Week from ${ev.week?.week_start ?? "-"}: ${ev.week?.trades ?? 0} trades, P/L ${money(ev.week?.pl ?? 0, config.currency)} (limit ${config.limits.weekLoss ?? "off"})`,
      `Kill switch window: ${ev.kill?.n ?? 0}/${config.limits.killWindow ?? "off"}`,
    ];
    if (args.includes("--notify")) {
      state.pending_notifications.push(lines.join("\n"));
      flushNotifications(config, state);
      writeAtomic(statePath(config), state);
    }
    console.log(JSON.stringify({ active_stops: state.active_stops, resets: state.resets, deployed_at: state.deployed_at, last_evaluation: state.last_evaluation }, null, 2));
    return;
  }

  if (command === "reset") {
    const scope = opt("--scope");
    const scopes = scope === "all" ? SCOPES : [scope];
    if (!scopes.every((s) => SCOPES.includes(s))) {
      console.error("usage: risk_governor.mjs reset --config <file> --scope day|week|kill|all");
      process.exit(2);
    }
    for (const s of scopes) {
      const previous = state.active_stops[s];
      state.active_stops[s] = null;
      state.resets[s] = new Date().toISOString();
      logEvent(config, { event: "STOP_RESET", scope: s, previous });
      state.pending_notifications.push(`🔄 ${s} stop reset manually${previous ? ` (was: ${previous.reason})` : " (was not active)"}. Counting starts again now.`);
    }
    const sent = flushNotifications(config, state);
    writeAtomic(statePath(config), state);
    console.log(JSON.stringify({ ok: true, reset: scopes, notifications_sent: sent }));
    return;
  }

  if (command !== "evaluate") {
    console.error(`unknown command ${command}`);
    process.exit(2);
  }
  const notes = evaluate(config, state, readLedger(config));
  if (firstRun) logEvent(config, { event: "DEPLOYED", deployed_at: state.deployed_at, limits: config.limits });
  state.pending_notifications.push(...notes);
  const sent = flushNotifications(config, state);
  writeAtomic(statePath(config), state);
  const active = Object.entries(state.active_stops).filter(([, v]) => v).map(([k]) => k);
  console.log(JSON.stringify({ at: new Date().toISOString(), step: "risk_governor", active_stops: active, notifications_sent: sent, pending: state.pending_notifications.length }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
