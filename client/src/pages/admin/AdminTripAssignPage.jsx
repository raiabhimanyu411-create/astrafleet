import { asLabel } from "../../utils/titleCase";
import { statusLabel } from "../../components/StatusPill";
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { createAdminTrip, getAdminTripById, getTripFormData, updateAdminTrip } from "../../api/adminApi";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import { assetStateText, withComplianceOverride } from "../../utils/complianceOverride";
import { clashFor, describeBooking } from "../../utils/schedule";
import { FormField } from "../../components/FormField";
import { FormErrorSummary } from "../../components/FormErrorSummary";
import { useFormErrors } from "../../utils/formErrors";
import { DateTimeInput } from "../../components/DateInput";

const PRIORITY_OPTIONS = [
  { value: "standard", label: "Standard" },
  { value: "priority", label: "Priority" },
  { value: "critical", label: "Critical — Urgent Dispatch" }
];

const Field = FormField;

// Only an articulated truck (tractor unit) pulls a trailer; same rule as vehicleNeedsTrailer on the server.
const needsTrailer = truckType => /artic|tractor/i.test(String(truckType || ""));

const LABELS = {
  route_id: "Saved Route", client_name: "Client Name", pickup_address: "Collection Address", drop_address: "Delivery Address",
  driver_id: "Driver", vehicle_id: "Vehicle / Truck", trailer_id: "Trailer", planned_departure: "Planned Departure",
  dock_window: "Dock Window", priority_level: "Priority Level", freight_amount: "Freight Amount", dispatcher_notes: "Dispatcher Notes"
};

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
  const formErrors = useFormErrors();
  const { errors } = formErrors;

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
  const suggestedDriver = formData.drivers.find(d => d.shift_status === "ready" && !(d.dispatch_blockers || []).length && !clashFor(d, tripTiming));
  // Jobs from the Jobs page carry their own addresses instead of a saved route.
  const usesAddresses = !fields.route_id;
  const hasSavedAddresses = isEdit && Boolean(fields.pickup_address || fields.drop_address);
  const suggestedVehicle = formData.vehicles.find(v => ["available", "planned"].includes(v.status) && !(v.dispatch_blockers || []).length && !clashFor(v, tripTiming));

  const pickedTruck = formData.vehicles.find(v => String(v.id) === String(fields.vehicle_id));
  const trailerRequired = Boolean(pickedTruck && needsTrailer(pickedTruck.truck_type));

  function set(key, val) {
    setFields(prev => ({ ...prev, [key]: val }));
    formErrors.clear(key);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const found = {};
    if (usesAddresses && !hasSavedAddresses) {
      if (!fields.pickup_address.trim()) found.pickup_address = "Enter the collection address, or choose a saved route above.";
      if (!fields.drop_address.trim()) found.drop_address = "Enter the delivery address, or choose a saved route above.";
    }
    if (!fields.driver_id) found.driver_id = "Choose the driver.";
    if (!fields.vehicle_id) found.vehicle_id = "Choose the truck.";
    if (!fields.trailer_id && trailerRequired) found.trailer_id = `${pickedTruck.registration_number} is an articulated truck, so it needs a trailer. Choose the trailer.`;
    if (!fields.planned_departure) found.planned_departure = "Enter the planned departure date and time (UK time).";
    if (Object.keys(found).length) {
      formErrors.show(found);
      return;
    }
    formErrors.reset();

    setSubmitting(true);
    try {
      const payload = {
        route_id: fields.route_id ? Number(fields.route_id) : null,
        pickup_address: usesAddresses && !hasSavedAddresses ? fields.pickup_address.trim() : undefined,
        drop_address: usesAddresses && !hasSavedAddresses ? fields.drop_address.trim() : undefined,
        vehicle_id: Number(fields.vehicle_id),
        trailer_id: fields.trailer_id ? Number(fields.trailer_id) : null,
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
      formErrors.showServer(err, `Could not ${isEdit ? "update" : "assign"} the trip.`);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AdminWorkspaceLayout
      badge={isEdit ? "Trip Editing" : "Trip Assignment"}
      title={isEdit ? "Edit Trip" : "Assign a New Trip"}
      description={isEdit ? "Update the route, driver, truck, trailer, schedule, and freight details for this dispatch." : "Select a driver, route, truck, trailer, and schedule to create a new dispatch."}
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row">
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/trips")}>
            ← Back to Dispatch
          </button>
        </div>

        {formError && (
          <div className="state-card error" style={{ marginBottom: 20 }}>
            <span className="state-dot error" />
            <div><strong>Load Error</strong><p>{formError}</p></div>
          </div>
        )}

        {loadingForm ? (
          <div className="state-card" style={{ marginBottom: 20 }}>
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Loading Form Data</p></div>
          </div>
        ) : (
          <form className="af-form" onSubmit={handleSubmit} noValidate ref={formErrors.formRef}>

            {/* ── Section: Route ── */}
            <div className="af-section">
              <p className="af-section-title">Route</p>
              <div className="af-grid-2">
                <Field label="Saved Route (Optional)" hint={selectedRoute ? `${Math.round(selectedRoute.distance_km * 0.621371)} mi · Est. ${selectedRoute.standard_eta_hours}h · Toll ~£${Number(selectedRoute.toll_estimate_gbp).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : hasSavedAddresses ? "This job uses its own collection and delivery addresses." : formData.routes.length ? null : "No saved routes yet: enter the addresses below."} error={errors.route_id}>
                  <select
                    className="af-select"
                    value={fields.route_id}
                    name="route_id" onChange={e => set("route_id", e.target.value)}
                  >
                    <option value="">{hasSavedAddresses ? "— Use the Job's Own Addresses —" : "— No Saved Route: Use Addresses —"}</option>
                    {formData.routes.map(r => (
                      <option key={r.id} value={r.id}>
                        {r.origin_hub} → {r.destination_hub} ({r.route_code})
                      </option>
                    ))}
                  </select>
                </Field>

                <Field label="Client Name (Optional)" error={errors.client_name}>
                  <input
                    className="af-input"
                    type="text"
                    placeholder="E.g. Northline Retail"
                    value={fields.client_name}
                    name="client_name" onChange={e => set("client_name", e.target.value)}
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
                  <Field label="Collection Address (With UK Postcode)" error={errors.pickup_address}>
                    <input className="af-input" type="text" placeholder="E.g. Unit 4, Trafford Park, M17 1PG" value={fields.pickup_address} name="pickup_address" onChange={e => set("pickup_address", e.target.value)} />
                  </Field>
                  <Field label="Delivery Address (With UK Postcode)" error={errors.drop_address}>
                    <input className="af-input" type="text" placeholder="E.g. Hams Hall, B46 1AL" value={fields.drop_address} name="drop_address" onChange={e => set("drop_address", e.target.value)} />
                  </Field>
                </div>
              )}
            </div>

            {/* ── Section: Driver + Vehicle ── */}
            <div className="af-section">
              <p className="af-section-title">Assign Driver, Truck and Trailer</p>
              <div className="state-card" style={{ marginBottom: 14 }}>
                <span className="state-dot loading" />
                <div>
                  <strong>Auto Suggestions</strong>
                  <p>
                    Driver: {suggestedDriver ? `${suggestedDriver.full_name} (${statusLabel(suggestedDriver.shift_status)})` : "No Driver Available"} ·
                    Vehicle: {suggestedVehicle ? `${suggestedVehicle.registration_number} (${suggestedVehicle.truck_type || suggestedVehicle.status})` : "No Vehicle Available"}
                  </p>
                </div>
                <button className="header-action-button" type="button" onClick={() => {
                  if (suggestedDriver) set("driver_id", String(suggestedDriver.id));
                  if (suggestedVehicle) set("vehicle_id", String(suggestedVehicle.id));
                }}>
                  Use Suggestions
                </button>
              </div>
              <div className="af-grid-3">
                <Field label="Driver" required error={errors.driver_id}>
                  <select
                    className="af-select"
                    value={fields.driver_id}
                    name="driver_id" onChange={e => set("driver_id", e.target.value)}
                    required
                  >
                    <option value="">— Select Driver —</option>
                    {formData.drivers.map(d => {
                      const clash = clashFor(d, tripTiming);
                      return (
                        <option key={d.id} value={d.id} disabled={Boolean(clash) && String(d.id) !== String(fields.driver_id)}>
                          {d.full_name} ({d.employee_code}) · {statusLabel(assetStateText(d, clash, d.shift_status))}
                        </option>
                      );
                    })}
                  </select>
                </Field>

                <Field label="Vehicle / Truck" required error={errors.vehicle_id}>
                  <select
                    className="af-select"
                    value={fields.vehicle_id}
                    name="vehicle_id" onChange={e => set("vehicle_id", e.target.value)}
                    required
                  >
                    <option value="">— Select Vehicle —</option>
                    {formData.vehicles.map(v => {
                      const clash = clashFor(v, tripTiming);
                      return (
                        <option key={v.id} value={v.id} disabled={Boolean(clash) && String(v.id) !== String(fields.vehicle_id)}>
                          {v.registration_number} · {v.model_name} ({v.truck_type}) · {statusLabel(assetStateText(v, clash, v.status))}
                        </option>
                      );
                    })}
                  </select>
                </Field>

                <Field
                  label="Trailer"
                  required={trailerRequired}
                  error={errors.trailer_id}
                  hint={pickedTruck && !trailerRequired ? `${pickedTruck.truck_type} carries its own load, so a trailer is optional.` : undefined}
                >
                  <select
                    className="af-select"
                    value={fields.trailer_id}
                    name="trailer_id" onChange={e => set("trailer_id", e.target.value)}
                  >
                    <option value="">{trailerRequired || !pickedTruck ? "— Select Trailer —" : "No Trailer"}</option>
                    {formData.trailers.map(t => {
                      const clash = clashFor(t, tripTiming);
                      return (
                        <option key={t.id} value={t.id} disabled={Boolean(clash) && String(t.id) !== String(fields.trailer_id)}>
                          {t.registration_number} · {t.trailer_type} ({t.trailer_code}) · {statusLabel(assetStateText(t, clash, t.status))}
                        </option>
                      );
                    })}
                  </select>
                </Field>
              </div>
            </div>

            {/* ── Section: Schedule ── */}
            <div className="af-section">
              <p className="af-section-title">Schedule and Dispatch Details</p>
              <div className="af-grid-3">
                <Field label="Planned Departure" required hint="ETA will be calculated automatically from the selected route" error={errors.planned_departure}>
                  <DateTimeInput
                    className="af-input"
                    value={fields.planned_departure}
                    name="planned_departure" onChange={e => set("planned_departure", e.target.value)}
                    required
                  />
                </Field>

                <Field label="Dock Window (Optional)" hint="E.g. 07:00 – 09:00 AM" error={errors.dock_window}>
                  <input
                    className="af-input"
                    type="text"
                    placeholder="E.g. 07:00 – 09:00 AM"
                    value={fields.dock_window}
                    name="dock_window" onChange={e => set("dock_window", e.target.value)}
                  />
                </Field>

                <Field label="Priority Level" error={errors.priority_level}>
                  <select
                    className="af-select"
                    value={fields.priority_level}
                    name="priority_level" onChange={e => set("priority_level", e.target.value)}
                  >
                    {PRIORITY_OPTIONS.map(o => (
                      <option key={o.value} value={o.value}>{asLabel(o.label)}</option>
                    ))}
                  </select>
                </Field>
              </div>
            </div>

            {/* ── Section: Payout ── */}
            <div className="af-section">
              <p className="af-section-title">Freight Payout</p>
              <div className="af-grid-2">
                <Field label="Freight Amount (£)" hint="What the customer pays for this job, excluding VAT.">
                  <div className="af-input-prefix-wrap">
                    <span className="af-prefix">£</span>
                    <input
                      className="af-input af-input-prefixed"
                      type="number"
                      min="0"
                      step="100"
                      placeholder="E.g. 18000"
                      value={fields.freight_amount}
                      name="freight_amount" onChange={e => set("freight_amount", e.target.value)}
                    />
                  </div>
                </Field>
              </div>
            </div>

            <div className="af-section">
              <p className="af-section-title">Trip Sheet and Dispatcher Notes</p>
              <Field label="Dispatcher Notes" hint="Printed on the trip sheet and used for reassignment or reschedule context" error={errors.dispatcher_notes}>
                <textarea className="af-input" style={{ minHeight: 86, resize: "vertical" }} value={fields.dispatcher_notes} name="dispatcher_notes" onChange={e => set("dispatcher_notes", e.target.value)} />
              </Field>
            </div>

            <FormErrorSummary errors={errors} general={formErrors.general} labels={LABELS} onPick={formErrors.focusField} />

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
                {submitting ? (isEdit ? "Saving..." : "Assigning...") : isEdit ? "Save Trip →" : "Assign Trip →"}
              </button>
            </div>
          </form>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
