// City of an internet address, looked up in a file on this server (DB-IP City Lite): no address is ever sent out.
// The file is large, so only the few places that are needed are read from it, never the whole file.
// The city is an estimate. Without the file, or for a private address, the answer is null.
const fs = require("fs");
const net = require("net");
const path = require("path");

const FOLDER = path.join(__dirname, "..", "node_modules", "@ip-location-db", "dbip-city-mmdb");
const MARKER = Buffer.from("\xab\xcd\xefMaxMind.com", "latin1");
const files = {};

const readAt = (fd, position, length) => {
  const buffer = Buffer.alloc(length);
  fs.readSync(fd, buffer, 0, length, position);
  return buffer;
};

// The MaxMind DB format: https://maxmind.github.io/MaxMind-DB/
function decode(fd, base, offset) {
  let at = base + offset;
  const next = length => { const part = readAt(fd, at, length); at += length; return part; };
  const number = length => (length ? next(length).readUIntBE(0, length) : 0);
  const control = number(1);
  let type = control >> 5;
  if (type === 1) {
    const size = (control >> 3) & 3, low = control & 7;
    const target = size === 3 ? number(4) : low * 2 ** (8 * (size + 1)) + number(size + 1) + [0, 2048, 526336][size];
    return { value: decode(fd, base, target).value, end: at - base };
  }
  if (type === 0) type = 7 + number(1);
  let size = control & 31;
  if (size === 29) size = 29 + number(1);
  else if (size === 30) size = 285 + number(2);
  else if (size === 31) size = 65821 + number(3);
  if (type === 7 || type === 11) {
    const value = type === 7 ? {} : [];
    let position = at - base;
    for (let i = 0; i < size; i++) {
      let key = i;
      if (type === 7) { const name = decode(fd, base, position); key = name.value; position = name.end; }
      const item = decode(fd, base, position);
      value[key] = item.value;
      position = item.end;
    }
    return { value, end: position };
  }
  if (type === 14) return { value: Boolean(size), end: at - base };
  const raw = next(size);
  const value = type === 2 ? raw.toString("utf8") : [5, 6].includes(type) ? (size ? raw.readUIntBE(0, size) : 0) : null;
  return { value, end: at - base };
}

function open(name) {
  if (files[name] !== undefined) return files[name];
  try {
    const fd = fs.openSync(path.join(FOLDER, name), "r");
    const size = fs.fstatSync(fd).size, tailSize = Math.min(size, 131072);
    const start = size - tailSize + readAt(fd, size - tailSize, tailSize).lastIndexOf(MARKER) + MARKER.length;
    const meta = decode(fd, start, 0).value;
    files[name] = { fd, nodes: meta.node_count, bits: meta.record_size, version: meta.ip_version };
  } catch (error) {
    console.error("[City] The city file is not available:", error.message);
    files[name] = null;
  }
  return files[name];
}

const isPrivate = ip => /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(ip) || /^(::1?$|f[cd]|fe[89ab])/i.test(ip);

function bitsOf(ip) {
  if (net.isIPv4(ip)) return ip.split(".").map(Number);
  const [head, tail] = ip.split("::");
  const groups = text => (text ? text.split(":") : []);
  const left = groups(head), right = groups(tail);
  const all = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return all.flatMap(group => { const value = parseInt(group, 16); return [value >> 8, value & 255]; });
}

function cityOf(ip) {
  if (!net.isIP(ip || "") || isPrivate(ip) || ip.includes("::ffff:") || ip.includes("%")) return null;
  try {
    const file = open(net.isIPv4(ip) ? "dbip-city-ipv4.mmdb" : "dbip-city-ipv6.mmdb");
    if (!file) return null;
    const bytes = bitsOf(ip), nodeSize = file.bits / 4;
    if (file.version === 6 && bytes.length === 4) bytes.unshift(...Array(12).fill(0));
    let node = 0;
    for (let bit = 0; bit < bytes.length * 8 && node < file.nodes; bit++) {
      const right = (bytes[bit >> 3] >> (7 - (bit & 7))) & 1;
      const record = readAt(file.fd, node * nodeSize, nodeSize);
      if (file.bits === 28) node = right ? (record[3] & 15) * 2 ** 24 + record.readUIntBE(4, 3) : (record[3] >> 4) * 2 ** 24 + record.readUIntBE(0, 3);
      else node = record.readUIntBE(right ? nodeSize / 2 : 0, nodeSize / 2);
    }
    if (node <= file.nodes) return null;
    const found = decode(file.fd, file.nodes * nodeSize + 16, node - file.nodes - 16).value;
    // "London (Croydon)" and "London" are the same city for the person reading it.
    const city = String(found.city || "").replace(/\s*\(.*$/, "").trim();
    const country = String(found.country_code || "");
    return [city, country && country !== "GB" ? country : ""].filter(Boolean).join(", ").slice(0, 120) || null;
  } catch (error) {
    console.error("[City] Look-up failed:", error.message);
    return null;
  }
}

module.exports = { cityOf };
