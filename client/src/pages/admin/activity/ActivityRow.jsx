import { asLabel } from "../../../utils/titleCase";
import { CHECKS, ROLES, changeText } from "./activityWords";

// One action as a sentence; a click opens the details. In a person's day the name is left out and only the time is shown.
export function ActivityRow({ log, inDay = false, open, onToggle, onRestore, restoring }) {
  const only = log.changes.length === 1 ? log.changes[0] : null;
  const check = CHECKS[log.check] || CHECKS.old;
  const extra = [];
  if (only) extra.push(only.from == null && only.to == null ? asLabel(only.label) : `${asLabel(only.label)}: ${changeText(only)}`);
  else if (log.changes.length) extra.push(`${log.changes.length} changes`);
  if (log.reason) extra.push(`Reason: ${log.reason}`);
  if (!extra.length) extra.push(...log.facts.slice(0, 2).map((fact) => `${asLabel(fact.label)}: ${fact.value}`));
  return (
    <li className={`act-item${open ? " open" : ""}${inDay ? " in-day" : ""}`}>
      <div className="act-line">
        <button type="button" className="act-main" aria-expanded={open} onClick={onToggle}>
          <span className="act-time">{inDay ? log.at.slice(-5) : log.at}</span>
          <span className={`act-dot ${log.kind}`} aria-hidden="true" />
          <span className="act-text">
            <span>{!inDay && <><strong>{log.actorName}</strong> {ROLES[log.actorRole] && <em>{ROLES[log.actorRole]}</em>} </>}<span>{log.text}</span></span>
            {extra.length > 0 && <small>{extra.join(" · ")}</small>}
          </span>
          {check.tone === "bad" && <span className="act-flag">{check.label}</span>}
          <span className="act-area">{log.area}</span>
          <span className="act-arrow" aria-hidden="true">›</span>
        </button>
        {log.canRestore && onRestore && <button type="button" className="act-btn" disabled={restoring} onClick={onRestore}>{restoring ? "Restoring…" : "Restore"}</button>}
      </div>
      {open && (
        <div className="act-detail">
          {log.changes.length > 0 && (
            <table>
              <thead><tr><th>What Changed</th><th>Before</th><th>After</th></tr></thead>
              <tbody>
                {log.changes.map((change, index) => (
                  <tr key={`${change.label}-${index}`}><td>{asLabel(change.label)}</td><td>{change.from ?? "—"}</td><td>{change.to ?? "—"}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          <dl>
            {log.reason && <div><dt>Reason</dt><dd>{log.reasonCategory && `${log.reasonCategory}: `}{log.reason}</dd></div>}
            {log.facts.map((fact) => <div key={fact.label}><dt>{asLabel(fact.label)}</dt><dd>{fact.value}</dd></div>)}
            <div><dt>Section</dt><dd>{log.area}</dd></div>
            {log.ipAddress && <div><dt>Network Address</dt><dd>{log.ipAddress}</dd></div>}
            <div><dt>Record Check</dt><dd className={check.tone === "bad" ? "bad" : ""}>{check.label}. {check.text}</dd></div>
          </dl>
        </div>
      )}
    </li>
  );
}
