import api from "../api/axios";

// One poller per notifications list, shared by everything on the page that shows it (the header bell,
// the pop-up notifier, the Notifications page). Before this, three components polled the same list on
// their own timers (every 10, 15 and 30 seconds), even in background tabs.
//   - one request every POLL_MS while the tab is visible; paused while it is hidden
//   - an immediate refresh when the tab becomes visible again, or on "admin-notification:refresh"
//     (fired after something is read / acknowledged)
// subscribe() returns an unsubscribe function; the poller stops when nobody is listening.
const POLL_MS = 20000;
const feeds = new Map();

function keyOf(url, params) {
  return `${url}?${JSON.stringify(params || {})}`;
}

function fetchFeed(feed) {
  if (feed.inFlight) return feed.inFlight;
  feed.inFlight = api.get(feed.url, feed.params ? { params: feed.params } : undefined)
    .then((response) => {
      feed.last = { data: response.data, error: null };
      feed.listeners.forEach((listener) => listener(feed.last));
    })
    .catch((error) => {
      feed.last = { data: feed.last?.data || null, error };
      feed.listeners.forEach((listener) => listener(feed.last));
    })
    .finally(() => { feed.inFlight = null; });
  return feed.inFlight;
}

function start(feed) {
  const tick = () => { if (document.visibilityState === "visible") fetchFeed(feed); };
  feed.timer = window.setInterval(tick, POLL_MS);
  feed.onVisible = () => { if (document.visibilityState === "visible") fetchFeed(feed); };
  feed.onRefresh = () => fetchFeed(feed);
  document.addEventListener("visibilitychange", feed.onVisible);
  window.addEventListener("admin-notification:refresh", feed.onRefresh);
  fetchFeed(feed);
}

function stop(feed) {
  window.clearInterval(feed.timer);
  document.removeEventListener("visibilitychange", feed.onVisible);
  window.removeEventListener("admin-notification:refresh", feed.onRefresh);
  feeds.delete(feed.key);
}

export function subscribeNotifications(url, params, listener) {
  const key = keyOf(url, params);
  let feed = feeds.get(key);
  if (!feed) {
    feed = { key, url, params, listeners: new Set(), last: null, inFlight: null };
    feeds.set(key, feed);
    feed.listeners.add(listener);
    start(feed);
  } else {
    feed.listeners.add(listener);
    if (feed.last) listener(feed.last);
  }
  return () => {
    feed.listeners.delete(listener);
    if (!feed.listeners.size) stop(feed);
  };
}

// Read again now (after a change). Every subscriber of this list gets the new data.
export function refreshNotifications(url) {
  return Promise.all([...feeds.values()].filter((feed) => feed.url === url).map((feed) => fetchFeed(feed)));
}
