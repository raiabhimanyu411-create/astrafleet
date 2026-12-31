import { asLabel } from "../../../utils/titleCase";
import { formatMiles, kmToMiles, milesToKm } from "../../../utils/distance";
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { createVehicle, getVehicleById, updateVehicle } from "../../../api/vehicleApi";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { getSettingsDefaults } from "../../../api/settingsApi";
import { FormField } from "../../../components/FormField";
import { apiErrorField } from "../../../utils/apiError";
import { FormErrorSummary } from "../../../components/FormErrorSummary";
import { registrationError, useFormErrors } from "../../../utils/formErrors";
import { DateInput } from "../../../components/DateInput";

const Field = FormField;

const TRUCK_TYPES = [
  "Rigid HGV", "Articulated HGV", "Curtainsider", "Flatbed",
  "Refrigerated", "Box Van", "Tipper", "Skip Lorry", "Tanker", "Other"
];

const empty = {
  registration_number: "", fleet_code: "", make: "", model: "",
  truck_type: "Rigid HGV", status: "available",
  fuel_type: "Diesel", capacity_tonnes: "", year_of_manufacture: "", colour: "",
  mot_expiry: "", insurance_expiry: "", road_tax_expiry: "", permit_expiry: "",
  pollution_expiry: "", fitness_expiry: "", odometer_reading: "", next_service_due: "",
  current_location: "", company_name: "", inspection_frequency_weeks: "6", fuel_mpg: ""
};

const LABELS = {
  registration_number: "Registration Number", truck_type: "Vehicle Type", capacity_tonnes: "Capacity",
  status: "Current Status", company_name: "Company / Operator Name", inspection_frequency_weeks: "Inspection Frequency",
  fleet_code: "Fleet Code", make: "Vehicle Make", model: "Vehicle Model", colour: "Colour",
  year_of_manufacture: "Year of Manufacture", fuel_type: "Fuel Type", insurance_expiry: "Insurance Expiry",
  mot_expiry: "MOT Expiry", permit_expiry: "Permit Expiry", pollution_expiry: "Pollution Certificate Expiry",
  road_tax_expiry: "Road Tax Expiry", next_service_due: "Service Due Date", odometer_reading: "Odometer Reading",
  current_location: "Current Location", fitness_expiry: "Additional Certificate Expiry", fuel_mpg: "Fuel Economy"
};
// Fields inside "More vehicle details"; that section opens when one of them is wrong.
const MORE_FIELDS = new Set(["company_name", "inspection_frequency_weeks", "fleet_code", "make", "model", "colour",
  "year_of_manufacture", "fuel_type", "insurance_expiry", "mot_expiry", "permit_expiry", "pollution_expiry",
  "road_tax_expiry", "next_service_due", "odometer_reading", "current_location", "fitness_expiry", "fuel_mpg"]);

function validateVehicle(fields, originalRegistration = null) {
  const errors = {};
  if (!fields.registration_number.trim()) errors.registration_number = "Enter the registration number, e.g. AB12 CDE.";
  else if (registrationError(fields.registration_number) && fields.registration_number !== originalRegistration) {
    errors.registration_number = registrationError(fields.registration_number);
  }
  const thisYear = new Date().getFullYear();
  const capacity = fields.capacity_tonnes;
  if (capacity !== "" && !(Number(capacity) >= 0 && Number(capacity) <= 100)) errors.capacity_tonnes = "Capacity must be between 0 and 100 tonnes.";
  const year = fields.year_of_manufacture;
  if (year !== "" && !(Number.isInteger(Number(year)) && Number(year) >= 1950 && Number(year) <= thisYear + 1)) {
    errors.year_of_manufacture = `Year of manufacture must be a whole year between 1950 and ${thisYear + 1}.`;
  }
  const odo = fields.odometer_reading;
  if (odo !== "" && !(Number(odo) >= 0)) errors.odometer_reading = "Odometer must be 0 or more.";
  return errors;
}

const FUEL_TYPES = ["Diesel", "Petrol", "CNG", "Electric", "Hybrid"];
// Saved in lower case ("electric"); the list must show the saved one, not its first option.
const fuelLabel = saved => FUEL_TYPES.find(type => type.toLowerCase() === String(saved || "").toLowerCase()) || saved || "Diesel";

function splitVehicleModelName(modelName = "") {
  const [make = "", ...modelParts] = String(modelName || "").trim().split(/\s+/);
  return { make, model: modelParts.join(" ") };
}

