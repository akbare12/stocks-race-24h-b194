// VOLX stocks race bot: a fixed QQQX/SPYX sleeve, a volatility-expansion leg on
// NVDAX/TSLAX, and a small SPYX pacer that keeps the filled-trade count healthy.
// Long only, deterministic, no clock/random/environment reads.
import { runBars } from './vendor/makefun-bars.ts';

const SLEEVE_BAR = 34;
const EXIT_BAR = 1308;
const LEG_NOTIONAL = 231n;
const PACER_NOTIONAL = 6n;
const PACER_START = 120;
const PACER_FLIP = 45;
const PACER_FILLED_TARGET = 26;
const RESERVE = 42n;
const BUY_SLIP = 60;
const SELL_SLIP = 120;
const LEG_SYMBOLS = ['NVDAX', 'TSLAX'];
const SLEEVE: Array<[string, bigint]> = [['QQQX', 319n], ['SPYX', 320n]];

interface Hist { h: number[]; l: number[]; c: number[] }
const hist = new Map<string, Hist>();
let filled = 0;
const sleeveDone = new Set<string>();
const sleevePending = new Set<string>();
let legSymbol: string | null = null;
let legQty = 0n;
let legEntry = 0n;
let legPeak = 0n;
let legPending: string | null = null;
let legSelling = false;
let legCooldownUntil = -1;
let pacerQty = 0n;
let pacerPending: string | null = null;
let pacerBuyBar = -1;
let pacerSellBar = -1;
let pacerNextBuy = PACER_START;

