// "12 pallets of tiles, 6 t" → { pallets: 12, weightKg: 6000 }. What cannot be read is null.
export function readAmounts(text) {
  const value = String(text || "").replace(/(\d),(\d{3})\b/g, "$1$2");
  const pallets = value.match(/(\d+(?:\.\d+)?)\s*(?:x\s*)?(?:pallets?|plts?|pal)\b/i);
  const weight = value.match(/(\d+(?:\.\d+)?)\s*(kgs?|kilos?|t|tons?|tonnes?)\b/i);
  return {
    pallets: pallets ? Number(pallets[1]) : null,
    weightKg: weight ? Math.round(Number(weight[1]) * (/^k/i.test(weight[2]) ? 1 : 1000)) : null
  };
}

// The amounts of a line: what the text says now, or what was saved with it before.
export const amountsOf = line => {
  const read = readAmounts(line.description);
  return { pallets: read.pallets ?? (line.pallets == null ? null : Number(line.pallets)), weightKg: read.weightKg ?? (line.weightKg == null ? null : Number(line.weightKg)) };
};

// Short text for a tag: "12 pallets", or the goods themselves when no number of pallets is known.
export function amountLabel(lines) {
  const pallets = lines.map(line => amountsOf(line).pallets);
  if (lines.length && pallets.every(count => count > 0)) {
    const total = pallets.reduce((sum, count) => sum + count, 0);
    return `${total} pallet${total === 1 ? "" : "s"}`;
  }
  const names = lines.map(line => String(line.description || "").trim()).filter(Boolean).join(", ");
  return names.length > 34 ? `${names.slice(0, 32)}…` : names || "goods";
}

// What happens at a place: "load", "unload", "both" or null. Same rule as workAt in backend/utils/jobGoods.js.
export function workAt(place, lines) {
  const named = lines.filter(line => line.description.trim());
  const on = named.some(line => line.load === place), off = named.some(line => line.unload === place);
  return on && off ? "both" : on ? "load" : off ? "unload" : null;
}

// The most pallets on the truck at any moment. order: point keys in driving order; keys read with loadOf / unloadOf.
export function mostPallets(lines, order, loadOf = line => line.load, unloadOf = line => line.unload) {
  let now = 0, most = 0;
  for (const key of order) {
    for (const line of lines) if (unloadOf(line) === key) now -= amountsOf(line).pallets || 0;
    for (const line of lines) if (loadOf(line) === key) now += amountsOf(line).pallets || 0;
    most = Math.max(most, now);
  }
  return most;
}

// "Unit 4, Aston, Birmingham B6 7EU" → "Birmingham B6 7EU": enough to pick a stop from a list.
export function shortPlace(address) {
  return String(address || "").split(/[,\n]/).map(part => part.trim()).filter(Boolean).slice(-1)[0]?.slice(0, 34) || "";
}

// A UK full trailer takes 26 standard pallets; used until the trailer's own number is recorded.
export const DEFAULT_PALLET_SPACES = 26;
