import { asLabel } from "../../../utils/titleCase";
import { formatMiles, milesToKm } from "../../../utils/distance";
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  addDefect, addInspection, addMaintenance, addVehicleDocument,
  deleteVehicleDocument, deleteMaintenance,
  getVehicleById, updateDefectStatus, updateVehicleDocument, updateVehicleStatus
} from "../../../api/vehicleApi";
import { StateNotice } from "../../../components/StateNotice";
import { StatusPill } from "../../../components/StatusPill";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { confirmDialog, promptDialog, toast } from "../../../components/AppDialog";
import { askRepairDetails } from "../../../utils/defectRepair";
import { apiErrorMessage } from "../../../utils/apiError";
import { DateInput } from "../../../components/DateInput";

const isBlank = value => value == null || ["", "—", "-"].includes(String(value).trim());

// Empty fields are not shown (tester review: the page was 2,297px, much of it dashes).
function DetailField({ label, value, tone }) {
  if (isBlank(value)) return null;
  return (
    <div className="fl-field">
      <span className="fl-field-label">{asLabel(label)}</span>
      {tone ? (
        <StatusPill tone={tone}>{value || "—"}</StatusPill>
      ) : (
        <strong className="fl-field-value">{value || "—"}</strong>
      )}
    </div>
  );
}

// Legal dates (MOT, insurance, road tax, safety inspection) always show: a missing one is itself a warning.
// Optional certificates show only when one is recorded.
function ExpiryField({ label, expiry, tone, daysLeft, lastDone, source, optional = false }) {
  if (optional && isBlank(expiry)) return null;
  const suffix = daysLeft !== null
    ? daysLeft < 0
      ? ` (expired ${Math.abs(daysLeft)}d ago)`
      : ` (${daysLeft}d left)`
    : "";
  return (
    <div className={`vehicle-detail-expiry ${tone || "neutral"}`}>
      <span className="fl-field-label">{asLabel(label)}</span>
      {lastDone && lastDone !== "—" && <small className="vehicle-detail-last-done">Done {lastDone}</small>}
      <strong>
        {expiry}{suffix}
      </strong>
      {source && <small className="vehicle-detail-expiry-source">{asLabel(source)}</small>}
    </div>
  );
}

const DOC_TYPES = ["MOT Certificate", "Insurance Certificate", "Fitness Certificate", "Permit Certificate", "Pollution Certificate", "Road Tax (VED)", "Operator Licence", "Roadworthiness Test", "FORS Certificate", "Other"];
const INSPECTION_TYPES = ["Routine", "Pre-trip", "Post-trip", "Annual", "DVSA", "Other"];
const DEFECT_TYPES = ["Tyre", "Brakes", "Lights", "Engine", "Bodywork", "Windscreen", "Mirrors", "Load Security", "Exhaust", "Other"];
const SEVERITY_OPTS = ["low", "medium", "high", "critical"];
// MOT, safety inspections and brake tests need their certificate or sheet: Maintenance → Compliance.
const MAINTENANCE_TYPES = ["Full Service", "Insurance", "Road Tax", "Tacho Calibration", "Repair", "Oil change", "Tyres"];
const emptyDoc   = { document_type: "MOT Certificate", document_number: "", expiry_date: "" };
const emptyMaint = { service_date: "", service_type: "", description: "", cost_gbp: "", mileage: "", next_due_date: "", garage_name: "" };
const emptyInsp  = { inspection_date: "", inspection_type: "Routine", inspector_name: "", result: "pass", notes: "", next_due: "" };
const emptyDefect = { defect_type: "Tyre", description: "", severity: "medium", reported_by: "" };

