function splitDecimal(s: string) {
  const trimmed = s.trim();
  const [i, f] = trimmed.split(".");
  return { i: i ?? "", f: f ?? "" };
}

// "0.0001" -> 4
export function decimalsOf(step: string) {
  const { f } = splitDecimal(step);
  return f.length;
}

// 문자열 소수를 고정 소수점 정수(BigInt)로 변환 (scale 자리)
export function parseToScaledInt(value: string, scale: number): bigint {
  const { i, f } = splitDecimal(value);
  const sign = i.startsWith("-") ? -1n : 1n;
  const iAbs = i.replace("-", "");
  const fPadded = (f + "0".repeat(scale)).slice(0, scale);
  const digits = `${iAbs || "0"}${fPadded}`;
  const bi = BigInt(digits || "0");
  return sign * bi;
}

// 고정 소수점 정수(BigInt)를 문자열 소수로 변환
export function scaledIntToString(value: bigint, scale: number) {
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  const s = abs.toString().padStart(scale + 1, "0");
  const intPart = s.slice(0, s.length - scale);
  const fracPart = s.slice(s.length - scale);
  if (scale === 0) return `${sign}${intPart}`;

  const fracTrimmed = fracPart.replace(/0+$/, "");
  if (!fracTrimmed) return `${sign}${intPart}`;
  return `${sign}${intPart}.${fracTrimmed}`;
}

// step 단위로 내림
export function floorToStepScaled(valueScaled: bigint, stepScaled: bigint) {
  if (stepScaled <= 0n) throw new Error("stepScaled must be > 0");
  return (valueScaled / stepScaled) * stepScaled;
}
