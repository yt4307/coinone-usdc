import crypto from "node:crypto";
import type pino from "pino";
import {
  CoinoneRestClient,
  type CoinoneBalance,
  type CoinoneMarketInfo,
} from "../exchange/coinone.js";
import {
  decimalsOf,
  floorToStepScaled,
  parseToScaledInt,
  scaledIntToString,
} from "../util/decimal.js";
import { defaultState, loadState, saveState, type BotStateV1 } from "./state.js";

type TopOfBook = {
  market: string;
  t: number;
  server_t: number | null;
  seq: string | null;
  bestAsk: number;
  bestBid: number;
  askQty: number | null;
  bidQty: number | null;
};

function asNumber(s: string) {
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function nowMs() {
  return Date.now();
}

export class ScalperBot {
  // WS에서 받은 top-of-book(최우선 호가)
  private top: TopOfBook | null = null;
  // 로컬 상태(재시작해도 이어가기 위해 파일 저장)
  private state: BotStateV1;
  private running = false;
  private busy = false;
  private timer: NodeJS.Timeout | null = null;
  // 마켓 규칙(수량 단위/최소수량/최소주문금액)
  private marketInfo: CoinoneMarketInfo | null = null;
  // 잔고 조회는 너무 자주 치면 제한/지연이 생길 수 있어서 캐시한다.
  private lastBalanceAt = 0;
  private cachedBalances: CoinoneBalance[] | null = null;
  // balance-sync 상태에서 실제 체결 평균가를 보정하기 위한 백필(최대 1분 간격)
  private lastEntryBackfillAt = 0;
  private entryBackfillInFlight = false;
  // state <-> 실제 잔고 불일치 보정 주기
  private lastPositionSyncAt = 0;

  constructor(
    private readonly logger: pino.Logger,
    private readonly rest: CoinoneRestClient,
    private readonly opts: {
      market: string; // e.g. USDC-KRW
      statePath: string; // e.g. ./state/bot.json
      maxKrw: number; // cap per position
      tpKrw: number; // take profit in KRW
      slKrw: number; // stop loss in KRW
      reentryOffsetKrw: number; // after exit, wait for re-entry at (exitPx - offset)
      postOnly: boolean;
      enableTrading: boolean;
      loopIntervalMs: number;
      orderTimeoutMs: number;
      pollIntervalMs: number;
      entryCooldownMs: number;
      exitCooldownMs: number;
      dryMarketInfo?: Pick<CoinoneMarketInfo, "qty_unit" | "min_qty" | "min_order_amount">;
      balancePollMs?: number;
      fillLookbackMs?: number;
      positionSyncMs?: number;
    }
  ) {
    this.state = loadState(this.opts.statePath, this.opts.market);

    // 드라이런에서 실거래로 전환 시, dry- 상태가 남아있으면 안전하게 초기화한다.
    if (this.opts.enableTrading) {
      const hasDryPosition =
        this.state.position?.entryOrderId?.startsWith("dry-") ?? false;
      const hasDryPending =
        this.state.pendingOrder?.orderId?.startsWith("dry-") ?? false;

      if (hasDryPosition || hasDryPending) {
        this.logger.warn(
          {
            market: this.opts.market,
            hadDryPosition: hasDryPosition,
            hadDryPending: hasDryPending,
          },
          "Found dry-run state while ENABLE_TRADING=1; resetting state to IDLE"
        );
        this.state = defaultState(this.opts.market);
        this.persist();
      }
    }
  }

  onTop = (top: TopOfBook) => {
    this.top = top;
  };

  async start() {
    if (this.running) return;

    const { quote_currency, target_currency } = this.parseMarket(this.opts.market);
    if (this.opts.enableTrading) {
      try {
        const mi = await this.rest.getMarketInfo(quote_currency, target_currency);
        this.marketInfo = mi;
        this.logger.info(
          {
            market: this.opts.market,
            source: "rest",
            qty_unit: mi.qty_unit,
            min_qty: mi.min_qty,
            min_order_amount: mi.min_order_amount,
          },
          "Loaded market info"
        );
      } catch (err) {
        const fallback = this.opts.dryMarketInfo ?? {
          qty_unit: "0.0001",
          min_qty: "0.0001",
          min_order_amount: "0",
        };
        this.marketInfo = {
          quote_currency,
          target_currency,
          qty_unit: fallback.qty_unit,
          min_qty: fallback.min_qty,
          min_order_amount: fallback.min_order_amount,
        };
        // public 마켓정보가 불안정해도 거래 로직이 죽지 않도록 fallback으로 계속 진행한다.
        this.logger.warn(
          {
            market: this.opts.market,
            err,
            source: "fallback",
            qty_unit: this.marketInfo.qty_unit,
            min_qty: this.marketInfo.min_qty,
            min_order_amount: this.marketInfo.min_order_amount,
          },
          "Market info REST failed; using fallback"
        );
      }
    } else {
      const fallback = this.opts.dryMarketInfo ?? {
        qty_unit: "0.0001",
        min_qty: "0.0001",
        min_order_amount: "0",
      };
      this.marketInfo = {
        quote_currency,
        target_currency,
        qty_unit: fallback.qty_unit,
        min_qty: fallback.min_qty,
        min_order_amount: fallback.min_order_amount,
      };
      this.logger.info(
        {
          market: this.opts.market,
          source: "dry",
          qty_unit: this.marketInfo.qty_unit,
          min_qty: this.marketInfo.min_qty,
          min_order_amount: this.marketInfo.min_order_amount,
        },
        "Loaded market info"
      );
    }

    this.running = true;

    this.timer = setInterval(() => {
      void this.tick();
    }, this.opts.loopIntervalMs);

    // Kick once immediately
    void this.tick();
  }

  stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private parseMarket(market: string) {
    const [target, quote] = market.split("-");
    if (!target || !quote) throw new Error(`Invalid MARKET: ${market}`);
    return { target_currency: target, quote_currency: quote };
  }

  private async getBalancesCached() {
    const pollMs = this.opts.balancePollMs ?? 1500;
    const now = nowMs();
    if (this.cachedBalances && now - this.lastBalanceAt < pollMs) return this.cachedBalances;
    const balances = await this.rest.getBalanceAll();
    this.cachedBalances = balances;
    this.lastBalanceAt = now;
    return balances;
  }

  private balanceOf(balances: CoinoneBalance[], currency: string) {
    const c = currency.toUpperCase();
    return balances.find((b) => b.currency.toUpperCase() === c) ?? null;
  }

  private persist() {
    saveState(this.opts.statePath, this.state);
  }

  // 직전 청산가보다 낮은 가격에서만 재진입하도록 게이트를 설정한다.
  // 예: 1475에 청산, offset=1이면 1474 이하에서만 신규 매수 허용
  private setEntryGate(params: { reason: "TP" | "SL" | "MANUAL" | "UNKNOWN"; exitPrice: number }) {
    const offset = Math.max(0, Math.trunc(this.opts.reentryOffsetKrw));
    const maxEntryPrice = Math.trunc(params.exitPrice) - offset;
    this.state.entryGate = {
      maxEntryPrice,
      setAtMs: nowMs(),
      reason: params.reason,
      refExitPrice: Math.trunc(params.exitPrice),
    };
  }

  private clearEntryGate() {
    this.state.entryGate = {
      maxEntryPrice: null,
      setAtMs: null,
      reason: null,
      refExitPrice: null,
    };
  }

  private sumQtyStrings(a: string, b: string, qtyUnit: string) {
    const scale = decimalsOf(qtyUnit);
    const aScaled = parseToScaledInt(a, scale);
    const bScaled = parseToScaledInt(b, scale);
    return scaledIntToString(aScaled + bScaled, scale);
  }

  private async tick() {
    if (!this.running) return;
    if (this.busy) return;
    this.busy = true;
    try {
      await this.tickImpl();
    } catch (err) {
      this.logger.error({ err }, "Bot tick failed");
    } finally {
      this.busy = false;
    }
  }

  private async tickImpl() {
    if (!this.marketInfo) return;
    if (!this.top) return;

    const now = nowMs();

    // 외부(수동) 체결/취소 등으로 state가 틀어지지 않게, 실제 잔고로 주기적으로 동기화한다.
    if (this.opts.enableTrading && !this.state.pendingOrder) {
      const syncEvery = this.opts.positionSyncMs ?? 3000;
      if (now - this.lastPositionSyncAt >= syncEvery) {
        this.lastPositionSyncAt = now;
        const changed = await this.reconcilePositionFromBalance();
        if (changed) return;
      }
    }

    // 잔고로만 잡힌 포지션(balance-sync)은 최근 체결내역 기반으로 평균 체결가를 보정한다.
    if (this.opts.enableTrading && this.state.position?.entryOrderId === "balance-sync") {
      void this.maybeBackfillEntryAvgPrice();
    }

    // 1) 미체결 주문이 있으면 먼저 상태를 갱신한다.
    if (this.state.pendingOrder) {
      await this.managePendingOrder();
      return;
    }

    // 2) 포지션이 있으면 익절/손절 조건을 확인한다.
    if (this.state.mode === "HOLDING" && this.state.position) {
      if (now < this.state.cooldown.exitUntilMs) return;
      await this.maybeExit();
      return;
    }

    // 3) 포지션이 없으면(필터 없이) 바로 진입한다.
    if (this.state.mode === "IDLE" && !this.state.position) {
      if (now < this.state.cooldown.enterUntilMs) return;
      await this.maybeEnter();
      return;
    }
  }

  private async managePendingOrder() {
    const po = this.state.pendingOrder;
    if (!po) return;

    if (!this.opts.enableTrading) {
      // In dry-run mode, settle instantly.
      if (po.side === "BUY") {
        const entryPrice = this.top?.bestAsk;
        if (!entryPrice || !Number.isFinite(entryPrice)) return;
        this.state.position = {
          qty: this.state.position?.qty ?? "0",
          entryPrice: Math.trunc(entryPrice),
          entryOrderId: po.orderId,
        };
        this.state.mode = "HOLDING";
      } else {
        this.state.position = null;
        this.state.mode = "IDLE";
      }
      this.state.pendingOrder = null;
      this.persist();
      return;
    }

    const { quote_currency, target_currency } = this.parseMarket(this.opts.market);
    const detail = await this.rest.orderDetail({
      order_id: po.orderId,
      quote_currency,
      target_currency,
    });
    const status = detail.status;
    const executedQty = asNumber(detail.executed_qty);
    const avgPx = asNumber(detail.average_executed_price);

    if (status === "LIVE") {
      const age = nowMs() - po.placedAt;
      if (age >= this.opts.orderTimeoutMs) {
        this.logger.warn({ orderId: po.orderId, side: po.side, age }, "Order timeout; canceling");
        await this.rest.cancelOrder({ order_id: po.orderId, quote_currency, target_currency });
        // Prevent a tight cancel/re-order loop.
        const until = nowMs() + (po.side === "BUY" ? this.opts.entryCooldownMs : this.opts.exitCooldownMs);
        if (po.side === "BUY") this.state.cooldown.enterUntilMs = until;
        else this.state.cooldown.exitUntilMs = until;

        this.state.pendingOrder = null;
        if (po.side === "BUY") {
          this.state.position = null;
          this.state.mode = "IDLE";
        } else {
          this.state.mode = this.state.position ? "HOLDING" : "IDLE";
        }
        this.persist();
      }
      return;
    }

    if (status === "FILLED" || status === "CANCELED") {
      this.logger.info(
        { orderId: po.orderId, side: po.side, status, executed_qty: detail.executed_qty, avg_px: detail.average_executed_price },
        "Order settled"
      );
    }

    // BUY settled -> open (possibly partial) position
    if (po.side === "BUY") {
      if (Number.isFinite(executedQty) && executedQty > 0 && Number.isFinite(avgPx) && avgPx > 0) {
        this.state.position = {
          qty: detail.executed_qty,
          entryPrice: Math.trunc(avgPx),
          entryOrderId: po.orderId,
        };
        this.state.mode = "HOLDING";
      } else {
        this.state.position = null;
        this.state.mode = "IDLE";
      }
      this.state.pendingOrder = null;
      this.persist();
      return;
    }

    // SELL settled -> close (best-effort). If partial, keep remaining position.
    if (po.side === "SELL") {
      const pos = this.state.position;
      if (!pos) {
        this.state.pendingOrder = null;
        this.state.mode = "IDLE";
        this.persist();
        return;
      }

      if (Number.isFinite(executedQty) && executedQty > 0) {
        const scale = decimalsOf(this.marketInfo!.qty_unit);
        const stepScaled = parseToScaledInt(this.marketInfo!.qty_unit, scale);
        const posScaled = parseToScaledInt(pos.qty, scale);
        const execScaled = parseToScaledInt(detail.executed_qty, scale);
        const remainScaled = posScaled - execScaled;

        if (remainScaled > 0n) {
          pos.qty = scaledIntToString(floorToStepScaled(remainScaled, stepScaled), scale);
          this.state.position = pos;
          this.state.mode = "HOLDING";
        } else {
          // 포지션이 완전히 종료되면 다음 진입을 더 낮은 가격에서만 하도록 게이트를 건다.
          const exitPrice = Number.isFinite(avgPx) && avgPx > 0 ? Math.trunc(avgPx) : Math.trunc(this.top?.bestBid ?? 0);
          if (exitPrice > 0) this.setEntryGate({ reason: "UNKNOWN", exitPrice });
          this.state.position = null;
          this.state.mode = "IDLE";
        }
      } else {
        this.state.mode = "HOLDING";
      }

      this.state.pendingOrder = null;
      this.persist();
      return;
    }

    // Unknown status: clear pending to avoid deadlock, but stay safe.
    this.logger.warn({ orderId: po.orderId, side: po.side, status }, "Unknown order status; clearing pending");
    this.state.pendingOrder = null;
    if (!this.state.position) this.state.mode = "IDLE";
    this.persist();
  }

  private async maybeEnter() {
    const now = nowMs();
    if (now < this.state.cooldown.enterUntilMs) return;

    const top = this.top!;
    const price = Math.trunc(top.bestAsk);
    if (!Number.isFinite(price) || price <= 0) return;

    const gate = this.state.entryGate?.maxEntryPrice ?? null;
    if (gate != null && price > gate) {
      // 직전 청산가 기준으로 충분히 내려오기 전까지는 재진입을 안 한다.
      return;
    }

    const { quote_currency, target_currency } = this.parseMarket(this.opts.market);
    const marketInfo = this.marketInfo!;

    let budgetKrw = this.opts.maxKrw;
    if (this.opts.enableTrading) {
      let balances: CoinoneBalance[] | null = null;
      try {
        balances = await this.getBalancesCached();
      } catch (err) {
        this.logger.warn({ err }, "Balance fetch failed; skipping entry for now");
        this.state.cooldown.enterUntilMs = now + Math.max(this.opts.entryCooldownMs, 2000);
        this.persist();
        return;
      }

      const tgt = this.balanceOf(balances, target_currency);
      const tgtAvail = tgt ? Number(tgt.available) : 0;
      const tgtLimit = tgt ? Number(tgt.limit) : 0;
      if ((Number.isFinite(tgtAvail) && tgtAvail > 0) || (Number.isFinite(tgtLimit) && tgtLimit > 0)) {
        // 실제 잔고 기준으로 포지션이 있으면 신규 진입을 막는다.
        if (!this.state.position) this.applyBalancePositionSync(tgt, price);
        this.state.mode = "HOLDING";
        this.state.cooldown.enterUntilMs = now + Math.max(this.opts.entryCooldownMs, 10_000);
        this.persist();
        this.logger.warn(
          { market: this.opts.market, target_currency, available: tgt?.available, limit: tgt?.limit },
          "Detected existing position from balance; skipping entry"
        );
        return;
      }

      const krw = this.balanceOf(balances, quote_currency);
      const available = krw ? Math.trunc(Number(krw.available)) : 0;
      budgetKrw = Math.min(budgetKrw, Number.isFinite(available) ? available : 0);
    }

    const minOrderAmount = Math.trunc(Number(marketInfo.min_order_amount));
    if (!Number.isFinite(minOrderAmount) || budgetKrw < minOrderAmount) {
      this.logger.warn({ budgetKrw, minOrderAmount }, "Budget below min order amount; skip entry");
      this.state.cooldown.enterUntilMs = now + Math.max(this.opts.entryCooldownMs, 10_000);
      this.persist();
      return;
    }

    const qty = this.computeBuyQty(budgetKrw, price, marketInfo);
    if (!qty) return;

    const userOrderId = `scalp-${nowMs()}-${crypto.randomUUID().slice(0, 8)}`;
    this.logger.info(
      { market: this.opts.market, side: "BUY", price, qty, budgetKrw, user_order_id: userOrderId, post_only: this.opts.postOnly },
      this.opts.enableTrading ? "Placing entry order" : "DRY-RUN entry order"
    );

    if (!this.opts.enableTrading) {
      this.state.pendingOrder = { side: "BUY", orderId: `dry-${userOrderId}`, placedAt: nowMs() };
      this.state.mode = "BUYING";
      this.state.position = { qty, entryPrice: price, entryOrderId: `dry-${userOrderId}` };
      this.state.pendingOrder = null;
      this.state.mode = "HOLDING";
      this.persist();
      return;
    }

    // 재진입 게이트를 통과해서 실제 주문을 넣는 시점에는 게이트를 해제한다.
    this.clearEntryGate();
    this.state.cooldown.enterUntilMs = now + this.opts.entryCooldownMs;
    const placed = await this.rest.placeLimitOrder({
      quote_currency,
      target_currency,
      side: "BUY",
      price: String(price),
      qty,
      post_only: this.opts.postOnly,
      user_order_id: userOrderId,
    });

    this.state.pendingOrder = { side: "BUY", orderId: placed.order_id, placedAt: nowMs() };
    this.state.mode = "BUYING";
    this.persist();

    // Poll quickly for early fills
    await this.sleep(this.opts.pollIntervalMs);
  }

  private async maybeExit() {
    const now = nowMs();
    if (now < this.state.cooldown.exitUntilMs) return;

    const top = this.top!;
    const pos = this.state.position;
    if (!pos) return;

    const bestBid = Math.trunc(top.bestBid);
    if (!Number.isFinite(bestBid) || bestBid <= 0) return;

    const tpPx = pos.entryPrice + this.opts.tpKrw;
    const slPx = pos.entryPrice - this.opts.slKrw;

    // bestBid 기준으로 익절/손절 트리거 판단
    const hitTp = bestBid >= tpPx;
    const hitSl = bestBid <= slPx;
    if (!hitTp && !hitSl) return;

    const reason = hitTp ? "TP" : "SL";

    const { quote_currency, target_currency } = this.parseMarket(this.opts.market);
    const userOrderId = `scalp-exit-${nowMs()}-${crypto.randomUUID().slice(0, 8)}`;

    let sellQty = pos.qty;
    if (this.opts.enableTrading) {
      // 매도 수량은 반드시 "available" 기준으로 클램프한다.
      // (부분체결/수수료/반올림 등으로 state.qty와 실매도 가능 수량이 다를 수 있음)
      // limit(locked) > 0이면 이미 주문이 걸려있을 수 있으니 중복 청산을 피한다.
      try {
        const balances = await this.getBalancesCached();
        const tgt = this.balanceOf(balances, target_currency);
        const avail = tgt?.available ?? "0";
        const locked = tgt?.limit ?? "0";

        const mi = this.marketInfo!;
        const scale = decimalsOf(mi.qty_unit);
        const stepScaled = parseToScaledInt(mi.qty_unit, scale);
        const minQtyScaled = parseToScaledInt(mi.min_qty, scale);

        const posScaled = parseToScaledInt(pos.qty, scale);
        const availScaled = floorToStepScaled(parseToScaledInt(avail, scale), stepScaled);
        const lockedScaled = floorToStepScaled(parseToScaledInt(locked, scale), stepScaled);

        if (lockedScaled > 0n) {
          this.logger.warn(
            { market: this.opts.market, reason, available: avail, locked, entry: pos.entryPrice },
            "Exit skipped: target balance is locked by an active order"
          );
          this.state.cooldown.exitUntilMs = now + Math.max(this.opts.exitCooldownMs, 2000);
          this.persist();
          return;
        }

        if (availScaled <= 0n) {
          // No inventory detected; treat as flat.
          this.logger.warn(
            { market: this.opts.market, reason, available: avail, locked, entry: pos.entryPrice },
            "Exit skipped: no available target balance (treating as flat)"
          );
          this.state.position = null;
          this.state.mode = "IDLE";
          this.persist();
          return;
        }

        const sellScaled = availScaled < posScaled ? availScaled : posScaled;
        if (sellScaled < minQtyScaled) {
          this.logger.warn(
            { market: this.opts.market, reason, sellQty: scaledIntToString(sellScaled, scale), min_qty: mi.min_qty },
            "Exit skipped: sell qty below min_qty"
          );
          this.state.cooldown.exitUntilMs = now + Math.max(this.opts.exitCooldownMs, 2000);
          this.persist();
          return;
        }

        sellQty = scaledIntToString(sellScaled, scale);
        if (sellQty !== pos.qty) {
          pos.qty = sellQty;
          this.state.position = pos;
          this.persist();
        }
      } catch (err) {
        this.logger.warn({ err }, "Balance fetch failed; skipping exit for now");
        this.state.cooldown.exitUntilMs = now + Math.max(this.opts.exitCooldownMs, 2000);
        this.persist();
        return;
      }
    }

    this.logger.info(
      { market: this.opts.market, reason, side: "SELL", price: bestBid, qty: sellQty, entry: pos.entryPrice },
      this.opts.enableTrading ? "Placing exit order" : "DRY-RUN exit order"
    );

    if (!this.opts.enableTrading) {
      this.state.pendingOrder = { side: "SELL", orderId: `dry-${userOrderId}`, placedAt: nowMs() };
      this.state.mode = "SELLING";
      this.state.position = null;
      this.state.pendingOrder = null;
      this.state.mode = "IDLE";
      this.persist();
      return;
    }

    this.state.cooldown.exitUntilMs = now + this.opts.exitCooldownMs;
    const placed = await this.rest.placeLimitOrder({
      quote_currency,
      target_currency,
      side: "SELL",
      price: String(bestBid),
      qty: sellQty,
      post_only: this.opts.postOnly,
      user_order_id: userOrderId,
    });

    this.state.pendingOrder = { side: "SELL", orderId: placed.order_id, placedAt: nowMs() };
    this.state.mode = "SELLING";
    this.persist();

    await this.sleep(this.opts.pollIntervalMs);
  }

  private computeBuyQty(budgetKrw: number, priceKrw: number, marketInfo: CoinoneMarketInfo) {
    const qtyUnit = marketInfo.qty_unit;
    const scale = decimalsOf(qtyUnit);
    const stepScaled = parseToScaledInt(qtyUnit, scale);
    const minQtyScaled = parseToScaledInt(marketInfo.min_qty, scale);

    if (stepScaled <= 0n) return null;
    if (budgetKrw <= 0 || priceKrw <= 0) return null;

    const budgetScaled = BigInt(Math.trunc(budgetKrw)) * 10n ** BigInt(scale);
    const price = BigInt(Math.trunc(priceKrw));
    const rawQtyScaled = budgetScaled / price;
    const floored = floorToStepScaled(rawQtyScaled, stepScaled);
    if (floored <= 0n || floored < minQtyScaled) {
      this.logger.warn(
        { budgetKrw, priceKrw, qty_unit: qtyUnit, min_qty: marketInfo.min_qty },
        "Computed qty below minimum; skip entry"
      );
      return null;
    }
    return scaledIntToString(floored, scale);
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  private applyBalancePositionSync(
    tgt: { available: string; limit: string; average_price?: string } | null,
    fallbackEntryPrice: number
  ) {
    if (!tgt) return;
    const mi = this.marketInfo;
    if (!mi) return;

    const totalQty = this.sumQtyStrings(tgt.available, tgt.limit, mi.qty_unit);
    const avg = tgt.average_price != null ? Number(tgt.average_price) : NaN;
    const entryPrice = Number.isFinite(avg) && avg > 0 ? Math.trunc(avg) : fallbackEntryPrice;

    this.state.position = {
      qty: totalQty,
      entryPrice,
      entryOrderId: "balance-sync",
    };
  }

  private async reconcilePositionFromBalance() {
    let balances: CoinoneBalance[] | null = null;
    try {
      balances = await this.getBalancesCached();
    } catch {
      return false;
    }

    const { target_currency } = this.parseMarket(this.opts.market);
    const tgt = this.balanceOf(balances, target_currency);

    const availNum = tgt ? Number(tgt.available) : 0;
    const limitNum = tgt ? Number(tgt.limit) : 0;
    const hasInventory =
      (Number.isFinite(availNum) && availNum > 0) ||
      (Number.isFinite(limitNum) && limitNum > 0);

    // Case A: state는 무포지션인데 잔고에 수량이 있으면 포지션으로 전환한다.
    if (!this.state.position && hasInventory) {
      this.applyBalancePositionSync(tgt, Math.trunc(this.top!.bestAsk));
      if (this.state.position) {
        this.state.mode = "HOLDING";
        this.persist();
        this.logger.warn(
          {
            market: this.opts.market,
            target_currency,
            available: tgt?.available,
            limit: tgt?.limit,
            average_price: (tgt as any)?.average_price,
          },
          "Synced position from balance"
        );
        return true;
      }
      return false;
    }

    // Case B: state는 포지션인데 잔고가 0이면 포지션을 해제한다(수동 청산/전량 체결 등).
    if (this.state.position && !hasInventory) {
      this.logger.warn(
        { market: this.opts.market, target_currency },
        "Clearing position: no inventory in balance"
      );
      const exitPrice = Math.trunc(this.top!.bestBid);
      if (exitPrice > 0) this.setEntryGate({ reason: "MANUAL", exitPrice });
      this.state.position = null;
      this.state.pendingOrder = null;
      this.state.mode = "IDLE";
      this.persist();
      return true;
    }

    // Case C: 둘 다 포지션이면, 잔고 기반으로 qty/평단을 갱신해서 드리프트를 줄인다.
    if (this.state.position && hasInventory && tgt) {
      const mi = this.marketInfo;
      if (!mi) return false;
      const newQty = this.sumQtyStrings(tgt.available, tgt.limit, mi.qty_unit);
      if (newQty !== this.state.position.qty) {
        this.logger.info(
          { market: this.opts.market, oldQty: this.state.position.qty, newQty },
          "Updated position qty from balance"
        );
        this.state.position.qty = newQty;
        // Prefer real avg price if present.
        const avg = tgt.average_price != null ? Number(tgt.average_price) : NaN;
        if (Number.isFinite(avg) && avg > 0) {
          this.state.position.entryPrice = Math.trunc(avg);
        }
        this.persist();
        return true;
      }
    }

    return false;
  }

  private async maybeBackfillEntryAvgPrice() {
    if (this.entryBackfillInFlight) return;
    const now = nowMs();
    if (now - this.lastEntryBackfillAt < 60_000) return;
    this.lastEntryBackfillAt = now;
    this.entryBackfillInFlight = true;
    try {
      const pos = this.state.position;
      if (!pos) return;

      // If balance already gave us a sane entry price, keep it.
      if (Number.isFinite(pos.entryPrice) && pos.entryPrice > 0) return;

      // 잔고 average_price가 없거나 신뢰하기 어려울 때, 최근 체결 주문을 조회해서 평단을 보정한다.
      const lookback = this.opts.fillLookbackMs ?? 6 * 60 * 60 * 1000;
      const orders = await this.rest.completedOrdersAll({
        size: 50,
        from_ts: now - lookback,
        to_ts: now,
      });

      const { quote_currency, target_currency } = this.parseMarket(this.opts.market);
      const latestBuy = orders
        .filter(
          (o) =>
            !o.is_ask &&
            o.quote_currency === quote_currency &&
            o.target_currency === target_currency
        )
        .sort((a, b) => b.timestamp - a.timestamp)[0];

      if (!latestBuy?.order_id) return;

      const detail = await this.rest.orderDetail({
        order_id: latestBuy.order_id,
        quote_currency,
        target_currency,
      });
      const avgPx = asNumber(detail.average_executed_price);
      if (!Number.isFinite(avgPx) || avgPx <= 0) return;

      pos.entryPrice = Math.trunc(avgPx);
      pos.entryOrderId = latestBuy.order_id;
      this.state.position = pos;
      this.persist();
      this.logger.info(
        { market: this.opts.market, order_id: latestBuy.order_id, avg_px: detail.average_executed_price },
        "Backfilled entry avg price from completed orders"
      );
    } catch (err) {
      this.logger.warn({ err }, "Entry avg price backfill failed");
    } finally {
      this.entryBackfillInFlight = false;
    }
  }
}