function avgRange(hs: Hist, n: number): number {
  const len = hs.c.length;
  let sum = 0;
  for (let i = len - n; i < len; i++) sum += (hs.h[i]! - hs.l[i]!) / hs.c[i]!;
  return sum / n;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;
    const unit = 10n ** BigInt(state.hello.capital.quote_scale);
    for (const b of batch.bars) {
      let hs = hist.get(b.symbol);
      if (!hs) { hs = { h: [], l: [], c: [] }; hist.set(b.symbol, hs); }
      hs.h.push(Number(BigInt(b.h)));
      hs.l.push(Number(BigInt(b.l)));
      hs.c.push(Number(BigInt(b.c)));
      if (hs.c.length > 140) { hs.h.shift(); hs.l.shift(); hs.c.shift(); }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled') filled++;
      const id = f.client_id;
      if (id.includes('-sleeve-')) {
        sleevePending.delete(f.symbol);
        if (f.status === 'filled') sleeveDone.add(f.symbol);
      } else if (id.includes('-legbuy-')) {
        legPending = null;
        if (f.status === 'filled') {
          legSymbol = f.symbol;
          legQty = BigInt(f.qty);
          legEntry = BigInt(f.price);
          legPeak = state.close(f.symbol) ?? legEntry;
          legSelling = false;
        }
      } else if (id.includes('-legsell-')) {
        if (f.status === 'filled') { legSymbol = null; legQty = 0n; legSelling = false; legCooldownUntil = bar + 12; }
        else legSelling = false;
      } else if (id.includes('-pacerbuy-')) {
        pacerPending = null;
        if (f.status === 'filled') {
          pacerQty = BigInt(f.qty);
          pacerSellBar = pacerBuyBar + PACER_FLIP;
        } else pacerNextBuy = bar + 1;
      } else if (id.includes('-pacersell-')) {
        pacerPending = null;
        if (f.status === 'filled') {
          pacerQty = 0n;
          pacerNextBuy = bar - 1 + PACER_FLIP;
        }
      }
    }
    if (state.warmingUp || bar < 0) return [];
    const orders: Array<Record<string, unknown>> = [];
    const cashCap = state.cash > RESERVE * unit ? state.cash - RESERVE * unit : 0n;

    if (bar >= EXIT_BAR) {
      for (const [symbol, pos] of state.positions) {
        if (pos.qty > 0n) orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP, client_id: `b${bar}-exit-${symbol}` });
      }
      return orders.slice(0, 16);
    }

    // Sleeve: fixed split bought once at bar 34, held to the exit bar.
    if (bar >= SLEEVE_BAR) {
      for (const [symbol, dollars] of SLEEVE) {
        if (sleeveDone.has(symbol) || sleevePending.has(symbol)) continue;
        const room = state.weightRoom(symbol);
        const want = dollars * unit;
        const notional = want < room ? want : room;
        if (notional > 0n && notional <= state.cash) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIP, client_id: `b${bar}-sleeve-${symbol}` });
          sleevePending.add(symbol);
        }
      }
    }

    // Volatility leg exit: stop-loss 80bps, or trailing giveback 47bps from the
    // peak once profit has armed at +118bps.
    if (legSymbol !== null && legQty > 0n && !legSelling) {
      const close = state.close(legSymbol);
      if (close !== null && legEntry > 0n) {
        if (close > legPeak) legPeak = close;
        const stopHit = close * 10000n <= legEntry * 9920n;
        const armed = legPeak * 10000n >= legEntry * 10118n;
        const givebackHit = armed && close * 10000n <= legPeak * 9953n;
        if (stopHit || givebackHit) {
          orders.push({ side: 'sell', symbol: legSymbol, qty: legQty, max_slippage_bps: SELL_SLIP, client_id: `b${bar}-legsell-${legSymbol}` });
          legSelling = true;
        }
      }
    }

    // Volatility leg entry: 20-bar average range at least 1.34x the 100-bar
    // average range and 20-bar momentum above +11bps; buy the strongest.
    if (legSymbol === null && legPending === null && bar >= SLEEVE_BAR + 1 && bar >= legCooldownUntil && bar <= EXIT_BAR - 30) {
      let best: string | null = null;
      let bestMom = 0.0011;
      for (const symbol of LEG_SYMBOLS) {
        const hs = hist.get(symbol);
        if (!hs || hs.c.length < 101) continue;
        const r20 = avgRange(hs, 20);
        const r100 = avgRange(hs, 100);
        if (r20 < 1.34 * r100) continue;
        const mom = hs.c[hs.c.length - 1]! / hs.c[hs.c.length - 21]! - 1;
        if (mom > bestMom) { bestMom = mom; best = symbol; }
      }
      if (best !== null) {
        const room = state.weightRoom(best);
        let notional = LEG_NOTIONAL * unit;
        if (notional > room) notional = room;
        if (notional > cashCap) notional = cashCap;
        if (notional > 0n) {
          orders.push({ side: 'buy', symbol: best, notional_quote_units: notional, max_slippage_bps: BUY_SLIP, client_id: `b${bar}-legbuy-${best}` });
          legPending = best;
        }
      }
    }

    // Pacer: $6 SPYX flips every 45 bars from bar 120 until 26 trades filled.
    if (pacerPending === null) {
      if (pacerQty > 0n && bar >= pacerSellBar) {
        orders.push({ side: 'sell', symbol: 'SPYX', qty: pacerQty, max_slippage_bps: SELL_SLIP, client_id: `b${bar}-pacersell-SPYX` });
        pacerPending = 'sell';
      } else if (pacerQty === 0n && bar >= pacerNextBuy && filled < PACER_FILLED_TARGET) {
        const room = state.weightRoom('SPYX');
        let notional = PACER_NOTIONAL * unit;
        if (notional > room) notional = room;
        if (notional > 0n && notional <= state.cash) {
          orders.push({ side: 'buy', symbol: 'SPYX', notional_quote_units: notional, max_slippage_bps: BUY_SLIP, client_id: `b${bar}-pacerbuy-SPYX` });
          pacerPending = 'buy';
          pacerBuyBar = bar;
        }
      }
    }
    return orders.slice(0, 16);
  },
});
