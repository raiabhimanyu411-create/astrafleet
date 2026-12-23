// Slows down password guessing on /api/auth/login (office users and driver app use the same login).
//   - One account: after 5 wrong passwords in 15 minutes, that email is paused for 15 minutes.
//   - One network address: after 50 wrong passwords in 15 minutes (many accounts tried), it is paused.
// A correct login clears the account's count. Kept in memory: the server is a single process, and a
// restart only resets the counts, it never locks anyone out.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_ACCOUNT = 5;
const MAX_PER_ADDRESS = 50;

const failures = new Map(); // key -> [timestamps]

function recent(key, now) {
  const list = (failures.get(key) || []).filter(at => now - at < WINDOW_MS);
  if (list.length) failures.set(key, list); else failures.delete(key);
  return list;
}

function minutesLeft(list, now) {
  return Math.max(1, Math.ceil((list[0] + WINDOW_MS - now) / 60000));
}

function loginLimit(req, res, next) {
  const now = Date.now();
  const accountKey = `account:${String(req.body?.email || "").trim().toLowerCase()}`;
  const addressKey = `address:${req.ip}`;
  const account = recent(accountKey, now);
  const address = recent(addressKey, now);
  const blocked = account.length >= MAX_PER_ACCOUNT ? account : address.length >= MAX_PER_ADDRESS ? address : null;
  if (blocked) {
    const minutes = minutesLeft(blocked, now);
    res.set("Retry-After", String(minutes * 60));
    return res.status(429).json({
      error: `Too many wrong passwords. For your security, login is paused for ${minutes} ${minutes === 1 ? "minute" : "minutes"}. If you forgot your password, ask your administrator to reset it.`
    });
  }
  res.on("finish", () => {
    if (res.statusCode === 401) {
      for (const key of [accountKey, addressKey]) failures.set(key, [...recent(key, Date.now()), Date.now()]);
    } else if (res.statusCode < 300) {
      failures.delete(accountKey);
    }
  });
  next();
}

// Old entries are dropped every 15 minutes so the map never grows without limit.
setInterval(() => { const now = Date.now(); for (const key of failures.keys()) recent(key, now); }, WINDOW_MS).unref();

module.exports = { loginLimit };
