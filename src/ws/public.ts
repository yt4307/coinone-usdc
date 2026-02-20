// src/ws/public.ts
import WebSocket from "ws";
import type pino from "pino";

type PublicWsOptions = {
  url: string;
  market: string; // e.g. "USDC-KRW"
  pingIntervalMs: number; // e.g. 25_000
  reconnectDelayMs: number; // e.g. 3_000
  sampleIntervalMs: number; // e.g. 1_000 (log spread once per second)
  emitIntervalMs?: number; // e.g. 200 (emit top-of-book for bot)
  onTop?: (top: {
    market: string;
    t: number; // local timestamp
    server_t: number | null;
    seq: string | null;
    bestAsk: number;
    bestBid: number;
    askQty: number | null;
    bidQty: number | null;
  }) => void;
};

type OrderbookLevel = { p: string; q: string };
type OrderbookDataShort = {
  qc: string; // quote currency
  tc: string; // target currency
  t: number; // timestamp(ms) from server
  i: string; // sequence id
  a: OrderbookLevel[]; // asks (sell)
  b: OrderbookLevel[]; // bids (buy)
};

type WsEnvelope =
  | { response_type: "CONNECTED"; data: { session_id: string } }
  | { response_type: "PONG" }
  | { response_type: "ERROR"; error_code: number; message: string }
  | { response_type: "SUBSCRIBED"; channel: string; data?: unknown }
  | { response_type: "DATA"; channel: "ORDERBOOK" | "TRADE"; data: unknown }
  // coinone also uses short keys in some responses:
  | { r: "DATA"; c: "ORDERBOOK" | "TRADE"; d: unknown }
  | Record<string, unknown>;

export class CoinonePublicWs {
  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private shouldRun = true;

  // latest orderbook snapshot (from stream)
  private latestBestAsk: number | null = null;
  private latestBestBid: number | null = null;
  private latestAskQty: number | null = null;
  private latestBidQty: number | null = null;
  private latestServerTs: number | null = null;
  private latestSeq: string | null = null;

  // sampling
  private lastSampleAt = 0;
  private lastEmitAt = 0;

  constructor(
    private readonly logger: pino.Logger,
    private readonly opts: PublicWsOptions
  ) { }

  start() {
    this.shouldRun = true;
    this.connect();
  }

  stop() {
    this.shouldRun = false;
    this.cleanup();
  }

  private parseMarket(market: string) {
    // "USDC-KRW" -> { target_currency: "USDC", quote_currency: "KRW" }
    const [target, quote] = market.split("-");
    if (!target || !quote) throw new Error(`Invalid MARKET: ${market}`);
    return { target_currency: target, quote_currency: quote };
  }

