# coinone-usdc

Coinone `USDC-KRW` 스캘핑 봇(지정가, 1포지션)입니다.  
Public WS로 최우선 호가를 받고, Private REST로 잔고/주문/취소를 수행합니다.

## 전략(현재 기본값)

- 진입: 포지션이 없으면 `bestAsk`에 지정가 매수
- 청산: `bestBid >= entryPrice + TP_KRW` 이면 익절, `bestBid <= entryPrice - SL_KRW` 이면 손절
- 재진입: 청산(또는 잔고 기준 포지션 해제) 후 `bestAsk <= (exitPrice - REENTRY_OFFSET_KRW)`일 때만 재진입
- 포지션: 1개만 유지(잔고 기반으로 포지션 유무를 동기화)

기본값은 `.env`/`.env.example`에 있습니다.

## 실행

```bash
pnpm start
```

`pnpm start`는 `tsc`로 `dist/` 빌드 후 `node dist/index.js`로 실행합니다.

## 실거래/드라이런

- 드라이런: `.env`에서 `ENABLE_TRADING=0`
  - WS/로그/상태파일은 돌지만 실제 주문은 넣지 않습니다.
- 실거래: `.env`에서 `ENABLE_TRADING=1`
  - `ACCESS_KEY`, `SECRET_KEY`가 필요합니다.

## 주요 환경변수

- `MARKET`: 기본 `USDC-KRW`
- `ENABLE_TRADING`: `0`/`1`
- `MAX_KRW`: 포지션당 최대 원화 사용량(예: `100000`)
- `TP_KRW`: 익절 폭(기본 `1`)
- `SL_KRW`: 손절 폭(기본 `2`)
- `REENTRY_OFFSET_KRW`: 청산 후 재진입 대기 폭(기본 `1`)
- `POST_ONLY`: `1`이면 post-only 지정가 시도(거절될 수 있음)
- `STATE_PATH`: 상태파일 경로(기본 `./state/bot.json`)

운영 중 state와 실제 잔고가 엇갈리지 않게 `POSITION_SYNC_MS` 주기로 잔고 기반 동기화를 수행합니다.

## 로그

- 앱 로그 파일: `logs/bot.log`
- 로그 회전/압축/보관: OS `logrotate`로 처리합니다.

레포에 예시 설정이 있습니다: `ops/logrotate.d/coinone-usdc`.

적용 예시:

```bash
sudo cp ops/logrotate.d/coinone-usdc /etc/logrotate.d/coinone-usdc
sudo logrotate -vf /etc/logrotate.d/coinone-usdc
```

`logs/` 디렉토리가 그룹/전체 쓰기 권한이면 logrotate가 스킵할 수 있으니, 설정에 `su yt4307 yt4307`를 사용합니다.

## PM2

```bash
pm2 start pnpm --name coinone-usdc-bot -- start
pm2 logs coinone-usdc-bot
pm2 restart coinone-usdc-bot --update-env
```

## 주의사항

- 실거래 모드에서는 실행 즉시 주문이 나갈 수 있습니다(포지션이 없고 재진입 게이트 조건을 만족하면 진입).
- 장애/네트워크/응답형태 변경을 대비해, 항상 Coinone 앱에서 미체결 주문/잔고를 같이 확인하세요.

