import { asLabel } from "../../../utils/titleCase";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { decideJobGoods } from "../../../api/jobApi";
import { formDialog, toast } from "../../../components/AppDialog";
import { apiErrorMessage } from "../../../utils/apiError";
import { isDone } from "./jobPoints";
import { fmtDelay } from "./punctuality";

// "Driver Amarjeet Singh: DVLA check" × 7 → { who: "Driver Amarjeet Singh", items: [...] }
function groupIssues(issues) {
  const groups = [];
  for (const issue of issues) {
    const [who, ...rest] = issue.split(": ");
    const found = groups.find(group => group.who === who);
    if (found) found.items.push(rest.join(": ")); else groups.push({ who, items: [rest.join(": ")] });
  }
  return groups;
}

// Everything that needs the office on one job, in one box: worst first, details on click.
// `live`: the line above already shows lateness, its reason and the arrival time.
export function JobAlerts({ job, live, busy, podPending, onReset, onReportDelay, onChanged }) {
  const navigate = useNavigate();
  const [saving, setSaving] = useState(false);
  const issues = groupIssues(job.complianceIssues || []);
  const worst = job.punctuality?.summary?.worstPoint;
  const refused = (job.goods || []).filter(line => line.state === "refused");
  const notCollected = (job.goods || []).filter(line => line.state === "not_collected");
  const blocked = job.status === "blocked";
  const open = ["planned", "loading", "active"].includes(job.status);

  async function decide(line, body) {
    setSaving(true);
    try {
      const { data } = await decideJobGoods(job.id, line.id, body);
      toast(data.message, "success");
      await onChanged?.();
    } catch (error) { toast(apiErrorMessage(error, "Could not save this."), "danger"); }
    finally { setSaving(false); }
  }

  async function redeliver(line) {
    if (!open) { navigate(`/admin/jobs/new?redeliver=${job.id}&goods=${line.id}`); return; }
    const points = job.punctuality.points;
    const later = points.slice(points.findIndex(point => point.key === line.unloadPoint) + 1).filter(point => point.kind === "drop" && !isDone(point));
    const answer = await formDialog({
      title: `Deliver "${line.description}" Again`,
      message: "The driver still has it on the truck. Where should it go on this trip?",
      fields: [
        { name: "stop", label: "Deliver At", type: "select", required: true, defaultValue: later[0]?.key || "new", options: [...later.map(point => ({ value: point.key, label: point.label })), { value: "new", label: "New Address (Last Stop Before the Yard)" }] },
        { name: "address", label: "New Address with Postcode", type: "text", placeholder: "E.g. Unit 4, Derby DE74 2TZ", validate: (value, values) => values.stop === "new" && !value ? "Enter the address, or choose a stop." : "" }
      ],
      confirmLabel: "Deliver Again"
    });
    if (answer) await decide(line, { decision: "redeliver", unload_at: answer.stop === "new" ? { address: answer.address } : answer.stop });
  }

  const rows = [
    blocked && { key: "blocked", tone: "danger", text: <><strong>Blocked</strong> {job.cancellationReason || "No reason recorded"}</>, action: <button className="header-action-button" type="button" disabled={busy} onClick={onReset}>Reset to Planned</button> },
    job.missed && !blocked && { key: "missed", tone: "danger", text: <><strong>Missed</strong> Collection was {job.departure} and nothing was recorded. Choose a new date, or cancel the job.</>, action: <button className="header-action-button" type="button" onClick={() => navigate(`/admin/jobs/${job.id}/edit`)}>Choose New Date</button> },
    ...refused.map(line => ({
      key: `goods-${line.id}`, tone: "danger", text: <><strong>Refused at {line.unloadLabel}</strong> {line.description}. What happens to it?</>,
      action: <><button className="header-action-button" type="button" disabled={saving} onClick={() => decide(line, { decision: "yard" })}>Back to Yard</button><button className="header-action-button" type="button" disabled={saving} onClick={() => redeliver(line)}>Deliver Again</button></>
    })),
    ...(open ? notCollected : []).map(line => ({
      key: `load-${line.id}`, tone: "warning", text: <><strong>Not Collected at {line.loadLabel}</strong> {line.description}. If the driver did load it, say so.</>,
      action: <button className="header-action-button" type="button" disabled={saving} onClick={() => decide(line, { decision: "loaded" })}>It Was Loaded</button>
    })),
    ...issues.map(group => ({
      key: group.who, tone: "danger", text: group.items.length === 1
        ? <><strong>Do Not Dispatch</strong> {group.who}: {group.items[0]}</>
        : <details><summary><strong>Do Not Dispatch</strong> {group.who}: {group.items.length} Things to Fix</summary><ul>{group.items.map(item => <li key={item}>{item}</li>)}</ul></details>
    })),
    !live && job.etaRisk && !blocked && !job.missed && {
      key: "late", tone: "warning", text: worst ? <><strong>{worst.expected ? "Will Be Late" : "Running Late"}</strong> {asLabel(worst.label)}: {fmtDelay(worst.mins)} {worst.expected ? "behind plan by the driver's own arrival time" : "past the planned time, nothing recorded yet"}</> : <><strong>Running Late</strong> The planned time has passed</>,
      action: !job.delayReason && <button className="header-action-button" type="button" onClick={onReportDelay}>Report Delay</button>
    },
    !live && job.delayReason && !blocked && open && { key: "delay", tone: "warning", text: <><strong>Delay Reported</strong> {job.delayReason}</> },
    job.handoverWaiting && { key: "handover", tone: "warning", text: <><strong>Handed Over</strong> Waiting for {job.driver} to tap Take over in the app</> },
    podPending && { key: "pod", tone: "warning", text: <><strong>POD Pending</strong> No proof of delivery yet</>, action: <button className="header-action-button" type="button" onClick={() => navigate(`/admin/jobs/${job.id}`)}>View Job</button> },
    !live && job.hasDriverEtaUpdate && open && { key: "eta", tone: "info", text: <><strong>Driver's Arrival Time</strong> {job.eta}</> }
  ].filter(Boolean);

  if (!rows.length) return null;
  return (
    <div className={`job-alerts ${rows[0].tone}`} role="status">
      {rows.map(row => <div className={`job-alert-row ${row.tone}`} key={row.key}><span className="job-alert-dot" aria-hidden="true" /><div className="job-alert-text">{row.text}</div>{row.action && <div className="job-alert-actions">{row.action}</div>}</div>)}
    </div>
  );
}
