import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { getJobDropPod, updateJob } from "../../../api/jobApi";
import { toast } from "../../../components/AppDialog";
import { formatUkWall } from '../../../utils/ukJobTime';
import { DelayTag, PointWarnings, punctualityPoint } from "./punctuality";
import { apiErrorMessage } from "../../../utils/apiError";

const clean = value => value && value !== "—" ? value : "";
const toDraft = job => ({
  pickupAddress: clean(job.pickupAddress), dropAddress: clean(job.dropAddress),
  pickupArrival: clean(job.departureRaw), pickupDeparture: clean(job.loadingDoneTime),
  dropArrival: clean(job.calculatedArrival), dropDeparture: clean(job.calculatedUnloadEnd),
  driverId: job.driverId || "", vehicleId: job.vehicleId || "", trailerId: job.trailerId || "",
  stops: (job.stops || []).map(stop => ({ id: stop.id, address: clean(stop.address), stop_type: stop.type || "delivery", contact_name: clean(stop.contactName), contact_phone: clean(stop.contactPhone), planned_arrival: clean(stop.plannedArrivalRaw), planned_departure: clean(stop.plannedDepartureRaw), notes: clean(stop.notes) }))
});

function fmt(value) {
  return formatUkWall(value);
}

function ScheduleTime({ planned, actual, eta, point, which, graceMins }) {
  const delayMins = which === "arrival" ? point?.arrivalDelayMins : point?.departureDelayMins;
  const overdue = point?.overdue?.type === which ? point.overdue : null;
  if (which === "departure" && point?.status === "skipped" && !actual) return <><strong>—</strong><small>No departure recorded</small></>;
  return <><strong>{fmt(actual || planned)}</strong><small>{actual ? 'Actual · UK' : 'Scheduled · UK'}</small>{actual && planned && <small>Scheduled: {fmt(planned)}</small>}{eta && <small>Driver ETA: {fmt(eta)}</small>}<DelayTag mins={delayMins} overdue={overdue} graceMins={graceMins} />{which === "arrival" && <PointWarnings point={point} />}</>;
}

// Where the driver is with this stop, why it was not delivered, and its own proof of delivery.
function StopStatus({ stop, children }) {
  return <div className="job-sheet-progress">
    <span className={`status-pill ${stop?.tone || "neutral"}`}>{stop?.statusLabel || "Pending"}</span>
    {stop?.reason && <span className="job-sheet-reason">{stop.reason}</span>}
    {children}
  </div>;
}

function PodLinks({ label, pod, busy, onOpen }) {
  if (!pod?.hasSignature && !pod?.hasPhoto) return null;
  return <span className="job-sheet-pod">{label}
    {pod.hasSignature && <button type="button" disabled={busy} onClick={() => onOpen("signature")}>Signature</button>}
    {pod.hasPhoto && <button type="button" disabled={busy} onClick={() => onOpen("photo")}>Photo</button>}
  </span>;
}

