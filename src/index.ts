import "dotenv/config";
import { makeLogger } from "./util/logger.js";
import { CoinonePublicWs } from "./ws/public.js";
import { CoinoneRestClient } from "./exchange/coinone.js";
import { ScalperBot } from "./bot/scalper.js";

const market = process.env.MARKET ?? "USDC-KRW";
const logDir = process.env.LOG_DIR ?? "./logs";

const logger = makeLogger(logDir);
logger.info({ market }, "Starting collector...");

// ENABLE_TRADING=1이면 실거래(주문/잔고조회)까지 수행하고, 0이면 WS 기반으로만 드라이런한다.
const enableTrading = process.env.ENABLE_TRADING === "1";
const accessToken = process.env.ACCESS_KEY ?? "";
const secretKey = process.env.SECRET_KEY ?? "";
if (enableTrading && (!accessToken || !secretKey)) {
  throw new Error("ENABLE_TRADING=1 requires ACCESS_KEY and SECRET_KEY in env");
}

// REST(Private/Public) 클라이언트: 주문/취소/잔고/마켓정보 조회
const apiBaseUrl = process.env.COINONE_API_BASE_URL ?? "https://api.coinone.co.kr";
const rest = new CoinoneRestClient(logger, {
  apiBaseUrl,
  accessToken,
  secretKey,
  timeoutMs: Number(process.env.COINONE_TIMEOUT_MS ?? "8000"),
});

// 드라이런 모드에서 최소 수량/단위를 강제로 잡아주기 위한 값
const dryMarketInfo = {
  qty_unit: process.env.DRY_QTY_UNIT ?? "0.0001",
  min_qty: process.env.DRY_MIN_QTY ?? "0.0001",
  min_order_amount: process.env.DRY_MIN_ORDER_AMOUNT ?? "0",
};

// 3/2 전략 스캘퍼 봇: 매수 후 +3 익절, -2 손절, 1포지션
const bot = new ScalperBot(logger, rest, {
  market,
  statePath: process.env.STATE_PATH ?? "./state/bot.json",
  maxKrw: Number(process.env.MAX_KRW ?? "100000"),
  tpKrw: Number(process.env.TP_KRW ?? "3"),
  slKrw: Number(process.env.SL_KRW ?? "2"),
  reentryOffsetKrw: Number(process.env.REENTRY_OFFSET_KRW ?? "1"),
  postOnly: process.env.POST_ONLY === "1",
  enableTrading,
  loopIntervalMs: Number(process.env.BOT_LOOP_MS ?? "200"),
  orderTimeoutMs: Number(process.env.ORDER_TIMEOUT_MS ?? "3000"),
  pollIntervalMs: Number(process.env.ORDER_POLL_MS ?? "400"),
  entryCooldownMs: Number(process.env.ENTRY_COOLDOWN_MS ?? "5000"),
  exitCooldownMs: Number(process.env.EXIT_COOLDOWN_MS ?? "2000"),
  dryMarketInfo,
  balancePollMs: Number(process.env.BALANCE_POLL_MS ?? "1500"),
  fillLookbackMs: Number(process.env.FILL_LOOKBACK_MS ?? String(6 * 60 * 60 * 1000)),
  positionSyncMs: Number(process.env.POSITION_SYNC_MS ?? "3000"),
});

// Public WS: 호가를 받아서 봇에 top-of-book을 전달
const ws = new CoinonePublicWs(logger, {
  url: process.env.COINONE_WS_URL ?? "wss://stream.coinone.co.kr",
  market,
  pingIntervalMs: Number(process.env.PING_INTERVAL_MS ?? "25000"),
  reconnectDelayMs: Number(process.env.RECONNECT_DELAY_MS ?? "3000"),
  sampleIntervalMs: Number(process.env.SAMPLE_INTERVAL_MS ?? "1000"),
  emitIntervalMs: Number(process.env.EMIT_INTERVAL_MS ?? "100"),
  onTop: bot.onTop,
});

ws.start();
// REST가 잠깐 불안정해도 WS는 계속 돌게 하고, 봇 시작만 재시도한다.
void (async () => {
  while (true) {
    try {
      await bot.start();
      return;
    } catch (err) {
      logger.error({ err }, "Bot start failed; retrying in 5s");
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
})();

// 종료 시그널 처리
process.on("SIGINT", () => {
  logger.warn("SIGINT received, stopping...");
  bot.stop();
  ws.stop();
  process.exit(0);
});
process.on("SIGTERM", () => {
  logger.warn("SIGTERM received, stopping...");
  bot.stop();
  ws.stop();
  process.exit(0);
});
