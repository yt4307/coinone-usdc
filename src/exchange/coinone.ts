import crypto from "node:crypto";
import type pino from "pino";

export type CoinoneSide = "BUY" | "SELL";

// Coinone REST API 최소 래퍼
// 주의: 일부 엔드포인트는 응답 형태/필드명이 바뀌는 경우가 있어 파싱을 보수적으로 한다.
export type CoinoneMarketInfo = {
  quote_currency: string;
  target_currency: string;
  qty_unit: string; // order quantity step (e.g. "0.0001")
  min_qty: string; // minimum order qty (string decimal)
  min_order_amount: string; // minimum order amount in quote currency (e.g. KRW)
};

type CoinoneEnvelope<T> =
  | { result: "success"; error_code: "0" | 0; data: T }
  | { result: "error"; error_code: string | number; message: string };

export type CoinoneBalance = {
  currency: string;
  available: string;
  limit: string;
  average_price?: string;
};

export type CoinoneOrderResult = {
  order_id: string;
  user_order_id?: string;
};

export type CoinoneOrderDetail = {
  order_id: string;
  status: "LIVE" | "CANCELED" | "FILLED" | string;
  side: CoinoneSide | string;
  type: "LIMIT" | "MARKET" | string;
  price: string;
  original_qty: string;
  executed_qty: string;
  average_executed_price: string;
  fee: string;
  fee_currency: string;
};

function asErrorMessage(err: unknown) {
  if (err instanceof Error) return err.message;
  return String(err);
}

function nonce() {
  // Coinone v2.1 private API는 nonce를 UUIDv4로 받는다.
  return crypto.randomUUID();
}

export class CoinoneRestClient {
  constructor(
    private readonly logger: pino.Logger,
    private readonly opts: {
      apiBaseUrl: string; // e.g. https://api.coinone.co.kr
      accessToken: string;
      secretKey: string;
      timeoutMs: number;
    }
  ) { }

  async getMarketInfo(quoteCurrency: string, targetCurrency: string) {
    const qc = encodeURIComponent(quoteCurrency);
    const tc = encodeURIComponent(targetCurrency);

    // Coinone public endpoint는 버전/응답 구조가 바뀌는 경우가 있어서 여러 경로/형태를 시도한다.
    const paths = [
      `/public/v2/markets/${qc}/${tc}`,
      `/public/v2/markets/${tc}/${qc}`,
      `/public/v2/markets`,
    ];

    let lastSuccess: unknown = null;
    for (const path of paths) {
      const json = await this.publicGet<any>(path);
      if (json?.result !== "success") continue;
      lastSuccess = json;

      const mi = extractMarketInfo(json, quoteCurrency, targetCurrency);
      if (mi) return mi;
    }

    const keys =
      lastSuccess && typeof lastSuccess === "object"
        ? Object.keys(lastSuccess as Record<string, unknown>).slice(0, 30)
        : [];
    throw new Error(
      `marketInfo failed: could not locate market info for ${quoteCurrency}/${targetCurrency} (keys=${keys.join(",")})`
    );
  }

  async getBalanceAll() {
    const json = await this.privatePost<any>("/v2.1/account/balance/all", {});
    if (json?.result !== "success") {
      throw new Error(`balance failed: ${json?.error_code} ${json?.message}`);
    }

    // balances가 top-level로 오거나 data 밑으로 오거나 케이스가 달라서 둘 다 처리한다.
    const balances =
      (Array.isArray(json?.data?.balances) ? json.data.balances : null) ??
      (Array.isArray(json?.balances) ? json.balances : null);

    if (!balances) {
      const keys = json && typeof json === "object" ? Object.keys(json).slice(0, 30) : [];
      throw new Error(`balance failed: success but balances missing (keys=${keys.join(",")})`);
    }

    return balances as CoinoneBalance[];
  }

  async placeLimitOrder(params: {
    quote_currency: string;
    target_currency: string;
    side: CoinoneSide;
    price: string; // integer KRW string recommended
    qty: string; // decimal string
    post_only?: boolean;
    user_order_id?: string;
  }) {
    const payload: Record<string, unknown> = {
      quote_currency: params.quote_currency,
      target_currency: params.target_currency,
      type: "LIMIT",
      side: params.side,
      price: params.price,
      qty: params.qty,
    };

    if (params.post_only != null) payload.post_only = params.post_only;
    if (params.user_order_id) payload.user_order_id = params.user_order_id;

    const json = await this.privatePost<any>("/v2.1/order", payload);
    if (json?.result !== "success") {
      throw new Error(`place order failed: ${json?.error_code} ${json?.message}`);
    }

    // v2.1 주문 생성 응답은 order_id가 top-level로 오는 경우가 많다.
    const orderId =
      json?.order_id ??
      json?.data?.order_id ??
      json?.data?.id ??
      json?.id ??
      null;

    if (!orderId) {
      const keys =
        json && typeof json === "object" ? Object.keys(json).slice(0, 30) : [];
      const raw = typeof json?.__raw === "string" ? json.__raw.slice(0, 400) : "";
      throw new Error(
        `place order failed: success but order_id missing (keys=${keys.join(",")}) raw=${raw}`
      );
    }

    const userOrderId =
      json?.user_order_id ?? json?.data?.user_order_id ?? params.user_order_id;
    return {
      order_id: String(orderId),
      user_order_id: userOrderId ? String(userOrderId) : undefined,
    };
  }

