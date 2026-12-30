import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { createInvoiceFromJobs } from "../../../api/adminApi";
import { apiErrorMessage } from "../../../utils/apiError";

const pounds = value => `£${value.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const priced = job => Number(job.amount) > 0;
const SHOWN = 5;

// Delivered jobs without an invoice, per customer: tick the jobs, one click makes one draft invoice.
export function ReadyToInvoice({ groups, onChanged }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(null);
  const [all, setAll] = useState(false);
  // Only what the user changed: a job starts ticked when it has a price and its proof of delivery.
  const [ticks, setTicks] = useState({});
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  if (!groups?.length) return null;
  const ticked = job => priced(job) && (ticks[job.key] ?? job.pod);
  const openKey = open ?? groups[0].key;
  const jobs = groups.reduce((sum, group) => sum + group.jobs.length, 0);

  async function make(group, chosen) {
    setBusy(group.key); setError("");
    try {
      const { data } = await createInvoiceFromJobs(chosen.map(job => ({ tripId: job.tripId, client: job.client })));
      navigate(`/admin/billing/${data.id}`);
    } catch (err) {
      setError(apiErrorMessage(err, "The invoice could not be made."));
      setBusy("");
      onChanged();
    }
  }

  return (
    <section className="content-card ready-card">
      <div className="section-head"><div><span className="card-label">Delivered, no invoice yet</span><h2>Ready to invoice</h2></div><span className="ready-count">{jobs} {jobs === 1 ? "job" : "jobs"}, {groups.length} {groups.length === 1 ? "customer" : "customers"}</span></div>
      {error && <p className="billing-modal-error" role="alert">{error}</p>}
      {(all ? groups : groups.slice(0, SHOWN)).map(group => {
        const isOpen = group.key === openKey, chosen = group.jobs.filter(ticked), can = group.jobs.filter(priced);
        const total = chosen.reduce((sum, job) => sum + Number(job.amount), 0);
        const flip = value => setTicks(prev => ({ ...prev, ...Object.fromEntries(can.map(job => [job.key, value])) }));
        return (
          <div className={`ready-group${isOpen ? " open" : ""}`} key={group.key}>
            <div className="ready-head">
              <button className="ready-name" type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? "" : group.key)}>
                <span aria-hidden="true">{isOpen ? "▾" : "▸"}</span><strong>{group.client}</strong><small>{group.jobs.length} {group.jobs.length === 1 ? "job" : "jobs"}</small>
              </button>
              {chosen.length > 0
                ? <><span className="ready-total">{pounds(total)} <small>Without VAT</small></span>
                  <button className="af-submit-btn" type="button" disabled={Boolean(busy)} onClick={() => make(group, chosen)}>{busy === group.key ? "Making..." : `Make 1 invoice (${chosen.length} ${chosen.length === 1 ? "job" : "jobs"})`}</button></>
                : <span className="ready-total"><small>{can.length ? "Tick the jobs to invoice" : "No price yet"}</small></span>}
            </div>
            {isOpen && (
              <div className="ready-jobs">
                {can.length > 1 && <label className="ready-job all"><input type="checkbox" checked={chosen.length === can.length} onChange={event => flip(event.target.checked)} /><span>All jobs with a price</span></label>}
                {group.jobs.map(job => (
                  <label className="ready-job" key={job.key}>
                    <input type="checkbox" disabled={!priced(job)} checked={ticked(job)} onChange={event => setTicks(prev => ({ ...prev, [job.key]: event.target.checked }))} />
                    <span className="ready-what"><strong>{job.code}</strong><small>{[job.delivered, job.lane, job.goods, job.reference && `Ref ${job.reference}`].filter(Boolean).join(" · ")}</small></span>
                    <span className={job.pod ? "ready-pod ok" : "ready-pod"}>{job.pod ? "POD received" : "No POD yet"}</span>
                    {priced(job) ? <strong className="ready-amount">{job.amountLabel}</strong>
                      : <button className="header-action-button" type="button" onClick={() => navigate(`/admin/billing/new?trip=${job.tripId}&client=${encodeURIComponent(job.client)}`)}>No price: type it</button>}
                  </label>
                ))}
              </div>
            )}
          </div>
        );
      })}
      {groups.length > SHOWN && <button className="header-action-button" type="button" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${groups.length} customers`}</button>}
    </section>
  );
}
