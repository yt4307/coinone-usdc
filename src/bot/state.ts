import fs from "node:fs";
import path from "node:path";

export type BotMode = "IDLE" | "BUYING" | "HOLDING" | "SELLING";

// 봇이 재시작해도 포지션/대기 주문을 이어가기 위한 최소 상태 파일
export type BotStateV1 = {
  version: 1;
  market: string;
  mode: BotMode;
  cooldown: {
    enterUntilMs: number;
    exitUntilMs: number;
  };
  // 재진입 조건(예: 직전 청산가보다 낮을 때만 재진입)
  entryGate: {
    maxEntryPrice: number | null; // KRW, bestAsk가 이 값 이하일 때만 매수 허용
    setAtMs: number | null;
    reason: "TP" | "SL" | "MANUAL" | "UNKNOWN" | null;
    refExitPrice: number | null; // 기준이 된 청산가
  };
  position:
    | null
    | {
      qty: string; // decimal string
      entryPrice: number; // KRW (number)
      entryOrderId: string;
    };
  pendingOrder:
    | null
    | {
      side: "BUY" | "SELL";
      orderId: string;
      placedAt: number; // ms
    };
};

export function defaultState(market: string): BotStateV1 {
  return {
    version: 1,
    market,
    mode: "IDLE",
    cooldown: { enterUntilMs: 0, exitUntilMs: 0 },
    entryGate: {
      maxEntryPrice: null,
      setAtMs: null,
      reason: null,
      refExitPrice: null,
    },
    position: null,
    pendingOrder: null,
  };
}

export function loadState(statePath: string, market: string): BotStateV1 {
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const json = JSON.parse(raw) as Partial<BotStateV1>;
    if (json.version !== 1) return defaultState(market);
    if (json.market !== market) return defaultState(market);
    if (!json.mode) return defaultState(market);
    return {
      version: 1,
      market,
      mode: json.mode,
      cooldown: {
        enterUntilMs: json.cooldown?.enterUntilMs ?? 0,
        exitUntilMs: json.cooldown?.exitUntilMs ?? 0,
      },
      entryGate: {
        maxEntryPrice: json.entryGate?.maxEntryPrice ?? null,
        setAtMs: json.entryGate?.setAtMs ?? null,
        reason: json.entryGate?.reason ?? null,
        refExitPrice: json.entryGate?.refExitPrice ?? null,
      },
      position: json.position ?? null,
      pendingOrder: json.pendingOrder ?? null,
    };
  } catch {
    return defaultState(market);
  }
}

export function saveState(statePath: string, state: BotStateV1) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, statePath);
}