export function VehicleFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isEdit = Boolean(id);

  const [fields, setFields]         = useState(empty);
  const [loading, setLoading]       = useState(isEdit);
  const [loadErr, setLoadErr]       = useState("");
  const [submitting, setSubmitting] = useState(false);
  const formErrors = useFormErrors();
  const { errors } = formErrors;
  const [showMore, setShowMore]     = useState(isEdit);
  // An old plate saved before the format check can still be edited without retyping it.
  const [loadedFields, setLoadedFields] = useState(null);
  const [loadedRegistration, setLoadedRegistration] = useState(null);

  // New truck only: start from the inspection frequency set in admin Settings.
  useEffect(() => {
    if (isEdit) return;
    getSettingsDefaults()
      .then(r => {
        const weeks = r.data?.newVehicleInspectionWeeks;
        // Don't override a choice the user already made while this was loading.
        if (weeks) setFields(prev => prev.inspection_frequency_weeks === empty.inspection_frequency_weeks
          ? { ...prev, inspection_frequency_weeks: String(weeks) }
          : prev);
      })
      .catch(() => {});
  }, [isEdit]);

  useEffect(() => {
    if (!isEdit) return;
    getVehicleById(id)
      .then(r => {
        const v = r.data;
        const fallback = v.modelName === v.truckType ? { make: "", model: "" } : splitVehicleModelName(v.modelName);
        const shown = value => (value && value !== "—" ? value : "");
        setLoadedRegistration(v.registrationNumber || "");
        const loaded = {
          registration_number: v.registrationNumber || "",
          fleet_code:          v.fleetCode || "",
          make:                shown(v.make) || fallback.make,
          model:               shown(v.model) || fallback.model,
          truck_type:          v.truckType || "Rigid HGV",
          status:              v.status || "available",
          fuel_type:           fuelLabel(v.fuelType),
          capacity_tonnes:     v.capacityTonnes || "",
          year_of_manufacture: v.yearOfManufacture || "",
          colour:              v.colour || "",
          mot_expiry:          v.mot?.raw || "",
          insurance_expiry:    v.insurance?.raw || "",
          road_tax_expiry:     v.roadTax?.raw || "",
          permit_expiry:       v.permit?.raw || "",
          pollution_expiry:    v.pollution?.raw || "",
          fitness_expiry:      v.fitness?.raw || "",
          odometer_reading:            kmToMiles(v.odometerReading || ""),
          next_service_due:            v.nextServiceDueRaw || "",
          current_location:            v.currentLocation !== "—" ? v.currentLocation || "" : "",
          company_name:                v.companyName || "",
          inspection_frequency_weeks:  String(v.inspectionFrequencyWeeks || "6"),
          fuel_mpg:                    v.fuelMpg != null ? String(v.fuelMpg) : ""
        };
        setFields(loaded);
        setLoadedFields(loaded);
      })
      .catch(() => setLoadErr("Could not load vehicle. Please go back and try again."))
      .finally(() => setLoading(false));
  }, [id, isEdit]);

  function set(key, val) {
    setFields(prev => ({ ...prev, [key]: val }));
    formErrors.clear(key);
  }

  // Open the extra section first if a wrong field is inside it, so the cursor can go there.
  function revealThen(fieldNames, done) {
    if (!showMore && fieldNames.some(name => MORE_FIELDS.has(name))) {
      setShowMore(true);
      setTimeout(done, 0);
    } else done();
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const found = validateVehicle(fields, isEdit ? loadedRegistration : null);
    if (Object.keys(found).length) {
      revealThen(Object.keys(found), () => formErrors.show(found));
      return;
    }
    formErrors.reset();
    setSubmitting(true);
    const payload = {
      ...fields,
      odometer_reading: milesToKm(fields.odometer_reading),
      // Don't repeat the make when the model already starts with it ("MERCEDES" + "MERCEDES ACTROS").
      model_name: String(fields.model || "").trim().toUpperCase().startsWith(String(fields.make || "").trim().toUpperCase()) && fields.make
        ? String(fields.model).trim()
        : [fields.make, fields.model].filter(Boolean).join(" ").trim()
    };
    try {
      if (isEdit) {
        // Send only what was changed here: the truck may have left, moved or been serviced while the form was open.
        const changed = Object.fromEntries(Object.entries(fields).filter(([key, value]) => String(value ?? "") !== String(loadedFields?.[key] ?? "")));
        if ("make" in changed || "model" in changed) Object.assign(changed, { make: fields.make, model: fields.model, model_name: payload.model_name });
        if ("odometer_reading" in changed) changed.odometer_reading = milesToKm(changed.odometer_reading);
        if (Object.keys(changed).length) await updateVehicle(id, changed);
        navigate(`/admin/vehicles/${id}`);
      } else {
        const res = await createVehicle(payload);
        if (fields.fuel_mpg !== "") await updateVehicle(res.data.id, { fuel_mpg: fields.fuel_mpg });
        navigate(`/admin/vehicles/${res.data.id}`);
      }
    } catch (err) {
      const field = apiErrorField(err);
      revealThen(field ? [field] : [], () => formErrors.showServer(err, "Could not save the vehicle."));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AdminWorkspaceLayout
      badge="Fleet Management"
      title={isEdit ? "Edit Vehicle" : "Add New Vehicle"}
      description={isEdit ? "Update vehicle details." : "Add a vehicle quickly. Compliance details can be completed later."}
      highlights={[]}
      className="vehicles-page-shell"
    >
      <div className="af-page">
        <div className="af-back-row">
          <button className="af-back-btn" type="button" onClick={() => navigate(isEdit ? `/admin/vehicles/${id}` : "/admin/vehicles")}>
            ← Back
          </button>
        </div>

        {loadErr && (
          <div className="state-card error" style={{ marginBottom: 20 }}>
            <span className="state-dot error" />
            <div><strong>Load Error</strong><p>{loadErr}</p></div>
          </div>
        )}

        {loading ? (
          <div className="state-card">
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Fetching Vehicle Data</p></div>
          </div>
        ) : (
          <form className="af-form" onSubmit={handleSubmit} noValidate ref={formErrors.formRef}>

            <div className="af-section">
              <p className="af-section-title">Vehicle Details</p>
              <div className="af-grid-3">
                <Field label="Registration Number" required hint="E.g. AB12 CDE" error={errors.registration_number}>
                  <input className="af-input" type="text" placeholder="E.g. AB12 CDE" value={fields.registration_number} name="registration_number" onChange={e => set("registration_number", e.target.value.toUpperCase())} required />
                </Field>
                <Field label="Vehicle Type" required error={errors.truck_type}>
                  <select className="af-select" value={fields.truck_type} name="truck_type" onChange={e => set("truck_type", e.target.value)} required>
                    {/* A type saved by an import or an older form (e.g. "Artic") is kept and shown as saved,
                        instead of the browser silently showing the first option. */}
                    {fields.truck_type && !TRUCK_TYPES.includes(fields.truck_type) && (
                      <option value={fields.truck_type}>{fields.truck_type} (Saved)</option>
                    )}
                    {TRUCK_TYPES.map(t => <option key={t} value={t}>{asLabel(t)}</option>)}
                  </select>
                </Field>
                <Field label="Capacity (Tonnes)" error={errors.capacity_tonnes}>
                  <input className="af-input" type="number" min="0" step="0.01" value={fields.capacity_tonnes} name="capacity_tonnes" onChange={e => set("capacity_tonnes", e.target.value)} />
                </Field>
                <Field label="Current Status" error={errors.status}>
                  <select className="af-select" value={fields.status} name="status" onChange={e => set("status", e.target.value)}>
                    <option value="available">Available</option>
                    {/* Set by the job, so only shown when it is the current one. */}
                    {["planned", "in_transit"].includes(fields.status) && <option value={fields.status}>{fields.status === "planned" ? "On a Job / Planned" : "On the Road"}</option>}
                    <option value="maintenance">Maintenance</option>
                    <option value="stopped">Inactive / Stopped</option>
                  </select>
                </Field>
              </div>
              <button className="header-action-button" style={{ marginTop: 16 }} type="button" onClick={() => setShowMore(current => !current)}>
                {showMore ? "Hide Extra Details" : "More Vehicle Details"}
              </button>
            </div>

            {showMore && (
            <div className="af-section">
              <p className="af-section-title">Extra Details</p>
              <div className="af-grid-3">
                <Field label="Company / Operator Name" hint="Used to group vehicles in Annual Schedule" error={errors.company_name}>
                  <input className="af-input" type="text" placeholder="E.g. AAT Haulage Limited" value={fields.company_name} name="company_name" onChange={e => set("company_name", e.target.value)} />
                </Field>
                <Field label="Inspection Frequency (Weeks)" error={errors.inspection_frequency_weeks}>
                  <select className="af-select" value={fields.inspection_frequency_weeks} name="inspection_frequency_weeks" onChange={e => set("inspection_frequency_weeks", e.target.value)}>
                    {[...new Set(["6", "10", "12", String(fields.inspection_frequency_weeks || "6")])]
                      .sort((a, b) => Number(a) - Number(b))
                      .map(weeks => <option key={weeks} value={weeks}>{weeks} Weeks</option>)}
                  </select>
                </Field>
                <Field label="Fleet Code" hint="Leave blank to auto-generate" error={errors.fleet_code}>
                  <input className="af-input" type="text" placeholder="E.g. FLT-001" value={fields.fleet_code} name="fleet_code" onChange={e => set("fleet_code", e.target.value)} />
                </Field>
                <Field label="Vehicle Make" error={errors.make}>
                  <input className="af-input" type="text" placeholder="E.g. Volvo" value={fields.make} name="make" onChange={e => set("make", e.target.value)} />
                </Field>
                <Field label="Vehicle Model" error={errors.model}>
                  <input className="af-input" type="text" placeholder="E.g. FH16" value={fields.model} name="model" onChange={e => set("model", e.target.value)} />
                </Field>
                <Field label="Colour" error={errors.colour}>
                  <input className="af-input" type="text" placeholder="E.g. White" value={fields.colour} name="colour" onChange={e => set("colour", e.target.value)} />
                </Field>
                <Field label="Year of Manufacture" error={errors.year_of_manufacture}>
                  <input className="af-input" type="number" placeholder="E.g. 2019" min="1990" max={new Date().getFullYear()} value={fields.year_of_manufacture} name="year_of_manufacture" onChange={e => set("year_of_manufacture", e.target.value)} />
                </Field>
                <Field label="Fuel Type" error={errors.fuel_type}>
                  <select className="af-select" value={fields.fuel_type} name="fuel_type" onChange={e => set("fuel_type", e.target.value)}>
                    {[...new Set([...FUEL_TYPES, fields.fuel_type])].map(type => <option key={type} value={type}>{asLabel(type)}</option>)}
                  </select>
                </Field>
              </div>
            </div>
            )}

            {showMore && (
            <div className="af-section">
              <p className="af-section-title">Compliance and Service Dates</p>
              <div className="af-grid-3">
                <Field label="Insurance Expiry" error={errors.insurance_expiry}>
                  <DateInput className="af-input" value={fields.insurance_expiry} name="insurance_expiry" onChange={e => set("insurance_expiry", e.target.value)} />
                </Field>
                <Field
                  label="MOT Expiry"
                  error={errors.mot_expiry}
                  hint={isEdit ? "Comes from the MOT certificate. Record a new MOT in Maintenance → Compliance → MOT." : undefined}
                >
                  <DateInput className="af-input" value={fields.mot_expiry} name="mot_expiry" readOnly={isEdit} aria-readonly={isEdit || undefined} onChange={e => set("mot_expiry", e.target.value)} />
                </Field>
                <Field label="Permit Expiry" error={errors.permit_expiry}>
                  <DateInput className="af-input" value={fields.permit_expiry} name="permit_expiry" onChange={e => set("permit_expiry", e.target.value)} />
                </Field>
                <Field label="Pollution Certificate Expiry" error={errors.pollution_expiry}>
                  <DateInput className="af-input" value={fields.pollution_expiry} name="pollution_expiry" onChange={e => set("pollution_expiry", e.target.value)} />
                </Field>
                <Field label="Additional Certificate Expiry" error={errors.fitness_expiry}>
                  <DateInput className="af-input" value={fields.fitness_expiry} name="fitness_expiry" onChange={e => set("fitness_expiry", e.target.value)} />
                </Field>
                <Field label="Road Tax Expiry" error={errors.road_tax_expiry}>
                  <DateInput className="af-input" value={fields.road_tax_expiry} name="road_tax_expiry" onChange={e => set("road_tax_expiry", e.target.value)} />
                </Field>
                <Field label="Service Due Date" error={errors.next_service_due}>
                  <DateInput className="af-input" value={fields.next_service_due} name="next_service_due" onChange={e => set("next_service_due", e.target.value)} />
                </Field>
                <Field label="Odometer Reading (Miles)" error={errors.odometer_reading}>
                  <input className="af-input" type="number" min="0" step="1" value={fields.odometer_reading} name="odometer_reading" onChange={e => set("odometer_reading", e.target.value)} />
                </Field>
                <Field label="Fuel Economy (mpg)" hint="Leave blank to use the Settings average." error={errors.fuel_mpg}>
                  <input className="af-input" type="number" min="0.1" max="60" step="0.1" value={fields.fuel_mpg} name="fuel_mpg" onChange={e => set("fuel_mpg", e.target.value)} />
                </Field>
                <Field label="Current Location" error={errors.current_location}>
                  <input className="af-input" type="text" value={fields.current_location} name="current_location" onChange={e => set("current_location", e.target.value)} />
                </Field>
              </div>
            </div>
            )}

            <FormErrorSummary errors={errors} general={formErrors.general} labels={LABELS} onPick={name => revealThen([name], () => formErrors.focusField(name))} />

            <div className="af-actions">
              <button type="button" className="header-action-button" onClick={() => navigate(isEdit ? `/admin/vehicles/${id}` : "/admin/vehicles")}>
                Cancel
              </button>
              <button type="submit" className="af-submit-btn" disabled={submitting}>
                {submitting ? "Saving..." : isEdit ? "Save Changes →" : "Add Vehicle →"}
              </button>
            </div>
          </form>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
