import { asLabel } from "../../utils/titleCase";
import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { closeAlert, handleAlert } from "../../api/adminApi";
import { toast } from "../../components/AppDialog";
import { NotificationCenter } from "../../components/NotificationCenter";
import { StateNotice } from "../../components/StateNotice";
import { usePanelData } from "../../hooks/usePanelData";
import { getAuthSession } from "../../utils/authSession";
import { apiErrorMessage } from "../../utils/apiError";
import { exportCsv } from "../../utils/csv";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";

const PAGE = 50;
const when = value => {
  if (!value) return "";
  const date = new Date(value), day = { timeZone: "Europe/London", day: "2-digit", month: "short" };
  const time = date.toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
  const label = date.toLocaleDateString("en-GB", day);
  return label === new Date().toLocaleDateString("en-GB", day) ? `today, ${time}` : time === "00:00" ? label : `${label}, ${time}`;
};

function AlertRow({ item, busy, onHandle, onClose }) {
  return (
    <li className={`alert-row ${item.tone}`}>
      <div className="alert-row-text">
        <strong>{asLabel(item.title, 14)}</strong>
        <p>{item.body}</p>
        <small>
          {item.tone === "danger" && <span className="alert-row-urgent">Urgent</span>}
          <span>{item.type}</span>
          {item.since && <span>Since {when(item.since)}</span>}
          {item.handledBy && <span className="alert-row-owner">{item.handledBy} Is on It</span>}
        </small>
      </div>
      <div className="alert-row-actions">
        {item.links.map((link, index) => <Link key={link.to} className={index ? "header-action-button" : "af-submit-btn"} to={link.to}>{asLabel(link.label)}</Link>)}
        {item.handledBy
          ? <button className="header-action-button" type="button" disabled={busy} onClick={() => onHandle(item, false)}>Give Back</button>
          : <button className="header-action-button" type="button" disabled={busy} onClick={() => onHandle(item, true)}>I'm on It</button>}
        {item.canClose && <button className="header-action-button" type="button" disabled={busy} onClick={() => onClose(item)}>Done</button>}
      </div>
    </li>
  );
}

export function AdminAlertsPage() {
  const { data, error, loading, refetch } = usePanelData("/api/admin/alerts");
  const [params, setParams] = useSearchParams();
  // "Needs action" for everybody; "Updates" (news only: ETA changes, expenses, deletes) for admins.
  const isAdmin = getAuthSession()?.role === "admin";
  const tab = isAdmin && params.get("tab") === "updates" ? "updates" : "action";
  const view = ["urgent", "todo", "handled", "closed"].includes(params.get("view")) ? params.get("view") : "";
  const show = next => { setLimit(PAGE); setParams(next && next !== view ? { view: next } : {}, { replace: true }); };
  const [search, setSearch] = useState("");
  const [type, setType] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);

  const alerts = useMemo(() => data?.alerts || [], [data]);
  const closed = useMemo(() => data?.closed || [], [data]);
  const types = useMemo(() => [...new Set([...alerts, ...closed].map(item => item.type))], [alerts, closed]);
  const words = search.trim().toLowerCase();
  const matches = item => (!type || item.type === type) && (!words || `${item.title} ${item.body} ${item.handledBy || ""}`.toLowerCase().includes(words));

  const todo = alerts.filter(item => !item.handledBy), handled = alerts.filter(item => item.handledBy);
  const boxes = [
    { key: "urgent", label: "Urgent", value: todo.filter(item => item.tone === "danger").length, tone: "danger", hint: "Do These First" },
    { key: "todo", label: "To Do", value: todo.length, tone: "warning", hint: "Nobody Is on These Yet" },
    { key: "handled", label: "Someone Is on It", value: handled.length, tone: "", hint: "The Name Is on the Line" },
    { key: "closed", label: "Closed", value: closed.length, tone: "", hint: `Last ${data?.closedDays || 7} Days` }
  ];
  const open = (view === "urgent" ? todo.filter(item => item.tone === "danger") : view === "todo" ? todo : view === "handled" ? handled : [...todo, ...handled]).filter(matches);
  const done = closed.filter(matches);
  const list = view === "closed" ? done : open;

  async function run(request, message) {
    setBusy(true);
    try {
      await request();
      toast(message, "success");
      window.dispatchEvent(new CustomEvent("admin-notification:refresh"));
    } catch (err) {
      toast(apiErrorMessage(err, "Could not save this."), "danger");
    } finally {
      setBusy(false);
      refetch(false);
    }
  }
  const onHandle = (item, on) => run(() => handleAlert(item.key, on), on ? "You are on it. Everybody sees your name." : "Given back. It is open for everybody again.");
  const onClose = item => run(() => closeAlert(item.key), "Closed.");

  return (
    <AdminWorkspaceLayout badge="Alerts" title="Alerts" hideHeaderIntro description="What needs somebody now." highlights={[]} className="alerts-page-shell">
      {isAdmin && (
        <div className="alerts-page-tabs" role="tablist" aria-label="Alerts views">
          {[["action", "Needs action"], ["updates", "Updates"]].map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "active" : ""} onClick={() => setParams(key === "updates" ? { tab: "updates" } : {}, { replace: true })}>{asLabel(label)}</button>
          ))}
        </div>
      )}

      {tab === "updates" ? (
        <NotificationCenter fetchUrl="/api/admin/notifications" title="Updates" eyebrow="News" emptyBody="No news right now. Problems to fix are under Needs Action." newsOnly />
      ) : (<>
        <StateNotice loading={loading} error={error} />
        {data && (<>
          <section className="alerts-command-strip" aria-label="Alerts in numbers">
            {boxes.map(box => (
              <button key={box.key} type="button" aria-pressed={view === box.key} className={`alerts-command-item ${box.value ? box.tone : ""} ${view === box.key ? "active" : ""}`} onClick={() => show(box.key)}>
                <span>{asLabel(box.label)}</span><strong>{box.value}</strong><small>{box.hint}</small>
              </button>
            ))}
          </section>

          <section className="content-card alert-list-card">
            <div className="alert-list-bar">
              <input className="af-input" type="search" aria-label="Search alerts" placeholder="Search truck, job, customer or driver" value={search} onChange={event => { setSearch(event.target.value); setLimit(PAGE); }} />
              <select className="af-select" aria-label="Type" value={type} onChange={event => { setType(event.target.value); setLimit(PAGE); }}>
                <option value="">Everything</option>
                {types.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
              <button className="header-action-button" type="button" disabled={!list.length} onClick={() => exportCsv("alerts.csv", [
                ["Problem", "Details", "Type", "Urgent", view === "closed" ? "Closed" : "Since", "Who"],
                ...list.map(item => [item.title, item.body, item.type, item.tone === "danger" ? "Yes" : "", when(item.closedAt || item.since), item.closedBy || item.handledBy || ""])
              ])}>Export CSV</button>
            </div>

            <ul className="alert-list">
              {view === "closed"
                ? done.slice(0, limit).map(item => (
                  <li className="alert-row closed" key={item.key}>
                    <div className="alert-row-text">
                      <strong>{asLabel(item.title, 14)}</strong><p>{item.body}</p>
                      <small><span>{item.type}</span><span>{item.closedBy ? `Closed by ${item.closedBy}` : "Closed by Itself"}, {when(item.closedAt)}</span>{item.handledBy && <span>{item.handledBy} Was on It</span>}</small>
                    </div>
                  </li>
                ))
                : open.slice(0, limit).map(item => <AlertRow key={item.key} item={item} busy={busy} onHandle={onHandle} onClose={onClose} />)}
            </ul>
            {!list.length && <p className="finance-empty">{words || type ? "Nothing matches your search." : view === "closed" ? "Nothing was closed in the last days." : view === "handled" ? "Nobody has taken an alert yet." : "All clear. Nothing needs you right now."}</p>}
            {list.length > limit && <button className="header-action-button alert-more" type="button" onClick={() => setLimit(limit + PAGE)}>Show More ({list.length - limit})</button>}
          </section>
          {view !== "closed" && list.length > 0 && <p className="af-hint">An alert goes away by itself once its problem is fixed. The list renews every 30 seconds.</p>}
        </>)}
      </>)}
    </AdminWorkspaceLayout>
  );
}
