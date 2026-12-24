// A count or amount of zero is not a problem, so it never shows red or orange.
// "0", 0, "£0.00", "0%" -> "neutral"; anything else keeps the tone the server sent.
export function isZeroValue(value) {
  if (value === 0) return true;
  if (typeof value !== "string") return false;
  const digits = value.replace(/[£$€,%\s]/g, "");
  return digits !== "" && Number(digits) === 0;
}

export function zeroTone(value, tone) {
  return isZeroValue(value) && ["danger", "warning"].includes(tone) ? "neutral" : tone;
}
