// Northstar Momentum — live paper-trading bot for predicted-stocks-week-01.
//
// Strategy (designed with Devin, implemented and tested here):
//   Six liquid names, momentum-gated staged entry, flat every night.
//   - 09:45 ET: starter position 2% of equity in each name (12% gross).
//   - 10:00-14:30 ET: scale a name up to 10% only while it trades at least
//     +0.2% above its regular-session open (max 60% gross, cash otherwise).
//   - Trailing stop: exit a name for the day if it falls 1% from the highest
//     price observed while held.
//   - Portfolio stop: flatten everything if the day is down 0.6% from the
//     first equity reading of the day, or equity <= $98,500.
//   - 15:40 ET: flatten everything, every day. No overnight gap risk in the
//     daily splits that MPPM(gamma=10) scores.
// Scoring is MPPM(gamma=10) over five daily splits; two splits (Dec 23-24)
// are already flat, so variance control matters more than raw beta: exposure
// is only earned by names already moving up on the day.
//
// Venue: predicted.gg paper equities (no real money). predicted.gg serves no
// quotes, so prices come from Yahoo Finance's chart API (free, no key); a
// failed or stale feed skips the tick — the bot never trades blind.
// Every race order is tagged client_order_id "mf1.<commit8>.<n>" with a
// persisted, monotonically increasing n. Positions are reconciled from
// /v1/positions every tick, so a crash/restart cannot double-buy.
//
// Env: CT_API_KEY, RACE_COMMIT8 (8 hex of submitted commit),
//      PREDICTED_API_URL/CT_API_URL (default https://api.predicted.gg),
//      BOT_STATE_FILE (default ./bot-state.json beside this file),
//      POLL_INTERVAL_SEC (default 90), DRY_RUN=1, ONCE=1.

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SYMBOLS = ['SPY', 'QQQ', 'AAPL', 'MSFT', 'NVDA', 'AMZN'];
export const STARTER_FRAC = 0.02; // per name at 09:45 ET
export const FULL_FRAC = 0.10; // per name after momentum confirmation
export const MOMENTUM_GATE = 0.002; // +0.2% above session open
export const TRAIL_STOP = 0.01; // 1% from observed peak while held
export const DAY_STOP_FRAC = 0.006; // -0.6% day -> flat
export const EQUITY_FLOOR = 98500;
export const MAX_ORDER_FRAC = 0.24; // venue opening cap is 25% of equity
export const BAND_FRAC = 0.01; // no-trade band, fraction of equity
export const TRADE_DATES = new Set(['2026-12-28', '2026-12-29', '2026-12-30']);

const here = dirname(fileURLToPath(import.meta.url));

export function etParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  const hour = Number(p.hour) % 24;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: hour * 60 + Number(p.minute),
    seconds: Number(p.second),
  };
}

// Session phase for a trade date, in ET minutes since midnight.
export function phaseAt(et) {
  if (!TRADE_DATES.has(et.date)) return 'closed';
  const m = et.minutes;
  if (m < 9 * 60 + 35) return 'pre';
  if (m < 9 * 60 + 45) return 'warmup'; // observe opens, no orders yet
  if (m < 10 * 60) return 'starter';
  if (m < 14 * 60 + 30) return 'scale';
  if (m < 15 * 60 + 40) return 'hold';
  if (m < 15 * 60 + 55) return 'flatten';
  return 'closed';
}

export function loadState(path) {
  if (existsSync(path)) {
    try {
      const s = JSON.parse(readFileSync(path, 'utf8'));
      if (Number.isInteger(s.seq) && s.seq >= 0) return s;
    } catch { /* fall through to fresh state */ }
  }
  return { seq: 0, day: null };
}

export function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

function freshDay(date, equity) {
  return {
    date,
    startEquity: equity,
    stopped: [], // names exited by trailing stop today
    scaled: [], // names that earned the full weight today
    peak: {}, // highest observed price while held, per name
    halted: false, // portfolio stop tripped
  };
}

// Split a buy notional into chunks under the venue's 25%-of-equity cap.
export function splitNotional(notional, equity) {
  const cap = equity * MAX_ORDER_FRAC;
  const chunks = [];
  let left = notional;
  while (left > 0.01) {
    const chunk = Math.min(left, cap);
    chunks.push(Math.round(chunk * 100) / 100);
    left -= chunk;
  }
  return chunks;
}

