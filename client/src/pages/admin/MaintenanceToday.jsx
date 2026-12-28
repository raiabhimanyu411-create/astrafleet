import { useCallback, useEffect, useState } from "react";
import { checkDvla, getDvlaState, getMaintenanceToday } from "../../api/maintenanceApi";
import { StateNotice } from "../../components/StateNotice";
import { apiErrorMessage } from "../../utils/apiError";
import "./MaintenancePlan.css";

const FIRST_ITEMS = 10;
const DVLA_POLL_MS = 3000;
// Shown as one list, most urgent first. The other groups wait folded below it.
const DO_NOW = ["late", "garage", "defects", "waiting", "missing"];

function longDate(key) {
  return new Date(`${key}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
}

// What the click does, in the words of the person who has to do it.
function actionLabel(group, item) {
  if (item.defectId) return "Open defect";
  if (group === "waiting") return item.what.startsWith("Safety recall") ? "Open recall" : "Check and approve";
  if (group === "missing") return "Add dates";
  if (item.serviceType === "Safety inspection") return "Record inspection";
  if (item.serviceType === "MOT") return "Record MOT";
  if (["Insurance", "Road Tax"].includes(item.serviceType)) return "Renew";
  return "Record work";
}

function ItemList({ items, onOpen, label }) {
  const [all, setAll] = useState(false);
  return (
    <>
      <ul className="mp-list">
        {(all ? items : items.slice(0, FIRST_ITEMS)).map((item, index) => (
          <li key={`${item.group || ""}-${item.registration}-${item.what}-${item.defectId || index}`}>
            <button type="button" className={`mp-item ${item.tone}`} onClick={() => onOpen(item)}>
              <strong>{item.registration}</strong>
              <span className="mp-what">{item.what}{item.assetType === "trailer" ? " (trailer)" : ""}</span>
              <span className="mp-detail">{item.detail}</span>
              {label && <span className="mp-action">{label(item)}</span>}
            </button>
          </li>
        ))}
      </ul>
      {items.length > FIRST_ITEMS && (
        <button type="button" className="mp-more" onClick={() => setAll((current) => !current)}>
          {all ? "Show fewer" : `Show all ${items.length}`}
        </button>
      )}
    </>
  );
}

function Fold({ title, count, children }) {
  return (
    <details className="mp-fold">
      <summary>{title} <span>{count}</span></summary>
      {children}
    </details>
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

  // Nothing to show until the company's DVLA key is on the server.
  if (!state?.enabled) return null;
  return (
    <Fold title="DVLA check" count={state.problems.length}>
      <div className="mp-dvla-head">
        <p>
          {state.running ? `Checking the trucks now. ${state.trucks} in all; 100 trucks take a minute or two.`
            : state.lastCheckedAt ? `${state.checkedTrucks} of ${state.trucks} trucks checked. It runs by itself every morning.` : "Not checked yet. It runs by itself every morning."}
        </p>
        <button className="header-action-button" type="button" onClick={checkAll} disabled={state.running}>{state.running ? "Checking..." : "Check all now"}</button>
      </div>
      {error && <p className="mp-error" role="alert">{error}</p>}
      <ItemList items={state.problems} onOpen={onOpenVehicle} />
    </Fold>
  );
}

// refreshKey: changes when the page reloads its data, so this list follows.
export function MaintenanceToday({ refreshKey, onOpen }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => getMaintenanceToday().then((res) => { setData(res.data); setError(""); })
    .catch((err) => setError(apiErrorMessage(err, "Could not load today's work."))), []);
  useEffect(() => { load(); }, [load, refreshKey]);

  if (!data) return <StateNotice loading={!error} error={error} />;
  const itemsOf = (key) => (data.groups.find((group) => group.key === key)?.items || []).map((item) => ({ ...item, group: key }));
  const now = DO_NOW.flatMap(itemsOf);
  const soon = itemsOf("soon");
  const offRoad = itemsOf("offRoad");
  const open = (item) => onOpen(item.group, item);
  return (
    <div className="mp-page mp-today">
      {error && <p className="mp-error" role="alert">{error}</p>}
      <section className="mp-group" aria-labelledby="mp-now">
        <h2 id="mp-now">{now.length ? <>To do now <span>{now.length}</span></> : "Nothing to do now"}</h2>
        <p className="mp-date">{longDate(data.date)}{now.length ? "" : ". Nothing is late and nothing is waiting for you."}</p>
        <ItemList items={now} onOpen={open} label={(item) => actionLabel(item.group, item)} />
      </section>
      {soon.length > 0 && <Fold title="Coming in the next 30 days" count={soon.length}><ItemList items={soon} onOpen={open} /></Fold>}
      {offRoad.length > 0 && <Fold title="Off road" count={offRoad.length}><ItemList items={offRoad} onOpen={open} /></Fold>}
      <DvlaCheck onChanged={load} onOpenVehicle={(item) => onOpen("dvla", { ...item, assetType: "vehicle", assetId: item.vehicleId, serviceType: item.what === "MOT" ? "MOT" : item.what === "Road tax" ? "Road Tax" : null })} />
    </div>
  );
}
