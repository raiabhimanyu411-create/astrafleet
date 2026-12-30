// "Chrome, Windows" from what the browser says about itself. Unknown programs give an empty text.
const BROWSERS = [["Edge", /Edg(e|A|iOS)?\//], ["Opera", /OPR\//], ["Samsung Internet", /SamsungBrowser\//], ["Firefox", /(Firefox|FxiOS)\//], ["Chrome", /(Chrome|CriOS)\//], ["Safari", /Version\/.*Safari\//]];
const SYSTEMS = [["iPhone", /iPhone/], ["iPad", /iPad/], ["Android", /Android/], ["Windows", /Windows/], ["Chromebook", /CrOS/], ["Mac", /Macintosh|Mac OS X/], ["Linux", /Linux/]];
const first = (list, text) => list.find(([, pattern]) => pattern.test(text))?.[0];

exports.deviceOf = userAgent => {
  const text = String(userAgent || "");
  return [first(BROWSERS, text), first(SYSTEMS, text)].filter(Boolean).join(", ");
};