  async orderDetail(params: {
    order_id: string;
    quote_currency: string;
    target_currency: string;
    user_order_id?: string;
  }) {
    const json = await this.privatePost<any>("/v2.1/order/detail", {
      order_id: params.order_id,
      quote_currency: params.quote_currency,
      target_currency: params.target_currency,
      user_order_id: params.user_order_id,
    });
    if (json?.result !== "success") {
      throw new Error(`order detail failed: ${json?.error_code} ${json?.message}`);
    }
    const order = json?.order ?? json?.data?.order ?? json?.data ?? null;
    if (!order) {
      const keys =
        json && typeof json === "object" ? Object.keys(json).slice(0, 30) : [];
      throw new Error(`order detail failed: success but order missing (keys=${keys.join(",")})`);
    }
    return order as CoinoneOrderDetail;
  }

  async cancelOrder(params: { order_id: string; quote_currency: string; target_currency: string }) {
    const json = await this.privatePost<any>("/v2.1/order/cancel", {
      order_id: params.order_id,
      quote_currency: params.quote_currency,
      target_currency: params.target_currency,
    });
    if (json?.result !== "success") {
      throw new Error(`cancel failed: ${json?.error_code} ${json?.message}`);
    }
    return json as { order_id: string };
  }

  async completedOrdersAll(params: {
    size: number;
    from_ts: number;
    to_ts: number;
    to_trade_id?: string;
  }) {
    const json = await this.privatePost<any>("/v2.1/order/completed_orders/all", params as any);
    if (json?.result !== "success") {
      throw new Error(`completedOrders failed: ${json?.error_code} ${json?.message}`);
    }
    const orders = Array.isArray(json?.completed_orders) ? json.completed_orders : null;
    if (!orders) return [];
    return orders as Array<{
      trade_id: string;
      order_id: string;
      quote_currency: string;
      target_currency: string;
      order_type: string;
      is_ask: boolean;
      is_maker: boolean;
      price: string;
      qty: string;
      timestamp: number;
      fee_rate: string;
      fee: string;
      fee_currency: string;
    }>;
  }

  private async publicGet<T>(path: string): Promise<T> {
    const url = new URL(path, this.opts.apiBaseUrl).toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    try {
      const res = await fetch(url, { method: "GET", signal: controller.signal });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
      return JSON.parse(text) as T;
    } catch (err) {
      this.logger.error({ err: asErrorMessage(err), url }, "Coinone public request failed");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async privatePost<T>(path: string, payload: Record<string, unknown>): Promise<T> {
    const url = new URL(path, this.opts.apiBaseUrl).toString();
    const bodyObj: Record<string, unknown> = {
      access_token: this.opts.accessToken,
      nonce: nonce(),
      ...payload,
    };
    const json = JSON.stringify(bodyObj);
    const encodedPayload = Buffer.from(json, "utf8").toString("base64");
    const signature = crypto
      .createHmac("sha512", this.opts.secretKey)
      .update(encodedPayload)
      .digest("hex");

    // Coinone private API는 base64 payload + HMAC 서명 헤더를 요구한다.
    // body는 JSON이 아니라 base64 payload 문자열을 그대로 넣는다.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-COINONE-PAYLOAD": encodedPayload,
          "X-COINONE-SIGNATURE": signature,
        },
        body: encodedPayload,
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
      const parsed = JSON.parse(text) as any;
      if (parsed && typeof parsed === "object") {
        // 응답 구조가 예상과 다를 때 디버깅용으로 원문을 함께 보관한다.
        parsed.__raw = text;
      }
      return parsed as T;
    } catch (err) {
      this.logger.error({ err: asErrorMessage(err), url }, "Coinone private request failed");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

function extractMarketInfo(
  json: any,
  quoteCurrency: string,
  targetCurrency: string
): CoinoneMarketInfo | null {
  const candidates: any[] = [];

  // Common containers
  const data = json?.data;
  if (data && typeof data === "object") {
    candidates.push(data);
    if (data.market) candidates.push(data.market);
    if (Array.isArray(data.markets)) candidates.push(...data.markets);
    if (Array.isArray(data)) candidates.push(...data);
  }
  if (json?.market) candidates.push(json.market);
  if (Array.isArray(json?.markets)) candidates.push(...json.markets);
  if (Array.isArray(json?.data)) candidates.push(...json.data);

  const match = (m: any) => {
    const qc =
      String(m?.quote_currency ?? m?.quoteCurrency ?? m?.qc ?? "").toUpperCase();
    const tc =
      String(m?.target_currency ?? m?.targetCurrency ?? m?.tc ?? "").toUpperCase();

    const wantQc = quoteCurrency.toUpperCase();
    const wantTc = targetCurrency.toUpperCase();
    return (qc === wantQc && tc === wantTc) || (qc === wantTc && tc === wantQc);
  };

  // Prefer an explicit currency match if present; otherwise just try the first object-like candidate.
  const picked =
    candidates.find((c) => c && typeof c === "object" && match(c)) ??
    candidates.find((c) => c && typeof c === "object") ??
    null;
  if (!picked) return null;

  const qtyUnit =
    picked.qty_unit ??
    picked.qtyUnit ??
    picked.quantity_unit ??
    picked.quantityUnit ??
    picked.order_qty_unit ??
    picked.orderQtyUnit;
  const minQty =
    picked.min_qty ??
    picked.minQty ??
    picked.minimum_qty ??
    picked.minimumQty ??
    picked.order_min_qty ??
    picked.orderMinQty;
  const minOrderAmount =
    picked.min_order_amount ??
    picked.minOrderAmount ??
    picked.min_amount ??
    picked.minAmount ??
    picked.minimum_order_amount ??
    picked.minimumOrderAmount;

  if (qtyUnit == null || minQty == null || minOrderAmount == null) return null;

  return {
    quote_currency: quoteCurrency,
    target_currency: targetCurrency,
    qty_unit: String(qtyUnit),
    min_qty: String(minQty),
    min_order_amount: String(minOrderAmount),
  };
}