// Decide target fraction for one name this tick.
export function targetFrac({ phase, price, open, stopped, scaled }) {
  if (phase === 'flatten' || stopped) return 0;
  if (phase === 'starter') return STARTER_FRAC;
  if (phase === 'scale' || phase === 'hold') {
    if (scaled) return FULL_FRAC;
    if (phase === 'scale' && open > 0 && price >= open * (1 + MOMENTUM_GATE)) return FULL_FRAC;
    return STARTER_FRAC;
  }
  return null; // warmup / pre / closed: no trading
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Yahoo 5-minute chart: last price + regular-session open (first bar open).
export async function fetchQuote(symbol, fetchImpl = fetch) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=1d`;
  const res = await fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const price = Number(result?.meta?.regularMarketPrice);
  const opens = result?.indicators?.quote?.[0]?.open ?? [];
  const open = Number(opens.find((v) => Number.isFinite(v) && v > 0));
  const marketTime = Number(result?.meta?.regularMarketTime);
  if (!(price > 0) || !(open > 0)) throw new Error(`Yahoo quote incomplete for ${symbol}`);
  return { symbol, price, open, marketTime };
}

function log(event, fields = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));
}

export async function tick(cfg, now = new Date()) {
  const et = etParts(now);
  const phase = phaseAt(et);
  if (phase === 'closed' || phase === 'pre' || phase === 'warmup') {
    log('idle', { et: et.date, minutes: et.minutes, phase });
    return { phase, orders: 0 };
  }

  const [account, posList] = await Promise.all([
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
    apiJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('account equity unavailable');

  const state = loadState(cfg.stateFile);
  if (!state.day || state.day.date !== et.date) state.day = freshDay(et.date, equity);
  const day = state.day;

  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty), qtyStr: String(p.qty) }]),
  );

  // Portfolio stop: cap the day's damage, then stay flat.
  if (!day.halted && phase !== 'flatten' &&
      (equity <= EQUITY_FLOOR || equity <= day.startEquity * (1 - DAY_STOP_FRAC))) {
    day.halted = true;
    log('portfolio_stop', { equity, startEquity: day.startEquity });
  }
  const effectivePhase = day.halted ? 'flatten' : phase;

  let orders = 0;
  const place = async (orderRequest) => {
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    saveState(cfg.stateFile, state); // persist seq before sending: never reuse
    const body = {
      client_order_id: clientOrderId, asset_class: 'stock', type: 'market', time_in_force: 'day',
      position_effect: orderRequest.side === 'buy' ? 'open' : 'close',
      ...orderRequest,
    };
    if (cfg.dryRun) {
      log('dry_run_order', body);
      orders += 1;
      return;
    }
    const accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    orders += 1;
    log('order', {
      ...body,
      orderId: accepted.order?.id ?? accepted.receipt?.order_id ?? null,
      status: accepted.order?.status ?? 'accepted',
      filledQty: accepted.order?.filled_qty ?? null,
    });
  };

  for (const symbol of SYMBOLS) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyStr: '0' };
    let quote;
    try {
      quote = await fetchQuote(symbol);
      // A stale feed must not drive entries; exits below do not need a price.
      if (quote.marketTime > 0 && now.getTime() / 1000 - quote.marketTime > 900) {
        throw new Error(`stale quote for ${symbol}`);
      }
    } catch (err) {
      log('quote_skip', { symbol, error: err.message });
      // Flatten / stopped exits sell the exact held qty and need no quote.
      if (pos.qty > 0 && (effectivePhase === 'flatten' || day.stopped.includes(symbol))) {
        await place({ symbol, side: 'sell', qty: pos.qtyStr });
        delete day.peak[symbol];
      }
      continue;
    }
    const heldValue = pos.qty * quote.price;

    if (pos.qty > 0) {
      day.peak[symbol] = Math.max(day.peak[symbol] ?? 0, quote.price);
      if (effectivePhase !== 'flatten' && !day.stopped.includes(symbol) &&
          quote.price <= day.peak[symbol] * (1 - TRAIL_STOP)) {
        day.stopped.push(symbol);
        log('trailing_stop', { symbol, price: quote.price, peak: day.peak[symbol] });
      }
    }

    const frac = targetFrac({
      phase: effectivePhase,
      price: quote.price,
      open: quote.open,
      stopped: day.stopped.includes(symbol),
      scaled: day.scaled.includes(symbol),
    });
    if (frac === null) continue;
    if (frac === FULL_FRAC && !day.scaled.includes(symbol)) {
      day.scaled.push(symbol);
      log('momentum_scale', { symbol, price: quote.price, open: quote.open });
    }

    const targetValue = equity * frac;
    const delta = targetValue - heldValue;
    if (frac === 0) {
      if (pos.qty > 0) {
        // Close with the exact qty string the venue reports.
        await place({ symbol, side: 'sell', qty: pos.qtyStr });
        delete day.peak[symbol];
      }
      continue;
    }
    if (Math.abs(delta) < equity * BAND_FRAC) continue;
    if (delta > 0) {
      for (const chunk of splitNotional(delta, equity)) {
        await place({ symbol, side: 'buy', notional: chunk.toFixed(2) });
      }
    } else if (pos.qty > 0) {
      const sellQty = Math.min(pos.qty, Math.abs(delta) / quote.price);
      if (sellQty > 0) await place({ symbol, side: 'sell', qty: sellQty.toFixed(6) });
    }
  }

  saveState(cfg.stateFile, state);
  log('tick_done', { et: et.date, phase: effectivePhase, equity, orders, seq: state.seq });
  return { phase: effectivePhase, orders };
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey,
    commit8,
    stateFile: process.env.BOT_STATE_FILE?.trim() || resolve(here, 'bot-state.json'),
    dryRun: process.env.DRY_RUN === '1',
  };
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '90'));
  log('start', { symbols: SYMBOLS, commit8, dryRun: cfg.dryRun, pollSec });
  for (;;) {
    try {
      await tick(cfg);
    } catch (err) {
      log('tick_error', { error: err.message });
    }
    if (process.env.ONCE === '1') break;
    const et = etParts();
    if (et.date > '2026-12-30' || (et.date === '2026-12-30' && et.minutes >= 16 * 60)) {
      log('window_done', { et: et.date, minutes: et.minutes });
      break;
    }
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
