import { statusTone } from "./StatusChip";

// Raw status words from the server ("available", "on_trip") read like "Available", "On trip", the same
// as everywhere else. Text that already has capitals or starts with a number is left alone.
export function statusLabel(text) {
  if (!/^[a-z]/.test(text)) return text;
  const words = text.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// Known status words always get their fixed colour (see StatusChip); anything else keeps the tone passed in.
export function StatusPill({ tone = "neutral", children }) {
  const fallback = tone === "primary" ? "info" : tone;
  const resolved = typeof children === "string" ? statusTone(children, fallback) : fallback;
  return <span className={`status-pill ${resolved}`}>{typeof children === "string" ? statusLabel(children) : children}</span>;
}
