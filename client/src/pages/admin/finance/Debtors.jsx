import { useState } from "react";
import { getStatement } from "../../../api/adminApi";
import { usePrint } from "../../../components/PrintSheet";
import { apiErrorMessage } from "../../../utils/apiError";
import { StatementDoc, StatementTable } from "../billing/InvoiceDocs";

const SHOWN = 20;

// One row per customer who owes us, the longest overdue first.
export function DebtorsTable({ debtors, search, onOpenInvoices }) {
  const [statement, setStatement] = useState(null);
  const [error, setError] = useState("");
  const [rows, setRows] = useState(SHOWN);
  const { sheet, print } = usePrint(statement ? `Statement ${statement.client}` : "", statement ? <StatementDoc statement={statement} /> : null);
  const q = search.trim().toLowerCase(), list = debtors.filter(item => !q || item.client.toLowerCase().includes(q));

  async function open(item) {
    setError("");
    try { setStatement((await getStatement(item.key)).data); } catch (err) { setError(apiErrorMessage(err, "The statement could not be loaded.")); }
  }

  return (
    <>
      {error && <p className="billing-modal-error" role="alert">{error}</p>}
      <div className="finance-table-shell">
        <table className="finance-table">
          <thead><tr><th>Customer</th><th>Owes Us</th><th>Overdue</th><th>Phone</th><th>Actions</th></tr></thead>
          <tbody>
            {list.slice(0, rows).map(item => (
              <tr key={item.key}>
                <td><button className="finance-table-link" type="button" onClick={() => onOpenInvoices(item)}>{item.client}</button><small className="finance-of">{item.invoices} {item.invoices === 1 ? "invoice" : "invoices"}</small></td>
                <td><strong>{item.owed}</strong></td>
                <td>{item.lateValue ? <><strong className="finance-late">{item.late}</strong><small className="finance-of">up to {item.daysLate} {item.daysLate === 1 ? "day" : "days"} late</small></> : "Nothing"}</td>
                <td>{item.phone ? <><a href={`tel:${item.phone.replace(/[^\d+]/g, "")}`}>{item.phone}</a>{item.contact && <small className="finance-of">{item.contact}</small>}</> : "—"}</td>
                <td><button className="header-action-button" type="button" onClick={() => open(item)}>Statement</button></td>
              </tr>
            ))}
            {!list.length && <tr><td colSpan={5} className="finance-empty">{q ? "No customer matches your search." : "No customer owes us anything right now."}</td></tr>}
          </tbody>
        </table>
      </div>
      {list.length > rows && <div className="finance-more"><span>Showing {rows} of {list.length}</span><button className="header-action-button" type="button" onClick={() => setRows(count => count + 100)}>Show More</button></div>}
      {statement && (
        <div className="modal-backdrop" role="presentation">
          <div className="reason-modal statement-modal" role="dialog" aria-modal="true" aria-labelledby="statement-title">
            <div className="section-head"><div><span className="card-label">Statement, {statement.date}</span><h2 id="statement-title">{statement.client}</h2></div></div>
            <p className="reason-modal-body">Owes {statement.owed}, of this {statement.late} is overdue.{statement.phone && ` Phone ${statement.phone}.`}{statement.email && ` Email ${statement.email}.`}</p>
            <div className="finance-table-shell"><StatementTable statement={statement} className="finance-table" /></div>
            <div className="reason-modal-footer">
              <button className="header-action-button" type="button" onClick={() => setStatement(null)}>Close</button>
              <button className="af-submit-btn" type="button" onClick={() => print()}>Print / Save PDF</button>
            </div>
          </div>
        </div>
      )}
      {sheet}
    </>
  );
}
