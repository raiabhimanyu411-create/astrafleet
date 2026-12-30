// Limits for the two pages anyone can reach without a login.
//
// Login (office users and the driver app use the same one), counted over 15 minutes:
//   - one account from one network address: paused after 5 wrong passwords. Someone who only knows a
//     colleague's email therefore cannot lock that colleague out from another address;
//   - one account from all addresses together: paused after 30 (guessing spread over many machines);
//   - one address: paused after 50 wrong passwords (many accounts tried).
// An attempt counts against its account from the moment it arrives, so sending many guesses at the same
// moment does not get past the limit. A correct login clears that account's count for that address.
//
// Access requests: 10 per address per hour.
//
// Kept in memory: the server is a single process, and a restart only resets the counts.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_ACCOUNT_AND_ADDRESS = 5;
const MAX_PER_ACCOUNT = 30;
const MAX_PER_ADDRESS = 50;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const MAX_REGISTRATIONS = 10;

const failures = new Map(); // key -> [timestamps of wrong passwords]
const checking = new Map(); // key -> number of attempts being checked right now
const registrations = new Map(); // address -> [timestamps]

function recent(map, key, now, windowMs) {
  const list = (map.get(key) || []).filter(at => now - at < windowMs);
  if (list.length) map.set(key, list); else map.delete(key);
  return list;
}

function minutesLeft(list, now, windowMs) {
  return Math.max(1, Math.ceil((list[0] + windowMs - now) / 60000));
}

const plural = minutes => `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;

function loginLimit(req, res, next) {
  const now = Date.now();
  const email = String(req.body?.email || "").trim().toLowerCase();
  const pairKey = `pair:${email}|${req.ip}`;
  const accountKey = `account:${email}`;
  const addressKey = `address:${req.ip}`;
  const limits = [[pairKey, MAX_PER_ACCOUNT_AND_ADDRESS], [accountKey, MAX_PER_ACCOUNT], [addressKey, MAX_PER_ADDRESS]];

  for (const [key, max] of limits) {
    const list = recent(failures, key, now, WINDOW_MS);
    if (list.length >= max) {
      const minutes = minutesLeft(list, now, WINDOW_MS);
      res.set("Retry-After", String(minutes * 60));
      return res.status(429).json({
        error: `Too many wrong passwords. For your security, login is paused for ${plural(minutes)}. If you forgot your password, ask your administrator to reset it.`
      });
    }
    // The address is not held to this: a whole depot may sign in at the same moment.
    if (key !== addressKey && list.length + (checking.get(key) || 0) >= max) {
      res.set("Retry-After", "5");
      return res.status(429).json({ error: "Too many login attempts at the same moment. Wait a few seconds and try again." });
    }
  }

  const accountKeys = [pairKey, accountKey];
  for (const key of accountKeys) checking.set(key, (checking.get(key) || 0) + 1);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    for (const key of accountKeys) {
      const left = checking.get(key) - 1;
      if (left > 0) checking.set(key, left); else checking.delete(key);
    }
    if (res.statusCode === 401) {
      const at = Date.now();
      for (const [key] of limits) failures.set(key, [...recent(failures, key, at, WINDOW_MS), at]);
    } else if (res.statusCode < 300) {
      failures.delete(pairKey);
    }
  };
  // Counted when the answer is made, not when it is received: hanging up early is no way round the limit,
  // and a phone that loses signal is not counted as a wrong password.
  const json = res.json.bind(res);
  res.json = body => {
    finish();
    return json(body);
  };
  return next();
}

// An admin gave this account a new password: whoever was locked out may sign in at once.
function clearLoginPause(email) {
  const account = String(email || "").trim().toLowerCase();
  for (const key of failures.keys()) {
    if (key === `account:${account}` || key.startsWith(`pair:${account}|`)) failures.delete(key);
  }
}

// Changing your own password asks for the current one: 5 wrong tries, then the same 15-minute pause.
// Returns the message to refuse with, or null.
function ownPasswordPause(userId) {
  const now = Date.now();
  const list = recent(failures, `own:${userId}`, now, WINDOW_MS);
  return list.length >= MAX_PER_ACCOUNT_AND_ADDRESS
    ? `Too many wrong passwords. Try again in ${plural(minutesLeft(list, now, WINDOW_MS))}.`
    : null;
}
// Counted when the try starts, so many tries at the same moment do not get past the limit; a right one clears it.
function countOwnPasswordTry(userId) {
  const now = Date.now();
  failures.set(`own:${userId}`, [...recent(failures, `own:${userId}`, now, WINDOW_MS), now]);
}
const clearOwnPasswordTries = userId => failures.delete(`own:${userId}`);

function registerLimit(req, res, next) {
  const now = Date.now();
  const list = recent(registrations, req.ip, now, REGISTER_WINDOW_MS);
  if (list.length >= MAX_REGISTRATIONS) {
    const minutes = minutesLeft(list, now, REGISTER_WINDOW_MS);
    res.set("Retry-After", String(minutes * 60));
    return res.status(429).json({ error: `Too many access requests from this network. Try again in ${plural(minutes)}, or ask your admin for help.` });
  }
  registrations.set(req.ip, [...list, now]);
  return next();
}

// Old entries are dropped every 15 minutes so the maps never grow without limit.
setInterval(() => {
  const now = Date.now();
  for (const key of failures.keys()) recent(failures, key, now, WINDOW_MS);
  for (const key of registrations.keys()) recent(registrations, key, now, REGISTER_WINDOW_MS);
}, WINDOW_MS).unref();

module.exports = { clearLoginPause, clearOwnPasswordTries, countOwnPasswordTry, loginLimit, ownPasswordPause, registerLimit };