  private connect() {
    this.logger.info({ url: this.opts.url, market: this.opts.market }, "WS connecting...");
    const ws = new WebSocket(this.opts.url);
    this.ws = ws;

    ws.on("open", () => {
      this.logger.info("WS open");

      const topic = this.parseMarket(this.opts.market);

      // Subscribe ORDERBOOK SHORT (and TRADE if you want later)
      const subscribeMessages = [
        {
          request_type: "SUBSCRIBE",
          channel: "ORDERBOOK",
          topic,
          format: "SHORT",
        },
        // Uncomment if you later want trades too:
        // {
        //   request_type: "SUBSCRIBE",
        //   channel: "TRADE",
        //   topic,
        //   format: "SHORT",
        // },
      ];

      for (const msg of subscribeMessages) {
        ws.send(JSON.stringify(msg));
      }

      // Keepalive PING
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ request_type: "PING" }));
        }
      }, this.opts.pingIntervalMs);
    });

    ws.on("message", (raw) => {
      const text = raw.toString("utf8");

      let msg: WsEnvelope | null = null;
      try {
        msg = JSON.parse(text) as WsEnvelope;
      } catch {
        const preview = text.length > 300 ? text.slice(0, 300) + "..." : text;
        this.logger.info({ preview }, "WS message (non-json)");
        return;
      }

      // Handle both long-form and short-form response shapes
      // Long-form: { response_type, channel, data }
      // Short-form: { r, c, d }
      const responseType = (msg as any).response_type;
      const shortR = (msg as any).r;
      const shortC = (msg as any).c;

      // Errors
      if (responseType === "ERROR") {
        this.logger.warn(
          { error_code: (msg as any).error_code, message: (msg as any).message },
          "WS error"
        );
        return;
      }

      // Connected / subscribed
      if (responseType === "CONNECTED") {
        this.logger.info({ session_id: (msg as any).data?.session_id }, "WS connected");
        return;
      }
      if (responseType === "SUBSCRIBED") {
        this.logger.info({ channel: (msg as any).channel }, "WS subscribed");
        return;
      }

      // PONG
      if (responseType === "PONG") {
        // keep debug-level; PONGs are noisy
        this.logger.debug("WS pong");
        return;
      }

      // ORDERBOOK DATA (long-form)
      if (responseType === "DATA" && (msg as any).channel === "ORDERBOOK") {
        const data = (msg as any).data;
        this.ingestOrderbook(data);
        this.maybeSampleAndLog();
        return;
      }

      // ORDERBOOK DATA (short-form)
      if (shortR === "DATA" && shortC === "ORDERBOOK") {
        const data = (msg as any).d;
        this.ingestOrderbook(data);
        this.maybeSampleAndLog();
        return;
      }

      // Everything else (keep low-noise)
      // If you want to debug new message shapes, uncomment:
      // const preview = text.length > 400 ? text.slice(0, 400) + "..." : text;
      // this.logger.info({ preview }, "WS message");
    });

    ws.on("close", (code, reason) => {
      this.logger.warn({ code, reason: reason.toString() }, "WS closed");
      this.cleanup();
      if (this.shouldRun) {
        setTimeout(() => this.connect(), this.opts.reconnectDelayMs);
      }
    });

    ws.on("error", (err) => {
      this.logger.error({ err }, "WS error");
      // close event will handle reconnect in most cases
    });
  }

  private ingestOrderbook(d: unknown) {
    const data = d as Partial<OrderbookDataShort>;
    const asks = data.a;
    const bids = data.b;

    if (!asks?.length || !bids?.length) return;

    // 정렬 여부를 가정하지 않고 최저 ask / 최고 bid를 직접 산출
    let bestAsk = Number.POSITIVE_INFINITY;
    let bestAskQty = 0;

    for (const lv of asks) {
      const p = Number(lv.p);
      if (!Number.isFinite(p)) continue;
      if (p < bestAsk) {
        bestAsk = p;
        bestAskQty = Number(lv.q);
      }
    }

    let bestBid = Number.NEGATIVE_INFINITY;
    let bestBidQty = 0;

    for (const lv of bids) {
      const p = Number(lv.p);
      if (!Number.isFinite(p)) continue;
      if (p > bestBid) {
        bestBid = p;
        bestBidQty = Number(lv.q);
      }
    }

    if (!Number.isFinite(bestAsk) || !Number.isFinite(bestBid)) return;

    this.latestBestAsk = bestAsk;
    this.latestBestBid = bestBid;
    this.latestAskQty = Number.isFinite(bestAskQty) ? bestAskQty : null;
    this.latestBidQty = Number.isFinite(bestBidQty) ? bestBidQty : null;

    this.latestServerTs = typeof data.t === "number" ? data.t : null;
    this.latestSeq = typeof data.i === "string" ? data.i : null;

    const emitIntervalMs = this.opts.emitIntervalMs ?? 0;
    if (emitIntervalMs > 0 && this.opts.onTop) {
      const now = Date.now();
      if (now - this.lastEmitAt >= emitIntervalMs) {
        this.lastEmitAt = now;
        // 봇에서 쓰기 좋은 top-of-book(최우선 호가)만 콜백으로 전달
        this.opts.onTop({
          market: this.opts.market,
          t: now,
          server_t: this.latestServerTs,
          seq: this.latestSeq,
          bestAsk,
          bestBid,
          askQty: this.latestAskQty,
          bidQty: this.latestBidQty,
        });
      }
    } else if (emitIntervalMs === 0 && this.opts.onTop) {
      // If emitIntervalMs is omitted or 0, emit on every snapshot.
      this.opts.onTop({
        market: this.opts.market,
        t: Date.now(),
        server_t: this.latestServerTs,
        seq: this.latestSeq,
        bestAsk,
        bestBid,
        askQty: this.latestAskQty,
        bidQty: this.latestBidQty,
      });
    }
  }


  private maybeSampleAndLog() {
    const now = Date.now();
    if (now - this.lastSampleAt < this.opts.sampleIntervalMs) return;

    if (this.latestBestAsk == null || this.latestBestBid == null) return;

    const spread = this.latestBestAsk - this.latestBestBid;

    // Structured log for easy jq/awk aggregation
    this.logger.info(
      {
        type: "spread",
        t: now, // local timestamp
        server_t: this.latestServerTs, // server timestamp if present
        seq: this.latestSeq,
        market: this.opts.market,
        bestAsk: this.latestBestAsk,
        bestBid: this.latestBestBid,
        spread,
        askQty: this.latestAskQty,
        bidQty: this.latestBidQty,
      },
      "SPREAD"
    );

    this.lastSampleAt = now;
  }

  private cleanup() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch { }
      this.ws = null;
    }
  }
}
