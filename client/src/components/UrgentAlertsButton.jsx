import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { subscribeNotifications } from "../utils/notificationsFeed";

// Small red button in the top-right corner, next to the bell: "5 Urgent Alerts".
// It replaces the red banner that used to sit above every page. Same rule as the Alerts page
// "Urgent" view: a red alert that nobody has taken yet (reading it is not handling it).
// Shares the bell's poller (utils/notificationsFeed.js), so it adds no request.
export function UrgentAlertsButton({ fetchUrl = "/api/admin/notifications", to = "/admin/alerts?view=urgent" }) {
  const [count, setCount] = useState(0);

  useEffect(() => subscribeNotifications(fetchUrl, {}, ({ data }) => {
    if (!data) return;
    setCount((data.notifications || []).filter(item => item.type === "danger" && !item.acknowledged).length);
  }), [fetchUrl]);

  if (!count) return null;
  const label = `${count} Urgent Alert${count === 1 ? "" : "s"}`;
  return (
    <Link className="af-urgent-btn" to={to} title="Red alerts nobody has taken yet" aria-label={label}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3l7.5 13h-15zM10 8v3.5M10 13.8v.2" /></svg>
      <span className="af-urgent-count">{count}</span>
      <span className="af-urgent-text">Urgent Alert{count === 1 ? "" : "s"}</span>
    </Link>
  );
}
