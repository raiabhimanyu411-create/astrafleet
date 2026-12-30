import { asLabel } from "../../utils/titleCase";
import { useCallback, useEffect, useRef, useState } from "react";
import { getCleanupHistory, getCleanupItems, previewCleanup, runCleanup, undoCleanup } from "../../api/settingsApi";
import { formDialog, toast } from "../../components/AppDialog";
import { apiErrorMessage } from "../../utils/apiError";
import "./CleanDatabaseCard.css";

const TYPES = [["jobs", "Jobs"], ["invoices", "Invoices"], ["vehicles", "Trucks"], ["trailers", "Trailers"], ["drivers", "Drivers"], ["customers", "Customers"]];
const nothing = () => Object.fromEntries(TYPES.map(([key]) => [key, []]));
const listOf = items => items.map(item => `${item.count} ${item.label}`).join(", ");

// Shows exactly what will go; nothing is deleted before the password and the confirm word are typed.
function ConfirmDelete({ choice, onClose, onDone }) {
  const [withLinkedJobs, setWithLinkedJobs] = useState(false);
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const run = useRef(0);
  const word = choice.everything ? "START FRESH" : "DELETE";

  const check = useCallback(async () => {
    const mine = ++run.current;
    setPlan(null);
    try {
      const { data } = await previewCleanup({ ...choice, withLinkedJobs });
      if (mine === run.current) setPlan(data);
    } catch (err) {
      if (mine === run.current) setError(apiErrorMessage(err, "The clean-up could not be checked."));
    }
  }, [choice, withLinkedJobs]);
  useEffect(() => { check(); }, [check]);

  async function submit(event) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      const { data } = await runCleanup({ ...choice, withLinkedJobs, expected: plan.total, password, confirm });
      toast(data.message, "success");
      onDone();
    } catch (err) {
      setError(apiErrorMessage(err, "The clean-up failed. Nothing was deleted."));
      if (err?.response?.status === 409) check();
      setBusy(false);
    }
  }

  const jobs = plan?.linkedJobs;
  const ready = plan && !plan.blocked && plan.total > 0 && password && confirm.trim().toUpperCase() === word && !busy;
  return (
    <div className="st-modal-backdrop" role="presentation" onClick={() => !busy && onClose()}>
      <form className="st-modal cd-modal" role="dialog" aria-modal="true" aria-labelledby="cd-title" onSubmit={submit} onClick={e => e.stopPropagation()} onKeyDown={e => e.key === "Escape" && !busy && onClose()}>
        <h2 id="cd-title">{choice.everything ? "Start Fresh?" : "Delete These?"}</h2>
        {!plan && !error && <p>Checking What Is Linked…</p>}
        {plan && (
          <>
            {choice.everything && <p>All jobs, invoices, trucks, trailers, drivers and customers go. Admin and employee logins, settings and the activity report stay.</p>}
            <p className="cd-what"><strong>{listOf(plan.main) || "Nothing to Delete"}</strong></p>
            {plan.linked.length > 0 && <details><summary>With Their Records: {plan.linked.reduce((sum, item) => sum + item.count, 0)}</summary><p>{listOf(plan.linked)}</p></details>}
            {jobs.count > 0 && (
              <div className="cd-linked">
                <p>{jobs.count} {jobs.count === 1 ? "job uses" : "jobs use"} what you chose: {jobs.examples.map(job => job.client ? `${job.code} (${job.client})` : job.code).join(", ")}{jobs.count > jobs.examples.length ? " and more" : ""}.</p>
                <label><input type="checkbox" checked={withLinkedJobs} onChange={e => setWithLinkedJobs(e.target.checked)} /> Also Delete {jobs.count === 1 ? "this job" : "these jobs"}</label>
              </div>
            )}
            {plan.warnings.map(text => <p className="cd-warning" key={text}>{text}</p>)}
          </>
        )}
        <label className="cd-field">Your Password
          <input className="cd-input" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} autoFocus />
        </label>
        <label className="cd-field">Type {word} to Confirm
          <input className="cd-input" type="text" autoComplete="off" value={confirm} onChange={e => setConfirm(e.target.value)} />
        </label>
        <p className="st-muted">You can undo this for 30 days.</p>
        {error && <p className="st-error" role="alert">{error}</p>}
        <div className="st-modal-actions">
          <button type="button" className="st-btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="st-btn danger cd-danger" disabled={!ready}>{busy ? "Deleting…" : "Delete"}</button>
        </div>
      </form>
    </div>
  );
}

