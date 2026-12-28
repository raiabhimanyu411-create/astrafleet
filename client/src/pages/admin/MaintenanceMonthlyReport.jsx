import { useState } from "react";
import { getMaintenanceMonthlyReport } from "../../api/maintenanceApi";
import { toast } from "../../components/AppDialog";
import "./MaintenancePlan.css";

// This month and the eleven before it: [{ value: "2026-12", label: "December 2026" }].
function lastMonths(today) {
  const [year, month] = today.split("-").map(Number);
  return Array.from({ length: 12 }, (_item, index) => {
    const date = new Date(Date.UTC(year, month - 1 - index, 1, 12));
    return { value: date.toISOString().slice(0, 7), label: date.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }) };
  });
}

export function MonthlyReport() {
  const months = lastMonths(new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" }));
  const [month, setMonth] = useState(months[1].value);
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    try {
      const { data } = await getMaintenanceMonthlyReport(month);
      const url = URL.createObjectURL(data);
      const link = document.createElement("a");
      link.href = url;
      link.download = `maintenance-report-${month}.pdf`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      toast("Could not make the report. Try again.", "danger");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mp-report">
      <label htmlFor="mp-month">Monthly report</label>
      <select id="mp-month" className="af-select" value={month} onChange={(event) => setMonth(event.target.value)}>
        {months.map((item, index) => <option key={item.value} value={item.value}>{item.label}{index === 0 ? " (so far)" : ""}</option>)}
      </select>
      <button className="header-action-button" type="button" onClick={download} disabled={busy}>{busy ? "Making PDF..." : "Download PDF"}</button>
    </div>
  );
}
