import { asLabel } from "../utils/titleCase";
import { statusTone } from "./StatusChip";

// Raw status words from the server ("available", "on_trip") read like "Available", "On Trip", the same as everywhere else.
export function statusLabel(text) {
  if (typeof text !== "string") return text;
  return asLabel(/^[a-z]/.test(text) ? text.replace(/_/g, " ") : text, 8);
}

// Known status words always get their fixed colour (see StatusChip); anything else keeps the tone passed in.
export function StatusPill({ tone = "neutral", children }) {
  const fallback = tone === "primary" ? "info" : tone;
  const resolved = typeof children === "string" ? statusTone(children, fallback) : fallback;
  return <span className={`status-pill ${resolved}`}>{statusLabel(children)}</span>;
}
