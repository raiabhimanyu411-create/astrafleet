import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { createAdminTrip, getAdminTripById, getTripFormData, updateAdminTrip } from "../../api/adminApi";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import { dispatchBlockLabel, withComplianceOverride } from "../../utils/complianceOverride";
import { clashFor, describeBooking } from "../../utils/schedule";

const PRIORITY_OPTIONS = [
  { value: "standard", label: "Standard" },
  { value: "priority", label: "Priority" },
  { value: "critical", label: "Critical — urgent dispatch" }
];

function Field({ label, children, hint }) {
  return (
    <div className="af-field">
      <label className="af-label">{label}</label>
      {children}
      {hint && <p className="af-hint">{hint}</p>}
    </div>
  );
}

export function AdminTripAssignPage() {
  const navigate = useNavigate();
  const { id } = useParams();
  const isEdit = Boolean(id);

  const [formData, setFormData] = useState({ drivers: [], vehicles: [], trailers: [], routes: [] });
  const [loadingForm, setLoadingForm] = useState(true);
  const [formError, setFormError] = useState("");

  const [fields, setFields] = useState({
    route_id: "",
    vehicle_id: "",
    trailer_id: "",
    driver_id: "",
    client_name: "",
    planned_departure: "",
    dock_window: "",
    freight_amount: "",
    priority_level: "standard",
    dispatcher_notes: "",
    pickup_address: "",
    drop_address: ""
  });

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");

  useEffect(() => {
    Promise.all([
      getTripFormData(),
      isEdit ? getAdminTripById(id) : Promise.resolve(null)
    ])
      .then(([fdRes, tripRes]) => {
        setFormData(fdRes.data);
        if (tripRes) {
          const trip = tripRes.data;
          setFields({
            route_id: trip.form?.route_id ? String(trip.form.route_id) : "",
            vehicle_id: trip.form?.vehicle_id ? String(trip.form.vehicle_id) : "",
            trailer_id: trip.form?.trailer_id ? String(trip.form.trailer_id) : "",
            driver_id: trip.form?.driver_id ? String(trip.form.driver_id) : "",
            client_name: trip.form?.client_name || "",
            planned_departure: trip.form?.planned_departure || "",
            dock_window: trip.form?.dock_window || "",
            freight_amount: trip.form?.freight_amount || "",
            priority_level: trip.form?.priority_level || "standard",
            dispatcher_notes: trip.dispatcherNotes !== "—" ? trip.dispatcherNotes || "" : "",
            pickup_address: trip.form?.pickup_address || "",
            drop_address: trip.form?.drop_address || ""
          });
        }
      })
      .catch(() => setFormError("Form data could not be loaded. Please refresh the page."))
      .finally(() => setLoadingForm(false));
  }, [id, isEdit]);

  const selectedRoute = formData.routes.find(r => String(r.id) === fields.route_id);
  // Only suggest a driver who can legally be dispatched (same rules as the server); never fall back to anyone.
  // Forward planning: what is already booked at this trip's time is greyed out (8-hour window from departure,
  // the server's default; the server makes the final check with the real end time).
  const tripTiming = { id: id ? Number(id) : 0, departureRaw: fields.planned_departure };
  const suggestedDriver = formData.drivers.find(d => d.shift_status === "ready" && d.compliance_status !== "blocked" && !(d.dispatch_blockers || []).length && !clashFor(d, tripTiming));
  // Jobs from the Jobs page carry their own addresses instead of a saved route.
  const usesAddresses = !fields.route_id;
  const hasSavedAddresses = isEdit && Boolean(fields.pickup_address || fields.drop_address);
  const suggestedVehicle = formData.vehicles.find(v => ["available", "planned"].includes(v.status) && !(v.dispatch_blockers || []).length && !clashFor(v, tripTiming));

  function set(key, val) {
    setFields(prev => ({ ...prev, [key]: val }));
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setSubmitError("");

    if (!fields.vehicle_id || !fields.trailer_id || !fields.driver_id || !fields.planned_departure) {
      setSubmitError("Truck, trailer, driver, and departure date/time are required.");
      return;
    }
    if (usesAddresses && !hasSavedAddresses && (!fields.pickup_address.trim() || !fields.drop_address.trim())) {
      setSubmitError("Choose a saved route, or enter the collection and delivery addresses.");
      return;
    }

    setSubmitting(true);
    try {
      const payload = {
        route_id: fields.route_id ? Number(fields.route_id) : null,
        pickup_address: usesAddresses && !hasSavedAddresses ? fields.pickup_address.trim() : undefined,
        drop_address: usesAddresses && !hasSavedAddresses ? fields.drop_address.trim() : undefined,
        vehicle_id: Number(fields.vehicle_id),
        trailer_id: Number(fields.trailer_id),
        driver_id: Number(fields.driver_id),
        client_name: fields.client_name || null,
        planned_departure: fields.planned_departure,
        dock_window: fields.dock_window || null,
        freight_amount: fields.freight_amount ? Number(fields.freight_amount) : null,
        priority_level: fields.priority_level,
        dispatcher_notes: fields.dispatcher_notes || null
      };

      if (isEdit) {
        await withComplianceOverride(extra => updateAdminTrip(id, { ...payload, ...extra }));
        navigate(`/admin/trips/${id}`);
      } else {
        const res = await withComplianceOverride(extra => createAdminTrip({ ...payload, ...extra }));
        navigate(`/admin/trips/${res.data.trip.id}`);
      }
    } catch (err) {
      setSubmitError(err?.response?.data?.message || `Trip could not be ${isEdit ? "updated" : "assigned"}. Please try again.`);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AdminWorkspaceLayout
      badge={isEdit ? "Trip editing" : "Trip assignment"}
      title={isEdit ? "Edit trip" : "Assign a new trip"}
      description={isEdit ? "Update the route, driver, truck, trailer, schedule, and freight details for this dispatch." : "Select a driver, route, truck, trailer, and schedule to create a new dispatch."}
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row">
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/trips")}>
            ← Back to trips dashboard
          </button>
        </div>

        {formError && (
          <div className="state-card error" style={{ marginBottom: 20 }}>
            <span className="state-dot error" />
            <div><strong>Load error</strong><p>{formError}</p></div>
          </div>
        )}

        {loadingForm ? (
          <div className="state-card" style={{ marginBottom: 20 }}>
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Loading form data</p></div>
          </div>
        ) : (
          <form className="af-form" onSubmit={handleSubmit}>

            {/* ── Section: Route ── */}
            <div className="af-section">
              <p className="af-section-title">Route</p>
              <div className="af-grid-2">
                <Field label="Saved route (optional)" hint={selectedRoute ? `${Math.round(selectedRoute.distance_km * 0.621371)} mi · Est. ${selectedRoute.standard_eta_hours}h · Toll ~£${Number(selectedRoute.toll_estimate_gbp).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : hasSavedAddresses ? "This job uses its own collection and delivery addresses." : formData.routes.length ? null : "No saved routes yet: enter the addresses below."}>
                  <select
                    className="af-select"
                    value={fields.route_id}
                    onChange={e => set("route_id", e.target.value)}
                  >
                    <option value="">{hasSavedAddresses ? "— Use the job's own addresses —" : "— No saved route: use addresses —"}</option>
                    {formData.routes.map(r => (
                      <option key={r.id} value={r.id}>
                        {r.origin_hub} → {r.destination_hub} ({r.route_code})
                      </option>
                    ))}
                  </select>
                </Field>

                <Field label="Client name (optional)">
                  <input
                    className="af-input"
                    type="text"
                    placeholder="e.g. Northline Retail"
                    value={fields.client_name}
                    onChange={e => set("client_name", e.target.value)}
                  />
                </Field>
              </div>
              {usesAddresses && hasSavedAddresses && (
                <p className="af-hint" style={{ marginTop: 10 }}>
                  Collection: {fields.pickup_address || "—"} · Delivery: {fields.drop_address || "—"}. Change addresses on the Jobs page.
                </p>
              )}
              {usesAddresses && !hasSavedAddresses && (
                <div className="af-grid-2" style={{ marginTop: 12 }}>
                  <Field label="Collection address (with UK postcode)">
                    <input className="af-input" type="text" placeholder="e.g. Unit 4, Trafford Park, M17 1PG" value={fields.pickup_address} onChange={e => set("pickup_address", e.target.value)} />
                  </Field>
                  <Field label="Delivery address (with UK postcode)">
                    <input className="af-input" type="text" placeholder="e.g. Hams Hall, B46 1AL" value={fields.drop_address} onChange={e => set("drop_address", e.target.value)} />
                  </Field>
                </div>
              )}
            </div>

            {/* ── Section: Driver + Vehicle ── */}
            <div className="af-section">
              <p className="af-section-title">Assign driver, truck and trailer</p>
              <div className="state-card" style={{ marginBottom: 14 }}>
                <span className="state-dot loading" />
                <div>
                  <strong>Auto suggestions</strong>
                  <p>
                    Driver: {suggestedDriver ? `${suggestedDriver.full_name} (${suggestedDriver.shift_status})` : "No driver available"} ·
                    Vehicle: {suggestedVehicle ? `${suggestedVehicle.registration_number} (${suggestedVehicle.truck_type || suggestedVehicle.status})` : "No vehicle available"}
                  </p>
                </div>
                <button className="header-action-button" type="button" onClick={() => {
                  if (suggestedDriver) set("driver_id", String(suggestedDriver.id));
                  if (suggestedVehicle) set("vehicle_id", String(suggestedVehicle.id));
                }}>
                  Use suggestions
                </button>
              </div>
              <div className="af-grid-3">
                <Field label="Driver">
                  <select
                    className="af-select"
                    value={fields.driver_id}
                    onChange={e => set("driver_id", e.target.value)}
                    required
                  >
                    <option value="">— Select driver —</option>
                    {formData.drivers.map(d => {
                      const clash = clashFor(d, tripTiming);
                      return (
                        <option key={d.id} value={d.id} disabled={Boolean(clash) && String(d.id) !== String(fields.driver_id)}>
                          {d.full_name} ({d.employee_code}) · {clash ? `booked ${describeBooking(clash)}` : d.shift_status}{dispatchBlockLabel(d)}
                        </option>
                      );
                    })}
                  </select>
                </Field>

                <Field label="Vehicle / truck">
                  <select
                    className="af-select"
                    value={fields.vehicle_id}
                    onChange={e => set("vehicle_id", e.target.value)}
                    required
                  >
                    <option value="">— Select vehicle —</option>
                    {formData.vehicles.map(v => {
                      const clash = clashFor(v, tripTiming);
                      return (
                        <option key={v.id} value={v.id} disabled={Boolean(clash) && String(v.id) !== String(fields.vehicle_id)}>
                          {v.registration_number} · {v.model_name} ({v.truck_type}) · {clash ? `booked ${describeBooking(clash)}` : v.status}{dispatchBlockLabel(v)}
                        </option>
                      );
                    })}
                  </select>
                </Field>

                <Field label="Trailer">
                  <select
                    className="af-select"
                    value={fields.trailer_id}
                    onChange={e => set("trailer_id", e.target.value)}
                    required
                  >
                    <option value="">— Select trailer —</option>
                    {formData.trailers.map(t => {
                      const clash = clashFor(t, tripTiming);
                      return (
                        <option key={t.id} value={t.id} disabled={Boolean(clash) && String(t.id) !== String(fields.trailer_id)}>
                          {t.registration_number} · {t.trailer_type} ({t.trailer_code}) · {clash ? `booked ${describeBooking(clash)}` : t.status}{dispatchBlockLabel(t)}
                        </option>
                      );
                    })}
                  </select>
                </Field>
              </div>
            </div>

            {/* ── Section: Schedule ── */}
            <div className="af-section">
              <p className="af-section-title">Schedule and dispatch details</p>
              <div className="af-grid-3">
                <Field label="Planned departure" hint="ETA will be calculated automatically from the selected route">
                  <input
                    className="af-input"
                    type="datetime-local"
                    value={fields.planned_departure}
                    onChange={e => set("planned_departure", e.target.value)}
                    required
                  />
                </Field>

                <Field label="Dock window (optional)" hint="e.g. 07:00 – 09:00 AM">
                  <input
                    className="af-input"
                    type="text"
                    placeholder="e.g. 07:00 – 09:00 AM"
                    value={fields.dock_window}
                    onChange={e => set("dock_window", e.target.value)}
                  />
                </Field>

                <Field label="Priority level">
                  <select
                    className="af-select"
                    value={fields.priority_level}
                    onChange={e => set("priority_level", e.target.value)}
                  >
                    {PRIORITY_OPTIONS.map(o => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </Field>
              </div>
            </div>

            {/* ── Section: Payout ── */}
            <div className="af-section">
              <p className="af-section-title">Freight payout</p>
              <div className="af-grid-2">
                <Field label="Freight amount (£)" hint="Driver payout for this trip">
                  <div className="af-input-prefix-wrap">
                    <span className="af-prefix">£</span>
                    <input
                      className="af-input af-input-prefixed"
                      type="number"
                      min="0"
                      step="100"
                      placeholder="e.g. 18000"
                      value={fields.freight_amount}
                      onChange={e => set("freight_amount", e.target.value)}
                    />
                  </div>
                </Field>
              </div>
            </div>

            <div className="af-section">
              <p className="af-section-title">Trip sheet and dispatcher notes</p>
              <Field label="Dispatcher notes" hint="Printed on the trip sheet and used for reassignment or reschedule context">
                <textarea className="af-input" style={{ minHeight: 86, resize: "vertical" }} value={fields.dispatcher_notes} onChange={e => set("dispatcher_notes", e.target.value)} />
              </Field>
            </div>

            {submitError && (
              <div className="state-card error">
                <span className="state-dot error" />
                <div><strong>Submit error</strong><p>{submitError}</p></div>
              </div>
            )}

            <div className="af-actions">
              <button
                type="button"
                className="header-action-button"
                onClick={() => navigate("/admin/trips")}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="af-submit-btn"
                disabled={submitting}
              >
                {submitting ? (isEdit ? "Saving..." : "Assigning...") : isEdit ? "Save trip →" : "Assign trip →"}
              </button>
            </div>
          </form>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