export function CleanDatabaseCard() {
  const [open, setOpen] = useState(false);
  const [type, setType] = useState("jobs");
  const [search, setSearch] = useState("");
  const [data, setData] = useState(null);
  const [history, setHistory] = useState([]);
  const [chosen, setChosen] = useState(nothing);
  const [choice, setChoice] = useState(null);
  const [error, setError] = useState("");
  const run = useRef(0);

  const load = useCallback(async () => {
    const mine = ++run.current;
    setError("");
    try {
      const [items, past] = await Promise.all([getCleanupItems({ type, search: search.trim() || undefined }), getCleanupHistory()]);
      if (mine !== run.current) return;
      setData(items.data);
      setHistory(past.data.cleanups);
    } catch (err) {
      if (mine === run.current) setError(apiErrorMessage(err, "The list could not be loaded."));
    }
  }, [type, search]);

  useEffect(() => {
    if (!open) return undefined;
    const timer = setTimeout(load, 250);
    return () => clearTimeout(timer);
  }, [open, load]);

  const items = data?.items || [];
  const ticked = new Set(chosen[type]);
  const allTicked = items.length > 0 && items.every(item => ticked.has(item.id));
  const picked = TYPES.filter(([key]) => chosen[key].length);
  const setTicked = ids => setChosen(prev => ({ ...prev, [type]: [...ids] }));

  function toggle(id) {
    const next = new Set(ticked);
    if (!next.delete(id)) next.add(id);
    setTicked(next);
  }
  function toggleAll() {
    const next = new Set(ticked);
    items.forEach(item => (allTicked ? next.delete(item.id) : next.add(item.id)));
    setTicked(next);
  }
  function show(key) {
    if (key === type) return;
    setType(key);
    setSearch("");
    setData(prev => prev && { ...prev, items: [], more: false });
  }

  async function undo(entry) {
    const values = await formDialog({
      title: "Undo This Clean-Up?", message: `${entry.text}, deleted on ${entry.date}, will come back as it was.`, confirmLabel: "Bring Back",
      fields: [{ name: "password", label: "Your Password", type: "password", required: true, autoComplete: "current-password" }]
    });
    if (!values) return;
    try {
      const { data: done } = await undoCleanup(entry.id, { password: values.password });
      toast(done.message, "success");
      load();
    } catch (err) {
      toast(apiErrorMessage(err, "The undo failed. Nothing was changed."), "danger");
    }
  }

  return (
    <section className="st-card caution" aria-labelledby="group-cleanup">
      <header className="st-card-head">
        <div>
          <h2 id="group-cleanup">Clean Database</h2>
          <p>Delete test or unwanted jobs, trucks and other records. Only admins see this. Anything deleted here can be undone for 30 days.</p>
        </div>
        <div className="cd-head-actions">
          {open && <button type="button" className="st-btn" onClick={load}>Refresh</button>}
          <button type="button" className="st-btn" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "Close" : "Open"}</button>
        </div>
      </header>
      {open && (
        <div className="cd-body">
          <div className="cd-types" role="group" aria-label="What to show">
            {TYPES.map(([key, label]) => (
              <button type="button" key={key} className={key === type ? "active" : ""} aria-pressed={key === type} onClick={() => show(key)}>
                {asLabel(label)} <span>{data?.counts?.[key] ?? "…"}</span>
              </button>
            ))}
          </div>
          <input className="cd-input" type="search" placeholder="Search, e.g. TEST" aria-label="Search" value={search} onChange={e => setSearch(e.target.value)} />
          {error && <div className="st-banner error" role="alert">{error}</div>}
          <div className="cd-list">
            <label className="cd-row head"><input type="checkbox" checked={allTicked} disabled={!items.length} onChange={toggleAll} /><span>{search.trim() ? "Select All Found" : "Select All"}</span></label>
            {items.map(item => (
              <label className="cd-row" key={item.id}>
                <input type="checkbox" checked={ticked.has(item.id)} onChange={() => toggle(item.id)} />
                <span className="cd-name"><strong>{item.name}</strong><small>{item.detail}</small></span>
                <span className="cd-status">{String(item.status || "").replace(/_/g, " ")}</span>
              </label>
            ))}
            {data && !items.length && <p className="st-muted cd-empty">Nothing here.</p>}
            {data?.more && <p className="st-muted cd-empty">Only the first {items.length} are shown. Search to find the rest.</p>}
          </div>
          <div className="cd-foot">
            <span>{picked.length ? `Selected: ${picked.map(([key, label]) => `${chosen[key].length} ${chosen[key].length === 1 ? label.toLowerCase().slice(0, -1) : label.toLowerCase()}`).join(", ")}` : "Nothing Selected"}</span>
            {picked.length > 0 && <button type="button" className="st-link" onClick={() => setChosen(nothing())}>Clear</button>}
            <div className="cd-head-actions">
              <button type="button" className="st-btn" onClick={() => setChoice({ everything: true })}>Start Fresh…</button>
              <button type="button" className="st-btn danger cd-danger" disabled={!picked.length} onClick={() => setChoice({ chosen })}>Delete Selected…</button>
            </div>
          </div>
          {history.length > 0 && (
            <div className="cd-history">
              <h3>Past Clean-Ups</h3>
              {history.map(entry => (
                <div className="cd-past" key={entry.id}>
                  <span><strong>{entry.text}</strong><small>{entry.date} · {entry.person}{entry.undone ? ` · undone ${entry.undone}` : ""}</small></span>
                  {entry.canUndo ? <><small>until {entry.until}</small><button type="button" className="st-btn" onClick={() => undo(entry)}>Undo</button></> : null}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {choice && <ConfirmDelete choice={choice} onClose={() => setChoice(null)} onDone={() => { setChoice(null); setChosen(nothing()); load(); }} />}
    </section>
  );
}