function ProofPreview({ title, src, onClose }) {
  useEffect(() => {
    const onKey = event => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="pod-lightbox" role="dialog" aria-modal="true" aria-label={title} onClick={onClose}>
      <div className="pod-lightbox-panel" onClick={event => event.stopPropagation()}>
        <div className="pod-lightbox-head"><strong>{title}</strong><div><button className="header-action-button" type="button" autoFocus onClick={onClose}>Close</button></div></div>
        <img alt={title} src={src} />
      </div>
    </div>,
    document.body
  );
}

const capitalise = value => String(value || "").replace(/^./, c => c.toUpperCase());

function SheetInput({ value, onChange, type = "text", ariaLabel }) {
  return <input className="job-sheet-input" aria-label={ariaLabel} type={type} value={value || ""} onChange={event => onChange(event.target.value)} />;
}

function AssetSelect({ value, onChange, items, label }) {
  return <select className="job-sheet-input" value={value || ""} onChange={event => onChange(event.target.value)} aria-label={label}>
    <option value="">Unassigned</option>{items.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
  </select>;
}

export function JobStopsEditor({ job, drivers = [], vehicles = [], trailers = [], onSaved }) {
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState(() => toDraft(job));
  const [saving, setSaving] = useState(false), [error, setError] = useState("");
  const [proof, setProof] = useState(null), [podBusy, setPodBusy] = useState(false);
  const closeProof = useCallback(() => setProof(null), []);
  const locked = job.status !== "planned";
  const pickupPoint = punctualityPoint(job, "pickup");
  const drop1Point = punctualityPoint(job, "drop-1");
  const graceMins = job.punctuality?.graceMins;
  // Same numbering as the job header: drops 1..n, "R" for the return to yard, "W" for a waypoint.
  const stopIndexLabel = (stop, index) => {
    const point = punctualityPoint(job, stop.id);
    if (!point) return index + 2;
    if (point.kind === "return") return "R";
    if (point.kind === "waypoint") return "W";
    return point.label.replace("Drop ", "");
  };
  useEffect(() => { if (!editing) setDraft(toDraft(job)); }, [job, editing]);
  const driverOptions = useMemo(() => drivers.map(item => ({ id: item.id, label: `${item.full_name}${item.employee_code ? ` · ${item.employee_code}` : ""}` })), [drivers]);
  const vehicleOptions = useMemo(() => vehicles.map(item => ({ id: item.id, label: item.registration_number })), [vehicles]);
  const trailerOptions = useMemo(() => trailers.map(item => ({ id: item.id, label: item.trailer_code || item.registration_number })), [trailers]);
  const set = (field, value) => { setError(""); setDraft(current => ({ ...current, [field]: value })); };
  const setStop = (index, field, value) => { setError(""); setDraft(current => ({ ...current, stops: current.stops.map((stop, i) => i === index ? { ...stop, [field]: value } : stop) })); };

  const progressOf = key => job.stopProgress?.find(stop => stop.key === String(key));
  const hasJobPod = Boolean(job.jobPod?.hasSignature || job.jobPod?.hasPhoto);

  async function openProof(dropKey, label, kind) {
    setPodBusy(true);
    try {
      const { data } = await getJobDropPod(job.id, dropKey);
      const src = kind === "signature" ? data.signatureData : data.photoData;
      if (src) setProof({ title: `${job.code} · ${label} ${kind}`, src });
      else toast(`No ${kind} is saved for this drop.`, "danger");
    } catch (err) { toast(apiErrorMessage(err, "Could not load the proof of delivery."), "danger"); }
    finally { setPodBusy(false); }
  }

  // Delivery drops show their own POD; the pickup, waypoints and the return point have none of their own.
  function stopStatus(key, extra = null) {
    const stop = progressOf(key);
    const hasPod = stop?.hasSignature || stop?.hasPhoto;
    return <StopStatus stop={stop}>
      <PodLinks label="POD" pod={stop} busy={podBusy} onOpen={kind => openProof(key, stop.label, kind)} />
      {stop?.kind === "drop" && stop.status === "completed" && !hasPod && !hasJobPod && <small>No POD saved</small>}
      {extra}
    </StopStatus>;
  }

  function beginEdit() { setDraft(toDraft(job)); setError(""); setEditing(true); }
  function cancel() { setDraft(toDraft(job)); setError(""); setEditing(false); }
  function validate() {
    if (!draft.pickupAddress.trim() || !draft.dropAddress.trim()) return "Collection and delivery addresses are required.";
    if (!draft.pickupArrival || !draft.pickupDeparture) return "Collection arrival and departure are required.";
    if (draft.pickupDeparture < draft.pickupArrival) return "Collection departure cannot be before arrival.";
    if (draft.dropArrival && draft.dropArrival < draft.pickupDeparture) return "Delivery arrival cannot be before collection departure.";
    if (draft.dropArrival && draft.dropDeparture && draft.dropDeparture < draft.dropArrival) return "Delivery departure cannot be before arrival.";
    const invalidStop = draft.stops.find(stop => !stop.address.trim() || (stop.planned_arrival && stop.planned_departure && stop.planned_departure < stop.planned_arrival));
    return invalidStop ? "Every stop needs an address and departure must be after arrival." : "";
  }

  async function save() {
    const validationError = validate(); if (validationError) { setError(validationError); return; }
    setSaving(true); setError("");
    try {
      await updateJob(job.id, {
        pickup_address: draft.pickupAddress, drop_address: draft.dropAddress,
        planned_departure: draft.pickupArrival, loading_done_time: draft.pickupDeparture,
        calculated_arrival: draft.dropArrival || null, calculated_unload_end: draft.dropDeparture || null,
        driver_id: draft.driverId ? Number(draft.driverId) : null, vehicle_id: draft.vehicleId ? Number(draft.vehicleId) : null, trailer_id: draft.trailerId ? Number(draft.trailerId) : null,
        require_planned: true,
        stops: draft.stops.map(stop => ({ id: stop.id, address: stop.address.trim(), stop_type: stop.stop_type, contact_name: stop.contact_name || null, contact_phone: stop.contact_phone || null, planned_arrival: stop.planned_arrival || null, planned_departure: stop.planned_departure || null, notes: stop.notes || null }))
      });
      setEditing(false); await onSaved?.();
    } catch (err) { setError(apiErrorMessage(err, "Could not update this job.")); }
    finally { setSaving(false); }
  }

  const equipment = editing ? <div className="job-sheet-equipment-edit">
    <AssetSelect label="Driver" value={draft.driverId} onChange={value => set("driverId", value)} items={driverOptions} />
    <AssetSelect label="Vehicle" value={draft.vehicleId} onChange={value => set("vehicleId", value)} items={vehicleOptions} />
    <AssetSelect label="Trailer" value={draft.trailerId} onChange={value => set("trailerId", value)} items={trailerOptions} />
  </div> : <><span><small>Driver</small>{job.driver}</span><span><small>Tractor</small>{job.vehicle}</span><span><small>Trailer</small>{job.trailer}</span></>;

  return <div className={`job-sheet${editing ? " editing" : ""}`}>
    <div className="job-sheet-toolbar"><div><strong>Stops & schedule</strong><span>Spreadsheet view · {job.code}</span></div><div className="job-sheet-actions">
      {error && <span className="job-sheet-error">{error}</span>}
      {!editing && <button className="header-action-button" type="button" disabled={locked} title={locked ? "Active and completed jobs are locked" : "Edit this schedule"} onClick={beginEdit}>✎ Edit grid</button>}
      {editing && <><button className="header-action-button" type="button" disabled={saving} onClick={cancel}>Cancel</button><button className="af-submit-btn" type="button" disabled={saving} onClick={save}>{saving ? "Saving…" : "Save changes"}</button></>}
    </div></div>
    <div className="job-sheet-scroll"><div className="job-sheet-grid job-sheet-head"><span>#</span><span>Stop & address</span><span>Status & POD</span><span>Equipment</span><span>Arrival</span><span>Departure</span><span>Contact / notes</span></div>
      <div className="job-sheet-grid job-sheet-row"><span className="job-sheet-index collection">C</span><div>{editing ? <SheetInput ariaLabel="Collection address" value={draft.pickupAddress} onChange={value => set("pickupAddress", value)} /> : <><strong>Collection</strong><small>{job.pickupAddress}</small></>}</div>{stopStatus("pickup")}<div className="job-sheet-equipment">{equipment}</div><div>{editing ? <SheetInput ariaLabel="Collection arrival" type="datetime-local" value={draft.pickupArrival} onChange={value => set("pickupArrival", value)} /> : <ScheduleTime planned={job.departureRaw} actual={job.collectionArrivedAtRaw} point={pickupPoint} which="arrival" graceMins={graceMins} />}</div><div>{editing ? <SheetInput ariaLabel="Collection departure" type="datetime-local" value={draft.pickupDeparture} onChange={value => set("pickupDeparture", value)} /> : <ScheduleTime planned={job.loadingDoneTime} actual={job.actualDepartureRaw} point={pickupPoint} which="departure" graceMins={graceMins} />}</div><div><small>{clean(job.specialInstructions) || "No pickup instructions"}</small></div></div>
      <div className="job-sheet-grid job-sheet-row"><span className="job-sheet-index">1</span><div>{editing ? <SheetInput ariaLabel="Delivery address" value={draft.dropAddress} onChange={value => set("dropAddress", value)} /> : <><strong>Delivery</strong><small>{job.dropAddress}</small></>}</div>{stopStatus("drop-1", <PodLinks label="Job POD" pod={job.jobPod} busy={podBusy} onOpen={kind => openProof("job", "job", kind)} />)}<div className="job-sheet-equipment">{equipment}</div><div>{editing ? <SheetInput ariaLabel="Delivery arrival" type="datetime-local" value={draft.dropArrival} onChange={value => set("dropArrival", value)} /> : <ScheduleTime planned={job.calculatedArrival} actual={job.primaryDropArrivedAtRaw} eta={job.hasDriverEtaUpdate ? job.etaRaw : null} point={drop1Point} which="arrival" graceMins={graceMins} />}</div><div>{editing ? <SheetInput ariaLabel="Delivery departure" type="datetime-local" value={draft.dropDeparture} onChange={value => set("dropDeparture", value)} /> : <ScheduleTime planned={job.calculatedUnloadEnd} actual={job.primaryDropDepartedAtRaw} point={drop1Point} which="departure" graceMins={graceMins} />}</div><div><small>{clean(job.dispatcherNotes) || "No delivery instructions"}</small><span className="job-sheet-status">Job POD: {job.podStatus}</span></div></div>
      {draft.stops.map((stop, index) => <div className="job-sheet-grid job-sheet-row" key={stop.id || index}><span className={`job-sheet-index${punctualityPoint(job, stop.id)?.kind === "return" ? " collection" : ""}`}>{stopIndexLabel(stop, index)}</span><div>{editing ? <><SheetInput ariaLabel={`Stop ${index + 2} address`} value={stop.address} onChange={value => setStop(index, "address", value)} /><select className="job-sheet-mini-select" value={stop.stop_type} onChange={event => setStop(index, "stop_type", event.target.value)}><option value="delivery">Delivery</option><option value="pickup">Pickup</option><option value="waypoint">Waypoint</option></select></> : <><strong>{punctualityPoint(job, stop.id)?.kind === "return" ? "Return point" : capitalise(stop.stop_type)}</strong><small>{stop.address}</small></>}</div>{stopStatus(stop.id)}<div className="job-sheet-equipment"><small>Intermediate stop</small></div><div>{editing ? <SheetInput type="datetime-local" value={stop.planned_arrival} onChange={value => setStop(index, "planned_arrival", value)} /> : <ScheduleTime planned={stop.planned_arrival} actual={job.stops?.find(s => s.id === stop.id)?.actualArrivalRaw} point={punctualityPoint(job, stop.id)} which="arrival" graceMins={graceMins} />}</div><div>{editing ? <SheetInput type="datetime-local" value={stop.planned_departure} onChange={value => setStop(index, "planned_departure", value)} /> : <ScheduleTime planned={stop.planned_departure} actual={job.stops?.find(s => s.id === stop.id)?.actualDepartureRaw} point={punctualityPoint(job, stop.id)} which="departure" graceMins={graceMins} />}</div><div>{editing ? <><SheetInput value={stop.contact_name} onChange={value => setStop(index, "contact_name", value)} ariaLabel="Contact name" /><SheetInput value={stop.notes} onChange={value => setStop(index, "notes", value)} ariaLabel="Stop notes" /></> : <><strong>{stop.contact_name || "—"}</strong><small>{stop.notes || "No instructions"}</small></>}</div></div>)}
    </div>
    {locked && <div className="job-sheet-lock">This job is {job.status}; operational schedule is read-only.</div>}
    {proof && <ProofPreview title={proof.title} src={proof.src} onClose={closeProof} />}
  </div>;
}
