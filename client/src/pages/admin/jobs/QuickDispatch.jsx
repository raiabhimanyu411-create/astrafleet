import { asLabel } from "../../../utils/titleCase";
import { assetStateText } from "../../../utils/complianceOverride";
import { DEFAULT_PALLET_SPACES } from "../../../utils/jobGoods";
import { clashFor } from "../../../utils/schedule";

// Why this trailer (or truck) is too small for the goods of the job, or "".
export function spaceProblem(asset, board, isTrailer = true) {
  if (!asset || !board) return "";
  const spaces = Number(asset.pallet_spaces) || (isTrailer ? DEFAULT_PALLET_SPACES : 0);
  if (spaces && board.pallets > spaces) return `too small, ${board.pallets} pallets for ${spaces} spaces`;
  const tonnes = Number(asset.capacity_tonnes);
  if (tonnes && board.weightKg > tonnes * 1000) return `too heavy, ${board.weightKg / 1000} t for ${tonnes} t`;
  return "";
}

// Free and road-legal ones first, then the booked ones, then those that may not go out.
function AssetSelect({ label, value, items, job, name, state, problem, disabled, className, empty, onPick }) {
  const rows = items.map(item => ({ item, clash: clashFor(item, job), problem: problem?.(item) || "", stopped: Boolean(item.dispatch_blockers?.length) }));
  const groups = [
    ["Free at this time", rows.filter(row => !row.clash && !row.stopped && !row.problem)],
    ["Free, but goods do not fit", rows.filter(row => !row.clash && !row.stopped && row.problem)],
    ["Already booked", rows.filter(row => row.clash && !row.stopped)],
    ["Not allowed to go out", rows.filter(row => row.stopped)]
  ].filter(([, list]) => list.length);
  return (
    <div className="relay-dispatch-field">
      <label htmlFor={`qd-${label}-${job.id}`}>{asLabel(label)}</label>
      <select id={`qd-${label}-${job.id}`} className={`jobs-planner-select ${className}`} disabled={disabled} value={value || ""} onChange={event => onPick(event.target.value ? Number(event.target.value) : null, rows.find(row => String(row.item.id) === event.target.value))}>
        <option value="" disabled={job.started && label !== "Trailer"}>{empty}</option>
        {groups.map(([title, list]) => (
          <optgroup key={title} label={title}>
            {list.map(({ item, clash, problem: tooSmall }) => (
              <option key={item.id} value={item.id} disabled={Boolean(clash) && String(item.id) !== String(value)}>
                {name(item)} · {[assetStateText(item, clash, state(item)), tooSmall].filter(Boolean).join(" · ")}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}

const CLOSED = ["completed", "cancelled", "failed"];
// Only the steps the server accepts from here.
function nextStatuses(job) {
  if (job.status === "active") return ["active", "completed", "blocked", "failed", "cancelled"];
  if (["cancelled", "failed"].includes(job.status)) return [job.status, "planned"];
  if (job.status === "blocked") return ["blocked", "planned", ...(job.actualDepartureRaw ? ["active"] : []), "failed", "cancelled"];
  if (job.status === "completed") return ["completed"];
  return ["planned", "loading", "active", "completed", "blocked", "failed", "cancelled"];
}

export function QuickDispatch({ job, drivers, vehicles, trailers, busyId, tones, onAssign, onStatus }) {
  const locked = CLOSED.includes(job.status);
  const board = job.onBoard;
  const trailer = trailers.find(item => Number(item.id) === Number(job.trailerId));
  const vehicle = vehicles.find(item => Number(item.id) === Number(job.vehicleId));
  const problem = trailer ? spaceProblem(trailer, board) : vehicle && !/artic/i.test(vehicle.truck_type || "") ? spaceProblem(vehicle, board, false) : "";
  const spaces = Number(trailer?.pallet_spaces) || DEFAULT_PALLET_SPACES;
  return (
    <div className="relay-dispatch-controls">
      <div className="relay-dispatch-label">Quick Dispatch
        {locked && <small> · locked, job is {job.status}</small>}
        {!locked && job.started && <small> · job has started: a change asks for the reason, and the job carries on from where it is</small>}
      </div>
      <div className="relay-dispatch-selects">
        <AssetSelect label="Driver" job={job} value={job.driverId} items={drivers} className={tones.driver} empty="Assign Driver" disabled={locked || busyId === `driver-${job.id}`}
          name={item => item.full_name} state={item => item.shift_status} onPick={id => onAssign({ driver_id: id }, "driver")} />
        <AssetSelect label="Truck" job={job} value={job.vehicleId} items={vehicles} className={tones.vehicle} empty="Assign Truck" disabled={locked || busyId === `vehicle-${job.id}`}
          name={item => `${item.registration_number} · ${item.truck_type || item.model_name || "Truck"}`} state={item => item.status} onPick={id => onAssign({ vehicle_id: id }, "vehicle")} />
        <AssetSelect label="Trailer" job={job} value={job.trailerId} items={trailers} className={tones.trailer} empty="Assign Trailer" disabled={locked || busyId === `trailer-${job.id}`} problem={item => spaceProblem(item, board)}
          name={item => `${item.trailer_code || item.registration_number} · ${item.trailer_type || "Trailer"}`} state={item => item.status} onPick={(id, row) => onAssign({ trailer_id: id }, "trailer", row?.problem)} />
        <div className="relay-dispatch-field">
          <label htmlFor={`qd-status-${job.id}`}>Status</label>
          <select id={`qd-status-${job.id}`} className="jobs-planner-select compact" disabled={job.status === "completed" || busyId === job.id} value={job.status} onChange={event => onStatus(event.target.value)}>
            {nextStatuses(job).map(status => <option key={status} value={status}>{asLabel(status)}</option>)}
          </select>
        </div>
      </div>
      {problem ? <p className="job-fit bad">Goods do not fit: {problem}. Choose another trailer or take goods off this job.</p>
        : trailer && board?.pallets > 0 && <p className="job-fit">Goods fit: at most {board.pallets} of {spaces} pallets{trailer.pallet_spaces ? "" : " (standard trailer; set its own number under Vehicles)"}.</p>}
    </div>
  );
}
