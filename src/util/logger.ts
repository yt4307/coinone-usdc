import pino from "pino";
import fs from "node:fs";
import path from "node:path";

export function makeLogger(logDir: string) {
  fs.mkdirSync(logDir, { recursive: true });

  // 단일 파일로 기록하고, 회전/압축/보관은 logrotate에 맡긴다.
  const logfile = path.join(logDir, "bot.log");

  return pino(
    { level: "info" },
    pino.destination({ dest: logfile, sync: false })
  );
}
