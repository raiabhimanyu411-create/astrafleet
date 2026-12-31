import { asLabel } from "../../../utils/titleCase";
import { useEffect, useState } from "react";
import { getVatTotal } from "../../../api/adminApi";
import { apiErrorMessage } from "../../../utils/apiError";
import { exportCsv } from "../../../utils/csv";
import { ukNow } from "../../../utils/ukJobTime";
import { DateInput } from "../../../components/DateInput";

// The calendar quarter of a day, or the one before it.
function quarter(day, back = 0) {
  const index = Number(day.slice(0, 4)) * 4 + Math.floor((Number(day.slice(5, 7)) - 1) / 3) - back;
  const year = Math.floor(index / 4), first = (index % 4) * 3 + 1, last = first + 2;
  const two = value => String(value).padStart(2, "0");
  return { from: `${year}-${two(first)}-01`, to: `${year}-${two(last)}-${new Date(Date.UTC(year, last, 0)).getUTCDate()}` };
}

export function VatCard() {
  const today = ukNow().slice(0, 10);
  const [dates, setDates] = useState(() => quarter(today));
  const [vat, setVat] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setError("");
    if (!dates.from || !dates.to) { setVat(null); return undefined; }
    getVatTotal(dates.from, dates.to).then(res => live && setVat(res.data)).catch(err => { if (live) { setVat(null); setError(apiErrorMessage(err, "The VAT total could not be loaded.")); } });
    return () => { live = false; };
  }, [dates]);

  return (
    <article className="content-card">
      <div className="section-head"><div><span className="card-label">VAT</span><h2>VAT Charged to Customers</h2></div></div>
      <div className="vat-dates">
        <label className="filter-date"><span>From</span><DateInput className="af-input" value={dates.from} onChange={event => setDates(prev => ({ ...prev, from: event.target.value }))} /></label>
        <label className="filter-date"><span>To</span><DateInput className="af-input" value={dates.to} onChange={event => setDates(prev => ({ ...prev, to: event.target.value }))} /></label>
        <button className="header-action-button" type="button" onClick={() => setDates(quarter(today))}>This Quarter</button>
        <button className="header-action-button" type="button" onClick={() => setDates(quarter(today, 1))}>Last Quarter</button>
      </div>
      {error && <p className="billing-modal-error" role="alert">{error}</p>}
      {vat && (
        <table className="vat-table">
          <thead><tr><th>Kind</th><th className="num">Sales Without VAT</th><th className="num">VAT</th></tr></thead>
          <tbody>{vat.rows.map(row => <tr key={row.label}><td>{asLabel(row.label)} <small>({row.count})</small></td><td className="num">{row.net}</td><td className="num">{row.vat}</td></tr>)}
            {!vat.rows.length && <tr><td colSpan={3}>No invoices sent in these dates.</td></tr>}</tbody>
          <tfoot><tr><td>Total</td><td className="num">{vat.net}</td><td className="num">{vat.vat}</td></tr></tfoot>
        </table>
      )}
      <div className="finance-more">
        <span>By invoice date, drafts left out. VAT you paid to suppliers is not in here, so give this to your accountant for the VAT return.</span>
        <button className="header-action-button" type="button" disabled={!vat?.items.length} onClick={() => exportCsv(`vat-${vat.from}-to-${vat.to}.csv`, [["Type", "Number", "Customer", "Date", "VAT kind", "Net GBP", "VAT GBP"], ...vat.items.map(item => [item.type, item.number, item.client, item.date, item.label, item.net, item.vat])])}>Export CSV</button>
      </div>
    </article>
  );
}
