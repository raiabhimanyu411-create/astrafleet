// Runs requests that share a key one after another. Booking checks ("is this truck free?") and money
// checks ("is this more than the balance?") read first and write after, so two requests sent at the
// same moment could both pass the check. With this, the second one waits and then sees the first one's
// write. The server runs as a single Node process (npm start), so an in-memory queue is enough; if it is
// ever run as several processes, this must move to a database lock.
const queues = new Map();
const MAX_HOLD_MS = 30000; // a stuck request never blocks the queue for longer than this

function serialise(keyOf) {
  return (req, res, next) => {
    const key = typeof keyOf === "function" ? keyOf(req) : keyOf;
    const previous = queues.get(key) || Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    queues.set(key, tail);

    previous.then(() => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        release();
        if (queues.get(key) === tail) queues.delete(key);
      };
      const timer = setTimeout(finish, MAX_HOLD_MS);
      res.once("finish", finish);
      res.once("close", finish);
      next();
    });
  };
}

module.exports = { serialise };
