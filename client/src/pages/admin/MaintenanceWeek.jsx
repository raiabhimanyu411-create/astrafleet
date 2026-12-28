import { useCallback, useEffect, useRef, useState } from "react";
import { bookGarageDay, getMaintenanceWeek } from "../../api/maintenanceApi";
import { toast } from "../../components/AppDialog";
import { StateNotice } from "../../components/StateNotice";
import { apiErrorMessage } from "../../utils/apiError";
import "./MaintenancePlan.css";

const part = (key, options) => new Date(`${key}T12:00:00Z`).toLocaleDateString("en-GB", { ...options, timeZone: "UTC" });
const shortDate = (key) => part(key, { weekday: "short", day: "numeric", month: "short" });
function addDays(key, days) {
  const date = new Date(`${key}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
const rowKey = (row) => `${row.assetType}:${row.assetId}:${row.serviceType}:${row.repair ? row.jobId : ""}`;

// An inspection that is not late yet, but whose week ends before the week on screen.
const mustBeEarlier = (row, start) => row.serviceType === "Safety inspection" && !row.repair && !row.late && !row.garageDate && row.dueBy < start;

function DayCell({ row, day, today, busy, onBook }) {
  const label = `${row.registration}, ${row.what}, ${shortDate(day)}`;
  if (row.garageDate === day) {
    return <button type="button" className="mp-day is-garage" disabled={busy} aria-label={`${label}: garage day. Remove it`} title="Remove the garage day" onClick={() => onBook(row, "")}>Garage <span aria-hidden="true">×</span></button>;
  }
  const jobs = row.jobs[day];
  if (jobs) return <span className="mp-day is-job" title={jobs.join(", ")}>{jobs[0]}{jobs.length > 1 ? ` +${jobs.length - 1}` : ""}</span>;
  if (day < today) return <span className="mp-day is-past" aria-label="Past day">–</span>;
  // An inspection has to be done in its week; after that day the server refuses the booking.
  if (row.serviceType === "Safety inspection" && !row.repair && !row.late && day > row.dueBy) return <span className="mp-day is-past" aria-label="After the due date">–</span>;
  return <button type="button" className="mp-day is-free" disabled={busy} aria-label={`${label}: free. Make it the garage day`} onClick={() => onBook(row, day)}>Free</button>;
}

export function MaintenanceWeek({ refreshKey, onOpen }) {
  const [start, setStart] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [garages, setGarages] = useState({});
  const request = useRef(0);

  const load = useCallback(() => {
    const id = ++request.current;
    return getMaintenanceWeek(start)
      .then((res) => { if (id === request.current) { setData(res.data); setError(""); } })
      .catch((err) => { if (id === request.current) setError(apiErrorMessage(err, "Could not load the week.")); });
  }, [start]);
  useEffect(() => { load(); }, [load, refreshKey]);

  async function book(row, date) {
    const key = rowKey(row);
    setBusy(key);
    setError("");
    try {
      const { data: saved } = await bookGarageDay({
        asset_id: `${row.assetType}:${row.assetId}`, service_type: row.serviceType, job_id: row.repair ? row.jobId : null, date,
        garage_name: garages[key] ?? row.garageName
      });
      toast(saved.message, saved.warning ? "warning" : "success");
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not save the garage day."));
    } finally {
      setBusy("");
    }
  }

  if (!data) return <StateNotice loading={!error} error={error} />;
  const thisWeek = data.start <= data.today && data.end >= data.today;
  return (
    <div className="mp-page">
      <header className="mp-head">
        <div>
          <h2>{shortDate(data.start)} to {shortDate(data.end)} {data.end.slice(0, 4)}</h2>
          <p>Click a free day to send the truck to the garage. It can then not be put on a job that day.</p>
        </div>
        <div className="mp-weeks">
          <button className="header-action-button" type="button" disabled={thisWeek} onClick={() => setStart(addDays(data.start, -7))}>Previous week</button>
          <button className="header-action-button" type="button" onClick={() => setStart(addDays(data.start, 7))}>Following week</button>
        </div>
      </header>
      {error && <p className="mp-dvla-error" role="alert">{error}</p>}
      {data.rows.length ? (
        <div className="mp-table-shell">
          <table className="mp-table">
            <thead>
              <tr>
                <th scope="col">Truck or trailer</th><th scope="col">Work</th><th scope="col">Do it by</th><th scope="col">Garage</th>
                {data.days.map((day) => <th scope="col" key={day} className={day === data.today ? "is-today" : ""}>{part(day, { weekday: "short" })}<small>{part(day, { day: "numeric", month: "short" })}</small></th>)}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row) => {
                const key = rowKey(row);
                return (
                  <tr key={key} className={row.late ? "is-late" : ""}>
                    <th scope="row">
                      <button type="button" className="mp-reg" onClick={() => onOpen("week", row)}>{row.registration}</button>
                      {row.offRoad ? <small>Off road</small> : row.assetType === "trailer" && <small>Trailer</small>}
                    </th>
                    <td>{row.what}</td>
                    <td className="mp-due">{row.dueBy ? shortDate(row.dueBy) : "–"}{row.late && <small>Late</small>}</td>
                    <td>
                      <input
                        className="af-input" list="mp-garages" maxLength={120} placeholder="Garage name" aria-label={`Garage for ${row.registration}, ${row.what}`}
                        value={garages[key] ?? row.garageName}
                        onChange={(event) => setGarages((current) => ({ ...current, [key]: event.target.value }))}
                        onBlur={() => { if (row.garageDate >= data.today && row.garageDate && garages[key]?.trim() && garages[key].trim() !== row.garageName) book(row, row.garageDate); }}
                      />
                    </td>
                    {mustBeEarlier(row, data.start) ? (
                      <td colSpan={data.days.length} className="mp-earlier">
                        Has to be done before this week. <button type="button" className="mp-reg" onClick={() => setStart(row.dueBy)}>Open its week</button>
                      </td>
                    ) : data.days.map((day) => <td key={day}><DayCell row={row} day={day} today={data.today} busy={busy === key} onBook={book} /></td>)}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <datalist id="mp-garages">{data.garages.map((name) => <option key={name} value={name} />)}</datalist>
        </div>
      ) : <p className="mp-empty">No garage work is due by the end of this week.</p>}
      {data.paperwork.length > 0 && (
        <section className="mp-group">
          <h3>Renew by the end of this week <span>{data.paperwork.length}</span></h3>
          <ul>
            {data.paperwork.map((item) => (
              <li key={`${item.assetType}-${item.assetId}-${item.serviceType}`}>
                <button type="button" className={`mp-item ${item.late ? "danger" : "warning"}`} onClick={() => onOpen("week", item)}>
                  <strong>{item.registration}</strong><span className="mp-what">{item.what}</span><span className="mp-detail">{item.late ? "Expired" : "Runs out"} {shortDate(item.dueBy)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
