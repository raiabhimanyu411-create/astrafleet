// Labels, headings, buttons, tabs and statuses are shown in title case: "Client Name", "Ready to Invoice".
// Full sentences are left alone. Words that already have a capital or a number (MOT, 2nd) and units stay as they are.
const SMALL = new Set(["a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "into", "nor", "of", "on", "or", "per", "than", "the", "to", "via", "vs", "with"]);
const UNITS = new Set(["kg", "km", "km/h", "mi", "mph", "mpg", "psi", "mm", "cm", "m", "t", "h", "p", "min", "mins", "hrs", "e.g.", "i.e.", "x"]);
const up = word => word.replace(/[a-z]/, letter => letter.toUpperCase());

export function titleCase(text, { start = true, end = true } = {}) {
  if (typeof text !== "string") return text;
  const parts = text.split(/(\s+)/);
  const words = parts.map((part, i) => (/[A-Za-z]/.test(part) ? i : -1)).filter(i => i >= 0);
  const first = start ? words[0] : -1, last = end ? words[words.length - 1] : -1;
  return parts.map((part, i) => {
    if (!/[a-z]/.test(part) || /[@_]|:\/\/|^\//.test(part) || part.startsWith("www.")) return part;
    const before = parts.slice(0, i).join("").trimEnd();
    const fresh = i === first || /[:·/(–—?.!]$/.test(before) && before !== "" || /^[("“]/.test(part);
    const bare = part.replace(/^[("“]+|[)"”:,?!…]+$|\.{3}$/g, "");
    if (/[A-Z0-9]/.test(bare)) return /^[A-Z][a-z]+-[a-z]/.test(bare) ? part.replace(/-([a-z]+)/g, (all, word) => (SMALL.has(word) ? all : `-${up(word)}`)) : part;
    if (UNITS.has(bare)) return part;
    if (SMALL.has(bare) && !fresh && i !== last) return part;
    return part.split(/([-/])/).map((piece, k) => (k && SMALL.has(piece) ? piece : up(piece))).join("");
  }).join("");
}

// True for short label-like text; false for a sentence.
export const isLabel = (text, most = 6) => {
  const plain = String(text).trim();
  return plain !== "" && plain.split(/\s+/).length <= most && !/[^.]\.$|[.!?;] \S|, .*\b(is|are|was|be|not)\b/.test(plain);
};

// For text that comes from the server and is shown as a label.
export const asLabel = (text, most) => (typeof text === "string" && isLabel(text, most) ? titleCase(text) : text);
