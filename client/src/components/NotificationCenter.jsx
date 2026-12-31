import { asLabel } from "../utils/titleCase";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import api from "../api/axios";
import { handleAlert } from "../api/adminApi";
import { StateNotice } from "./StateNotice";
import { SeverityIcon } from "./SeverityIcon";
import { StatusPill } from "./StatusPill";
import { confirmDialog } from "./AppDialog";
import { refreshNotifications, subscribeNotifications } from "../utils/notificationsFeed";
import { apiErrorMessage } from "../utils/apiError";

const toneLabel = { danger: "Urgent", warning: "Warning", info: "Info" };
const tonePill = { danger: "danger", warning: "warning", info: "neutral" };

function formatNotificationDate(value) {
  if (!value) return "Now";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Now";
  return date.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/London"
  });
}

export function NotificationCenter({
  fetchUrl,
  paramKey,
  paramValue,
  title = "Notification Centre",
  eyebrow = "Live feed",
  emptyTitle = "No active notifications",
  emptyBody = "Everything is clear right now.",
  // Alerts → Updates shows news only (tester review): open problems are already under Needs Action.
  newsOnly = false
}) {
  const navigate = useNavigate();
  const [data, setData] = useState({ count: 0, notifications: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("all");
  const [selected, setSelected] = useState(null);
  const [busyId, setBusyId] = useState("");

  // Read again now (after an action); every view of this list updates through the shared poller.
  const load = useCallback(() => refreshNotifications(fetchUrl), [fetchUrl]);

  useEffect(() => {
    const params = paramKey && paramValue ? { [paramKey]: paramValue } : {};
    return subscribeNotifications(fetchUrl, params, ({ data: body, error: loadError }) => {
      if (body) {
        const list = (body.notifications || []).filter(item => !newsOnly || !item.alertKey);
        setData({ count: newsOnly ? list.filter(item => !item.isRead).length : body.count || 0, notifications: list });
        setError("");
      } else if (loadError) {
        setError("Notifications could not be loaded.");
      }
      setLoading(false);
    });
  }, [fetchUrl, paramKey, paramValue, newsOnly]);

  const counts = useMemo(() => ({
    all: data.notifications.length,
    unread: data.notifications.filter(item => !item.isRead).length,
    priority: data.notifications.filter(item => item.isPriority).length,
    danger: data.notifications.filter(item => item.type === "danger").length
  }), [data.notifications]);

  const filtered = useMemo(() => {
    if (filter === "unread") return data.notifications.filter(item => !item.isRead);
    if (filter === "priority") return data.notifications.filter(item => item.isPriority);
    if (filter === "danger") return data.notifications.filter(item => item.type === "danger");
    return data.notifications;
  }, [data.notifications, filter]);

  async function runAction(item, action, request) {
    setBusyId(`${item.id}-${action}`);
    setError("");
    try {
      await request();
      if (action === "delete") setSelected(null);
      if (selected?.id === item.id && action !== "delete") {
        setSelected(current => current ? {
          ...current,
          isRead: action === "read" ? true : action === "unread" ? false : current.isRead,
          isPriority: action === "priority" ? !current.isPriority : current.isPriority,
          acknowledged: action === "ack" ? true : current.acknowledged
        } : current);
      }
      await load(false);
      window.dispatchEvent(new CustomEvent("admin-notification:refresh"));
    } catch (err) {
      setError(apiErrorMessage(err, "Notification action could not be completed."));
    } finally {
      setBusyId("");
    }
  }

  function setRead(item, isRead = true) {
    return runAction(item, isRead ? "read" : "unread", () => api.patch(
      `${fetchUrl}/${encodeURIComponent(item.id)}/read`,
      { isRead }
    ));
  }

  function acknowledge(item) {
    return runAction(item, "ack", () => handleAlert(item.alertKey));
  }

  function togglePriority(item) {
    return runAction(item, "priority", () => api.patch(
      `${fetchUrl}/${encodeURIComponent(item.id)}/priority`,
      { isPriority: !item.isPriority }
    ));
  }

  async function removeNotification(item) {
    if (!(await confirmDialog({ title: "Delete This Notification?", message: `"${item.title}" will be removed from your inbox.`, confirmLabel: "Delete", tone: "danger" }))) return;
    return runAction(item, "delete", () => api.delete(`${fetchUrl}/${encodeURIComponent(item.id)}`));
  }

  async function markAllRead() {
    const unreadIds = data.notifications.filter(item => !item.isRead).map(item => item.id);
    if (!unreadIds.length) return;
    setBusyId("read-all");
    try {
      await api.post(`${fetchUrl}/read-all`, { ids: unreadIds });
      await load(false);
      window.dispatchEvent(new CustomEvent("admin-notification:refresh"));
    } catch (err) {
      setError(apiErrorMessage(err, "Notifications could not be marked as read."));
    } finally {
      setBusyId("");
    }
  }

  function viewDetails(item) {
    setSelected(item);
    if (!item.isRead) setRead(item);
  }

  function openLinkedRecord(item) {
    if (!item.link) return;
    if (!item.isRead) setRead(item);
    setSelected(null);
    navigate(item.link);
  }

  return (
    <>
      <section className="content-card notification-center-card" id="notifications">
        <div className="notification-inbox-top">
          <div>
            <span className="card-label">{eyebrow}</span>
            <h2>{asLabel(title, 14)}</h2>
            <p>Problems from the Alerts page, and news from drivers and the team.</p>
          </div>
          <div className="notification-center-actions">
            <StatusPill tone={data.count > 0 ? "warning" : "success"}>{data.count} Unread</StatusPill>
            <button className="header-action-button" disabled={!counts.unread || busyId === "read-all"} onClick={markAllRead} type="button">
              {busyId === "read-all" ? "Updating…" : "Mark All Read"}
            </button>
            <button className="header-action-button" onClick={() => load(false)} type="button">Refresh</button>
          </div>
        </div>

        <StateNotice loading={loading} error={error} />

        <div className="notification-filter-row" role="group" aria-label="Notification filters">
          {[
            ["all", "All"],
            ["unread", "Unread"],
            ["priority", "Priority"],
            !newsOnly && ["danger", "Urgent"]
          ].filter(Boolean).map(([key, label]) => (
            <button className={`notification-filter-btn${filter === key ? " active" : ""}`} key={key} onClick={() => setFilter(key)} type="button">
              {asLabel(label)}<span>{counts[key]}</span>
            </button>
          ))}
        </div>

        {filtered.length === 0 ? (
          <div className="notification-empty-state">
            <strong>{emptyTitle}</strong>
            <p>{filter === "all" ? emptyBody : "No notifications match this filter."}</p>
          </div>
        ) : (
          <div className="notification-center-list">
            {filtered.map(item => (
              <article className={`notification-center-item ${item.type || "info"}${item.isRead ? " read" : " unread"}${item.isPriority ? " priority" : ""}`} key={item.id}>
                <button className="notification-center-open" onClick={() => viewDetails(item)} type="button">
                  <span className="notification-center-icon" aria-hidden="true">
                    <SeverityIcon type={item.type || "info"} />
                  </span>
                  <span className="notification-center-copy">
                    <span className="notification-item-meta">
                      <span>{item.source || toneLabel[item.type] || "Notification"}</span>
                      <span>{formatNotificationDate(item.createdAt)}</span>
                    </span>
                    <strong>{asLabel(item.title, 14)}</strong>
                    <span className="notification-body-preview">{item.body}{item.handledBy ? ` ${item.handledBy} is on it.` : ""}</span>
                  </span>
                </button>
                <div className="notification-center-item-actions">
                  {item.isPriority && <StatusPill tone="warning">Priority</StatusPill>}
                  <StatusPill tone={item.isRead ? "neutral" : tonePill[item.type] || "neutral"}>
                    {item.isRead ? "Read" : toneLabel[item.type] || "New"}
                  </StatusPill>
                  <button className={`notification-icon-action${item.isPriority ? " active" : ""}`} title={item.isPriority ? "Remove Priority" : "Mark Priority"} onClick={() => togglePriority(item)} type="button">★</button>
                  <button className="notification-text-action" onClick={() => setRead(item, !item.isRead)} type="button">
                    {item.isRead ? "Mark Unread" : "Mark Read"}
                  </button>
                  <button className="notification-text-action" onClick={() => viewDetails(item)} type="button">Details</button>
                  {!item.alertKey && <button className="notification-icon-action danger" title="Delete Notification" onClick={() => removeNotification(item)} type="button">×</button>}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {selected && (
        <div className="notification-detail-overlay" onClick={() => setSelected(null)}>
          <aside className="notification-detail-panel" aria-modal="true" role="dialog" onClick={event => event.stopPropagation()}>
            <div className={`notification-detail-accent ${selected.type || "info"}`} />
            <div className="notification-detail-head">
              <div>
                <span className="card-label">{selected.source || "Admin Notification"}</span>
                <h2>{asLabel(selected.title, 14)}</h2>
              </div>
              <button className="notification-detail-close" aria-label="Close details" onClick={() => setSelected(null)} type="button">×</button>
            </div>
            <div className="notification-detail-body">
              <div className="notification-detail-status">
                <StatusPill tone={tonePill[selected.type] || "neutral"}>{toneLabel[selected.type] || "Info"}</StatusPill>
                <StatusPill tone={selected.isRead ? "neutral" : "warning"}>{selected.isRead ? "Read" : "Unread"}</StatusPill>
                {selected.isPriority && <StatusPill tone="warning">Priority</StatusPill>}
              </div>
              <p className="notification-detail-message">{selected.body}</p>
              <dl className="notification-detail-meta">
                <div><dt>Received</dt><dd>{formatNotificationDate(selected.createdAt)}</dd></div>
                {selected.handledBy && <div><dt>On It</dt><dd>{selected.handledBy}</dd></div>}
              </dl>
            </div>
            <div className="notification-detail-actions">
              {selected.link && <button className="af-submit-btn" onClick={() => openLinkedRecord(selected)} type="button">Open</button>}
              <button className={`header-action-button${selected.isPriority ? " active" : ""}`} onClick={() => togglePriority(selected)} type="button">
                {selected.isPriority ? "Remove Priority" : "Mark Priority"}
              </button>
              {selected.alertKey && !selected.acknowledged && <button className="header-action-button" onClick={() => acknowledge(selected)} type="button">I'm on It</button>}
              <button className="header-action-button" onClick={() => setRead(selected, !selected.isRead)} type="button">
                {selected.isRead ? "Mark Unread" : "Mark Read"}
              </button>
              {!selected.alertKey && <button className="header-action-button danger" onClick={() => removeNotification(selected)} type="button">Delete</button>}
            </div>
          </aside>
        </div>
      )}
    </>
  );
}