export function VehicleDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [data, setData]       = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState("");

  const [showDocForm,    setShowDocForm]    = useState(false);
  const [docForm,        setDocForm]        = useState(emptyDoc);
  const [editDocId,      setEditDocId]      = useState(null);
  const [savingDoc,      setSavingDoc]      = useState(false);

  const [showMaintForm,  setShowMaintForm]  = useState(false);
  const [maintForm,      setMaintForm]      = useState(emptyMaint);
  const [savingMaint,    setSavingMaint]    = useState(false);

  const [showInspForm,   setShowInspForm]   = useState(false);
  const [inspForm,       setInspForm]       = useState(emptyInsp);
  const [savingInsp,     setSavingInsp]     = useState(false);

  const [showDefectForm, setShowDefectForm] = useState(false);
  const [defectForm,     setDefectForm]     = useState(emptyDefect);
  const [savingDefect,   setSavingDefect]   = useState(false);

  function load() {
    setLoading(true);
    getVehicleById(id)
      .then(r => setData(r.data))
      .catch(() => setError("Could not load vehicle details."))
      .finally(() => setLoading(false));
  }

  useEffect(() => { load(); }, [id]);

  const STATUS_WORDS = { available: "Available", maintenance: "In Maintenance", stopped: "Stopped" };
  async function handleStatusChange(newStatus) {
    const ok = await confirmDialog({
      title: `Mark ${data?.registrationNumber || "this truck"} as ${STATUS_WORDS[newStatus]}?`,
      message: newStatus === "available"
        ? "Planners will see it as free to use."
        : "Planners cannot give it a job until it is marked available again. For a breakdown, use Maintenance → Mark off road (VOR) so it is recorded.",
      confirmLabel: `Mark ${STATUS_WORDS[newStatus]}`,
      tone: newStatus === "available" ? "primary" : "danger"
    });
    if (!ok) return;
    try {
      await updateVehicleStatus(id, { status: newStatus });
      load();
    } catch (err) {
      toast(apiErrorMessage(err, "Could not update status."), "danger");
    }
  }

  async function handleSaveDoc(e) {
    e.preventDefault();
    setSavingDoc(true);
    try {
      if (editDocId) {
        await updateVehicleDocument(id, editDocId, docForm);
      } else {
        await addVehicleDocument(id, docForm);
      }
      setShowDocForm(false);
      load();
    } catch (err) {
      toast(apiErrorMessage(err, "Could not save document."), "danger");
    } finally {
      setSavingDoc(false);
    }
  }

  async function handleDeleteDoc(docId) {
    if (!(await confirmDialog({ title: "Remove This Document?", confirmLabel: "Remove", tone: "danger" }))) return;
    try {
      await deleteVehicleDocument(id, docId);
      load();
    } catch (err) {
      toast(apiErrorMessage(err, "Could not remove document."), "danger");
    }
  }

  async function handleSaveMaint(e) {
    e.preventDefault();
    setSavingMaint(true);
    try {
      await addMaintenance(id, { ...maintForm, mileage: milesToKm(maintForm.mileage) });
      setShowMaintForm(false);
      setMaintForm(emptyMaint);
      load();
    } catch (err) {
      toast(apiErrorMessage(err, "Could not save maintenance record."), "danger");
    } finally {
      setSavingMaint(false);
    }
  }

  async function handleDeleteMaint(recId) {
    const reason = await promptDialog({
      title: "Remove This Maintenance Record?", message: "The removed record is kept in the activity report.", label: "Reason for Removing",
      minLength: 5, placeholder: "E.g. Entered twice by mistake", confirmLabel: "Remove", tone: "danger"
    });
    if (!reason) return;
    try {
      await deleteMaintenance(id, recId, reason);
      load();
    } catch (err) {
      toast(apiErrorMessage(err, "Could not remove record."), "danger");
    }
  }

  async function handleSaveInsp(e) {
    e.preventDefault();
    setSavingInsp(true);
    try {
      await addInspection(id, inspForm);
      setShowInspForm(false);
      setInspForm(emptyInsp);
      load();
    } catch (err) {
      toast(apiErrorMessage(err, "Could not save inspection."), "danger");
    } finally {
      setSavingInsp(false);
    }
  }

  async function handleSaveDefect(e) {
    e.preventDefault();
    setSavingDefect(true);
    try {
      await addDefect(id, defectForm);
      setShowDefectForm(false);
      setDefectForm(emptyDefect);
      load();
    } catch (err) {
      toast(apiErrorMessage(err, "Could not report defect."), "danger");
    } finally {
      setSavingDefect(false);
    }
  }

  async function handleDefectStatus(defect, status) {
    const repair = status === "resolved" ? await askRepairDetails(defect.defectType) : {};
    if (!repair) return;
    try {
      await updateDefectStatus(id, defect.id, { status, ...repair });
      load();
    } catch (err) {
      toast(apiErrorMessage(err, "Could not update defect."), "danger");
    }
  }

  const formStyle = { background: "#FAFAFA", border: "1px solid #E9EBED", borderRadius: 10, padding: 16, marginBottom: 14 };
  const formTitle = { margin: "0 0 12px", fontWeight: 700, fontSize: "0.86rem", color: "#414D5C" };

  return (
    <AdminWorkspaceLayout
      badge="Fleet Management"
      title={data?.registrationNumber || "Vehicle Profile"}
      description="Full vehicle profile with UK compliance, documents, maintenance history, and inspections."
      highlights={[]}
      className="vehicles-page-shell"
    >
      <div className="af-page">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 20, flexWrap: "wrap", gap: 12 }}>
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/vehicles")}>
            ← Back to Vehicles
          </button>
          {data && (
            <button className="af-submit-btn" type="button" onClick={() => navigate(`/admin/vehicles/${id}/edit`)}>
              Edit Vehicle
            </button>
          )}
        </div>

        <StateNotice loading={loading} error={error} />

        {data && (
          <>
            {/* Header */}
            <div className="content-card" style={{ marginBottom: 14 }}>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
                <div>
                  <span className="card-label">Vehicle Profile</span>
                  <h2 style={{ margin: "6px 0 4px", fontSize: "1.3rem" }}>{data.registrationNumber}</h2>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6 }}>
                    <span style={{ fontFamily: "monospace", fontSize: "var(--fs-12)", background: "#F0FBFF", color: "#0F6CBD", padding: "3px 10px", borderRadius: 999, fontWeight: 700 }}>
                      {data.fleetCode}
                    </span>
                    {/* A blocked truck shows one status, "Do not dispatch", never "available" beside it. */}
                    {data.complianceTone === "danger" && ["available", "planned"].includes(data.status) ? (
                      <span title={(data.dispatchBlockers || []).join("\n") || undefined}>
                        <StatusPill tone="danger">Not Road-Legal</StatusPill>
                      </span>
                    ) : (
                      <>
                        <StatusPill tone={data.statusTone}>{data.status.replace("_", " ")}</StatusPill>
                        <span title={(data.dispatchBlockers || []).join("\n") || undefined}>
                          <StatusPill tone={data.complianceTone}>
                            {data.complianceTone === "danger" ? "Not Road-Legal" : data.complianceTone === "warning" ? "Expiry Soon" : "Compliance OK"}
                          </StatusPill>
                        </span>
                      </>
                    )}
                  </div>
                  {(data.dispatchBlockers || []).length > 0 && (
                    <p style={{ margin: "8px 0 0", color: "var(--danger)", fontSize: 13 }}>
                      {data.dispatchBlockers.join(" · ")}
                    </p>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-start" }}>
                  {["available", "maintenance", "stopped"].map(s => (
                    data.status !== s && (
                      <button key={s} className="header-action-button" type="button" onClick={() => handleStatusChange(s)}>
                        Mark {STATUS_WORDS[s]}
                      </button>
                    )
                  ))}
                </div>
              </div>
            </div>

            {/* UK Compliance */}
            <div className="content-card" style={{ marginBottom: 14 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Vehicle Compliance</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1rem" }}>MOT / Fitness, Insurance, Permit, Pollution and Tax</h2>
                </div>
                <StatusPill tone={data.complianceTone}>
                  {data.complianceTone === "danger" ? "Action Required" : data.complianceTone === "warning" ? "Expiring Soon" : "All Current"}
                </StatusPill>
              </div>
              <div className="detail-grid">
                <ExpiryField label="MOT Expiry"       expiry={data.mot.expiry}       tone={data.mot.tone}       daysLeft={data.mot.daysLeft} lastDone={data.mot.lastDone} source={data.mot.source} />
                <ExpiryField label="Fitness Expiry"   expiry={data.fitness?.expiry}  tone={data.fitness?.tone}  daysLeft={data.fitness?.daysLeft} optional />
                <ExpiryField label="Insurance Expiry" expiry={data.insurance.expiry} tone={data.insurance.tone} daysLeft={data.insurance.daysLeft} lastDone={data.insurance.lastDone} source={data.insurance.source} />
                <ExpiryField label="Permit Expiry"    expiry={data.permit?.expiry}   tone={data.permit?.tone}   daysLeft={data.permit?.daysLeft} optional />
                <ExpiryField label="Pollution Expiry" expiry={data.pollution?.expiry} tone={data.pollution?.tone} daysLeft={data.pollution?.daysLeft} optional />
                <ExpiryField label="Road Tax Expiry"  expiry={data.roadTax.expiry}   tone={data.roadTax.tone}   daysLeft={data.roadTax.daysLeft} lastDone={data.roadTax.lastDone} source={data.roadTax.source} />
                <ExpiryField label="Safety Inspection Due" expiry={data.safetyInspection.inspectionDue} tone={data.safetyInspection.inspectionDaysLeft === null ? "danger" : data.safetyInspection.inspectionDaysLeft < 0 ? "danger" : data.safetyInspection.inspectionDaysLeft < 14 ? "warning" : "success"} daysLeft={data.safetyInspection.inspectionDaysLeft} source={data.safetyInspection.inspectionDueRaw ? "Maintenance, Compliance" : "Not recorded. Add it in Maintenance, Compliance"} />
                <ExpiryField label="Next Service Due" expiry={data.nextServiceDue}   tone={data.nextServiceTone} daysLeft={null} optional />
              </div>
            </div>

            {/* Truck details after status and dates (tester review). */}
            <div className="content-card" style={{ marginBottom: 14 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Details</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "var(--fs-16)" }}>{[data.make, data.model].filter(value => !isBlank(value)).join(" ") || data.truckType}</h2>
                </div>
              </div>
              <div className="detail-grid">
                <DetailField label="Make"              value={data.make} />
                <DetailField label="Model"             value={data.model} />
                <DetailField label="Type"              value={data.truckType} />
                <DetailField label="Fuel Type"         value={data.fuelType} />
                <DetailField label="Capacity"          value={data.capacityTonnes ? `${data.capacityTonnes} tonnes` : "—"} />
                <DetailField label="Odometer"          value={data.odometerReading ? formatMiles(data.odometerReading) : "—"} />
                <DetailField label="Year"              value={data.yearOfManufacture} />
                <DetailField label="Colour"            value={data.colour} />
                <div className="detail-wide"><DetailField label="Current Location" value={data.currentLocation} /></div>
              </div>
            </div>

            {/* Documents */}
            <div className="content-card" style={{ marginBottom: 14 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Documents</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1rem" }}>Compliance Documents & Certificates</h2>
                </div>
                <button className="header-action-button" type="button" onClick={() => { setDocForm(emptyDoc); setEditDocId(null); setShowDocForm(true); }}>
                  + Add Document
                </button>
              </div>

              {showDocForm && (
                <form onSubmit={handleSaveDoc} style={formStyle}>
                  <p style={formTitle}>{editDocId ? "Edit Document" : "Add New Document"}</p>
                  <div className="af-grid-3" style={{ gap: 12 }}>
                    <label className="af-field">
                      <span className="af-label">Document Type</span>
                      <select className="af-select" value={docForm.document_type} onChange={e => setDocForm(p => ({ ...p, document_type: e.target.value }))}>
                        {DOC_TYPES.map(t => <option key={t} value={t}>{asLabel(t)}</option>)}
                      </select>
                    </label>
                    <label className="af-field">
                      <span className="af-label">Document Number</span>
                      <input className="af-input" type="text" placeholder="Reference or certificate number" value={docForm.document_number} onChange={e => setDocForm(p => ({ ...p, document_number: e.target.value }))} />
                    </label>
                    <label className="af-field">
                      <span className="af-label">Expiry Date <span style={{ color: "#C62828" }}>*</span></span>
                      <DateInput className="af-input" value={docForm.expiry_date} onChange={e => setDocForm(p => ({ ...p, expiry_date: e.target.value }))} required />
                    </label>
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                    <button type="submit" className="af-submit-btn" style={{ height: 34, padding: "0 18px", fontSize: "var(--fs-12)" }} disabled={savingDoc}>
                      {savingDoc ? "Saving..." : "Save Document"}
                    </button>
                    <button type="button" className="header-action-button" onClick={() => setShowDocForm(false)}>Cancel</button>
                  </div>
                </form>
              )}

              {data.documents.length === 0 && !showDocForm ? (
                <p style={{ color: "var(--subtle)", fontSize: "0.86rem", margin: 0 }}>No documents added yet.</p>
              ) : (
                <div className="data-rows">
                  {data.documents.map(doc => (
                    <div className="data-row" key={doc.id}>
                      <div>
                        <strong>{doc.type}</strong>
                        <p>{doc.number || "No Number"}</p>
                      </div>
                      <div>
                        <span style={{ color: doc.expiryTone === "danger" ? "#C62828" : doc.expiryTone === "warning" ? "#8D6605" : "#0F141A" }}>{doc.expiry}</span>
                        <p>{doc.daysLeft !== null ? (doc.daysLeft < 0 ? `Expired ${Math.abs(doc.daysLeft)}d Ago` : `${doc.daysLeft}d Remaining`) : "—"}</p>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <StatusPill tone={doc.statusTone}>{doc.status}</StatusPill>
                        <button className="header-action-button" style={{ height: 26, padding: "0 8px", fontSize: "var(--fs-12)" }} type="button"
                          onClick={() => { setDocForm({ document_type: doc.type, document_number: doc.number, expiry_date: doc.expiryRaw || "" }); setEditDocId(doc.id); setShowDocForm(true); }}>Edit</button>
                        <button className="header-action-button danger" style={{ height: 26, padding: "0 8px", fontSize: "var(--fs-12)" }} type="button" onClick={() => handleDeleteDoc(doc.id)}>Remove</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Maintenance */}
            <div className="content-card" style={{ marginBottom: 14 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Maintenance</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1rem" }}>Service & Repair History</h2>
                </div>
                <button className="header-action-button" type="button" onClick={() => setShowMaintForm(v => !v)}>
                  {showMaintForm ? "Cancel" : "+ Log Service"}
                </button>
              </div>

              {showMaintForm && (
                <form onSubmit={handleSaveMaint} style={formStyle}>
                  <p style={formTitle}>Log Maintenance Record</p>
                  <div className="af-grid-3" style={{ gap: 12 }}>
                    <label className="af-field">
                      <span className="af-label">Service Date <span style={{ color: "#C62828" }}>*</span></span>
                      <DateInput className="af-input" max={new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" })} value={maintForm.service_date} onChange={e => setMaintForm(p => ({ ...p, service_date: e.target.value }))} required />
                    </label>
                    <label className="af-field">
                      <span className="af-label">Service Type <span style={{ color: "#C62828" }}>*</span></span>
                      <select className="af-select" value={maintForm.service_type} onChange={e => setMaintForm(p => ({ ...p, service_type: e.target.value }))} required>
                        <option value="">Select Maintenance Type</option>
                        {MAINTENANCE_TYPES.map(type => <option key={type} value={type}>{asLabel(type)}</option>)}
                      </select>
                    </label>
                    <label className="af-field">
                      <span className="af-label">Garage / Workshop</span>
                      <input className="af-input" type="text" placeholder="E.g. City Truck Centre" value={maintForm.garage_name} onChange={e => setMaintForm(p => ({ ...p, garage_name: e.target.value }))} />
                    </label>
                    <label className="af-field">
                      <span className="af-label">Cost (£)</span>
                      <input className="af-input" type="number" placeholder="0.00" step="0.01" min="0" value={maintForm.cost_gbp} onChange={e => setMaintForm(p => ({ ...p, cost_gbp: e.target.value }))} />
                    </label>
                    <label className="af-field">
                      <span className="af-label">Mileage at Service (Miles)</span>
                      <input className="af-input" type="number" placeholder="E.g. 52000" value={maintForm.mileage} onChange={e => setMaintForm(p => ({ ...p, mileage: e.target.value }))} />
                    </label>
                    <label className="af-field">
                      <span className="af-label">Next Due</span>
                      <DateInput className="af-input" value={maintForm.next_due_date} onChange={e => setMaintForm(p => ({ ...p, next_due_date: e.target.value }))} />
                    </label>
                  </div>
                  <div className="af-field" style={{ marginTop: 12 }}>
                    <label className="af-label">Description / Notes</label>
                    <textarea className="af-input" style={{ minHeight: 60, resize: "vertical" }} placeholder="Work carried out..." value={maintForm.description} onChange={e => setMaintForm(p => ({ ...p, description: e.target.value }))} />
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                    <button type="submit" className="af-submit-btn" style={{ height: 34, padding: "0 18px", fontSize: "var(--fs-12)" }} disabled={savingMaint}>
                      {savingMaint ? "Saving..." : "Save Record"}
                    </button>
                  </div>
                </form>
              )}

              {data.maintenance.length === 0 && !showMaintForm ? (
                <p style={{ color: "var(--subtle)", fontSize: "0.86rem", margin: 0 }}>No maintenance records yet.</p>
              ) : (
                <div className="data-rows">
                  {data.maintenance.map(m => (
                    <div className="data-row" key={m.id}>
                      <div>
                        <strong>{m.serviceType}</strong>
                        <p>{m.serviceDate} · {m.garageName}</p>
                      </div>
                      <div>
                        {data.showRepairCost && <span>{m.costGbp}</span>}
                        <p>Mileage: {m.mileage}</p>
                      </div>
                      <div>
                        <span style={{ fontSize: "0.8rem", color: "#5F6B7A" }}>Next Due: {m.nextDue}</span>
                        <button className="header-action-button danger" style={{ marginTop: 4, height: 24, padding: "0 8px", fontSize: "var(--fs-12)" }} type="button" onClick={() => handleDeleteMaint(m.id)}>Remove</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Inspections */}
            <div className="content-card" style={{ marginBottom: 14 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Inspections</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1rem" }}>Vehicle Inspection Log</h2>
                </div>
                <button className="header-action-button" type="button" onClick={() => setShowInspForm(v => !v)}>
                  {showInspForm ? "Cancel" : "+ Log Inspection"}
                </button>
              </div>

              {showInspForm && (
                <form onSubmit={handleSaveInsp} style={formStyle}>
                  <p style={formTitle}>Log Inspection</p>
                  <p style={{ margin: "-6px 0 12px", fontSize: 13, color: "var(--subtle)" }}>For quick checks. The safety inspection that dispatch needs is recorded in Maintenance → Compliance.</p>
                  <div className="af-grid-3" style={{ gap: 12 }}>
                    <label className="af-field">
                      <span className="af-label">Inspection Date <span style={{ color: "#C62828" }}>*</span></span>
                      <DateInput className="af-input" max={new Date().toLocaleDateString("en-CA", { timeZone: "Europe/London" })} value={inspForm.inspection_date} onChange={e => setInspForm(p => ({ ...p, inspection_date: e.target.value }))} required />
                    </label>
                    <label className="af-field">
                      <span className="af-label">Type</span>
                      <select className="af-select" value={inspForm.inspection_type} onChange={e => setInspForm(p => ({ ...p, inspection_type: e.target.value }))}>
                        {INSPECTION_TYPES.map(t => <option key={t} value={t}>{asLabel(t)}</option>)}
                      </select>
                    </label>
                    <label className="af-field">
                      <span className="af-label">Result <span style={{ color: "#C62828" }}>*</span></span>
                      <select className="af-select" value={inspForm.result} onChange={e => setInspForm(p => ({ ...p, result: e.target.value }))}>
                        <option value="pass">Pass</option>
                        <option value="advisory">Advisory</option>
                        <option value="fail">Fail</option>
                      </select>
                    </label>
                    <label className="af-field">
                      <span className="af-label">Inspector Name <span style={{ color: "#C62828" }}>*</span></span>
                      <input className="af-input" type="text" placeholder="E.g. John Smith" value={inspForm.inspector_name} onChange={e => setInspForm(p => ({ ...p, inspector_name: e.target.value }))} required />
                    </label>
                    <label className="af-field">
                      <span className="af-label">Next Inspection Due</span>
                      <DateInput className="af-input" value={inspForm.next_due} onChange={e => setInspForm(p => ({ ...p, next_due: e.target.value }))} />
                    </label>
                  </div>
                  <div className="af-field" style={{ marginTop: 12 }}>
                    <label className="af-label">{inspForm.result === "fail" ? "What Failed" : "Notes"}{inspForm.result === "fail" && <span style={{ color: "#C62828" }}> *</span>}</label>
                    <textarea className="af-input" required={inspForm.result === "fail"} style={{ minHeight: 60, resize: "vertical" }} placeholder={inspForm.result === "fail" ? "What failed. The vehicle goes off the road until this is repaired." : "Inspection notes..."} value={inspForm.notes} onChange={e => setInspForm(p => ({ ...p, notes: e.target.value }))} />
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                    <button type="submit" className="af-submit-btn" style={{ height: 34, padding: "0 18px", fontSize: "var(--fs-12)" }} disabled={savingInsp}>
                      {savingInsp ? "Saving..." : "Save Inspection"}
                    </button>
                  </div>
                </form>
              )}

              {data.inspections.length === 0 && !showInspForm ? (
                <p style={{ color: "var(--subtle)", fontSize: "0.86rem", margin: 0 }}>No inspections logged yet.</p>
              ) : (
                <div className="data-rows">
                  {data.inspections.map(i => (
                    <div className="data-row" key={i.id}>
                      <div>
                        <strong>{i.inspectionType}</strong>
                        <p>{i.inspectionDate} · {i.inspectorName}</p>
                      </div>
                      <div>
                        <StatusPill tone={i.resultTone}>{i.result}</StatusPill>
                        <p style={{ marginTop: 4, fontSize: "var(--fs-12)" }}>{i.notes !== "—" ? i.notes : ""}</p>
                      </div>
                      <div>
                        <span style={{ fontSize: "0.8rem", color: "#5F6B7A" }}>Next Due: {i.nextDue}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Defect Reports */}
            <div className="content-card" style={{ marginBottom: 14 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Defect Reports</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1rem" }}>Reported Faults & Resolutions</h2>
                </div>
                <button className="header-action-button" type="button" onClick={() => setShowDefectForm(v => !v)}>
                  {showDefectForm ? "Cancel" : "+ Report Defect"}
                </button>
              </div>

              {showDefectForm && (
                <form onSubmit={handleSaveDefect} style={formStyle}>
                  <p style={formTitle}>Report a Defect</p>
                  <div className="af-grid-3" style={{ gap: 12 }}>
                    <label className="af-field">
                      <span className="af-label">Defect Type <span style={{ color: "#C62828" }}>*</span></span>
                      <select className="af-select" value={defectForm.defect_type} onChange={e => setDefectForm(p => ({ ...p, defect_type: e.target.value }))}>
                        {DEFECT_TYPES.map(t => <option key={t} value={t}>{asLabel(t)}</option>)}
                      </select>
                    </label>
                    <label className="af-field">
                      <span className="af-label">Severity</span>
                      <select className="af-select" value={defectForm.severity} onChange={e => setDefectForm(p => ({ ...p, severity: e.target.value }))}>
                        {SEVERITY_OPTS.map(s => <option key={s} value={s}>{s.charAt(0).toUpperCase() + s.slice(1)}</option>)}
                      </select>
                    </label>
                    <label className="af-field">
                      <span className="af-label">Reported By</span>
                      <input className="af-input" type="text" placeholder="E.g. Driver name" value={defectForm.reported_by} onChange={e => setDefectForm(p => ({ ...p, reported_by: e.target.value }))} />
                    </label>
                  </div>
                  <div className="af-field" style={{ marginTop: 12 }}>
                    <label className="af-label">Description</label>
                    <textarea className="af-input" style={{ minHeight: 60, resize: "vertical" }} placeholder="Describe the defect..." value={defectForm.description} onChange={e => setDefectForm(p => ({ ...p, description: e.target.value }))} />
                  </div>
                  <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                    <button type="submit" className="af-submit-btn" style={{ height: 34, padding: "0 18px", fontSize: "var(--fs-12)" }} disabled={savingDefect}>
                      {savingDefect ? "Reporting..." : "Submit Defect"}
                    </button>
                  </div>
                </form>
              )}

              {data.defects.length === 0 && !showDefectForm ? (
                <p style={{ color: "var(--subtle)", fontSize: "0.86rem", margin: 0 }}>No defects reported.</p>
              ) : (
                <div className="data-rows">
                  {data.defects.map(d => (
                    <div className="data-row" key={d.id}>
                      <div>
                        <strong>{d.defectType}</strong>
                        <p>{d.reportedAt} · {d.reportedBy}</p>
                      </div>
                      <div>
                        <StatusPill tone={d.severityTone}>{d.severity}</StatusPill>
                        <p style={{ marginTop: 4, fontSize: "var(--fs-12)" }}>{d.description !== "—" ? d.description : ""}</p>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
                        <StatusPill tone={d.statusTone}>{d.status.replace("_", " ")}</StatusPill>
                        {d.status !== "resolved" && (
                          <div style={{ display: "flex", gap: 5 }}>
                            {d.status === "open" && (
                              <button className="header-action-button" style={{ height: 24, padding: "0 7px", fontSize: "var(--fs-12)" }} type="button" onClick={() => handleDefectStatus(d, "in_progress")}>
                                In Progress
                              </button>
                            )}
                            <button className="header-action-button" style={{ height: 24, padding: "0 7px", fontSize: "var(--fs-12)", background: "#F2FCF3", color: "#1A7F37", border: "1px solid #A3DEA7" }} type="button" onClick={() => handleDefectStatus(d, "resolved")}>
                              Resolve
                            </button>
                          </div>
                        )}
                        {d.resolvedAt && <span style={{ fontSize: "var(--fs-12)", color: "#5F6B7A" }}>Resolved {d.resolvedAt}{d.repairedBy ? ` · Repaired by ${d.repairedBy}` : ""}{d.verifiedBy ? ` · Signed off by ${d.verifiedBy}` : ""}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="content-card" style={{ marginBottom: 14 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Fuel History</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1rem" }}>Fuel Expenses Logged by Drivers</h2>
                </div>
                <StatusPill tone="neutral">{data.fuelHistory?.length || 0} Entries</StatusPill>
              </div>
              {(!data.fuelHistory || data.fuelHistory.length === 0) ? (
                <p style={{ color: "var(--subtle)", fontSize: "0.86rem", margin: 0 }}>No fuel expenses logged for this vehicle.</p>
              ) : (
                <div className="data-rows">
                  {data.fuelHistory.map(f => (
                    <div className="data-row" key={f.id}>
                      <div>
                        <strong>{f.tripCode}</strong>
                        <p>{f.driver} · {f.at}</p>
                      </div>
                      <div>
                        {data.showMoney && <span>{f.amount}</span>}
                        <p>{f.notes}</p>
                      </div>
                      <StatusPill tone="warning">Fuel</StatusPill>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Trip history */}
            <div className="content-card" style={{ marginBottom: 14 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Trip History</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1rem" }}>Jobs Assigned to This Vehicle</h2>
                </div>
                <StatusPill tone="neutral">{data.trips.length} Trips</StatusPill>
              </div>
              {data.trips.length === 0 ? (
                <p style={{ color: "var(--subtle)", fontSize: "0.86rem", margin: 0 }}>No trips assigned yet.</p>
              ) : (
                <div className="data-rows">
                  {data.trips.map(t => (
                    <div className="data-row" key={t.id} style={{ cursor: "pointer" }} onClick={() => navigate(`/admin/jobs/${t.id}`)}>
                      <div>
                        <strong>{t.code}</strong>
                        <p>{t.lane}</p>
                      </div>
                      <div>
                        <span>{t.driver}</span>
                        <p>{t.departure}</p>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                        <StatusPill tone={t.statusTone}>{t.status}</StatusPill>
                        {data.showMoney && <span style={{ fontSize: "0.8rem", fontWeight: 600, color: "#414D5C" }}>{t.freight}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
