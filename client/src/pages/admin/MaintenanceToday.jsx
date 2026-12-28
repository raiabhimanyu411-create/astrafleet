import { useCallback, useEffect, useState } from "react";
import { checkDvla, getDvlaState, getMaintenanceMonthlyReport, getMaintenanceToday } from "../../api/maintenanceApi";
import { toast } from "../../components/AppDialog";
import { StateNotice } from "../../components/StateNotice";
import { apiErrorMessage } from "../../utils/apiError";
import { getAuthSession } from "../../utils/authSession";
import "./MaintenancePlan.css";

const FIRST_ITEMS = 8;
const DVLA_POLL_MS = 3000;

function longDate(key) {
  return new Date(`${key}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

// This month and the eleven before it: [{ value: "2026-12", label: "December 2026" }].
function lastMonths(today) {
  const [year, month] = today.split("-").map(Number);
  return Array.from({ length: 12 }, (_item, index) => {
    const date = new Date(Date.UTC(year, month - 1 - index, 1, 12));
    return { value: date.toISOString().slice(0, 7), label: date.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }) };
  });
}

function MonthlyReport({ today }) {
  const months = lastMonths(today);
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

function Group({ group, onOpen }) {
  const [all, setAll] = useState(false);
  const items = all ? group.items : group.items.slice(0, FIRST_ITEMS);
  return (
    <section className={`mp-group is-${group.key}`} aria-labelledby={`mp-${group.key}`}>
      <h3 id={`mp-${group.key}`}>{group.title} <span>{group.items.length}</span></h3>
      <ul>
        {items.map((item, index) => (
          <li key={`${item.assetType}-${item.assetId}-${item.what}-${item.defectId || index}`}>
            <button type="button" className={`mp-item ${item.tone}`} onClick={() => onOpen(group.key, item)}>
              <strong>{item.registration}</strong>
              <span className="mp-what">{item.what}{item.assetType === "trailer" ? " (trailer)" : ""}</span>
              <span className="mp-detail">{item.detail}</span>
            </button>
          </li>
        ))}
      </ul>
      {group.items.length > FIRST_ITEMS && (
        <button type="button" className="mp-more" onClick={() => setAll((current) => !current)}>
          {all ? "Show fewer" : `Show all ${group.items.length}`}
        </button>
      )}
    </section>
  );
}

function DvlaCheck({ onOpenVehicle, onChanged }) {
  const [state, setState] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => getDvlaState().then(({ data }) => { setState(data); setError(""); return data; })
    .catch((err) => setError(apiErrorMessage(err, "Could not load the DVLA check."))), []);
  useEffect(() => { load(); }, [load]);
  // While the server goes through the fleet, follow it until it is done.
  useEffect(() => {
    if (!state?.running) return undefined;
    const timer = setTimeout(() => load().then((data) => { if (data && !data.running) onChanged(); }), DVLA_POLL_MS);
    return () => clearTimeout(timer);
  }, [state, load, onChanged]);

  async function checkAll() {
    try {
      await checkDvla();
      setState((current) => ({ ...current, running: true }));
    } catch (err) {
      setError(apiErrorMessage(err, "Could not check with DVLA."));
    }
  }

  if (!state) return error ? <p className="mp-dvla-error" role="alert">{error}</p> : null;
  if (!state.enabled) {
    if (getAuthSession()?.role !== "admin") return null;
    return (
      <section className="mp-dvla">
        <h3>DVLA check</h3>
        <p>Off. Once the company&apos;s DVLA key is on the server, road tax dates are filled in by themselves and MOT dates are compared every day.</p>
      </section>
    );
  }
  return (
    <section className="mp-dvla">
      <div className="mp-dvla-head">
        <div>
          <h3>DVLA check</h3>
          <p>
            {state.running ? `Checking the trucks now. ${state.trucks} in all; 100 trucks take a minute or two.`
              : state.lastCheckedAt ? `${state.checkedTrucks} of ${state.trucks} trucks checked. It runs by itself every morning.` : "Not checked yet. It runs by itself every morning."}
          </p>
        </div>
        <button className="header-action-button" type="button" onClick={checkAll} disabled={state.running}>{state.running ? "Checking..." : "Check all now"}</button>
      </div>
      {error && <p className="mp-dvla-error" role="alert">{error}</p>}
      {state.problems.length > 0 ? (
        <ul>
          {state.problems.map((item) => (
            <li key={`${item.vehicleId}-${item.what}`}>
              <button type="button" className={`mp-item ${item.tone}`} onClick={() => onOpenVehicle(item)}>
                <strong>{item.registration}</strong><span className="mp-what">{item.what}</span><span className="mp-detail">{item.detail}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : state.lastCheckedAt && !state.running && <p>DVLA and the TMS agree on every truck checked.</p>}
    </section>
  );
}

// refreshKey: changes when the page reloads its data, so this list follows.
export function MaintenanceToday({ refreshKey, onOpen, onOpenWeek }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => getMaintenanceToday().then((res) => { setData(res.data); setError(""); })
    .catch((err) => setError(apiErrorMessage(err, "Could not load today's work."))), []);
  useEffect(() => { load(); }, [load, refreshKey]);

  if (!data) return <StateNotice loading={!error} error={error} />;
  const count = (key) => data.groups.find((group) => group.key === key)?.items.length || 0;
  const doNow = count("late") + count("garage") + count("defects") + count("waiting");
  return (
    <div className="mp-page">
      <header className="mp-head">
        <div>
          <h2>{longDate(data.date)}</h2>
          <p>{doNow ? `${doNow} thing${doNow === 1 ? "" : "s"} to look at today.` : "Nothing is late and nothing is waiting for you."}{" "}
            {data.billsToApprove > 0 && `${data.billsToApprove} garage bill${data.billsToApprove === 1 ? "" : "s"} to approve.`}</p>
        </div>
        <MonthlyReport today={data.date} />
      </header>
      {error && <p className="mp-dvla-error" role="alert">{error}</p>}
      <div className="mp-groups">
        {data.groups.map((group) => <Group key={group.key} group={group} onOpen={onOpen} />)}
      </div>
      <button className="header-action-button mp-week-link" type="button" onClick={onOpenWeek}>Plan next week</button>
      <DvlaCheck onChanged={load} onOpenVehicle={(item) => onOpen("dvla", { ...item, assetType: "vehicle", assetId: item.vehicleId, serviceType: item.what === "MOT" ? "MOT" : item.what === "Road tax" ? "Road Tax" : null })} />
    </div>
  );
}
