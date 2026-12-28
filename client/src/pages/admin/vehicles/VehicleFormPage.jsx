import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { createVehicle, getVehicleById, lookUpDvla, updateVehicle } from "../../../api/vehicleApi";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { getSettingsDefaults } from "../../../api/settingsApi";
import { FormField } from "../../../components/FormField";
import { apiErrorField, apiErrorMessage } from "../../../utils/apiError";
import { FormErrorSummary } from "../../../components/FormErrorSummary";
import { registrationError, useFormErrors } from "../../../utils/formErrors";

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
  current_location: "", company_name: "", inspection_frequency_weeks: "6"
};

const LABELS = {
  registration_number: "Registration number", truck_type: "Vehicle type", capacity_tonnes: "Capacity",
  status: "Current status", company_name: "Company / operator name", inspection_frequency_weeks: "Inspection frequency",
  fleet_code: "Fleet code", make: "Vehicle make", model: "Vehicle model", colour: "Colour",
  year_of_manufacture: "Year of manufacture", fuel_type: "Fuel type", insurance_expiry: "Insurance expiry",
  fitness_expiry: "Fitness / MOT expiry", permit_expiry: "Permit expiry", pollution_expiry: "Pollution certificate expiry",
  road_tax_expiry: "Road tax expiry", next_service_due: "Service due date", odometer_reading: "Odometer reading",
  current_location: "Current location"
};
// Fields inside "More vehicle details"; that section opens when one of them is wrong.
const MORE_FIELDS = new Set(["company_name", "inspection_frequency_weeks", "fleet_code", "make", "model", "colour",
  "year_of_manufacture", "fuel_type", "insurance_expiry", "fitness_expiry", "permit_expiry", "pollution_expiry",
  "road_tax_expiry", "next_service_due", "odometer_reading", "current_location"]);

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
  const [loadedRegistration, setLoadedRegistration] = useState(null);

  const [dvlaOn, setDvlaOn] = useState(false);
  const [dvla, setDvla] = useState({ busy: false, note: "" });

  // New truck only: start from the inspection frequency set in admin Settings.
  useEffect(() => {
    if (isEdit) return;
    getSettingsDefaults()
      .then(r => {
        setDvlaOn(Boolean(r.data?.dvlaEnabled));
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
        const fallback = splitVehicleModelName(v.modelName);
        setLoadedRegistration(v.registrationNumber || "");
        setFields({
          registration_number: v.registrationNumber || "",
          fleet_code:          v.fleetCode || "",
          make:                v.make || fallback.make,
          model:               v.model || fallback.model,
          truck_type:          v.truckType || "Rigid HGV",
          status:              v.status || "available",
          fuel_type:           v.fuelType || "Diesel",
          capacity_tonnes:     v.capacityTonnes || "",
          year_of_manufacture: v.yearOfManufacture || "",
          colour:              v.colour || "",
          mot_expiry:          v.mot?.raw || "",
          insurance_expiry:    v.insurance?.raw || "",
          road_tax_expiry:     v.roadTax?.raw || "",
          permit_expiry:       v.permit?.raw || "",
          pollution_expiry:    v.pollution?.raw || "",
          fitness_expiry:      v.fitness?.raw || "",
          odometer_reading:            v.odometerReading || "",
          next_service_due:            v.nextServiceDueRaw || "",
          current_location:            v.currentLocation !== "—" ? v.currentLocation || "" : "",
          company_name:                v.companyName || "",
          inspection_frequency_weeks:  String(v.inspectionFrequencyWeeks || "6")
        });
      })
      .catch(() => setLoadErr("Could not load vehicle. Please go back and try again."))
      .finally(() => setLoading(false));
  }, [id, isEdit]);

  function set(key, val) {
    setFields(prev => ({ ...prev, [key]: val }));
    formErrors.clear(key);
  }

  // New truck: make, colour, year, road tax and MOT dates as DVLA holds them. Fields DVLA does not know stay as typed.
  async function fillFromDvla() {
    const problem = registrationError(fields.registration_number) || (fields.registration_number.trim() ? "" : "Enter the registration number first.");
    if (problem) { formErrors.show({ registration_number: problem }); return; }
    setDvla({ busy: true, note: "" });
    try {
      const { data } = await lookUpDvla(fields.registration_number);
      const taxed = data.taxStatus.toLowerCase() === "taxed";
      const found = {
        make: data.make, colour: data.colour, year_of_manufacture: data.year ? String(data.year) : "",
        road_tax_expiry: taxed ? data.taxExpiry : "", mot_expiry: data.motExpiry, fitness_expiry: data.motExpiry
      };
      setFields(prev => ({ ...prev, ...Object.fromEntries(Object.entries(found).filter(([, value]) => value)) }));
      setShowMore(true);
      const missing = [!data.motExpiry && "MOT date", taxed && !data.taxExpiry && "road tax date"].filter(Boolean);
      setDvla({ busy: false, note: [
        `Filled in from DVLA${data.make ? `: ${data.make}` : ""}.`,
        data.taxStatus && !taxed ? `DVLA says the road tax is "${data.taxStatus}".` : "",
        missing.length ? `DVLA has no ${missing.join(" or ")}; type it from the document.` : "",
        "Insurance is not held by DVLA."
      ].filter(Boolean).join(" ") });
    } catch (err) {
      setDvla({ busy: false, note: apiErrorMessage(err, "Could not check with DVLA. Fill in the form by hand.") });
    }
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
      // Don't repeat the make when the model already starts with it ("MERCEDES" + "MERCEDES ACTROS").
      model_name: String(fields.model || "").trim().toUpperCase().startsWith(String(fields.make || "").trim().toUpperCase()) && fields.make
        ? String(fields.model).trim()
        : [fields.make, fields.model].filter(Boolean).join(" ").trim()
    };
    try {
      if (isEdit) {
        await updateVehicle(id, payload);
        navigate(`/admin/vehicles/${id}`);
      } else {
        const res = await createVehicle(payload);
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
      badge="Fleet management"
      title={isEdit ? "Edit vehicle" : "Add new vehicle"}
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
            <div><strong>Load error</strong><p>{loadErr}</p></div>
          </div>
        )}

        {loading ? (
          <div className="state-card">
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Fetching vehicle data</p></div>
          </div>
        ) : (
          <form className="af-form" onSubmit={handleSubmit} noValidate ref={formErrors.formRef}>

            <div className="af-section">
              <p className="af-section-title">Vehicle details</p>
              <div className="af-grid-3">
                <Field label="Registration number" required hint="e.g. AB12 CDE" error={errors.registration_number}>
                  <input className="af-input" type="text" placeholder="e.g. AB12 CDE" value={fields.registration_number} name="registration_number" onChange={e => set("registration_number", e.target.value.toUpperCase())} required />
                </Field>
                <Field label="Vehicle type" required error={errors.truck_type}>
                  <select className="af-select" value={fields.truck_type} name="truck_type" onChange={e => set("truck_type", e.target.value)} required>
                    {/* A type saved by an import or an older form (e.g. "Artic") is kept and shown as saved,
                        instead of the browser silently showing the first option. */}
                    {fields.truck_type && !TRUCK_TYPES.includes(fields.truck_type) && (
                      <option value={fields.truck_type}>{fields.truck_type} (saved)</option>
                    )}
                    {TRUCK_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                  </select>
                </Field>
                <Field label="Capacity (tonnes)" error={errors.capacity_tonnes}>
                  <input className="af-input" type="number" min="0" step="0.01" value={fields.capacity_tonnes} name="capacity_tonnes" onChange={e => set("capacity_tonnes", e.target.value)} />
                </Field>
                <Field label="Current status" error={errors.status}>
                  <select className="af-select" value={fields.status} name="status" onChange={e => set("status", e.target.value)}>
                    <option value="available">Available</option>
                    <option value="planned">On trip / planned</option>
                    <option value="in_transit">In transit</option>
                    <option value="maintenance">Maintenance</option>
                    <option value="stopped">Inactive / stopped</option>
                  </select>
                </Field>
              </div>
              {!isEdit && dvlaOn && (
                <button className="header-action-button" style={{ marginTop: 16, marginRight: 8 }} type="button" onClick={fillFromDvla} disabled={dvla.busy}>
                  {dvla.busy ? "Asking DVLA..." : "Fill in from DVLA"}
                </button>
              )}
              <button className="header-action-button" style={{ marginTop: 16 }} type="button" onClick={() => setShowMore(current => !current)}>
                {showMore ? "Hide extra details" : "More vehicle details"}
              </button>
              {dvla.note && <p role="status" style={{ margin: "10px 0 0" }}>{dvla.note}</p>}
            </div>

            {showMore && (
            <div className="af-section">
              <p className="af-section-title">Extra details</p>
              <div className="af-grid-3">
                <Field label="Company / operator name" hint="Used to group vehicles in Annual Schedule" error={errors.company_name}>
                  <input className="af-input" type="text" placeholder="e.g. AAT Haulage Limited" value={fields.company_name} name="company_name" onChange={e => set("company_name", e.target.value)} />
                </Field>
                <Field label="Inspection frequency (weeks)" error={errors.inspection_frequency_weeks}>
                  <select className="af-select" value={fields.inspection_frequency_weeks} name="inspection_frequency_weeks" onChange={e => set("inspection_frequency_weeks", e.target.value)}>
                    {[...new Set(["6", "10", "12", String(fields.inspection_frequency_weeks || "6")])]
                      .sort((a, b) => Number(a) - Number(b))
                      .map(weeks => <option key={weeks} value={weeks}>{weeks} weeks</option>)}
                  </select>
                </Field>
                <Field label="Fleet code" hint="Leave blank to auto-generate" error={errors.fleet_code}>
                  <input className="af-input" type="text" placeholder="e.g. FLT-001" value={fields.fleet_code} name="fleet_code" onChange={e => set("fleet_code", e.target.value)} />
                </Field>
                <Field label="Vehicle make" error={errors.make}>
                  <input className="af-input" type="text" placeholder="e.g. Volvo" value={fields.make} name="make" onChange={e => set("make", e.target.value)} />
                </Field>
                <Field label="Vehicle model" error={errors.model}>
                  <input className="af-input" type="text" placeholder="e.g. FH16" value={fields.model} name="model" onChange={e => set("model", e.target.value)} />
                </Field>
                <Field label="Colour" error={errors.colour}>
                  <input className="af-input" type="text" placeholder="e.g. White" value={fields.colour} name="colour" onChange={e => set("colour", e.target.value)} />
                </Field>
                <Field label="Year of manufacture" error={errors.year_of_manufacture}>
                  <input className="af-input" type="number" placeholder="e.g. 2019" min="1990" max={new Date().getFullYear()} value={fields.year_of_manufacture} name="year_of_manufacture" onChange={e => set("year_of_manufacture", e.target.value)} />
                </Field>
                <Field label="Fuel type" error={errors.fuel_type}>
                  <select className="af-select" value={fields.fuel_type} name="fuel_type" onChange={e => set("fuel_type", e.target.value)}>
                    <option value="Diesel">Diesel</option>
                    <option value="Petrol">Petrol</option>
                    <option value="CNG">CNG</option>
                    <option value="Electric">Electric</option>
                    <option value="Hybrid">Hybrid</option>
                  </select>
                </Field>
              </div>
            </div>
            )}

            {showMore && (
            <div className="af-section">
              <p className="af-section-title">Compliance and service dates</p>
              <div className="af-grid-3">
                <Field label="Insurance expiry" error={errors.insurance_expiry}>
                  <input className="af-input" type="date" value={fields.insurance_expiry} name="insurance_expiry" onChange={e => set("insurance_expiry", e.target.value)} />
                </Field>
                <Field
                  label="Fitness / MOT expiry"
                  error={errors.fitness_expiry || errors.mot_expiry}
                  hint={isEdit ? "Comes from the MOT certificate. Record a new MOT in Maintenance → Compliance → MOT." : undefined}
                >
                  <input className="af-input" type="date" value={fields.fitness_expiry || fields.mot_expiry} name="fitness_expiry" readOnly={isEdit} aria-readonly={isEdit || undefined} onChange={e => { set("fitness_expiry", e.target.value); set("mot_expiry", e.target.value); }} />
                </Field>
                <Field label="Permit expiry" error={errors.permit_expiry}>
                  <input className="af-input" type="date" value={fields.permit_expiry} name="permit_expiry" onChange={e => set("permit_expiry", e.target.value)} />
                </Field>
                <Field label="Pollution certificate expiry" error={errors.pollution_expiry}>
                  <input className="af-input" type="date" value={fields.pollution_expiry} name="pollution_expiry" onChange={e => set("pollution_expiry", e.target.value)} />
                </Field>
                <Field label="Road tax expiry" error={errors.road_tax_expiry}>
                  <input className="af-input" type="date" value={fields.road_tax_expiry} name="road_tax_expiry" onChange={e => set("road_tax_expiry", e.target.value)} />
                </Field>
                <Field label="Service due date" error={errors.next_service_due}>
                  <input className="af-input" type="date" value={fields.next_service_due} name="next_service_due" onChange={e => set("next_service_due", e.target.value)} />
                </Field>
                <Field label="Odometer reading (km)" error={errors.odometer_reading}>
                  <input className="af-input" type="number" min="0" step="0.1" value={fields.odometer_reading} name="odometer_reading" onChange={e => set("odometer_reading", e.target.value)} />
                </Field>
                <Field label="Current location" error={errors.current_location}>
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
                {submitting ? "Saving..." : isEdit ? "Save changes →" : "Add vehicle →"}
              </button>
            </div>
          </form>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
