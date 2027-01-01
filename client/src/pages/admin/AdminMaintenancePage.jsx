import { asLabel } from "../../utils/titleCase";
import { TitleActions } from "../../components/PanelLayout";
import { MoreMenu } from "../../components/MoreMenu";
import { KM_PER_MILE, formatMiles, kmToMiles, milesToKm, milesToKmKeeping } from "../../utils/distance";
import React, { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  addJobNote,
  completeEventFromSchedule,
  completeMaintenanceJob,
  createInventoryItem,
  createBulkMaintenanceJobs,
  createJobFromDefect,
  getJobNotes,
  getComplianceDocument,
  getMaintenanceDocument,
  getMaintenancePortal,
  reconcileMaintenanceFleet,
  removeMaintenanceDocument,
  reportBreakdown,
  deleteInventoryItem,
  setVorStatus,
  undoCompletedMaintenanceEvent,
  updateDefectWorkflow,
  updateMaintenanceBill,
  updateInventoryItem,
  updateMaintenanceJob,
  extractMaintenanceDocument
} from "../../api/maintenanceApi";
import { getAuthSession } from "../../utils/authSession";
import { getSettingsDefaults } from "../../api/settingsApi";
import { StateNotice } from "../../components/StateNotice";
import { StatusPill } from "../../components/StatusPill";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import { MaintenanceCompliancePanel } from "./MaintenanceCompliancePanel";
import "./AdminMaintenancePage.css";
import { MaintenanceDocumentThumbnail } from "./MaintenanceDocumentThumbnail";
import { documentSubmission, filterMaintenanceDocuments, formatUkDateTime } from "./maintenanceDocuments";
import { confirmDialog, formDialog, toast } from "../../components/AppDialog";
import { askRepairDetails } from "../../utils/defectRepair";
import { apiErrorMessage } from "../../utils/apiError";
import { DateInput } from "../../components/DateInput";
import { PopupClose } from "../../components/PopupClose";

// The client plans inspections by week number: the inspection week counts as week 1, so a 6-week
// cycle is due in week 6 (the Monday 5 weeks later). Calculation unchanged; the label says so.
function weekCycleLabel(weeks) {
  return `${weeks}-week cycle · due in week ${weeks} (inspection week = week 1)`;
}

const DEFAULT_ROAD_TAX_INTERVAL_MONTHS = 6;
const UK_TIME_ZONE = "Europe/London";
const UK_DATE_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: UK_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

const emptyJob = {
  vehicle_id: "",
  defect_id: "",
  service_type: "",
  service_date: "",
  expiry_date: "",
  due_date: "",
  road_tax_interval_months: String(DEFAULT_ROAD_TAX_INTERVAL_MONTHS),
  completed_mileage_km: "",
  next_due_mileage_km: "",
  garage_name: "",
  assigned_mechanic: "",
  estimated_cost_gbp: "",
  labour_cost_gbp: "",
  parts_cost_gbp: "",
  final_cost_gbp: "",
  bill_number: "",
  bill_date: "",
  bill_amount_gbp: "",
  bill_notes: "",
  bill_attachment_data: "",
  priority: "normal",
  status: "planned",
  notes: "",
  parts_required: "",
  completion_notes: ""
};

const statusOptions = ["planned", "booked", "in_progress", "completed", "cancelled", "failed"];
const priorityOptions = ["low", "normal", "high", "critical"];
const severityOptions = ["low", "medium", "high", "critical"];
const allMaintenanceItems = [
  { value: "Brake test", label: "Brake test", interval: weekCycleLabel(6), days: 42, trailerOk: false },
  { value: "Safety inspection", label: "Safety inspection", interval: weekCycleLabel(6), days: 42, trailerOk: true },
  { value: "MOT", label: "MOT", interval: "Every 12 Months", months: 12, trailerOk: true },
  { value: "Tacho Calibration", label: "Tacho Calibration", interval: "Every 2 Years", months: 24, trailerOk: false },
  { value: "Road Tax", label: "Road Tax", interval: "Every 6 or 12 Months", roadTax: true, trailerOk: false },
  { value: "Insurance", label: "Insurance", interval: "Every 12 Months", months: 12, trailerOk: false },
  { value: "Full Service", label: "Full Service", interval: "Every 6 Months / 52,817 Miles", months: 6, mileageKm: 85000, trailerOk: false }
];
// Intervals the admin can change in Settings; these defaults match the list above.
let maintenanceIntervals = { trailerInspectionWeeks: 10, serviceKm: 85000 };

function everyMonths(months) {
  if (months === 12) return "Every 12 Months";
  if (months % 12 === 0) return `Every ${months / 12} years`;
  return `Every ${months} months`;
}

// Same rules the server uses, so on-screen due dates match the saved ones.
function applyMaintenanceIntervals(settings) {
  if (!settings) return;
  maintenanceIntervals = { ...maintenanceIntervals, ...settings };
  const update = (value, patch) => Object.assign(allMaintenanceItems.find((item) => item.value === value), patch);
  update("MOT", { months: settings.motMonths, interval: everyMonths(settings.motMonths) });
  update("Tacho Calibration", { months: settings.tachoMonths, interval: everyMonths(settings.tachoMonths) });
  update("Insurance", { months: settings.insuranceMonths, interval: everyMonths(settings.insuranceMonths) });
  update("Full Service", {
    months: settings.serviceMonths,
    mileageKm: settings.serviceKm,
    interval: `${everyMonths(settings.serviceMonths)} / ${formatMiles(settings.serviceKm)}`
  });
}

// weeks: how often this truck or trailer is inspected (its own frequency, not a fleet-wide number).
function getMaintenanceItems(assetType, weeks) {
  const inspectionWeeks = Number(weeks) || (assetType === "trailer" ? maintenanceIntervals.trailerInspectionWeeks : 6);
  return allMaintenanceItems
    .filter((item) => assetType !== "trailer" || item.trailerOk)
    .map((item) => item.days ? { ...item, interval: weekCycleLabel(inspectionWeeks), days: inspectionWeeks * 7 } : item);
}
const maintenanceItems = allMaintenanceItems;
function dateKey(date) {
  const value = date instanceof Date ? date : new Date(date);
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function ukDateKey(value = new Date()) {
  const parts = Object.fromEntries(
    UK_DATE_FORMATTER.formatToParts(value)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// "2026-11-02" -> "02/11/2026" (UK order).
function formatDateKeyUk(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value || "";
}

function formatDateKeyLong(value) {
  if (!value) return "-";
  return new Date(`${value}T00:00:00`).toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric"
  });
}

function addDaysToKey(value, days) {
  if (!value) return "";
  const date = new Date(`${value}T00:00:00`);
  date.setDate(date.getDate() + days);
  return dateKey(date);
}

function maintenanceCalendarWeekStartKey(value) {
  if (!value) return "";
  const date = new Date(`${value}T00:00:00`);
  const daysSinceMonday = (date.getDay() + 6) % 7;
  date.setDate(date.getDate() - daysSinceMonday);
  return dateKey(date);
}

function inspectionDueWeekKey(value, frequencyWeeks) {
  if (!value) return "";
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const completedWeekStart = new Date(Date.UTC(year, month - 1, day));
  const isoDay = completedWeekStart.getUTCDay() || 7;
  completedWeekStart.setUTCDate(completedWeekStart.getUTCDate() - isoDay + 1);
  completedWeekStart.setUTCDate(
    completedWeekStart.getUTCDate() + (Math.max(2, Number(frequencyWeeks || 6)) - 1) * 7
  );
  return completedWeekStart.toISOString().slice(0, 10);
}

function addMonthsToKey(value, months) {
  if (!value) return "";
  const date = new Date(`${value}T00:00:00`);
  const originalDay = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() + months);
  const lastDayOfTargetMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  date.setDate(Math.min(originalDay, lastDayOfTargetMonth));
  return dateKey(date);
}

function daysFromToday(value) {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00`);
  const today = new Date(`${ukDateKey()}T00:00:00`);
  today.setHours(0, 0, 0, 0);
  return Math.round((date - today) / (1000 * 60 * 60 * 24));
}

const TYRE_AXLES = [
  { key: "front", label: "Front / Steer Axle", shortLabel: "Steer", target: "105–125 psi", left: "Front Left", right: "Front Right" },
  { key: "middle", label: "Middle / Drive Axle", shortLabel: "Drive", target: "90–115 psi", left: "Axle 2 Left", right: "Axle 2 Right" },
  { key: "rear", label: "Rear Axle", shortLabel: "Rear", target: "90–115 psi", left: "Rear Left", right: "Rear Right" }
];

function tyrePressureValue(tyre) {
  const value = Number.parseFloat(tyre?.pressure);
  return Number.isFinite(value) ? value : null;
}

function tyreVisualState(tyre, axleKey) {
  if (!tyre || tyre.status === "replace") return "danger";
  if (tyre.status === "monitor") return "warning";
  const pressure = tyrePressureValue(tyre);
  if (pressure == null) return "unknown";
  const [minimum, maximum] = axleKey === "front" ? [105, 125] : [90, 115];
  if (pressure < minimum - 5 || pressure > maximum + 5) return "danger";
  if (pressure < minimum || pressure > maximum) return "warning";
  return "good";
}

function DigitalTyreMonitor({ tyres = [] }) {
  const vehicles = useMemo(
    () => [...new Set(tyres.map((tyre) => tyre.vehicle).filter(Boolean))],
    [tyres]
  );
  const [selectedVehicle, setSelectedVehicle] = useState(vehicles[0] || "");

  useEffect(() => {
    if (!vehicles.includes(selectedVehicle)) setSelectedVehicle(vehicles[0] || "");
  }, [selectedVehicle, vehicles]);

  const vehicleTyres = tyres.filter((tyre) => tyre.vehicle === selectedVehicle);
  const byPosition = new Map(vehicleTyres.map((tyre) => [tyre.position.toLowerCase(), tyre]));
  const findTyre = (position) => byPosition.get(position.toLowerCase());
  const healthyCount = vehicleTyres.filter((tyre) => tyreVisualState(
    tyre,
    tyre.position.toLowerCase().includes("front") ? "front" : tyre.position.toLowerCase().includes("rear") ? "rear" : "middle"
  ) === "good").length;

  return (
    <div className="digital-tyre-monitor">
      <div className="digital-tyre-toolbar">
        <div>
          <span className="digital-live">Recorded Tyre Readings</span>
          <strong>{selectedVehicle || "No Vehicle Selected"}</strong>
          <small>{healthyCount}/{vehicleTyres.length || 6} tyres within fleet target</small>
        </div>
        <label>
          <span>Vehicle</span>
          <select value={selectedVehicle} onChange={(event) => setSelectedVehicle(event.target.value)} disabled={!vehicles.length}>
            {vehicles.map((vehicle) => <option key={vehicle} value={vehicle}>{vehicle}</option>)}
          </select>
        </label>
      </div>

      <div className="digital-tyre-stage">
        <div className="truck-digital-visual" aria-hidden="true">
          {/* Top-view schematic: each tyre takes the colour of its live reading. */}
          <svg viewBox="0 0 200 440">
            <text className="truck-front-label" x="100" y="14" textAnchor="middle">Front</text>
            <rect className="truck-outline cab" x="62" y="24" width="76" height="62" rx="8" />
            <rect className="truck-outline body" x="56" y="98" width="88" height="318" rx="4" />
            <path className="truck-rail" d="M86 86v330M114 86v330" />
            {TYRE_AXLES.map((axle, index) => {
              const y = [55, 300, 378][index];
              return (
                <g key={axle.key}>
                  <path className="truck-axle" d={`M40 ${y}h120`} />
                  {[axle.left, axle.right].map((position, side) => (
                    <rect
                      key={position}
                      className={`truck-tyre ${tyreVisualState(findTyre(position), axle.key)}`}
                      x={side ? 160 : 22}
                      y={y - 22}
                      width="18"
                      height="44"
                      rx="4"
                    />
                  ))}
                  <text className="truck-axle-label" x="100" y={y - 8} textAnchor="middle">{axle.shortLabel}</text>
                </g>
              );
            })}
          </svg>
          <span className="truck-visual-label">3-axle HGV · top view</span>
        </div>

        <div className="digital-axle-list">
          {TYRE_AXLES.map((axle) => (
            <div className="digital-axle" key={axle.key}>
              <div className="digital-axle-heading">
                <span>{axle.shortLabel}</span>
                <div><strong>{asLabel(axle.label)}</strong><small>Target {axle.target}</small></div>
              </div>
              <div className="digital-tyre-pair">
                {[axle.left, axle.right].map((position) => {
                  const tyre = findTyre(position);
                  const pressure = tyrePressureValue(tyre);
                  const state = tyreVisualState(tyre, axle.key);
                  return (
                    <div className={`digital-tyre-card ${state}`} key={position}>
                      <div className="digital-wheel"><span /></div>
                      <div>
                        <small>{position.endsWith("left") ? "Left" : "Right"}</small>
                        <strong>{pressure == null ? "—" : pressure.toFixed(0)} <em>psi</em></strong>
                        <p>{tyre?.treadDepth || "No Reading"} Tread</p>
                      </div>
                      <span className="digital-state-dot" title={state} />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="digital-tyre-footer">
        <span><i className="good" /> In Range</span><span><i className="warning" /> Check Pressure</span><span><i className="danger" /> Action Needed</span>
        <p>Reference bands are typical fleet targets only. Always use the vehicle placard, tyre maker load table and actual axle load.</p>
      </div>
    </div>
  );
}

const emptyInventoryItem = {
  partName: "",
  category: "",
  stockQty: "0",
  reorderLevel: "0",
  unitCostGbp: "",
  supplier: ""
};

function InventoryManager({ items = [], onChanged, onError }) {
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(emptyInventoryItem);
  const [saving, setSaving] = useState("");
  const [formError, setFormError] = useState("");

  const openNew = () => {
    setEditingId(null);
    setForm(emptyInventoryItem);
    setFormError("");
    setFormOpen(true);
  };

  const openEdit = (item) => {
    setEditingId(item.id);
    setForm({
      partName: item.partName,
      category: item.category || "",
      stockQty: String(item.stockQty ?? 0),
      reorderLevel: String(item.reorderLevel ?? 0),
      unitCostGbp: item.unitCostGbp ?? "",
      supplier: item.supplier === "-" ? "" : item.supplier || ""
    });
    setFormError("");
    setFormOpen(true);
  };

  const payloadFor = (item, stockQty = item.stockQty) => ({
    part_name: item.partName,
    category: item.category || "General",
    stock_qty: Number(stockQty),
    reorder_level: Number(item.reorderLevel || 0),
    unit_cost_gbp: Number(item.unitCostGbp || 0),
    supplier: item.supplier === "-" ? "" : item.supplier || ""
  });

  async function saveItem(event) {
    event.preventDefault();
    setSaving("form");
    setFormError("");
    try {
      if (editingId) await updateInventoryItem(editingId, payloadFor(form));
      else await createInventoryItem(payloadFor(form));
      setFormOpen(false);
      setEditingId(null);
      setForm(emptyInventoryItem);
      await onChanged();
    } catch (err) {
      // Shown inside the form, next to what needs changing.
      setFormError(apiErrorMessage(err, "Could not save inventory item."));
    } finally {
      setSaving("");
    }
  }

  async function adjustStock(item, change) {
    const nextQuantity = Math.max(0, Number(item.stockQty || 0) + change);
    setSaving(`qty-${item.id}`);
    try {
      await updateInventoryItem(item.id, payloadFor(item, nextQuantity));
      await onChanged();
    } catch (err) {
      onError(apiErrorMessage(err, "Could not update stock quantity."));
    } finally {
      setSaving("");
    }
  }

  async function removeItem(item) {
    if (!(await confirmDialog({ title: `Delete ${item.partName}?`, message: "It is removed from the parts inventory.", confirmLabel: "Delete Part", tone: "danger" }))) return;
    setSaving(`delete-${item.id}`);
    try {
      await deleteInventoryItem(item.id);
      await onChanged();
    } catch (err) {
      onError(apiErrorMessage(err, "Could not delete inventory item."));
    } finally {
      setSaving("");
    }
  }

  return (
    <div className="inventory-manager">
      <div className="inventory-summary-bar">
        <div>
          <span><b>{items.filter((item) => item.status === "In stock").length}</b> In Stock</span>
          <span className="warning"><b>{items.filter((item) => item.status === "Low stock").length}</b> Low Stock</span>
          <span className="danger"><b>{items.filter((item) => item.status === "Out of stock").length}</b> Out of Stock</span>
        </div>
        <button type="button" className="inventory-add-button" onClick={openNew}>+ Add Item</button>
      </div>

      {formOpen && (
        <form className="inventory-editor" onSubmit={saveItem}>
          <div className="inventory-editor-head">
            <strong>{editingId ? "Edit Inventory Item" : "Add Inventory Item"}</strong>
            <button type="button" onClick={() => setFormOpen(false)} aria-label="Close inventory form">×</button>
          </div>
          <div className="inventory-form-grid">
            <label><span>Item Name *</span><input required maxLength="120" value={form.partName} onChange={(e) => setForm({ ...form, partName: e.target.value })} placeholder="E.g. Air filter" /></label>
            <label><span>Category</span><input maxLength="80" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder="Service Parts" /></label>
            <label><span>Current Stock</span><input required min="0" step="1" type="number" value={form.stockQty} onChange={(e) => setForm({ ...form, stockQty: e.target.value })} /></label>
            <label><span>Low-Stock Alert At</span><input required min="0" step="1" type="number" value={form.reorderLevel} onChange={(e) => setForm({ ...form, reorderLevel: e.target.value })} /></label>
            <label><span>Unit Cost (£)</span><input min="0" step="0.01" type="number" value={form.unitCostGbp} onChange={(e) => setForm({ ...form, unitCostGbp: e.target.value })} placeholder="0.00" /></label>
            <label><span>Supplier</span><input maxLength="120" value={form.supplier} onChange={(e) => setForm({ ...form, supplier: e.target.value })} placeholder="Supplier Name" /></label>
          </div>
          {formError && <p className="lp-error" role="alert">{formError}</p>}
          <div className="inventory-form-actions">
            <button type="button" onClick={() => setFormOpen(false)}>Cancel</button>
            <button type="submit" disabled={saving === "form"}>{saving === "form" ? "Saving…" : editingId ? "Save Changes" : "Add to Stock"}</button>
          </div>
        </form>
      )}

      <div className="inventory-list">
        {items.map((item) => (
          <div className={`inventory-row ${item.tone}`} key={item.id}>
            <div className="inventory-item-main">
              <span className="inventory-item-icon">{(item.category || "P").slice(0, 1).toUpperCase()}</span>
              <div><strong>{item.partName}</strong><p>{item.category} · {item.supplier}</p></div>
            </div>
            <div className="inventory-level">
              <small>AVAILABLE</small><strong>{item.stockQty}</strong><span>Reorder at {item.reorderLevel}</span>
            </div>
            <StatusPill tone={item.tone}>{item.status}</StatusPill>
            <div className="inventory-row-actions">
              <button type="button" title="Remove One" disabled={saving || item.stockQty === 0} onClick={() => adjustStock(item, -1)}>−</button>
              <button type="button" title="Add One" disabled={saving} onClick={() => adjustStock(item, 1)}>+</button>
              <button type="button" className="edit" disabled={saving} onClick={() => openEdit(item)}>Edit</button>
              <button type="button" className="delete" disabled={saving} onClick={() => removeItem(item)}>Delete</button>
            </div>
          </div>
        ))}
        {!items.length && !formOpen && (
          <div className="inventory-empty"><span>□</span><strong>No Stock Items Yet</strong><p>Add your first part to start tracking quantities and reorder alerts.</p><button type="button" onClick={openNew}>Add First Item</button></div>
        )}
      </div>
    </div>
  );
}

// Kept in sync with backend calculateNextDueDate: the completion ISO week is
// Week 1, so the next 6-week due bucket starts five calendar weeks later.
function normalizeRoadTaxIntervalMonths(value) {
  return Number(value) === 12 ? 12 : DEFAULT_ROAD_TAX_INTERVAL_MONTHS;
}

// Same rule as backend utils/roadTax.js: UK road tax counts from the 1st of the month it is taxed and
// ends on the last day of a month (6 months taxed 24 Dec -> 31 May). A renewal made while the old tax
// still runs starts the month after the old tax ends, but only inside the DVLA renewal window (no earlier
// than the month before the expiry month); an old expiry far ahead is ignored.
function roadTaxExpiryKey(serviceDate, months, previousExpiry) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(String(serviceDate || ""))) return "";
  const length = normalizeRoadTaxIntervalMonths(months);
  const taxed = String(serviceDate).slice(0, 10);
  const previous = String(previousExpiry || "").slice(0, 10);
  const windowStart = /^\d{4}-\d{2}-\d{2}$/.test(previous)
    ? new Date(Date.UTC(Number(previous.slice(0, 4)), Number(previous.slice(5, 7)) - 2, 1)).toISOString().slice(0, 10)
    : "";
  const renewing = Boolean(windowStart) && previous >= taxed && taxed >= windowStart;
  const [year, month] = (renewing ? previous : taxed).split("-").map(Number);
  const extraMonths = renewing ? length : length - 1;
  const end = new Date(Date.UTC(year, month - 1 + extraMonths + 1, 0));
  return end.toISOString().slice(0, 10);
}

function nextDueForItem(serviceType, serviceDate, roadTaxIntervalMonths, assetType = "vehicle", inspectionFrequencyWeeks = null, previousRoadTaxExpiry = null) {
  const item = maintenanceItems.find((option) => option.value === serviceType);
  if (!item || !serviceDate) return "";
  if (item.roadTax) return roadTaxExpiryKey(serviceDate, roadTaxIntervalMonths, previousRoadTaxExpiry);
  if (item.days) {
    const fallbackWeeks = assetType === "trailer" ? maintenanceIntervals.trailerInspectionWeeks || 10 : 6;
    const frequencyWeeks = Math.max(2, Number(inspectionFrequencyWeeks || fallbackWeeks));
    return inspectionDueWeekKey(serviceDate, frequencyWeeks);
  }
  if (item.months) return addMonthsToKey(serviceDate, item.months);
  return "";
}

// Forms hold miles (what staff read on the odometer); they are turned back into km when saved.
function nextMileageForItem(serviceType, completedMiles) {
  if (serviceType !== "Full Service" || !completedMiles) return "";
  return String(Math.round(Number(completedMiles) + Number(maintenanceIntervals.serviceKm) / KM_PER_MILE));
}

function readFileAsDataUrl(file, onDone) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => onDone(reader.result);
  reader.readAsDataURL(file);
}

function writeAttachmentPreview(blobUrl, mime, existingPreview = null) {
  const preview = existingPreview || window.open("", "_blank");
  if (!preview) return false;
  preview.opener = null;
  const isPdf = mime === "application/pdf";
  const isImage = (mime || "").startsWith("image/");
  const body = isImage
    ? `<img src="${blobUrl}" alt="Document attachment" />`
    : `<iframe title="Document attachment" src="${blobUrl}"></iframe>`;
  preview.document.open();
  preview.document.write(`
    <!doctype html>
    <title>Document attachment</title>
    <style>
      html, body { height: 100%; margin: 0; background: #0F141A; font-family: system-ui, sans-serif; }
      header { height: 48px; display: flex; align-items: center; justify-content: space-between; padding: 0 14px; background: #fff; color: #0F141A; border-bottom: 1px solid #C6C6CD; box-sizing: border-box; }
      strong { font-size: 14px; }
      a { display: inline-flex; padding: 8px 10px; border-radius: 6px; background: #0F6CBD; color: #fff; font-size: 13px; font-weight: 800; text-decoration: none; }
      iframe { width: 100%; height: calc(100% - 48px); border: 0; background: #fff; }
      img { display: block; max-width: 100%; max-height: calc(100% - 48px); margin: 0 auto; object-fit: contain; background: #fff; }
    </style>
    <header>
      <strong>${isPdf ? "PDF document" : "Document attachment"}</strong>
      <a href="${blobUrl}" target="_blank" rel="noreferrer">Open / download</a>
    </header>
    ${body}
  `);
  preview.document.close();
  return true;
}

// message is our own fixed text, never file content.
function showPreviewMessage(existingPreview, message) {
  const preview = existingPreview || window.open("", "_blank");
  if (!preview) return;
  preview.document.open();
  preview.document.write(`<p style='font-family:system-ui;padding:24px'>${message}</p>`);
  preview.document.close();
}

// Browsers block top-level navigation to data: URLs (shows a blank tab) and some
// mime types force a silent download instead of opening. Converting to a blob: URL
// first makes "open in new tab" behave the same way as a normal uploaded file link.
function openAttachment(dataUrl, existingPreview = null) {
  if (!dataUrl) return;
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(dataUrl);
  if (!match) {
    // Not a stored file (a link, for example): never open it, it could lead anywhere.
    showPreviewMessage(existingPreview, "This attachment is not a file, so it was not opened.");
    return;
  }
  const [, declaredMime, isBase64, payload] = match;
  // Only photos and PDFs open in the browser. Anything else (a web page, an SVG) is offered as a download.
  const isPreviewable = declaredMime === "application/pdf" || (declaredMime.startsWith("image/") && !declaredMime.includes("svg"));
  const isOffice = /^application\/(msword|vnd\.(ms-excel|openxmlformats-officedocument)[\w.-]*)$/.test(declaredMime);
  const mime = isPreviewable || isOffice ? declaredMime : "application/octet-stream";
  try {
    const binary = isBase64 ? atob(payload) : decodeURIComponent(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: mime });
    const blobUrl = URL.createObjectURL(blob);
    if (isPreviewable) {
      if (!writeAttachmentPreview(blobUrl, mime, existingPreview)) {
        window.open(blobUrl, "_blank", "noopener,noreferrer");
      }
    } else {
      const preview = existingPreview || window.open("", "_blank");
      if (!preview) {
        window.open(blobUrl, "_blank", "noopener,noreferrer");
      } else {
        preview.opener = null;
        preview.document.open();
        preview.document.write(`
          <!doctype html>
          <title>Document attachment</title>
          <style>
            body { font-family: system-ui, sans-serif; margin: 0; display: grid; min-height: 100vh; place-items: center; background: #FAFAFA; color: #0F141A; }
            main { max-width: 520px; padding: 28px; border: 1px solid #C6C6CD; border-radius: 8px; background: #fff; box-shadow: 0 18px 50px rgba(15,23,42,.12); }
            h1 { margin: 0 0 8px; font-size: 22px; }
            p { margin: 0 0 18px; color: #424650; line-height: 1.5; }
            a { display: inline-flex; padding: 10px 14px; border-radius: 6px; background: #0F6CBD; color: #fff; font-weight: 800; text-decoration: none; }
          </style>
          <main>
            <h1>Document ready</h1>
            <p>This file type cannot be previewed directly by the browser. Open or download it from here.</p>
            <a href="${blobUrl}" target="_blank" rel="noreferrer">Open document</a>
          </main>
        `);
        preview.document.close();
      }
    }
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
  } catch (_err) {
    showPreviewMessage(existingPreview, "Could not preview this document.");
  }
}

async function openStoredAttachment(loadDocument) {
  const preview = window.open("", "_blank");
  if (preview) {
    preview.opener = null;
    preview.document.write("<p style='font-family:system-ui;padding:24px'>Loading document…</p>");
    preview.document.close();
  }
  try {
    const response = await loadDocument();
    openAttachment(response.data?.attachmentData, preview);
  } catch (err) {
    const message = apiErrorMessage(err, "Could not load this document.");
    if (preview) {
      preview.document.open();
      preview.document.write('<p id="document-load-error" style="font-family:system-ui;padding:24px"></p>');
      preview.document.close();
      const errorNode = preview.document.getElementById("document-load-error");
      if (errorNode) errorNode.textContent = message;
    } else {
      toast(message, "danger");
    }
  }
}

async function openJobAttachment(jobId) {
  if (!jobId) return;
  return openStoredAttachment(() => getMaintenanceDocument(jobId));
}

async function openVaultAttachment(document) {
  if (!document?.id) return;
  return document.source === "maintenance_job"
    ? openJobAttachment(document.id)
    : openStoredAttachment(() => getComplianceDocument(document.source, document.id));
}

function toJobForm(job) {
  if (!job) return emptyJob;
  const roadTaxDueDate = job.serviceType === "Road Tax" && job.serviceDateRaw
    ? nextDueForItem("Road Tax", job.serviceDateRaw, job.roadTaxIntervalMonths)
    : "";
  return {
    vehicle_id: job.trailerId ? `trailer:${job.trailerId}` : job.vehicleId ? `vehicle:${job.vehicleId}` : "",
    defect_id: job.defectId || "",
    service_type: job.serviceType || "",
    service_date: job.serviceDateRaw || "",
    expiry_date: job.certificateExpiryRaw || "",
    due_date: roadTaxDueDate || job.dueDateRaw || "",
    road_tax_interval_months: String(normalizeRoadTaxIntervalMonths(job.roadTaxIntervalMonths)),
    completed_mileage_km: kmToMiles(job.completedMileageKm || ""),
    next_due_mileage_km: kmToMiles(job.nextDueMileageKm || ""),
    garage_name: job.garageName === "-" ? "" : job.garageName,
    assigned_mechanic: job.assignedMechanic === "-" ? "" : job.assignedMechanic,
    estimated_cost_gbp: job.estimatedCostGbp || "",
    labour_cost_gbp: job.labourCostGbp || "",
    parts_cost_gbp: job.partsCostGbp || "",
    final_cost_gbp: job.finalCostGbp ?? "",
    bill_number: job.billNumber || "",
    bill_date: job.billDateRaw || "",
    bill_amount_gbp: job.billAmountGbp ?? "",
    bill_notes: job.billNotes === "-" ? "" : job.billNotes,
    bill_attachment_data: "",
    priority: job.priority || "normal",
    status: job.status || "planned",
    notes: job.notes === "-" ? "" : job.notes,
    parts_required: job.partsRequired === "-" ? "" : job.partsRequired,
    completion_notes: job.completionNotes === "-" ? "" : job.completionNotes
  };
}

function Field({ label, children, autoFilled = false }) {
  return (
    <label className="af-field">
      <span className="af-label">{asLabel(label)}{autoFilled && <em className="af-autofill-tag">Auto-Filled</em>}</span>
      {children}
    </label>
  );
}

// Suggested values read from an uploaded invoice / certificate (server-side OCR, nothing saved until the
// person presses Save). Only empty fields are filled, so anything typed by hand is never overwritten.
const AUTOFILL_FIELDS = [
  ["billNumber", "bill_number", "Bill number"],
  ["billDate", "bill_date", "Bill date"],
  ["billAmountGbp", "bill_amount_gbp", "Bill amount"],
  ["billAmountGbp", "final_cost_gbp", "Cost"],
  ["garageName", "garage_name", "Garage"],
  ["odometerKm", "completed_mileage_km", "Odometer", kmToMiles]
];

const isBlankFormValue = (value) => value == null || String(value).trim() === "" || Number(value) === 0 && /^0*\.?0*$/.test(String(value).trim());

function useDocumentAutofill(form, setForm) {
  const formRef = useRef(form);
  formRef.current = form;
  const [autofill, setAutofill] = useState({ status: "idle", message: "", values: {} });

  async function run(source) {
    setAutofill({ status: "reading", message: "Reading document…", values: {} });
    try {
      const { data } = await extractMaintenanceDocument(source);
      if (data.status !== "ok") {
        setAutofill({ status: "manual", message: data.reason || "No invoice details were found in this document. Please fill them in.", values: {} });
        return;
      }
      const current = formRef.current;
      const patch = {};
      const labels = [];
      for (const [key, field, label, convert] of AUTOFILL_FIELDS) {
        const value = convert ? convert(data.fields?.[key]) || null : data.fields?.[key];
        if (value == null || !(field in current) || !isBlankFormValue(current[field])) continue;
        if (field === "bill_date" && value > ukDateKey()) continue;
        patch[field] = String(value);
        labels.push(label);
      }
      if (!labels.length) {
        setAutofill({ status: "manual", message: "The document was read, but the matching fields are already filled.", values: {} });
        return;
      }
      setForm((latest) => {
        const next = { ...latest };
        Object.entries(patch).forEach(([field, value]) => { if (isBlankFormValue(latest[field])) next[field] = value; });
        return next;
      });
      setAutofill({ status: "filled", message: `Filled from document: ${labels.join(", ")}. Please check before saving.`, values: patch });
    } catch (err) {
      setAutofill({ status: "manual", message: apiErrorMessage(err, "The document could not be read. Please fill the details in."), values: {} });
    }
  }

  const isAutoFilled = (field) => autofill.values[field] != null && String(form[field]) === autofill.values[field];
  const reset = () => setAutofill({ status: "idle", message: "", values: {} });
  return { autofill, run, isAutoFilled, reset };
}

function AutofillStatus({ autofill }) {
  if (autofill.status === "idle") return null;
  return <p className={`af-autofill-status ${autofill.status}`} role="status">{autofill.message}</p>;
}

function JobModal({ vehicles, defects, editingJob, initialForm, onClose, onSaved }) {
  const [form, setForm] = useState(initialForm || emptyJob);
  const selectedAssetType = form.vehicle_id?.startsWith("trailer:") ? "trailer" : "vehicle";
  const selectedVehicle = vehicles.find((vehicle) => vehicle.assetId === form.vehicle_id);
  const availableItems = getMaintenanceItems(selectedAssetType, selectedVehicle?.inspectionFrequencyWeeks);
  // Nothing is ticked by default: one save must never reset MOT, tax and insurance by accident.
  const [selectedServices, setSelectedServices] = useState(initialForm?.service_type ? [initialForm.service_type] : []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setForm(initialForm || emptyJob);
    const assetType = (initialForm?.vehicle_id || "").startsWith("trailer:") ? "trailer" : "vehicle";
    const items = getMaintenanceItems(assetType);
    setSelectedServices([initialForm?.service_type].filter((value) => value && items.some((item) => item.value === value)));
  }, [initialForm]);

  const { autofill, run: readDocument, isAutoFilled } = useDocumentAutofill(form, setForm);

  function set(name, value) {
    setError("");
    setForm((current) => {
      const next = { ...current, [name]: value };
      if (["service_type", "service_date", "road_tax_interval_months"].includes(name)) {
        const assetType = next.vehicle_id?.startsWith("trailer:") ? "trailer" : "vehicle";
        const selectedVehicle = vehicles.find((vehicle) => vehicle.assetId === next.vehicle_id);
        const calculatedDue = nextDueForItem(
          next.service_type,
          next.service_date,
          next.road_tax_interval_months,
          assetType,
          selectedVehicle?.inspectionFrequencyWeeks
        );
        if (calculatedDue) next.due_date = calculatedDue;
      }
      if (["service_type", "completed_mileage_km"].includes(name)) {
        next.next_due_mileage_km = nextMileageForItem(next.service_type, next.completed_mileage_km);
      }
      return next;
    });
  }

  const selectedItem = availableItems.find((item) => item.value === form.service_type);
  // The policy end date is asked for whenever insurance is saved as done.
  const needsPolicyExpiry = form.status === "completed"
    && (editingJob ? form.service_type === "Insurance" : selectedServices.includes("Insurance"));
  const hasItemDetails = Boolean(form.estimated_cost_gbp !== "" || form.labour_cost_gbp !== ""
    || form.parts_cost_gbp !== "" || form.final_cost_gbp !== "" || form.bill_attachment_data
    || form.bill_number || form.bill_date || form.bill_amount_gbp !== "" || (form.bill_notes || "").trim()
    || (form.parts_required || "").trim() || (form.notes || "").trim() || (form.completion_notes || "").trim());
  const bulkRows = availableItems.map((item) => {
    const nextDue = item.value === "Insurance" && needsPolicyExpiry ? form.expiry_date : nextDueForItem(
      item.value,
      form.service_date,
      form.road_tax_interval_months,
      selectedAssetType,
      selectedVehicle?.inspectionFrequencyWeeks
    );
    const nextMileage = item.value === "Full Service" ? nextMileageForItem(item.value, form.completed_mileage_km) : "";
    return { ...item, nextDue, nextMileage, selected: selectedServices.includes(item.value) };
  });

  function toggleService(value) {
    setSelectedServices((current) => current.includes(value) ? current.filter((item) => item !== value) : [...current, value]);
  }

  async function submit(e) {
    e.preventDefault();
    setSaving(true);
    setError("");
    try {
      if (editingJob) {
        await updateMaintenanceJob(editingJob.id, {
          ...form,
          completed_mileage_km: milesToKmKeeping(form.completed_mileage_km, editingJob.completedMileageKm),
          next_due_mileage_km: milesToKmKeeping(form.next_due_mileage_km, editingJob.nextDueMileageKm)
        });
      } else {
        const items = bulkRows
          .filter((item) => item.selected)
          .map((item) => ({
            service_type: item.value,
            due_date: item.nextDue,
            completed_mileage_km: item.value === "Full Service" ? milesToKm(form.completed_mileage_km) : "",
            next_due_mileage_km: milesToKm(item.nextMileage)
          }));
        if (items.length === 0) {
          throw new Error("Select at least one maintenance item.");
        }
        const hasItemSpecificDetails = Boolean(form.estimated_cost_gbp !== "" || form.labour_cost_gbp !== ""
          || form.parts_cost_gbp !== "" || form.final_cost_gbp !== "" || form.bill_attachment_data
          || form.bill_number || form.bill_date || form.bill_amount_gbp !== "" || form.bill_notes.trim()
          || form.parts_required.trim() || form.notes.trim() || form.completion_notes.trim());
        if (hasItemSpecificDetails && items.length !== 1) {
          throw new Error("Select exactly one maintenance item when adding costs, notes, bill details, or paperwork.");
        }
        await createBulkMaintenanceJobs({ ...form, completed_mileage_km: milesToKm(form.completed_mileage_km), next_due_mileage_km: milesToKm(form.next_due_mileage_km), items });
      }
      await onSaved();
      onClose();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not save maintenance job."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="maintenance-modal-backdrop">
      <form className="maintenance-modal" onSubmit={submit}>
        <div className="section-head">
          <div>
            <span className="card-label">{editingJob ? editingJob.jobNumber : "New Job"}</span>
            <h2>{editingJob ? "Edit Maintenance Job" : "Add Maintenance Job"}</h2>
          </div>
          <PopupClose onClick={onClose} />
        </div>

        <div className="maintenance-form-grid">
          <Field label="Vehicle / Trailer">
            <select className="af-select" value={form.vehicle_id} onChange={(e) => {
              set("vehicle_id", e.target.value);
              // Keep only the items already ticked that apply to this asset; nothing is ticked automatically
              // (costs and paperwork belong to exactly one item, so selecting all would block them).
              const newAssetType = e.target.value.startsWith("trailer:") ? "trailer" : "vehicle";
              const allowed = new Set(getMaintenanceItems(newAssetType).map((i) => i.value));
              setSelectedServices((current) => current.filter((value) => allowed.has(value)));
            }} required>
              <option value="">Select Vehicle or Trailer</option>
              {vehicles.filter((v) => v.assetType !== "trailer").map((v) => <option key={v.assetId} value={v.assetId}>{v.label}</option>)}
              <optgroup label="── Trailers ──">
                {vehicles.filter((v) => v.assetType === "trailer").map((v) => <option key={v.assetId} value={v.assetId}>{v.label}</option>)}
              </optgroup>
            </select>
          </Field>
          {editingJob && (
            <Field label="Service Type">
              <select className="af-select" value={form.service_type} onChange={(e) => set("service_type", e.target.value)} required>
                <option value="">Select Maintenance Item</option>
                {availableItems.map((item) => <option key={item.value} value={item.value}>{asLabel(item.label)} · {item.interval}</option>)}
              </select>
            </Field>
          )}
          <Field label={editingJob ? "Date Completed / Done" : "Last Completed Date"}>
            <DateInput className="af-input" max={ukDateKey()} value={form.service_date} onChange={(e) => set("service_date", e.target.value)} required={!editingJob} />
          </Field>
          {needsPolicyExpiry && (
            <Field label="Policy Expiry Date (From the Policy)">
              <DateInput className="af-input" min={form.service_date || undefined} value={form.expiry_date} onChange={(e) => set("expiry_date", e.target.value)} required />
            </Field>
          )}
          {(!editingJob || form.service_type === "Road Tax") && (
            <Field label="Road Tax Period">
              <select className="af-select" value={form.road_tax_interval_months} onChange={(e) => set("road_tax_interval_months", e.target.value)}>
                <option value="6">6 Months</option>
                <option value="12">12 Months</option>
              </select>
            </Field>
          )}
          {editingJob && (
            <>
              <Field label="Next Due Date">
                <DateInput className="af-input" value={form.due_date} onChange={(e) => set("due_date", e.target.value)} required />
              </Field>
              {selectedItem?.interval && (
                <div className="maintenance-rule-note">
                  <span>Interval</span>
                  <strong>{selectedItem.interval}</strong>
                </div>
              )}
            </>
          )}
          <Field label="Status">
            <select className="af-select" value={form.status} onChange={(e) => set("status", e.target.value)}>
              {statusOptions.map((status) => <option key={status} value={status}>{asLabel(status.replace("_", " "))}</option>)}
            </select>
          </Field>
          <Field label="Priority">
            <select className="af-select" value={form.priority} onChange={(e) => set("priority", e.target.value)}>
              {priorityOptions.map((priority) => <option key={priority} value={priority}>{asLabel(priority)}</option>)}
            </select>
          </Field>
          <Field label="Garage / Vendor" autoFilled={isAutoFilled("garage_name")}>
            <input className="af-input" value={form.garage_name} onChange={(e) => set("garage_name", e.target.value)} placeholder="Workshop or Vendor" />
          </Field>
          <Field label="Mechanic / Owner">
            <input className="af-input" value={form.assigned_mechanic} onChange={(e) => set("assigned_mechanic", e.target.value)} placeholder="Assigned Mechanic" />
          </Field>
          <Field label="Estimated Cost">
            <input className="af-input" type="number" min="0" step="0.01" value={form.estimated_cost_gbp} onChange={(e) => set("estimated_cost_gbp", e.target.value)} />
          </Field>
          <Field label="Labour Cost">
            <input className="af-input" type="number" min="0" step="0.01" value={form.labour_cost_gbp} onChange={(e) => set("labour_cost_gbp", e.target.value)} />
          </Field>
          <Field label="Parts Cost">
            <input className="af-input" type="number" min="0" step="0.01" value={form.parts_cost_gbp} onChange={(e) => set("parts_cost_gbp", e.target.value)} />
          </Field>
          {editingJob && (
            <Field label="Linked Defect">
              <select className="af-select" value={form.defect_id} onChange={(e) => set("defect_id", e.target.value)}>
                <option value="">No Linked Defect</option>
                {defects.filter((defect) => !defect.jobId || String(defect.jobId) === String(editingJob?.id)).map((defect) => (
                  <option key={defect.id} value={defect.id}>{defect.vehicle} · {defect.defectType}</option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Final Cost" autoFilled={isAutoFilled("final_cost_gbp")}>
            <input className="af-input" type="number" min="0" step="0.01" value={form.final_cost_gbp} onChange={(e) => set("final_cost_gbp", e.target.value)} />
            {(() => {
              // Parts + labour is a suggestion only: the actual final cost stays the user's entry.
              const partsLabour = (Number(form.parts_cost_gbp) || 0) + (Number(form.labour_cost_gbp) || 0);
              if (!partsLabour) return null;
              const tooLow = form.final_cost_gbp !== "" && Number(form.final_cost_gbp) + 0.005 < partsLabour;
              return (
                <span className={`af-hint${tooLow ? " af-field-error" : ""}`}>
                  {tooLow ? "Less Than " : ""}Parts + labour = £{partsLabour.toFixed(2)}
                  {Number(form.final_cost_gbp) !== partsLabour && (
                    <> · <button type="button" className="af-link-btn" onClick={() => set("final_cost_gbp", partsLabour.toFixed(2))}>Use This</button></>
                  )}
                </span>
              );
            })()}
          </Field>
          {(!editingJob || form.service_type === "Full Service") && (
            <>
              <Field label="Completed Mileage (Miles)" autoFilled={isAutoFilled("completed_mileage_km")}>
                <input className="af-input" type="number" min="0" value={form.completed_mileage_km} onChange={(e) => set("completed_mileage_km", e.target.value)} placeholder="E.g. 185000" />
              </Field>
              <Field label="Next Due Mileage (Miles)">
                <input className="af-input" type="number" min="0" value={form.next_due_mileage_km} onChange={(e) => set("next_due_mileage_km", e.target.value)} placeholder={`Auto +${formatMiles(maintenanceIntervals.serviceKm)}`} />
              </Field>
            </>
          )}
        </div>

        {!editingJob && (
          <section className="maintenance-bulk-card">
            <div className="section-head">
              <div>
                <span className="card-label">Maintenance Items</span>
                <h2>Select Once, Save All Due Dates</h2>
              </div>
              <div className="maintenance-bulk-actions">
                <button type="button" className="af-link-btn" onClick={() => setSelectedServices(availableItems.map((item) => item.value))}>Select All</button>
                <button type="button" className="af-link-btn" disabled={!selectedServices.length} onClick={() => setSelectedServices([])}>Clear</button>
                <StatusPill tone="neutral">{selectedServices.length} Selected</StatusPill>
              </div>
            </div>
            {selectedServices.length > 1 && hasItemDetails && (
              <p className="af-field-error maintenance-bulk-warning" role="alert">
                Costs, notes, bills and paperwork belong to one item. Select only the item they are for, or clear those fields to save due dates for all selected items.
              </p>
            )}
            <div className="maintenance-bulk-list">
              {bulkRows.map((item) => (
                <label className={`maintenance-bulk-row${item.selected ? " selected" : ""}`} key={item.value}>
                  <input type="checkbox" checked={item.selected} onChange={() => toggleService(item.value)} />
                  <div>
                    <strong>{asLabel(item.label)}</strong>
                    <p>{item.interval}</p>
                  </div>
                  <div>
                    <span>{item.value === "Full Service" ? "Mileage Target" : "Next Due"}</span>
                    <strong>{item.value === "Full Service" ? (item.nextMileage ? `${Number(item.nextMileage).toLocaleString("en-GB")} Miles` : "Add Mileage") : (item.nextDue ? formatDateKeyUk(item.nextDue) : "Select Date")}</strong>
                  </div>
                </label>
              ))}
            </div>
          </section>
        )}

        <div className="maintenance-form-grid bill">
          {!editingJob && selectedServices.length !== 1 && (
            <p className="maintenance-paperwork-guidance">
              Select one maintenance item above before adding its costs, notes, bill details, or paperwork.
            </p>
          )}
          <Field label="Bill / Invoice Number" autoFilled={isAutoFilled("bill_number")}>
            <input className="af-input" value={form.bill_number} onChange={(e) => set("bill_number", e.target.value)} placeholder="E.g. INV-9821" />
          </Field>
          <Field label="Bill Date" autoFilled={isAutoFilled("bill_date")}>
            <DateInput className="af-input" max={ukDateKey()} value={form.bill_date} onChange={(e) => set("bill_date", e.target.value)} />
          </Field>
          <Field label="Bill Amount" autoFilled={isAutoFilled("bill_amount_gbp")}>
            <input className="af-input" type="number" min="0" step="0.01" value={form.bill_amount_gbp} onChange={(e) => set("bill_amount_gbp", e.target.value)} />
          </Field>
          <Field label="Attach Document / Bill">
            <input
              className="af-input"
              type="file"
              accept="image/*,.pdf,.doc,.docx,.xls,.xlsx"
              disabled={!editingJob && selectedServices.length !== 1}
              onChange={(e) => readFileAsDataUrl(e.target.files?.[0], (value) => { set("bill_attachment_data", value); readDocument({ attachmentData: value }); })}
            />
          </Field>
          <Field label="Document Notes">
            <textarea className="af-textarea" value={form.bill_notes} onChange={(e) => set("bill_notes", e.target.value)} rows={2} placeholder="Invoice, repair report, inspection sheet, VAT note..." />
          </Field>
          <div className="maintenance-rule-note">
            <span>Document</span>
            <strong>{form.bill_attachment_data ? "Document Attached" : "No Document Attached"}</strong>
          </div>
        </div>
        <AutofillStatus autofill={autofill} />

        <div className="maintenance-form-grid single">
          <Field label="Parts Required">
            <textarea className="af-textarea" value={form.parts_required} onChange={(e) => set("parts_required", e.target.value)} rows={3} />
          </Field>
          <Field label="Breakdown / Problem Note">
            <textarea className="af-textarea" value={form.notes} onChange={(e) => set("notes", e.target.value)} rows={3} placeholder="Breakdown reason, problem found, driver note..." />
          </Field>
          <Field label="Completion Notes">
            <textarea className="af-textarea" value={form.completion_notes} onChange={(e) => set("completion_notes", e.target.value)} rows={3} />
          </Field>
        </div>

        {error && <p className="lp-error">{error}</p>}
        <div className="finance-command-bar">
          <button className="header-action-button" type="button" onClick={onClose}>Cancel</button>
          <button className="af-submit-btn" disabled={saving} type="submit">
            {saving ? "Saving..." : editingJob ? "Save Job" : "Save Selected Maintenance"}
          </button>
        </div>
      </form>
    </div>
  );
}

// These are completed only through the DVSA Compliance tab (evidence + QA); the server refuses them here.
const DVSA_WORKFLOW_TYPES = new Set(["Safety inspection", "Brake test", "MOT"]);

function VehicleDetailModal({ target, profiles, onClose, onSaved, onOpenCompliance }) {
  const profile = useMemo(() => {
    if (!target) return null;
    const wantsTrailer = target.assetType === "trailer";
    return profiles.find((p) => Number(p.vehicleId) === Number(target.vehicleId) && Boolean(p.assetType === "trailer") === wantsTrailer) || null;
  }, [profiles, target]);

  const [activeType, setActiveType] = useState(target?.preselectType || null);
  const [form, setForm] = useState({
    service_date: ukDateKey(),
    expiry_date: "",
    due_date: "",
    garage_name: "",
    final_cost_gbp: "",
    completed_mileage_km: "",
    bill_number: "",
    bill_date: "",
    bill_amount_gbp: "",
    bill_notes: "",
    completion_notes: "",
    bill_attachment_data: "",
    road_tax_interval_months: String(DEFAULT_ROAD_TAX_INTERVAL_MONTHS)
  });
  const [saving, setSaving] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [removingDocument, setRemovingDocument] = useState(false);

  // Esc closes the truck's panel, unless a dialog is open on top of it (the dialog closes first).
  useEffect(() => {
    if (!target) return undefined;
    function closeOnEscape(event) {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector(".ad-backdrop")) return;
      onClose();
    }
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [target, onClose]);
  const [error, setError] = useState("");
  const [successMessage, setSuccessMessage] = useState("");

  useEffect(() => {
    const selectedItem = profile?.items?.find((item) => item.type === target?.preselectType);
    const isCompletedSelection = target?.selectionKind === "completed";
    const completedJob = isCompletedSelection ? target?.completedJob : null;
    setActiveType(target?.preselectType || null);
    setForm({
      service_date: isCompletedSelection
        ? (completedJob?.serviceDateRaw || target?.scheduledDueDate || selectedItem?.lastDoneRaw || ukDateKey())
        : ukDateKey(),
      expiry_date: completedJob?.certificateExpiryRaw || (isCompletedSelection ? completedJob?.nextDueDateRaw : "") || "",
      due_date: target?.scheduledDueDate || "",
      garage_name: isCompletedSelection && completedJob?.garageName !== "-" ? (completedJob?.garageName || "") : "",
      final_cost_gbp: isCompletedSelection ? (completedJob?.finalCostGbp ?? "") : "",
      completed_mileage_km: isCompletedSelection ? kmToMiles(completedJob?.completedMileageKm || "") : "",
      bill_number: isCompletedSelection ? (completedJob?.billNumber || "") : "",
      bill_date: isCompletedSelection ? (completedJob?.billDateRaw || "") : "",
      bill_amount_gbp: isCompletedSelection ? (completedJob?.billAmountGbp || "") : "",
      bill_notes: isCompletedSelection && completedJob?.billNotes !== "-" ? (completedJob?.billNotes || "") : "",
      completion_notes: isCompletedSelection && completedJob?.completionNotes !== "-" ? (completedJob?.completionNotes || "") : "",
      bill_attachment_data: "",
      road_tax_interval_months: String(normalizeRoadTaxIntervalMonths(
        completedJob?.roadTaxIntervalMonths || selectedItem?.roadTaxIntervalMonths
      ))
    });
    setError("");
    setSuccessMessage("");
  }, [profile, target?.vehicleId, target?.assetType, target?.preselectType, target?.scheduledDueDate, target?.selectionKind, target?.completedJob]);

  function set(name, value) {
    setForm((c) => ({ ...c, [name]: value }));
  }
  const { autofill, run: readDocument, isAutoFilled, reset: resetAutofill } = useDocumentAutofill(form, setForm);

  function openItem(type) {
    resetAutofill();
    setActiveType(type);
    setError("");
    setSuccessMessage("");
    const item = profile?.items?.find((entry) => entry.type === type);
    const isSelectedCompletedEvent = type === target?.preselectType && target?.selectionKind === "completed";
    const isSelectedUpcomingEvent = type === target?.preselectType && Boolean(target?.scheduledDueDate) && !isSelectedCompletedEvent;
    const isUpdatingExistingCompletion = Boolean(item?.latestJobId) && !isSelectedUpcomingEvent;
    const completedJob = isSelectedCompletedEvent ? target?.completedJob : null;
    setForm((c) => ({
      ...c,
      service_date: isSelectedCompletedEvent || isUpdatingExistingCompletion
        ? (completedJob?.serviceDateRaw || target?.scheduledDueDate || item?.lastDoneRaw || ukDateKey())
        : ukDateKey(),
      expiry_date: isSelectedCompletedEvent
        ? (completedJob?.certificateExpiryRaw || completedJob?.nextDueDateRaw || "")
        : isUpdatingExistingCompletion ? (item?.nextDueRaw || "") : "",
      // Only a schedule-chip selection owns a concrete original due date.
      // Opening the latest completion from the vehicle card must leave this
      // blank so attaching paperwork cannot replace its historical due date
      // with the next recurring date.
      due_date: isSelectedUpcomingEvent || isSelectedCompletedEvent
        ? target.scheduledDueDate
        : "",
      garage_name: completedJob?.garageName && completedJob.garageName !== "-" ? completedJob.garageName : c.garage_name,
      final_cost_gbp: completedJob?.finalCostGbp ?? c.final_cost_gbp,
      completed_mileage_km: completedJob?.completedMileageKm ? kmToMiles(completedJob.completedMileageKm) : c.completed_mileage_km,
      bill_number: isSelectedCompletedEvent
        ? (completedJob?.billNumber || "")
        : isUpdatingExistingCompletion ? (item?.billNumber || "") : "",
      bill_date: isSelectedCompletedEvent
        ? (completedJob?.billDateRaw || "")
        : isUpdatingExistingCompletion ? (item?.billDateRaw || "") : "",
      bill_amount_gbp: isSelectedCompletedEvent
        ? (completedJob?.billAmountGbp || "")
        : isUpdatingExistingCompletion ? (item?.billAmountGbp || "") : "",
      bill_notes: isSelectedCompletedEvent
        ? (completedJob?.billNotes !== "-" ? completedJob?.billNotes : "") || ""
        : isUpdatingExistingCompletion ? (item?.billNotes || "") : "",
      completion_notes: isSelectedCompletedEvent
        ? (completedJob?.completionNotes !== "-" ? completedJob?.completionNotes : "") || ""
        : isUpdatingExistingCompletion ? (item?.completionNotes || "") : "",
      bill_attachment_data: "",
      road_tax_interval_months: String(normalizeRoadTaxIntervalMonths(
        completedJob?.roadTaxIntervalMonths || item?.roadTaxIntervalMonths
      ))
    }));
  }

  const nextDue = useMemo(() => {
    if (activeType === "Insurance") return form.expiry_date;
    if (!activeType || !form.service_date) return "";
    // A new road tax payment renews the tax that runs now; a corrected old payment is recounted by the server.
    const item = profile?.items?.find((option) => option.type === activeType);
    const upcoming = activeType === target?.preselectType && target?.scheduledDueDate && target?.selectionKind !== "completed";
    const editingOld = target?.selectionKind === "completed" || (Boolean(item?.latestJobId) && !upcoming);
    return nextDueForItem(
      activeType,
      form.service_date,
      form.road_tax_interval_months,
      target?.assetType,
      profile?.inspectionFrequencyWeeks,
      editingOld ? null : item?.nextDueRaw
    ) || "";
  }, [activeType, form.service_date, form.expiry_date, form.road_tax_interval_months, profile?.inspectionFrequencyWeeks, profile?.items, target]);
  const activeItem = profile?.items?.find((item) => item.type === activeType);
  const isInspectionCycle = ["Safety inspection", "Brake test"].includes(activeType);
  const nextDueWeekStart = isInspectionCycle ? maintenanceCalendarWeekStartKey(nextDue) : "";
  const isSelectedUpcoming = Boolean(
    activeType === target?.preselectType
    && target?.scheduledDueDate
    && target?.selectionKind !== "completed"
  );
  const isEditingCompleted = target?.selectionKind === "completed"
    || (Boolean(activeItem?.latestJobId) && !isSelectedUpcoming);
  const activeCompletedJobId = target?.selectionKind === "completed"
    && activeType === target?.preselectType
    ? target?.completedJobId
    : activeItem?.latestJobId;
  const activeHasAttachment = target?.selectionKind === "completed"
    && activeType === target?.preselectType
    ? Boolean(target?.completedJob?.hasAttachment)
    : Boolean(activeItem?.hasAttachment);
  const activeDocumentJobId = activeHasAttachment
    ? (activeCompletedJobId || activeItem?.documentJobId || null)
    : null;

  async function submit(e) {
    e.preventDefault();
    if (!profile || !activeType) return;
    setSaving(true);
    setError("");
    try {
      await completeEventFromSchedule({
        asset_id: `${target.assetType === "trailer" ? "trailer" : "vehicle"}:${profile.vehicleId}`,
        service_type: activeType,
        service_date: form.service_date,
        expiry_date: activeType === "Insurance" ? form.expiry_date : undefined,
        due_date: form.due_date,
        garage_name: form.garage_name,
        final_cost_gbp: form.final_cost_gbp,
        completed_mileage_km: milesToKmKeeping(form.completed_mileage_km, target?.selectionKind === "completed" ? target?.completedJob?.completedMileageKm : ""),
        bill_number: form.bill_number,
        bill_date: form.bill_date,
        bill_amount_gbp: form.bill_amount_gbp,
        bill_notes: form.bill_notes,
        completion_notes: form.completion_notes,
        bill_attachment_data: form.bill_attachment_data,
        road_tax_interval_months: form.road_tax_interval_months,
        completed_job_id: isEditingCompleted
          ? (activeCompletedJobId || null)
          : null
      });
      await onSaved();
      setSuccessMessage(isEditingCompleted
        ? `${activeType} completion updated.`
        : `${activeType} marked done${form.bill_attachment_data ? " and document attached." : "."}`);
      setActiveType(null);
    } catch (err) {
      setError(apiErrorMessage(err, "Could not mark item as done."));
    } finally {
      setSaving(false);
    }
  }

  async function undoCompletion() {
    const jobId = activeCompletedJobId;
    if (!jobId || !activeType) return;
    if (!(await confirmDialog({ title: `Mark ${activeType} as Not Done?`, message: "The completion and the next due date it created are rolled back.", confirmLabel: "Mark Not Done", tone: "danger" }))) return;
    setUndoing(true);
    setError("");
    try {
      await undoCompletedMaintenanceEvent(jobId, {
        reason: `${activeType} was marked as completed by mistake.`
      });
      await onSaved();
      setSuccessMessage(`${activeType} marked as not done.`);
      setActiveType(null);
    } catch (err) {
      setError(apiErrorMessage(err, "Could not mark this item as not done."));
    } finally {
      setUndoing(false);
    }
  }

  async function removeWrongDocument() {
    const jobId = activeCompletedJobId;
    if (!jobId || !activeHasAttachment) return;
    if (!(await confirmDialog({ title: `Remove the Document from This ${activeType} Record?`, message: "It is kept in the recovery archive, so it can be restored.", confirmLabel: "Remove Document", tone: "danger" }))) return;
    setRemovingDocument(true);
    setError("");
    try {
      await removeMaintenanceDocument(jobId, {
        reason: `${activeType} document was attached to the wrong completion.`
      });
      setForm((current) => ({ ...current, bill_attachment_data: "" }));
      await onSaved();
      setSuccessMessage("Wrong document removed and safely archived.");
    } catch (err) {
      setError(apiErrorMessage(err, "Could not remove this document."));
    } finally {
      setRemovingDocument(false);
    }
  }

  if (!target) return null;

  if (!profile) {
    return (
      <div className="maintenance-modal-backdrop">
        <div className="maintenance-modal">
          <div className="section-head">
            <h2>Vehicle Not Found</h2>
            <PopupClose onClick={onClose} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="maintenance-modal-backdrop">
      <div className="maintenance-modal vehicle-detail-modal">
        <div className="section-head">
          <div>
            <span className="card-label">{target.assetType === "trailer" ? "Trailer" : "Vehicle"} · {profile.fleetCode}</span>
            <h2>{profile.vehicle}</h2>
            <p className="finance-empty">{[profile.make, profile.currentKmLabel].filter(value => value && !["-", "—"].includes(String(value).trim())).join(" · ")}</p>
          </div>
          <PopupClose onClick={onClose} />
        </div>

        {successMessage && <p className="lp-success">{successMessage}</p>}

        <div className="maintenance-profile-items vehicle-detail-items">
          {profile.items.map((item) => {
            const code = TYPE_TO_CODE[item.type] || item.type;
            const color = EVENT_COLORS[code] || { bg: "#616161", text: "#fff" };
            const isSelectedCompleted = target?.selectionKind === "completed"
              && target?.preselectType === item.type
              && Boolean(target?.completedJob);
            const selectedCompletedJob = isSelectedCompleted ? target.completedJob : null;
            const selectedNextDueRaw = isSelectedCompleted
              ? selectedCompletedJob.nextDueDateRaw || nextDueForItem(
                  item.type,
                  selectedCompletedJob.serviceDateRaw,
                  selectedCompletedJob.roadTaxIntervalMonths,
                  target?.assetType,
                  profile?.inspectionFrequencyWeeks
                )
              : "";
            const displayedLastDone = isSelectedCompleted
              ? (selectedCompletedJob.serviceDate || formatDateKeyLong(selectedCompletedJob.serviceDateRaw))
              : item.lastDone;
            const displayedLastDoneKm = isSelectedCompleted
              ? selectedCompletedJob.completedMileageKm
              : item.lastDoneKm;
            const displayedNextDue = isSelectedCompleted
              ? formatDateKeyLong(selectedNextDueRaw)
              : item.nextDue;
            const displayedHasAttachment = isSelectedCompleted
              ? Boolean(selectedCompletedJob.hasAttachment)
              : Boolean(item.hasAttachment);
            const displayedDocumentJobId = isSelectedCompleted
              ? selectedCompletedJob.id
              : item.documentJobId;
            const displayedDocumentSubmittedAt = formatUkDateTime(isSelectedCompleted
              ? selectedCompletedJob.documentSubmittedAtRaw
              : item.documentSubmittedAtRaw);
            const isSelectedUpcoming = activeType === item.type
              && target?.preselectType === item.type
              && Boolean(target?.scheduledDueDate)
              && target?.selectionKind !== "completed";
            // The chip that opened the panel: overdue, due soon or still ahead.
            const selectedDaysLeft = isSelectedUpcoming ? daysFromToday(String(target.scheduledDueDate).slice(0, 10)) : null;
            const selectedDueLabel = selectedDaysLeft !== null && selectedDaysLeft < 0 ? "Overdue"
              : selectedDaysLeft !== null && selectedDaysLeft <= DUE_SOON_DAYS ? "Due Soon" : "Upcoming";
            const selectedDueTone = selectedDueLabel === "Overdue" ? "danger" : selectedDueLabel === "Due Soon" ? "warning" : "info";
            return (
              <div
                className={`maintenance-profile-item${activeType === item.type ? " active" : ""}`}
                key={item.type}
                role="button"
                tabIndex={0}
                onClick={() => openItem(item.type)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    openItem(item.type);
                  }
                }}
              >
                <span className="vehicle-detail-item-code" style={{ "--chip-accent": color.bg }}>{code}</span>
                <strong>{asLabel(item.type)}</strong>
                <p>{isSelectedCompleted ? "Selected Completion" : "Last Done"}: <b className="maintenance-profile-date">{displayedLastDone}{displayedLastDoneKm ? ` · ${formatMiles(displayedLastDoneKm)}` : ""}</b></p>
                <p>Next Due: <b className="maintenance-profile-date">{displayedNextDue}</b></p>
                <StatusPill tone={isSelectedCompleted ? "success" : isSelectedUpcoming ? selectedDueTone : item.tone}>
                  {isSelectedCompleted ? "Completed Record" : isSelectedUpcoming ? selectedDueLabel : item.status}
                </StatusPill>
                {displayedHasAttachment && !isSelectedUpcoming && (
                  <div className="vehicle-detail-item-document">
                    <button
                      type="button"
                      className="vehicle-detail-item-doc-link"
                      onClick={(e) => {
                        e.stopPropagation();
                        openJobAttachment(displayedDocumentJobId);
                      }}
                    >
                      View Last Document
                    </button>
                    <small>{displayedDocumentSubmittedAt
                      ? `Submitted: ${displayedDocumentSubmittedAt}`
                      : "Upload time was not recorded for this older paper."}</small>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {activeType && DVSA_WORKFLOW_TYPES.has(activeType) && !isEditingCompleted && (
          <div className="vehicle-detail-done-form">
            <div className="section-head">
              <div>
                <h3>{asLabel(activeType)} Is Recorded in DVSA Compliance</h3>
                <p className="finance-empty">DVSA needs the inspection sheet, evidence and a QA check, so {activeType} is marked done in the DVSA Compliance tab, not here.</p>
              </div>
              <button className="header-action-button" type="button" onClick={() => setActiveType(null)}>Cancel</button>
            </div>
            <div className="finance-command-bar">
              <button className="af-submit-btn" type="button" onClick={onOpenCompliance}>Open DVSA Compliance</button>
            </div>
          </div>
        )}

        {activeType && (!DVSA_WORKFLOW_TYPES.has(activeType) || isEditingCompleted) && (
          <form className="vehicle-detail-done-form" onSubmit={submit}>
            <div className="section-head">
              <div>
                <h3>{isEditingCompleted ? "Update" : "Mark"} {asLabel(activeType)} {isEditingCompleted ? "Completion" : "As Done"}</h3>
                <p className="finance-empty">Keep the actual test date here. You can attach the certificate later without changing when the work was done.</p>
              </div>
              <button className="header-action-button" type="button" onClick={() => setActiveType(null)}>Cancel</button>
            </div>
            {nextDue && (
              <div className="event-done-next-due">
                <span>{isInspectionCycle ? "Next Due Week" : "Next due date will be set to"}</span>
                <strong>
                  {isInspectionCycle
                    ? `WK${isoWeekNumber(nextDueWeekStart)} · ${formatWeekStart(nextDueWeekStart)} to ${formatWeekStart(addDaysToKey(nextDueWeekStart, 6))}`
                    : (/^\d{4}-\d{2}-\d{2}$/.test(String(nextDue)) ? formatDateKeyLong(nextDue) : nextDue)}
                </strong>
              </div>
            )}
            {activeType === "Road Tax" && (
              <Field label="Road Tax Period">
                <select className="af-select" value={form.road_tax_interval_months} onChange={(e) => set("road_tax_interval_months", e.target.value)}>
                  <option value="6">6 Months</option>
                  <option value="12">12 Months</option>
                </select>
              </Field>
            )}
            <div className="maintenance-form-grid">
              <Field label="Date Done">
                <DateInput className="af-input" max={ukDateKey()} value={form.service_date} onChange={(e) => set("service_date", e.target.value)} required />
              </Field>
              {activeType === "Insurance" && (
                <Field label="Policy Expiry Date (From the Policy)">
                  <DateInput className="af-input" min={form.service_date || undefined} value={form.expiry_date} onChange={(e) => set("expiry_date", e.target.value)} required />
                </Field>
              )}
              <Field label="Garage / Vendor" autoFilled={isAutoFilled("garage_name")}>
                <input className="af-input" value={form.garage_name} onChange={(e) => set("garage_name", e.target.value)} placeholder="Workshop or vendor name" />
              </Field>
              <Field label="Cost (£)" autoFilled={isAutoFilled("final_cost_gbp")}>
                <input className="af-input" type="number" min="0" step="0.01" value={form.final_cost_gbp} onChange={(e) => set("final_cost_gbp", e.target.value)} />
              </Field>
              {target.assetType !== "trailer" && (
                <Field label="Odometer Reading (Miles)" autoFilled={isAutoFilled("completed_mileage_km")}>
                  <input className="af-input" type="number" min="0" step="1" value={form.completed_mileage_km} onChange={(e) => set("completed_mileage_km", e.target.value)} placeholder="E.g. 45230" />
                </Field>
              )}
              <Field label="Bill / Invoice Number" autoFilled={isAutoFilled("bill_number")}>
                <input className="af-input" value={form.bill_number} onChange={(e) => set("bill_number", e.target.value)} placeholder="E.g. INV-9821" />
              </Field>
              <Field label="Bill Amount (£)" autoFilled={isAutoFilled("bill_amount_gbp")}>
                <input className="af-input" type="number" min="0" step="0.01" value={form.bill_amount_gbp} onChange={(e) => set("bill_amount_gbp", e.target.value)} />
              </Field>
              <Field label="Bill Date" autoFilled={isAutoFilled("bill_date")}>
                <DateInput className="af-input" max={ukDateKey()} value={form.bill_date} onChange={(e) => set("bill_date", e.target.value)} />
              </Field>
              <Field label="Attach Document / Certificate">
                <input className="af-input" type="file" accept="image/*,.pdf,.doc,.docx,.xls,.xlsx"
                  onChange={(e) => readFileAsDataUrl(e.target.files?.[0], (v) => { set("bill_attachment_data", v); readDocument({ attachmentData: v }); })} />
              </Field>
              <Field label="Document / Bill Notes">
                <textarea className="af-textarea" value={form.bill_notes} onChange={(e) => set("bill_notes", e.target.value)} rows={2} placeholder="Certificate number, MOT pass notes, inspector..." />
              </Field>
              <Field label="Completion Notes">
                <textarea className="af-textarea" value={form.completion_notes} onChange={(e) => set("completion_notes", e.target.value)} rows={2} placeholder="Work completed, findings or follow-up..." />
              </Field>
              <div className="maintenance-rule-note">
                <span>Document</span>
                <strong>{form.bill_attachment_data || activeHasAttachment ? "Document Attached" : "No Document"}</strong>
                {(form.bill_attachment_data || activeHasAttachment) && (
                  <button
                    className="vehicle-detail-item-doc-link"
                    type="button"
                    onClick={() => form.bill_attachment_data
                      ? openAttachment(form.bill_attachment_data)
                      : openJobAttachment(activeDocumentJobId)}
                  >
                    View Document
                  </button>
                )}
                {(form.bill_attachment_data || activeHasAttachment) && (
                  <button
                    className="vehicle-detail-item-doc-link"
                    type="button"
                    disabled={autofill.status === "reading"}
                    onClick={() => readDocument(form.bill_attachment_data ? { attachmentData: form.bill_attachment_data } : { jobId: activeDocumentJobId })}
                  >
                    {autofill.status === "reading" ? "Reading…" : "Read Details from Document"}
                  </button>
                )}
              </div>
            </div>
            <AutofillStatus autofill={autofill} />
            {error && <p className="lp-error">{error}</p>}
            <div className="finance-command-bar">
              <button className="header-action-button" type="button" onClick={() => setActiveType(null)}>Cancel</button>
              {isEditingCompleted && (
                <button className="header-action-button danger" disabled={saving || undoing || removingDocument} type="button" onClick={undoCompletion}>
                  {undoing ? "Undoing..." : "Mark as Not Done"}
                </button>
              )}
              {isEditingCompleted && activeHasAttachment && (
                <button className="header-action-button danger" disabled={saving || undoing || removingDocument} type="button" onClick={removeWrongDocument}>
                  {removingDocument ? "Archiving..." : "Remove Wrong Document"}
                </button>
              )}
              {DVSA_WORKFLOW_TYPES.has(activeType) ? (
                <button className="af-submit-btn" type="button" onClick={onOpenCompliance}>Change It in DVSA Compliance</button>
              ) : (
                <button className="af-submit-btn" disabled={saving || undoing || removingDocument} type="submit">
                  {saving ? "Saving..." : isEditingCompleted ? `Update ${activeType}` : `Mark ${activeType} Done`}
                </button>
              )}
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function BreakdownModal({ vehicles, onClose, onSaved }) {
  const [form, setForm] = useState({
    asset_id: "",
    defect_type: "",
    description: "",
    severity: "high",
    garage_name: "",
    estimated_cost_gbp: "",
    bill_number: "",
    bill_amount_gbp: "",
    bill_notes: "",
    bill_attachment_data: "",
    reported_by: "",
    location: "",
    odometer_miles: "",
    safe_to_drive: ""
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const isTrailer = form.asset_id.startsWith("trailer:");

  function set(name, value) {
    setForm((c) => ({ ...c, [name]: value }));
  }

  async function submit(e) {
    e.preventDefault();
    if (!form.asset_id || !form.defect_type) {
      setError("Select an asset and enter the problem type.");
      return;
    }
    if (!form.safe_to_drive) {
      setError("Choose whether the vehicle is safe to drive or must come off the road.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await reportBreakdown({ ...form, safe_to_drive: form.safe_to_drive === "yes", odometer_miles: isTrailer ? "" : form.odometer_miles });
      await onSaved();
      onClose();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not report breakdown."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="maintenance-modal-backdrop">
      <form className="maintenance-modal breakdown-modal" onSubmit={submit}>
        <div className="section-head">
          <div>
            <span className="card-label">Breakdown / Defect Report</span>
            <h2>Report Vehicle or Trailer Problem</h2>
            <p className="finance-empty">Creates a defect record and a linked repair job immediately.</p>
          </div>
          <PopupClose onClick={onClose} />
        </div>
        <div className="maintenance-form-grid" style={{ padding: "0 24px" }}>
          <Field label="Vehicle / Trailer">
            <select className="af-select" value={form.asset_id} onChange={(e) => set("asset_id", e.target.value)} required>
              <option value="">Select Asset</option>
              {vehicles.filter((v) => v.assetType !== "trailer").map((v) => <option key={v.assetId} value={v.assetId}>{v.label}</option>)}
              <optgroup label="── Trailers ──">
                {vehicles.filter((v) => v.assetType === "trailer").map((v) => <option key={v.assetId} value={v.assetId}>{v.label}</option>)}
              </optgroup>
            </select>
          </Field>
          <Field label="Problem / Defect Type">
            <input className="af-input" value={form.defect_type} onChange={(e) => set("defect_type", e.target.value)} placeholder="E.g. Brake failure, Tyre blowout, Engine fault" required />
          </Field>
          <Field label="Severity">
            <select className="af-select" value={form.severity} onChange={(e) => set("severity", e.target.value)}>
              {severityOptions.map((s) => <option key={s} value={s}>{asLabel(s)}</option>)}
            </select>
          </Field>
          <Field label="Reported By">
            <input className="af-input" value={form.reported_by} onChange={(e) => set("reported_by", e.target.value)} placeholder="Driver or staff name" />
          </Field>
          <Field label="Location">
            <input className="af-input" value={form.location} onChange={(e) => set("location", e.target.value)} placeholder="E.g. M6 J16 northbound, or postcode" />
          </Field>
          {!isTrailer && (
            <Field label="Odometer (Miles)">
              <input className="af-input" type="number" min="0" step="1" value={form.odometer_miles} onChange={(e) => set("odometer_miles", e.target.value)} />
            </Field>
          )}
          <Field label="Safe to Drive?">
            <select className="af-select" value={form.safe_to_drive} onChange={(e) => set("safe_to_drive", e.target.value)} required>
              <option value="">Choose</option>
              <option value="no">No: Take It Off the Road Now (VOR)</option>
              <option value="yes">Yes: Safe to Drive to the Garage</option>
            </select>
          </Field>
          <Field label="Description / Details">
            <textarea className="af-textarea" value={form.description} onChange={(e) => set("description", e.target.value)} rows={3} placeholder="Describe the breakdown or fault..." />
          </Field>
          <Field label="Vendor / Garage Sent To">
            <input className="af-input" value={form.garage_name} onChange={(e) => set("garage_name", e.target.value)} placeholder="Recovery company or garage" />
          </Field>
          <Field label="Estimated Cost (£)">
            <input className="af-input" type="number" min="0" step="0.01" value={form.estimated_cost_gbp} onChange={(e) => set("estimated_cost_gbp", e.target.value)} />
          </Field>
          <Field label="Bill / Invoice Number">
            <input className="af-input" value={form.bill_number} onChange={(e) => set("bill_number", e.target.value)} placeholder="E.g. INV-1234" />
          </Field>
          <Field label="Bill Amount (£)">
            <input className="af-input" type="number" min="0" step="0.01" value={form.bill_amount_gbp} onChange={(e) => set("bill_amount_gbp", e.target.value)} />
          </Field>
          <Field label="Attach Bill / Slip">
            <input className="af-input" type="file" accept="image/*,.pdf,.doc,.docx,.xls,.xlsx"
              onChange={(e) => readFileAsDataUrl(e.target.files?.[0], (v) => set("bill_attachment_data", v))} />
          </Field>
          <Field label="Document Notes">
            <textarea className="af-textarea" value={form.bill_notes} onChange={(e) => set("bill_notes", e.target.value)} rows={2} placeholder="Repair invoice note, receipt reference..." />
          </Field>
        </div>
        {error && <p className="lp-error" style={{ padding: "0 24px" }}>{error}</p>}
        <div className="finance-command-bar">
          <button className="header-action-button" type="button" onClick={onClose}>Cancel</button>
          <button className="af-submit-btn" disabled={saving} type="submit">
            {saving ? "Reporting..." : "Report Breakdown & Create Job"}
          </button>
        </div>
      </form>
    </div>
  );
}

function VorModal({ vehicles, profiles, onClose, onSaved }) {
  const [assetId, setAssetId] = useState("");
  const [reason, setReason] = useState("");
  const [since, setSince] = useState(() => ukDateKey());
  const [till, setTill] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const selectedProfile = useMemo(() => {
    if (!assetId) return null;
    const [type, id] = assetId.split(":");
    const wantsTrailer = type === "trailer";
    return profiles.find((p) => Number(p.vehicleId) === Number(id) && Boolean(p.assetType === "trailer") === wantsTrailer) || null;
  }, [assetId, profiles]);

  const isCurrentlyVor = selectedProfile?.status === "maintenance" && Boolean(selectedProfile?.vorReason);

  async function markOffRoad(e) {
    e.preventDefault();
    if (!assetId) { setError("Select a vehicle or trailer."); return; }
    if (!reason.trim()) { setError("Reason is required."); return; }
    if (till && since && till < since) { setError("Expected back date cannot be before the off road since date."); return; }
    setSaving(true);
    setError("");
    try {
      await setVorStatus({ asset_id: assetId, reason: reason.trim(), since: since || null, till: till || null });
      await onSaved();
      onClose();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not mark vehicle off road."));
    } finally {
      setSaving(false);
    }
  }

  async function markBackOnRoad() {
    setSaving(true);
    setError("");
    try {
      await setVorStatus({ asset_id: assetId, on_road: true });
      await onSaved();
      onClose();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not mark vehicle back on road."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="maintenance-modal-backdrop">
      <form className="maintenance-modal compact" onSubmit={markOffRoad}>
        <div className="section-head">
          <div>
            <span className="card-label">VOR</span>
            <h2>Vehicle Off Road</h2>
          </div>
          <PopupClose onClick={onClose} />
        </div>
        <div className="maintenance-form-grid">
          <Field label="Vehicle / Trailer">
            <select className="af-select" value={assetId} onChange={(e) => { setAssetId(e.target.value); setError(""); }} required>
              <option value="">Select Vehicle or Trailer</option>
              {vehicles.filter((v) => v.assetType !== "trailer").map((v) => <option key={v.assetId} value={v.assetId}>{v.label}</option>)}
              <optgroup label="── Trailers ──">
                {vehicles.filter((v) => v.assetType === "trailer").map((v) => <option key={v.assetId} value={v.assetId}>{v.label}</option>)}
              </optgroup>
            </select>
          </Field>
        </div>

        {isCurrentlyVor ? (
          <>
            <div className="maintenance-rule-note">
              <span>Off road: {selectedProfile.vorMarkedAt} → {selectedProfile.vorTill || "Ongoing (no return date set)"}</span>
              <strong>{selectedProfile.vorReason}</strong>
            </div>
            {error && <p className="lp-error">{error}</p>}
            <div className="finance-command-bar">
              <button className="header-action-button" type="button" onClick={onClose}>Cancel</button>
              <button className="af-submit-btn" disabled={saving} type="button" onClick={markBackOnRoad}>
                {saving ? "Saving..." : "Mark Back On Road"}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="maintenance-form-grid">
              <Field label="Off Road Since">
                <DateInput className="af-input" value={since} onChange={(e) => { setSince(e.target.value); setError(""); }} required />
              </Field>
              <Field label="Expected Back On Road (Optional)">
                <DateInput className="af-input" value={till} min={since || undefined} onChange={(e) => { setTill(e.target.value); setError(""); }} />
              </Field>
            </div>
            <div className="maintenance-form-grid single">
              <Field label="Reason">
                <textarea className="af-textarea" value={reason} onChange={(e) => setReason(e.target.value)} rows={3} placeholder="E.g. Awaiting parts, MOT failure, accident damage..." required />
              </Field>
            </div>
            {error && <p className="lp-error">{error}</p>}
            <div className="finance-command-bar">
              <button className="header-action-button" type="button" onClick={onClose}>Cancel</button>
              <button className="af-submit-btn" disabled={saving || !assetId} type="submit">
                {saving ? "Saving..." : "Mark Off Road"}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}

function ExportJobsModal({ vehicles, weeks, jobs, onClose }) {
  const [assetId, setAssetId] = useState("");
  const [fromWeekKey, setFromWeekKey] = useState("");
  const [toWeekKey, setToWeekKey] = useState("");

  function runExport() {
    const [assetType, assetNumericId] = assetId ? assetId.split(":") : [null, null];
    const fromWeek = weeks.find((w) => w.key === fromWeekKey);
    const toWeek = weeks.find((w) => w.key === toWeekKey);
    const startRaw = fromWeek?.startRaw || null;
    const endRaw = toWeek?.endRaw || null;

    const filtered = jobs.filter((job) => {
      if (assetType) {
        const jobAssetType = job.assetType === "trailer" ? "trailer" : "vehicle";
        if (jobAssetType !== assetType) return false;
        const jobAssetId = assetType === "trailer" ? job.trailerId : job.vehicleId;
        if (Number(jobAssetId) !== Number(assetNumericId)) return false;
      }
      if (startRaw && (!job.dueDateRaw || job.dueDateRaw < startRaw)) return false;
      if (endRaw && (!job.dueDateRaw || job.dueDateRaw > endRaw)) return false;
      return true;
    });

    const header = ["Job Number", "Vehicle", "Fleet Code", "Service Type", "Due Date", "Status", "Priority", "Garage", "Mechanic", "Cost", "Bill Number", "Bill Amount", "Bill Status"];
    const rows = filtered.map((job) => [
      job.jobNumber, job.vehicle, job.fleetCode, job.serviceType, job.dueDate, job.statusLabel,
      job.priority, job.garageName, job.assignedMechanic, job.costLabel,
      job.billNumber, job.billAmountLabel, job.billStatus
    ]);
    const csv = [header, ...rows]
      .map((row) => row.map((value) => `"${String(value ?? "").replaceAll('"', '""')}"`).join(","))
      .join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    const vehicleSlug = assetId ? (vehicles.find((v) => v.assetId === assetId)?.label || "vehicle").split(" ")[0] : "all-vehicles";
    const weekSlug = (fromWeek || toWeek) ? `${fromWeek?.label || "start"}-${toWeek?.label || "end"}` : "all-weeks";
    link.download = `maintenance-jobs-${vehicleSlug}-${weekSlug}-${ukDateKey()}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    onClose();
  }

  return (
    <div className="maintenance-modal-backdrop">
      <div className="maintenance-modal compact">
        <div className="section-head">
          <div>
            <span className="card-label">Export</span>
            <h2>Export Maintenance Jobs To Excel</h2>
          </div>
          <PopupClose onClick={onClose} />
        </div>
        <p className="finance-empty">Leave a filter on "All" to include everything for that filter.</p>
        <div className="maintenance-form-grid">
          <Field label="Vehicle / Trailer">
            <select className="af-select" value={assetId} onChange={(e) => setAssetId(e.target.value)}>
              <option value="">All Vehicles & Trailers</option>
              {vehicles.filter((v) => v.assetType !== "trailer").map((v) => <option key={v.assetId} value={v.assetId}>{v.label}</option>)}
              <optgroup label="── Trailers ──">
                {vehicles.filter((v) => v.assetType === "trailer").map((v) => <option key={v.assetId} value={v.assetId}>{v.label}</option>)}
              </optgroup>
            </select>
          </Field>
          <Field label="From Week">
            <select className="af-select" value={fromWeekKey} onChange={(e) => setFromWeekKey(e.target.value)}>
              <option value="">Start of Year</option>
              {weeks.map((w) => <option key={w.key} value={w.key}>{asLabel(w.label)} · {w.range}</option>)}
            </select>
          </Field>
          <Field label="To Week">
            <select className="af-select" value={toWeekKey} onChange={(e) => setToWeekKey(e.target.value)}>
              <option value="">End of Year</option>
              {weeks.map((w) => <option key={w.key} value={w.key}>{asLabel(w.label)} · {w.range}</option>)}
            </select>
          </Field>
        </div>
        <div className="finance-command-bar">
          <button className="header-action-button" type="button" onClick={onClose}>Cancel</button>
          <button className="af-submit-btn" type="button" onClick={runExport}>Export CSV</button>
        </div>
      </div>
    </div>
  );
}

function JobDrawer({ job, history, onClose, onEdit, onComplete, onBillStatus, savingAction }) {
  const [notes, setNotes] = useState([]);
  const [noteText, setNoteText] = useState("");
  const [authorName, setAuthorName] = useState(() => getAuthSession()?.name || "");
  const [addingNote, setAddingNote] = useState(false);
  const [noteError, setNoteError] = useState("");

  useEffect(() => {
    if (!job) return;
    setNotes([]);
    setNoteText("");
    setNoteError("");
    getJobNotes(job.id).then((res) => setNotes(res.data.notes || [])).catch(() => {});
  }, [job?.id]);

  async function submitNote(e) {
    e.preventDefault();
    if (!noteText.trim()) return;
    setAddingNote(true);
    setNoteError("");
    try {
      await addJobNote(job.id, { note_text: noteText.trim(), author_name: authorName.trim() || "Admin" });
      const res = await getJobNotes(job.id);
      setNotes(res.data.notes || []);
      setNoteText("");
    } catch (err) {
      setNoteError(apiErrorMessage(err, "Could not add note."));
    } finally {
      setAddingNote(false);
    }
  }

  if (!job) return null;
  const vehicleHistory = history.filter((item) => {
    if (job.assetType === "trailer") {
      return item.assetType === "trailer" && Number(item.trailerId) === Number(job.trailerId);
    }
    return item.assetType !== "trailer" && Number(item.vehicleId) === Number(job.vehicleId);
  }).slice(0, 10);
  return (
    <aside className="maintenance-drawer">
      <div className="section-head">
        <div>
          <span className="card-label">{job.jobNumber}</span>
          <h2>{job.vehicle}</h2>
          <p className="finance-empty">{job.serviceType}</p>
        </div>
        <PopupClose onClick={onClose} />
      </div>
      <div className="maintenance-drawer-badges">
        <StatusPill tone={job.statusTone}>{job.statusLabel}</StatusPill>
        <StatusPill tone={job.priorityTone}>{job.priority}</StatusPill>
        <StatusPill tone={job.statusTone}>{job.dueLabel}</StatusPill>
      </div>
      <div className="maintenance-detail-grid">
        <div><span>Vendor</span><strong>{job.garageName}</strong></div>
        <div><span>Owner</span><strong>{job.assignedMechanic}</strong></div>
        <div><span>Cost</span><strong>{job.costLabel}</strong></div>
        <div><span>Bill</span><strong>{job.billNumber || "-"}</strong></div>
        <div><span>Bill Amount</span><strong>{job.billAmountLabel}</strong></div>
        <div><span>Bill Status</span><strong>{job.billStatus} · {job.billPaymentStatus}</strong></div>
        <div><span>Vehicle Type</span><strong>{job.truckType}</strong></div>
        <div><span>Date Done</span><strong>{job.serviceDateRaw ? job.serviceDate : "-"}</strong></div>
        <div><span>Mileage</span><strong>{job.mileageLabel}</strong></div>
      </div>
      {(job.billNotes !== "-" || job.hasAttachment) && (
        <section className="maintenance-drawer-section">
          <span className="card-label">Documents and Paperwork</span>
          <p><strong>Bill Date:</strong> {job.billDateRaw ? job.billDate : "-"}</p>
          <p><strong>Document Notes:</strong> {job.billNotes}</p>
          {job.hasAttachment && (
            <button
              type="button"
              className="header-action-button maintenance-bill-link"
              onClick={() => openJobAttachment(job.id)}
            >
              Open Attached Document
            </button>
          )}
        </section>
      )}
      <div className="maintenance-drawer-actions">
        <button className="header-action-button" type="button" onClick={() => onEdit(job)}>Edit Job</button>
        {job.billStatus === "pending" && (job.billAmountGbp || job.hasAttachment) && (
          <>
            <button className="header-action-button" disabled={savingAction === `bill-${job.id}`} type="button" onClick={() => onBillStatus(job, "approved")}>Approve Bill</button>
            <button className="header-action-button danger" disabled={savingAction === `bill-${job.id}`} type="button" onClick={() => onBillStatus(job, "rejected")}>Reject Bill</button>
          </>
        )}
        {job.billStatus === "approved" && job.billPaymentStatus !== "paid" && (
          <button className="header-action-button" disabled={savingAction === `bill-${job.id}`} type="button" onClick={() => onBillStatus(job, "paid", "paid")}>Mark Bill Paid</button>
        )}
        {!["completed", "cancelled", "failed"].includes(job.status) && (
          <button className="af-submit-btn" type="button" onClick={() => onComplete(job)}>Mark Complete</button>
        )}
      </div>
      <section className="maintenance-drawer-section">
        <span className="card-label">Job Card</span>
        <p><strong>Problem/service:</strong> {job.serviceType}</p>
        <p><strong>Parts Required:</strong> {job.partsRequired}</p>
        <p><strong>Breakdown/problem Note:</strong> {job.notes}</p>
        <p><strong>Completion:</strong> {job.completionNotes}</p>
      </section>

      <section className="maintenance-drawer-section">
        <span className="card-label">Job Notes</span>
        <div className="maintenance-job-notes-list">
          {notes.length === 0 && <p className="finance-empty">No notes yet. Add the first note below.</p>}
          {notes.map((note) => (
            <div className="maintenance-job-note" key={note.id}>
              <div className="maintenance-job-note-header">
                <strong>{note.author_name}</strong>
                <span>{formatUkDateTime(note.createdAtMs)}</span>
              </div>
              <p>{note.note_text}</p>
            </div>
          ))}
        </div>
        <form className="maintenance-job-note-form" onSubmit={submitNote}>
          <input
            className="af-input"
            placeholder="Your Name"
            value={authorName}
            onChange={(e) => setAuthorName(e.target.value)}
            required
          />
          <textarea
            className="af-textarea"
            placeholder="Add a note — e.g. issue found, part ordered, update from garage..."
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            rows={3}
            required
          />
          {noteError && <p className="lp-error">{noteError}</p>}
          <button className="header-action-button" disabled={addingNote || !noteText.trim()} type="submit">
            {addingNote ? "Saving..." : "Add Note"}
          </button>
        </form>
      </section>

      <section className="maintenance-drawer-section">
        <span className="card-label">Service History Timeline</span>
        <div className="maintenance-timeline">
          {vehicleHistory.map((item, index) => (
            <div className="maintenance-timeline-item" key={item.id || `${item.source}-${index}`}>
              <StatusPill tone={item.tone}>{item.source}</StatusPill>
              <strong>{asLabel(item.title, 14)}</strong>
              <p>{item.source === "defect" ? "Reported Date" : "Service / Inspection Date"}: {item.date} · {item.garageName} · {item.cost}</p>
            </div>
          ))}
          {vehicleHistory.length === 0 && <p className="finance-empty">No history yet for this vehicle.</p>}
        </div>
      </section>
    </aside>
  );
}

// One accent per maintenance type (Fluent shared colours, dark enough to read on a light tint).
// Chips use the accent as a tinted background + coloured text; `bg`/`text` stay for solid badges.
const EVENT_COLORS = {
  IB:  { bg: "#0F6CBD", text: "#fff", label: "Safety inspection" },
  BT:  { bg: "#03787C", text: "#fff", label: "Brake test" },
  MOT: { bg: "#8A6100", text: "#fff", label: "MOT" },
  TAX: { bg: "#B45309", text: "#fff", label: "Road Tax" },
  INS: { bg: "#1A7F37", text: "#fff", label: "Insurance" },
  T:   { bg: "#6B3FA0", text: "#fff", label: "Tacho Calibration" },
  SRV: { bg: "#616161", text: "#fff", label: "Full Service" },
  VOR: { bg: "#C50F1F", text: "#fff", label: "Vehicle Off Road" }
};

// Upcoming chips turn amber inside this window and red once overdue.
const DUE_SOON_DAYS = 14;

function chipUrgency(daysUntilDue) {
  if (daysUntilDue === null || daysUntilDue === undefined) return "";
  if (daysUntilDue < 0) return " overdue";
  if (daysUntilDue <= DUE_SOON_DAYS) return " due-soon";
  return "";
}

const TYPE_TO_CODE = {
  "Road Tax": "TAX",
  "Safety inspection": "IB",
  MOT: "MOT",
  "Brake test": "BT",
  Insurance: "INS",
  "Tacho Calibration": "T",
  "Full Service": "SRV"
};

function formatWeekStart(dateStr) {
  if (!dateStr) return "";
  const date = new Date(`${dateStr}T00:00:00`);
  const day = String(date.getDate()).padStart(2, "0");
  const month = date.toLocaleDateString("en-GB", { month: "short" });
  return `${day}-${month}`;
}

function isoWeekNumber(dateStr) {
  if (!dateStr) return 0;
  const [year, month, day] = dateStr.slice(0, 10).split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1, day));
  const isoDay = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - isoDay);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  return Math.ceil((((target - yearStart) / 86400000) + 1) / 7);
}

function eventBelongsToWeek(event, week) {
  if (event.kind === "completed") {
    const eventDate = event.dueDateRaw;
    return Boolean(eventDate && eventDate >= week.startRaw && eventDate <= week.endRaw);
  }
  return event.weekKey === week.key;
}

// Work that is still not done and was due before the first week on screen has no column of its
// own. It is shown in this week's box instead, in red, so it never drops out of sight.
function carriedOverdue(events, firstShownStart) {
  if (!firstShownStart) return [];
  return (events || [])
    .filter((event) => (event.kind === "upcoming" || event.kind === "missed") && event.dueDateRaw && event.dueDateRaw < firstShownStart)
    .map((event) => ({ ...event, carried: true }));
}

function uniqueWeekEvents(events) {
  // Keep every completed job visible. Previously this collapsed all same-type
  // completions in a week and could reveal a hidden older duplicate after the
  // visible record was corrected, making the displayed date appear random.
  const completedEvents = events.filter((event) => event.kind === "completed");
  const scheduled = events.filter((event) => event.kind !== "completed");
  const completedScheduleKeys = new Set(completedEvents.map((event) =>
    `${event.vehicleId}-${event.assetType || "vehicle"}-${event.type}-${event.dueDateRaw}`
  ));
  const seen = new Set(completedEvents.map((event) => event.id));
  return [
    ...completedEvents,
    ...scheduled.filter((event) => {
      const scheduleKey = `${event.vehicleId}-${event.assetType || "vehicle"}-${event.type}-${event.dueDateRaw}`;
      if (completedScheduleKeys.has(scheduleKey)) return false;
      const key = event.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
  ];
}

function groupCompletedByDate(events) {
  const completed = events.filter((event) => event.kind === "completed");
  const others = events.filter((event) => event.kind !== "completed");
  if (completed.length <= 1) return events;
  const items = [...completed].sort((a, b) =>
    String(a.completedDateRaw || a.dueDateRaw || "").localeCompare(String(b.completedDateRaw || b.dueDateRaw || ""))
  );
  const firstCompletedDateRaw = items[0].completedDateRaw || items[0].dueDateRaw;
  const sameDate = items.every((event) => (event.completedDateRaw || event.dueDateRaw) === firstCompletedDateRaw);
  const group = {
    id: `group-${items.map((item) => item.id).join("-")}`,
    kind: "completed-group",
    dueDateRaw: items[0].dueDateRaw,
    completedDateRaw: firstCompletedDateRaw,
    dueDate: items[0].dueDate,
    sameDate,
    items
  };
  return [group, ...others];
}

// A cell shows one item and "+N". Overdue work always comes first (oldest at the top), so finished work
// in the same week never hides it.
function overdueFirst(events) {
  const isOverdue = (event) => ["upcoming", "missed"].includes(event.kind) && event.dueDateRaw && daysFromToday(event.dueDateRaw) < 0;
  const overdue = events.filter(isOverdue).sort((a, b) => a.dueDateRaw.localeCompare(b.dueDateRaw));
  return overdue.length ? [...overdue, ...events.filter((event) => !isOverdue(event))] : events;
}

function isGeneratedMaintenanceNote(note) {
  return /^auto-created/i.test(String(note || "").trim());
}

const fleetCodeSorter = new Intl.Collator("en-GB", {
  numeric: true,
  sensitivity: "base"
});

function parseFleetCodeForSort(code) {
  const raw = String(code || "").trim();
  const compact = raw.replace(/[\s-]+/g, "");
  const match = compact.match(/^([A-Za-z]*)(\d+)$/);
  if (!match) return { raw, prefix: compact.toUpperCase(), number: null };
  return {
    raw,
    prefix: match[1].toUpperCase(),
    number: Number(match[2])
  };
}

function compareScheduleRows(a, b) {
  const aIsTrailer = a.assetType === "trailer";
  const bIsTrailer = b.assetType === "trailer";
  if (aIsTrailer !== bIsTrailer) return aIsTrailer ? 1 : -1;

  const aCode = String(a.fleetCode || "").trim();
  const bCode = String(b.fleetCode || "").trim();
  if (!aCode && bCode) return 1;
  if (aCode && !bCode) return -1;
  const aSort = parseFleetCodeForSort(aCode);
  const bSort = parseFleetCodeForSort(bCode);
  const byPrefix = fleetCodeSorter.compare(aSort.prefix, bSort.prefix);
  if (byPrefix !== 0) return byPrefix;
  const byFleetCode = aSort.number != null && bSort.number != null
    ? aSort.number - bSort.number
    : fleetCodeSorter.compare(aSort.raw, bSort.raw);
  if (byFleetCode !== 0) return byFleetCode;
  return fleetCodeSorter.compare(String(a.vehicle || ""), String(b.vehicle || ""));
}

function ExcelScheduleView({ data, onOpenVehicle }) {
  const [search, setSearch] = useState("");
  const [selectedWeekKey, setSelectedWeekKey] = useState("");
  const [showAllWeekItems, setShowAllWeekItems] = useState(false);
  useEffect(() => { setShowAllWeekItems(false); }, [selectedWeekKey]);
  const [popover, setPopover] = useState(null); // { ev, x, y }
  const [isFullscreen, setIsFullscreen] = useState(false);
  const scheduleWrapRef = useRef(null);
  const popoverTimer = useRef(null);
  const weeks = useMemo(() => data?.yearPlan?.weeks || [], [data]);
  const allRows = useMemo(() => data?.yearPlan?.rows || [], [data]);

  // The server sends 26 weeks back and 56 ahead. Show from 4 weeks before this week, so recent
  // missed work stays in sight. (It used to cut at week 25 of this year, which in January hid
  // everything until June.)
  const earlierWeekCutoffIndex = useMemo(() => {
    const today = ukDateKey();
    const currentIndex = weeks.findIndex((week) => today >= week.startRaw && today <= week.endRaw);
    return currentIndex > 4 ? currentIndex - 4 : 0;
  }, [weeks]);

  const displayWeeks = useMemo(
    () => weeks.slice(earlierWeekCutoffIndex),
    [earlierWeekCutoffIndex, weeks]
  );

  const monthGroups = useMemo(() => {
    const groups = [];
    let current = null;
    for (const week of displayWeeks) {
      const month = week.month;
      const year = String(week.startRaw || "").slice(0, 4);
      if (!current || current.month !== month || current.year !== year) {
        current = { month, year, count: 1, key: week.key };
        groups.push(current);
      } else {
        current.count++;
      }
    }
    return groups;
  }, [displayWeeks]);

  const filteredRows = useMemo(() => {
    const q = search.toLowerCase();
    const rows = search.trim()
      ? allRows.filter(row =>
          row.vehicle?.toLowerCase().includes(q) ||
          row.fleetCode?.toLowerCase().includes(q) ||
          row.make?.toLowerCase().includes(q) ||
          row.companyName?.toLowerCase().includes(q)
        )
      : allRows;
    return [...rows].sort(compareScheduleRows);
  }, [allRows, search]);

  const companies = useMemo(() => {
    const map = new Map();
    for (const row of filteredRows) {
      const co = row.companyName || "Fleet";
      if (!map.has(co)) map.set(co, []);
      map.get(co).push(row);
    }
    return [...map.entries()];
  }, [filteredRows]);

  const currentWeekKey = useMemo(() => {
    const today = ukDateKey();
    return weeks.find((week) => today >= week.startRaw && today <= week.endRaw)?.key || weeks[0]?.key || "";
  }, [weeks]);

  const selectedWeek = weeks.find((week) => week.key === selectedWeekKey) || null;

  const selectedWeekItems = useMemo(() => {
    if (!selectedWeek) return [];
    return filteredRows.flatMap((row) => {
      const carried = selectedWeek.key === currentWeekKey ? carriedOverdue(row.events, displayWeeks[0]?.startRaw) : [];
      const events = uniqueWeekEvents([...carried, ...(row.events || []).filter((ev) => eventBelongsToWeek(ev, selectedWeek))]);
      return events.map((event) => ({
        ...event,
        rowVehicle: row.vehicle,
        rowFleetCode: row.fleetCode,
        rowMake: row.make,
        rowAssetType: row.assetType === "trailer" ? "Trailer" : "Vehicle"
      }));
    }).sort((a, b) => {
      const byDate = String(a.dueDateRaw || "").localeCompare(String(b.dueDateRaw || ""));
      if (byDate !== 0) return byDate;
      return fleetCodeSorter.compare(String(a.rowFleetCode || ""), String(b.rowFleetCode || ""));
    });
  }, [currentWeekKey, displayWeeks, filteredRows, selectedWeek]);

  useEffect(() => {
    if (!weeks.length || selectedWeekKey) return;
    setSelectedWeekKey(currentWeekKey);
  }, [currentWeekKey, selectedWeekKey, weeks]);

  useEffect(() => {
    if (!selectedWeekKey || !scheduleWrapRef.current) return;
    const weekIndex = displayWeeks.findIndex((week) => week.key === selectedWeekKey);
    if (weekIndex < 0) return;

    // Put the chosen week right beside the fixed asset columns. Measured, not counted: on a phone
    // fewer columns stay fixed, and a counted offset left the week under the Reg / Fleet Code box.
    const frame = window.requestAnimationFrame(() => {
      const wrap = scheduleWrapRef.current;
      const head = wrap?.querySelector(".excel-date-head.selected-week");
      if (!wrap || !head) return;
      const wrapLeft = wrap.getBoundingClientRect().left;
      const fixedRight = [...wrap.querySelectorAll(".excel-month-row .excel-fixed-head")]
        .filter((cell) => cell.offsetWidth && getComputedStyle(cell).position === "sticky")
        .reduce((right, cell) => Math.max(right, cell.getBoundingClientRect().right - wrapLeft), 0);
      const weekLeft = head.getBoundingClientRect().left - wrapLeft + wrap.scrollLeft;
      wrap.scrollTo({ left: Math.max(0, weekLeft - fixedRight), behavior: "auto" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [displayWeeks, selectedWeekKey]);

  useEffect(() => {
    if (!isFullscreen) return;
    function handleKeyDown(e) {
      // An open side panel or dialog closes first; the next Esc leaves full screen.
      if (e.key === "Escape" && !document.querySelector(".maintenance-modal-backdrop, .ad-backdrop")) setIsFullscreen(false);
    }
    document.addEventListener("keydown", handleKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [isFullscreen]);

  const totalCols = 4 + displayWeeks.length;

  if (!weeks.length) {
    return <p className="finance-empty">No annual schedule data available.</p>;
  }

  const legendChips = [
    <span key="upcoming" className="excel-legend-status"><i className="excel-legend-sample" />Planned</span>,
    <span key="completed" className="excel-legend-status"><i className="excel-legend-sample completed" />Done</span>,
    <span key="forecast" className="excel-legend-status"><i className="excel-legend-sample forecast" />Forecast</span>,
    <span key="missed" className="excel-legend-status" style={{ color: "#C62828", fontWeight: 700 }}>! Missed</span>,
    <span key="divider" className="excel-legend-divider" aria-hidden="true" />,
    ...Object.entries(EVENT_COLORS).map(([code, { bg, label }]) => (
      <span key={code} className="excel-legend-chip" style={{ "--chip-accent": bg }}><i /><strong>{code}</strong>{label !== code && <span>{asLabel(label)}</span>}</span>
    ))
  ];

  const scheduleContent = (
    <div className={`excel-schedule-view${isFullscreen ? " is-fullscreen" : ""}`}>
      <div className="schedule-search-bar">
        <div className="schedule-search-field">
          <input
            className="af-input"
            placeholder="Search reg number, trailer, make/model, fleet code, or company..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          {search && (
            <span className="schedule-search-count">
              {filteredRows.length} of {allRows.length} Vehicles
            </span>
          )}
          <select
            className="af-select schedule-week-select"
            value={selectedWeekKey}
            onChange={(event) => setSelectedWeekKey(event.target.value)}
            aria-label="Jump to week"
          >
            {displayWeeks.map((week) => (
              <option key={week.key} value={week.key}>
                {asLabel(week.label)} · {formatWeekStart(week.startRaw)}
              </option>
            ))}
          </select>
          <button
            className="header-action-button"
            type="button"
            onClick={() => setIsFullscreen((current) => !current)}
          >
            {isFullscreen ? "✕ Exit Full Screen" : "⛶ Full Screen"}
          </button>
        </div>
        <div className="schedule-legend-chips" aria-label="Maintenance schedule legend">
          {legendChips}
        </div>
      </div>
      {selectedWeek && (
        <div className="schedule-week-summary">
          <div>
            <strong>{asLabel(selectedWeek.label)} · {selectedWeek.range}</strong>
            <span>{selectedWeekItems.length} Maintenance Item{selectedWeekItems.length === 1 ? "" : "s"}</span>
          </div>
          <div className={`schedule-week-summary-list${showAllWeekItems ? " expanded" : ""}`}>
            {selectedWeekItems.slice(0, showAllWeekItems ? selectedWeekItems.length : 10).map((item, index) => {
              const isForecast = item.kind === "forecast";
              // Same colours as the table: green for done, red for overdue, amber for due soon.
              const tone = item.kind === "completed" ? " completed"
                : isForecast ? "" : chipUrgency(daysFromToday(item.dueDateRaw));
              return (
                <button
                  key={`${item.id}-${item.rowAssetType}`}
                  className={`schedule-week-summary-item${isForecast ? " forecast" : ""}${tone}${index >= 3 ? " extra" : ""}`}
                  type="button"
                  title={isForecast ? "12-month planning forecast (not a live job)" : undefined}
                  aria-disabled={isForecast || undefined}
                  onClick={() => {
                    if (isForecast) return;
                    onOpenVehicle({
                      vehicleId: item.vehicleId,
                      assetType: item.rowAssetType === "Trailer" ? "trailer" : "vehicle"
                    }, item.rowAssetType === "Trailer" ? "trailer" : "vehicle", item.type, item.scheduledDateRaw || item.dueDateRaw, item.kind, item.jobId);
                  }}
                >
                  <span className="schedule-week-summary-code">{isForecast ? `~ ${item.code}` : item.code}</span>
                  <strong>{item.rowFleetCode || item.rowVehicle}</strong>
                  <small>{item.rowVehicle} · {asLabel(item.type)} · {item.dueDate}</small>
                </button>
              );
            })}
            {selectedWeekItems.length === 0 && <span className="schedule-week-empty">No maintenance items in this week.</span>}
            {!showAllWeekItems && selectedWeekItems.length > 10 && <span className="schedule-week-more">+{selectedWeekItems.length - 10} more in table</span>}
            {selectedWeekItems.length > 3 && (
              <button type="button" className="schedule-week-show-all" onClick={() => setShowAllWeekItems((open) => !open)}>
                {showAllWeekItems ? "Show Less" : `Show All (${selectedWeekItems.length})`}
              </button>
            )}
          </div>
        </div>
      )}
    <div className="excel-schedule-wrap" ref={scheduleWrapRef}>
      <table
        className="excel-schedule-table"
        style={{ width: `calc(var(--excel-reg-col) + var(--excel-fleet-code-col) + var(--excel-freq-col) + var(--excel-make-col) + ${displayWeeks.length * 84}px)` }}
      >
        <colgroup>
          <col className="excel-reg-col" />
          <col className="excel-fleet-code-col" />
          <col className="excel-freq-col" />
          <col className="excel-make-col" />
          {displayWeeks.map((week) => (
            <col className="excel-week-col" key={`col-${week.key}`} />
          ))}
        </colgroup>
        <thead>
          <tr className="excel-month-row">
            <th className="excel-fixed-head" rowSpan={2}>Reg</th>
            <th className="excel-fixed-head" rowSpan={2}>Fleet Code</th>
            <th className="excel-fixed-head" rowSpan={2}>Frequency</th>
            <th className="excel-fixed-head" rowSpan={2}>Make</th>
            {monthGroups.map((group) => (
              <th key={group.key} colSpan={group.count} className="excel-month-head">
                {group.month} {group.year}
              </th>
            ))}
          </tr>
          <tr className="excel-date-row">
            {displayWeeks.map((week) => (
              <th
                key={week.key}
                className={`excel-date-head${week.key === selectedWeekKey ? " selected-week" : ""}`}
                title="Week Commencing (Monday)"
              >
                <span>{formatWeekStart(week.startRaw)}</span>
                <small>{asLabel(week.label || `WK${isoWeekNumber(week.startRaw || week.key)}`)}</small>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {companies.map(([company, rows]) => (
            <React.Fragment key={`co-${company}`}>
              <tr className="excel-company-row">
                <td colSpan={4} className="excel-company-cell excel-company-label-cell">
                  {company} <span>· {rows.length} {rows.length === 1 ? "asset" : "assets"}</span>
                </td>
                <td colSpan={displayWeeks.length} className="excel-company-cell" aria-hidden="true" />
              </tr>
              {rows.map((row, rowIndex) => {
                const assetType = row.assetType === "trailer" ? "trailer" : "vehicle";
                const isFirstTrailer = assetType === "trailer" && rows[rowIndex - 1]?.assetType !== "trailer";
                return (
                <tr
                  key={`${assetType}-${row.vehicleId}`}
                  className={`excel-vehicle-row${isFirstTrailer ? " excel-trailer-start" : ""}`}
                >
                  <td className="excel-reg-cell" onClick={() => onOpenVehicle(row, assetType)} title="Click to open vehicle details">
                    <strong>{row.vehicle}</strong>
                  </td>
                  <td className="excel-fleet-code-cell" onClick={() => onOpenVehicle(row, assetType)}>{row.fleetCode}</td>
                  <td className="excel-freq-cell" onClick={() => onOpenVehicle(row, assetType)}>{String(row.inspectionFrequency || "").toLowerCase()}</td>
                  <td className="excel-make-cell" onClick={() => onOpenVehicle(row, assetType)}>{row.make}</td>
                  {displayWeeks.map((week) => {
                    const ownEvents = (row.events || []).filter((ev) => eventBelongsToWeek(ev, week));
                    const carried = week.key === currentWeekKey ? carriedOverdue(row.events, displayWeeks[0]?.startRaw) : [];
                    const events = overdueFirst(groupCompletedByDate(uniqueWeekEvents([...carried, ...ownEvents])));
                    return (
                      <td
                        key={`${row.vehicleId}-${week.key}`}
                        className={`excel-event-cell${week.key === selectedWeekKey ? " selected-week" : ""}`}
                        onClick={() => onOpenVehicle(row, assetType)}
                        title="Click to open vehicle details"
                      >
                        {events.slice(0, 1).map((ev) => {
                          if (ev.kind === "completed-group") {
                            const actualDateRaw = ev.completedDateRaw || ev.dueDateRaw;
                            const day = actualDateRaw?.slice(8, 10);
                            const mon = actualDateRaw?.slice(5, 7);
                            const codes = ev.items.map((item) => item.code).join("+");
                            const paperclip = ev.items.some((item) => item.hasAttachment) ? " 📎" : "";
                            const label = `${ev.sameDate ? `✓ ${codes} ${day}/${mon}` : `✓ ${codes}`}${paperclip}`;
                            return (
                              <button
                                key={ev.id}
                                className="excel-event-chip completed"
                                title="Click to open vehicle details"
                                onMouseEnter={(e) => {
                                  clearTimeout(popoverTimer.current);
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setPopover({ group: ev.items, x: rect.left + rect.width / 2, y: rect.top - 8 });
                                }}
                                onMouseLeave={() => {
                                  popoverTimer.current = setTimeout(() => setPopover(null), 150);
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPopover(null);
                                  onOpenVehicle(row, assetType);
                                }}
                              >
                                {asLabel(label)}
                              </button>
                            );
                          }
                          if (ev.kind === "vor") {
                            return (
                              <button
                                key={ev.id}
                                className="excel-event-chip vor"
                                title="Click to open vehicle details"
                                onMouseEnter={(e) => {
                                  clearTimeout(popoverTimer.current);
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setPopover({ vor: ev, x: rect.left + rect.width / 2, y: rect.top - 8 });
                                }}
                                onMouseLeave={() => {
                                  popoverTimer.current = setTimeout(() => setPopover(null), 150);
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPopover(null);
                                  onOpenVehicle(row, assetType);
                                }}
                              >
                                VOR
                              </button>
                            );
                          }
                          const isCompleted = ev.kind === "completed";
                          const isForecast = ev.kind === "forecast";
                          const isMissed = ev.kind === "missed";
                          const accent = (EVENT_COLORS[ev.code] || EVENT_COLORS.SRV).bg;
                          const urgency = isCompleted || isForecast ? "" : chipUrgency(daysFromToday(ev.dueDateRaw));
                          const chipDateRaw = isCompleted ? (ev.completedDateRaw || ev.dueDateRaw) : ev.dueDateRaw;
                          const day = chipDateRaw?.slice(8, 10);
                          const mon = chipDateRaw?.slice(5, 7);
                          return (
                            <button
                              key={ev.id}
                              className={`excel-event-chip${isCompleted ? " completed" : ""}${isForecast ? " forecast" : ""}${urgency}${ev.carried ? " carried" : ""}`}
                              data-missed={isMissed || undefined}
                              style={{ "--chip-accent": accent }}
                              title={isCompleted
                                ? undefined
                                : isForecast
                                  ? `${ev.type} · ${ev.dueDate} · 12-month planning forecast — Click to open vehicle details`
                                  : ev.carried
                                    ? `${ev.type} · overdue since ${ev.dueDate} · not done yet — Click to record it`
                                  : isMissed
                                    ? `${ev.type} · ${ev.dueDate} · MISSED (not done) — Click to record it`
                                    : `${ev.type} · ${ev.dueDate} · ${ev.dueLabel} — Click to mark done or attach document`}
                              onMouseEnter={isCompleted ? (e) => {
                                clearTimeout(popoverTimer.current);
                                const rect = e.currentTarget.getBoundingClientRect();
                                setPopover({ ev, x: rect.left + rect.width / 2, y: rect.top - 8 });
                              } : undefined}
                              onMouseLeave={isCompleted ? () => {
                                popoverTimer.current = setTimeout(() => setPopover(null), 150);
                              } : undefined}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (isForecast) {
                                  onOpenVehicle(row, assetType);
                                  return;
                                }
                                onOpenVehicle(
                                  row,
                                  assetType,
                                  ev.type,
                                  ev.scheduledDateRaw || ev.dueDateRaw,
                                  isMissed ? "upcoming" : ev.kind || "upcoming",
                                  ev.jobId
                                );
                              }}
                            >
                              {isCompleted
                                ? `✓ ${ev.code} ${day}/${mon}${ev.hasAttachment ? " 📎" : ""}`
                                : `${ev.code} ${day}/${mon}`}
                            </button>
                          );
                        })}
                        {/* One row height for every truck (tester review): a week with more than one item
                            shows the first and "+N"; the rest are in the tooltip and on the vehicle page. */}
                        {events.length > 1 && (
                          <button
                            type="button"
                            className="excel-event-more"
                            title={events.slice(1).map((ev) => (ev.kind === "completed-group" ? ev.items.map((item) => item.type || item.code).join(", ") : ev.type || ev.code || "VOR")).join(" · ")}
                            onClick={(e) => { e.stopPropagation(); onOpenVehicle(row, assetType); }}
                          >
                            +{events.length - 1}
                          </button>
                        )}
                      </td>
                    );
                  })}
                </tr>
                );
              })}
            </React.Fragment>
          ))}
          {companies.length === 0 && (
            <tr>
              <td colSpan={totalCols} className="finance-empty">{search.trim() && allRows.length ? "No vehicle matches your search." : "No vehicles found. Add vehicles to see the annual schedule."}</td>
            </tr>
          )}
        </tbody>
      </table>
    </div>

    {/* Completed event popover */}
    {popover && (
      <div
        className="completed-chip-popover"
        style={{ left: popover.x, top: popover.y }}
        onMouseEnter={() => clearTimeout(popoverTimer.current)}
        onMouseLeave={() => { popoverTimer.current = setTimeout(() => setPopover(null), 150); }}
      >
        {popover.group ? (
          <>
            <div className="ccp-header">
              <strong className="ccp-title">{popover.group.length} items completed this week</strong>
            </div>
            {popover.group.map((ev) => (
              <div className="ccp-group-item" key={ev.id}>
                <div className="ccp-row">
                  <span className="ccp-badge" style={{ background: EVENT_COLORS[ev.code]?.bg || "#1A7F37" }}>
                    {ev.code}
                  </span>
                  <span className="ccp-value">{ev.type}</span>
                </div>
                <div className="ccp-row">
                  <span className="ccp-label">Done</span>
                  <span className="ccp-value">{ev.completedDate || ev.dueDate}</span>
                </div>
                <div className="ccp-row">
                  <span className="ccp-label">Next Due</span>
                  <span className="ccp-value">{ev.nextDueDate || "-"}</span>
                </div>
                <button
                  className="vehicle-detail-item-doc-link"
                  type="button"
                  onClick={() => {
                    if (ev.hasAttachment) {
                      openJobAttachment(ev.jobId);
                      return;
                    }
                    const assetType = ev.assetType === "trailer" ? "trailer" : "vehicle";
                    onOpenVehicle({ vehicleId: ev.vehicleId, assetType }, assetType, ev.type, ev.scheduledDateRaw || ev.dueDateRaw, "completed", ev.jobId);
                  }}
                >
                  {ev.hasAttachment ? `View Paperwork${ev.billNumber ? ` · ${ev.billNumber}` : ""}` : "Attach Paperwork"}
                </button>
                {ev.completionNotes && !isGeneratedMaintenanceNote(ev.completionNotes) && (
                  <p className="ccp-notes-text">{ev.completionNotes}</p>
                )}
              </div>
            ))}
          </>
        ) : popover.vor ? (
          <>
            <div className="ccp-header">
              <span className="ccp-badge" style={{ background: EVENT_COLORS.VOR.bg, color: EVENT_COLORS.VOR.text }}>
                VOR
              </span>
              <strong className="ccp-title">{popover.vor.vehicle} · Off Road</strong>
            </div>
            <div className="ccp-row">
              <span className="ccp-label">Since</span>
              <span className="ccp-value">{popover.vor.vorSince}</span>
            </div>
            <div className="ccp-row">
              <span className="ccp-label">Expected Back</span>
              <span className="ccp-value">{popover.vor.vorTill}</span>
            </div>
            <div className="ccp-notes">
              <span className="ccp-label">Reason</span>
              <p className="ccp-notes-text">{popover.vor.reason}</p>
            </div>
          </>
        ) : (
          <>
            <div className="ccp-header">
              <span className="ccp-badge" style={{ background: EVENT_COLORS[popover.ev.code]?.bg || "#1A7F37" }}>
                {popover.ev.code}
              </span>
              <strong className="ccp-title">{popover.ev.type}</strong>
            </div>
            <div className="ccp-row">
              <span className="ccp-label">Done</span>
              <span className="ccp-value">{popover.ev.completedDate || popover.ev.dueDate}</span>
            </div>
            <div className="ccp-row">
              <span className="ccp-label">Next Due</span>
              <span className="ccp-value">{popover.ev.nextDueDate || "-"}</span>
            </div>
            <button
              className="vehicle-detail-item-doc-link"
              type="button"
              onClick={() => {
                if (popover.ev.hasAttachment) {
                  openJobAttachment(popover.ev.jobId);
                  return;
                }
                const assetType = popover.ev.assetType === "trailer" ? "trailer" : "vehicle";
                onOpenVehicle(
                  { vehicleId: popover.ev.vehicleId, assetType },
                  assetType,
                  popover.ev.type,
                  popover.ev.scheduledDateRaw || popover.ev.dueDateRaw,
                  "completed",
                  popover.ev.jobId
                );
              }}
            >
              {popover.ev.hasAttachment
                ? `View Paperwork${popover.ev.billNumber ? ` · ${popover.ev.billNumber}` : ""}`
                : "Attach Paperwork"}
            </button>
            {popover.ev.completionNotes && !isGeneratedMaintenanceNote(popover.ev.completionNotes) && (
              <div className="ccp-notes">
                <span className="ccp-label">Notes</span>
                <p className="ccp-notes-text">{popover.ev.completionNotes}</p>
              </div>
            )}
          </>
        )}
        <div className="ccp-arrow" />
      </div>
    )}
    </div>
  );

  // Rendered via a portal to document.body so the fullscreen overlay isn't
  // clipped by ancestor containers using backdrop-filter/transform, which
  // create their own containing block and break position: fixed.
  return isFullscreen ? createPortal(scheduleContent, document.body) : scheduleContent;
}

function MaintenanceDocuments({ documents, loading, onOpenJob }) {
  const [type, setType] = useState("");
  const [assetType, setAssetType] = useState("");
  const [search, setSearch] = useState("");
  const types = [...new Set([...allMaintenanceItems.map((item) => item.value), ...documents.map((doc) => doc.serviceType)])].filter(Boolean);
  const filtered = filterMaintenanceDocuments(documents, type, assetType, search);
  return (
    <article className="content-card maintenance-documents-vault">
      <div className="section-head">
        <div><span className="card-label">Documents Vault</span><h2>All Vehicle & Trailer Papers</h2></div>
        <StatusPill tone="neutral">{filtered.length} of {documents.length} Records</StatusPill>
      </div>
      <div className="maintenance-form-grid">
        <Field label="Document Type">
          <select className="af-select" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All Document Types</option>
            {types.map((value) => <option key={value} value={value}>{asLabel(value)}</option>)}
          </select>
        </Field>
        <Field label="Asset Type">
          <select className="af-select" value={assetType} onChange={(e) => setAssetType(e.target.value)}>
            <option value="">All Vehicles & Trailers</option>
            <option value="vehicle">Vehicles</option><option value="trailer">Trailers / Trolleys</option>
          </select>
        </Field>
        <Field label="Search Papers">
          <input className="af-input" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Registration, fleet code or bill number" />
        </Field>
      </div>
      <p className="maintenance-documents-help">Submission times use UK time. Week numbers run Monday–Sunday (ISO weeks).</p>
      <div className="maintenance-compliance-list">
        {filtered.map((doc) => {
          const submitted = documentSubmission(doc.documentSubmittedAtRaw);
          return (
            <div className="maintenance-document-card" key={doc.id}>
              {doc.hasAttachment && <MaintenanceDocumentThumbnail
                documentId={doc.id}
                source={doc.source}
                version={doc.documentSubmittedAtRaw}
                label={`${doc.vehicle || doc.fleetCode || doc.jobNumber} · ${doc.serviceType}`}
                onOpen={() => openVaultAttachment(doc)}
              />}
              <div className="maintenance-document-details">
                <strong>{doc.vehicle || doc.fleetCode || doc.jobNumber} · {doc.serviceType}</strong>
                <span>{doc.assetType === "trailer" ? "Trailer" : "Vehicle"}{doc.fleetCode ? ` · ${doc.fleetCode}` : ""}</span>
                <div className="maintenance-document-facts">
                  <span><b>Service Date</b>{doc.serviceDate || "Not Recorded"}</span>
                  <span><b>Bill Number</b>{doc.billNumber && doc.billNumber !== "-" ? doc.billNumber : "Not Recorded"}</span>
                  <span><b>Bill Date</b>{doc.billDate && doc.billDate !== "-" ? doc.billDate : "Not Recorded"}</span>
                  <span><b>Bill Amount</b>{doc.billAmount && doc.billAmount !== "-" ? doc.billAmount : "Not Recorded"}</span>
                </div>
                <p>{submitted ? `Submitted: ${submitted.dateTime} · ${submitted.weekLabel}` : doc.hasAttachment ? "Submission date, time & week not recorded for this older paper." : "No attachment uploaded."}</p>
              <div className="finance-row-actions">
                {doc.hasAttachment && <button className="header-action-button primary" type="button" onClick={() => openVaultAttachment(doc)}>View Paper</button>}
                {doc.source === "maintenance_job" && (
                  <button className="header-action-button" type="button" onClick={() => onOpenJob(doc.id)}>Job Details</button>
                )}
              </div>
              </div>
            </div>
          );
        })}
        {!loading && filtered.length === 0 && <p className="finance-empty">{documents.length ? "No papers match these filters." : "Papers will appear here after upload."}</p>}
      </div>
    </article>
  );
}

// Fleet Checks (tester review): one row per truck or trailer with only what is due, overdue or due soon.
// Before: a card of 7 boxes per vehicle (10,304px on a phone for 8 vehicles) plus a second PMI list that
// repeated the safety inspection. "Show All" brings back the vehicles with nothing due.
const DUE_ORDER = { danger: 0, warning: 1 };
function FleetChecks({ profiles, loading, onOpen }) {
  const [showAll, setShowAll] = useState(false);
  const rows = profiles.map((profile) => {
    const due = (profile.items || [])
      .filter((item) => item.tone === "danger" || item.tone === "warning")
      .sort((a, b) => DUE_ORDER[a.tone] - DUE_ORDER[b.tone] || (a.daysLeft ?? 0) - (b.daysLeft ?? 0));
    return { profile, due };
  });
  const dueRows = rows.filter((row) => row.due.length);
  const shown = (showAll ? rows : dueRows)
    .slice()
    .sort((a, b) => (a.due[0] ? DUE_ORDER[a.due[0].tone] : 9) - (b.due[0] ? DUE_ORDER[b.due[0].tone] : 9) || String(a.profile.vehicle).localeCompare(String(b.profile.vehicle)));
  return (
    <section className="content-card fleet-checks">
      <div className="section-head">
        <div>
          <h2>Fleet Checks</h2>
          <p className="finance-empty">{dueRows.length} of {rows.length} {rows.length === 1 ? "vehicle has" : "vehicles have"} something due within the due-soon days.</p>
        </div>
        <label className="fleet-checks-toggle">
          <input type="checkbox" checked={showAll} onChange={(event) => setShowAll(event.target.checked)} />
          <span>Show All Vehicles</span>
        </label>
      </div>
      {!loading && !shown.length && <p className="finance-empty">{rows.length ? "Nothing is due. Every check is in date." : "No vehicles yet."}</p>}
      {shown.length > 0 && (
        <ul className="fleet-checks-list">
          {shown.map(({ profile, due }) => (
            <li key={`${profile.assetType === "trailer" ? "t" : "v"}-${profile.vehicleId}`}>
              <button type="button" className="fleet-checks-asset" onClick={() => onOpen(profile)}>
                <strong>{profile.vehicle}</strong>
                <small>{[profile.assetType === "trailer" ? "Trailer" : profile.fleetCode, profile.currentKmLabel].filter((value) => value && !["-", "—"].includes(String(value).trim())).join(" · ")}</small>
              </button>
              <div className="fleet-checks-due">
                {due.length ? due.map((item) => (
                  <button type="button" key={item.type} className={`fleet-check-chip ${item.tone}`} onClick={() => onOpen(profile, item.type)} title={`${item.type}: ${item.nextDue} · ${item.dueLabel}`}>
                    <b>{asLabel(item.type)}</b>
                    <span>{item.type === "Full Service" && item.kmRemainingLabel !== "-" ? item.kmRemainingLabel : `${item.nextDue} · ${item.status}`}</span>
                  </button>
                )) : <span className="fleet-check-ok">All in date</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function AdminMaintenancePage() {
  const navigate = useNavigate();
  const loadRequestRef = useRef(0);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [activeView, setActiveView] = useState("annual");
  const tabsRef = useRef(null);
  // On a phone the tab row scrolls sideways: bring the chosen tab into view (also when the
  // "+ Add" menu switches tab, e.g. DVSA Inspection).
  useEffect(() => {
    const nav = tabsRef.current;
    const tab = nav?.querySelector("button.active");
    if (!nav || !tab || nav.scrollWidth <= nav.clientWidth) return;
    const left = nav.scrollLeft + tab.getBoundingClientRect().left - nav.getBoundingClientRect().left - (nav.clientWidth - tab.offsetWidth) / 2;
    nav.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
  }, [activeView]);
  const [newInspection, setNewInspection] = useState(0);
  const [showModal, setShowModal] = useState(false);
  const [editingJob, setEditingJob] = useState(null);
  const [drawerJob, setDrawerJob] = useState(null);
  const [modalForm, setModalForm] = useState(emptyJob);
  const [savingAction, setSavingAction] = useState("");
  const [vehicleDetailTarget, setVehicleDetailTarget] = useState(null);
  const [showBreakdownModal, setShowBreakdownModal] = useState(false);
  const [showExportModal, setShowExportModal] = useState(false);
  const [showVorModal, setShowVorModal] = useState(false);
  const [statPanel, setStatPanel] = useState(null);

  function load({ reconcile = false } = {}) {
    const requestId = loadRequestRef.current + 1;
    loadRequestRef.current = requestId;
    setLoading(true);
    if (reconcile) setSavingAction("fleet-refresh");
    const reconcileRequest = reconcile ? reconcileMaintenanceFleet() : Promise.resolve();
    return reconcileRequest
      // Intervals from Settings first; if they can't load, the built-in defaults stay.
      .then(() => getSettingsDefaults().then((res) => applyMaintenanceIntervals(res.data)).catch(() => {}))
      .then(() => getMaintenancePortal())
      .then((res) => {
        if (requestId !== loadRequestRef.current) return res.data;
        setData(res.data);
        setVehicleDetailTarget((current) => {
          if (!current?.completedJobId) return current;
          const completedJob = (res.data?.jobs || []).find((job) => Number(job.id) === Number(current.completedJobId));
          return completedJob
            ? { ...current, completedJob }
            : { ...current, preselectType: null, scheduledDueDate: "", selectionKind: "", completedJobId: null, completedJob: null };
        });
        setError("");
        return res.data;
      })
      .catch((err) => {
        if (requestId !== loadRequestRef.current) return;
        const msg = apiErrorMessage(err, "Could not load maintenance planner.");
        const detail = apiErrorMessage(err, "");
        setError(detail ? `${msg}: ${detail}` : msg);
      })
      .finally(() => {
        if (reconcile) {
          setSavingAction((current) => current === "fleet-refresh" ? "" : current);
        }
        if (requestId === loadRequestRef.current) {
          setLoading(false);
        }
      });
  }

  useEffect(() => {
    load();
  }, []);

  // Links from notifications and alerts: ?vehicle=ID / ?trailer=ID open that record,
  // ?defect=ID scrolls to that driver defect. Applied once, after the first load.
  const [searchParams, setSearchParams] = useSearchParams();
  const linkVehicle = searchParams.get("vehicle");
  const linkTrailer = searchParams.get("trailer");
  const linkDefect = searchParams.get("defect");
  const [focusDefectId, setFocusDefectId] = useState(null);
  useEffect(() => {
    if (!data || (!linkVehicle && !linkTrailer && !linkDefect)) return;
    if (linkVehicle || linkTrailer) {
      setVehicleDetailTarget({ vehicleId: Number(linkVehicle || linkTrailer), assetType: linkTrailer ? "trailer" : "vehicle" });
    }
    if (linkDefect) {
      setFocusDefectId(Number(linkDefect));
      requestAnimationFrame(() => document.getElementById(`mx-defect-${linkDefect}`)?.scrollIntoView({ behavior: "smooth", block: "center" }));
    }
    setSearchParams({}, { replace: true });
  }, [data, linkVehicle, linkTrailer, linkDefect, setSearchParams]);

  function openVehicleDetail(row, assetType = "vehicle", preselectType = null, scheduledDueDate = "", selectionKind = "", completedJobId = null) {
    const completedJob = completedJobId ? data?.jobs?.find((job) => Number(job.id) === Number(completedJobId)) : null;
    setVehicleDetailTarget({ vehicleId: row.vehicleId, assetType, preselectType, scheduledDueDate, selectionKind, completedJobId, completedJob });
  }

  function openEditJob(job) {
    setEditingJob(job);
    setModalForm(toJobForm(job));
    setShowModal(true);
  }

  async function handleComplete(job) {
    // One form instead of three browser prompts. Same rules as the server: final cost is optional but never
    // below parts + labour, and a job cannot be completed on a future date.
    const partsAndLabour = Number(job.partsCostGbp || 0) + Number(job.labourCostGbp || 0);
    const values = await formDialog({
      title: `Complete ${job.serviceType || "job"}${job.vehicle ? ` · ${job.vehicle}` : ""}`,
      confirmLabel: "Mark Completed",
      fields: [
        {
          name: "finalCost", label: "Final Cost", type: "money",
          defaultValue: job.finalCostGbp ?? "",
          min: partsAndLabour || undefined,
          hint: partsAndLabour
            ? `Parts + labour come to £${partsAndLabour.toFixed(2)}. Leave empty if the bill has not arrived yet.`
            : "Leave empty if the bill has not arrived yet."
        },
        { name: "serviceDate", label: "Date Completed", type: "date", required: true, defaultValue: job.serviceDateRaw || ukDateKey(), max: ukDateKey() },
        ...(job.serviceType === "Insurance" ? [{
          name: "expiryDate", label: "Policy Expiry Date", type: "date", required: true, defaultValue: job.certificateExpiryRaw || "",
          hint: "The end date printed on the new policy."
        }] : []),
        ...(job.defectId ? [{
          name: "repairedBy", label: "Repaired By", required: true, minLength: 2, placeholder: "Mechanic or garage name",
          defaultValue: [job.assignedMechanic, job.garageName].find((name) => name && !["-", "—"].includes(name)) || ""
        }] : []),
        { name: "completionNotes", label: job.defectId ? "Repair Done" : "Completion Notes", type: "textarea", required: Boolean(job.defectId), minLength: job.defectId ? 5 : 0, defaultValue: job.completionNotes === "-" ? "" : job.completionNotes || "", placeholder: "What was done, parts fitted, advisories" }
      ]
    });
    if (!values) return;
    const { finalCost, serviceDate, completionNotes, repairedBy, expiryDate } = values;
    setSavingAction(job.id);
    try {
      await completeMaintenanceJob(job.id, {
        final_cost_gbp: finalCost,
        service_date: serviceDate,
        expiry_date: expiryDate,
        completed_mileage_km: job.completedMileageKm,
        next_due_mileage_km: job.nextDueMileageKm,
        bill_amount_gbp: job.billAmountGbp,
        completion_notes: completionNotes,
        repaired_by: repairedBy
      });
      await load();
      setDrawerJob(null);
    } catch (err) {
      setError(apiErrorMessage(err, "Could not complete job."));
    } finally {
      setSavingAction("");
    }
  }

  async function repairFromDefect(defect) {
    setSavingAction(`defect-${defect.id}`);
    try {
      await createJobFromDefect(defect.id, { service_type: defect.defectType });
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not create repair job."));
    } finally {
      setSavingAction("");
    }
  }

  async function handleBillStatus(job, billStatus, billPaymentStatus) {
    setSavingAction(`bill-${job.id}`);
    try {
      await updateMaintenanceBill(job.id, { bill_status: billStatus, bill_payment_status: billPaymentStatus });
      await load();
      setDrawerJob((current) => current?.id === job.id ? null : current);
    } catch (err) {
      setError(apiErrorMessage(err, "Could not update bill status."));
    } finally {
      setSavingAction("");
    }
  }

  async function handleDefectWorkflow(defect, workflowStatus) {
    const repair = ["fixed", "verified"].includes(workflowStatus) ? await askRepairDetails(defect.defectType) : {};
    if (!repair) return;
    setSavingAction(`defect-flow-${defect.id}`);
    try {
      await updateDefectWorkflow(defect.id, { workflow_status: workflowStatus, ...repair });
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not update defect workflow."));
    } finally {
      setSavingAction("");
    }
  }

  async function handleMarkBackOnRoad(row) {
    if (!(await confirmDialog({ title: `Put ${row.registrationNumber} Back on the Road?`, message: "It becomes available for dispatch again, if all its legal checks pass.", confirmLabel: "Back on Road" }))) return;
    const assetType = row.assetType === "trailer" ? "trailer" : "vehicle";
    setSavingAction(`vor-${row.id}`);
    try {
      await setVorStatus({ asset_id: `${assetType}:${row.id}`, on_road: true });
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not mark vehicle back on road."));
    } finally {
      setSavingAction("");
    }
  }

  const findStat = (items, label) => (items || []).find((item) => item.label === label);
  const notRoadLegalItems = findStat(data?.stats, "Not road-legal")?.items || [];
  const offRoadItems = (data?.plannerRows || []).filter((row) => ["maintenance", "stopped"].includes(row.status));
  // This page counts trucks and trailers together; Overview and Vehicles count trucks only. Say which.
  const splitByType = (items) => {
    const trailers = items.filter((item) => item.assetType === "trailer").length;
    const trucks = items.length - trailers;
    if (!items.length) return "";
    return `${trucks} truck${trucks === 1 ? "" : "s"} · ${trailers} trailer${trailers === 1 ? "" : "s"}`;
  };
  const primaryCards = [
    {
      key: "offroad",
      label: "Off Road",
      value: offRoadItems.length,
      split: splitByType(offRoadItems),
      note: "Unavailable because of maintenance or stopped status",
      tone: offRoadItems.length > 0 ? "danger" : "success"
    },
    {
      key: "notlegal",
      label: "Not Road-Legal",
      value: notRoadLegalItems.length,
      split: splitByType(notRoadLegalItems),
      note: "Not off road, but must not be dispatched: MOT, insurance, road tax, PMI or serious defect",
      tone: notRoadLegalItems.length > 0 ? "danger" : "success"
    }
  ];

  // One row of tabs (tester review: no tabs inside tabs). Daily work first, then the DVSA records.
  const maintenanceViews = [
    { id: "annual", label: "Annual Schedule", group: "daily" },
    { id: "fleet", label: "Fleet Checks", group: "daily" },
    { id: "assets", label: "Parts & Tyres", group: "daily" },
    { id: "inspections", label: "Inspections", group: "dvsa" },
    { id: "mot", label: "MOT", group: "dvsa" },
    { id: "controls", label: "Controls & Audit", group: "dvsa" },
    { id: "records", label: "History & Docs", group: "dvsa" }
  ];

  return (
    <AdminWorkspaceLayout
      badge={data?.header?.badge || "Maintenance Planner"}
      title="Maintenance"
      description={data?.header?.description || "Plan services, inspections, defects, and workshop work from live fleet data."}
      highlights={[]}
      hideHeaderIntro
      className="maintenance-page-shell"
    >
      <div className="maintenance-command-bar">
        <section className="maintenance-summary-grid" aria-label="Maintenance summary">
          {primaryCards.map((card) => (
            <article
              className={`maintenance-summary-card clickable ${card.tone}${statPanel === card.key ? " active" : ""}`}
              key={card.label}
              role="button"
              tabIndex={0}
              onClick={() => setStatPanel((current) => current === card.key ? null : card.key)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setStatPanel((current) => current === card.key ? null : card.key);
                }
              }}
            >
              <span>{asLabel(card.label)}</span>
              <strong>{card.value}</strong>
              {card.split && <small className="maintenance-summary-split">{card.split}</small>}
              <p>{card.note}</p>
            </article>
          ))}
        </section>
      </div>
      {/* Title line: More, then one blue "+ Add" with a menu (tester review: six buttons became two). */}
      <TitleActions>
        <MoreMenu items={[
          { label: savingAction === "fleet-refresh" ? "Refreshing..." : "Refresh", disabled: savingAction === "fleet-refresh", onClick: () => load({ reconcile: true }) },
          { label: "Export Schedule", onClick: () => setShowExportModal(true) },
          { label: "Vehicle Register", onClick: () => navigate("/admin/vehicles") }
        ]} />
        <MoreMenu label="+ Add" className="af-submit-btn" items={[
          { label: "Maintenance Job", onClick: () => { setEditingJob(null); setModalForm(emptyJob); setShowModal(true); } },
          { label: "Breakdown or Defect", danger: true, onClick: () => setShowBreakdownModal(true) },
          { label: "Off Road (VOR)", onClick: () => setShowVorModal(true) },
          { label: "DVSA Inspection", onClick: () => { setActiveView("inspections"); setNewInspection((count) => count + 1); } },
          { label: "MOT Result", onClick: () => setActiveView("mot") }
        ]} />
      </TitleActions>

      {statPanel && (
        <div className="maintenance-stat-panel">
          <div className="section-head">
            <h3>{statPanel === "notlegal" ? "Not Road-Legal" : "Off Road Vehicles"}</h3>
            <PopupClose onClick={() => setStatPanel(null)} />
          </div>
          <div className="maintenance-stat-panel-list">
            {statPanel === "offroad" && (
              <>
                {offRoadItems.map((row) => {
                  const overdueDays = row.vorTillRaw ? -daysFromToday(row.vorTillRaw) : null;
                  const isOverdue = overdueDays !== null && overdueDays > 0;
                  return (
                    <div
                      key={`vor-${row.assetType || "vehicle"}-${row.id}`}
                      className="maintenance-stat-panel-item"
                      role="button"
                      tabIndex={0}
                      onClick={() => openVehicleDetail({ vehicleId: row.id }, row.assetType === "trailer" ? "trailer" : "vehicle")}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openVehicleDetail({ vehicleId: row.id }, row.assetType === "trailer" ? "trailer" : "vehicle");
                        }
                      }}
                    >
                      <strong>{row.registrationNumber}</strong>
                      <span>{row.fleetCode}</span>
                      <p>
                        {row.vorReason || "No VOR reason on file"}
                        {row.vorSince ? ` · since ${row.vorSince}` : ""}
                        {row.vorTill ? ` → ${row.vorTill}` : ""}
                      </p>
                      {isOverdue && (
                        <p className="maintenance-vor-overdue">
                          Overdue by {overdueDays} day{overdueDays === 1 ? "" : "s"} — expected back {row.vorTill}
                        </p>
                      )}
                      <button
                        type="button"
                        className="vehicle-detail-item-doc-link"
                        disabled={savingAction === `vor-${row.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleMarkBackOnRoad(row);
                        }}
                      >
                        {savingAction === `vor-${row.id}` ? "Saving..." : "Mark Back on Road"}
                      </button>
                    </div>
                  );
                })}
                {offRoadItems.length === 0 && <p className="finance-empty">No vehicles off road.</p>}
              </>
            )}
            {statPanel === "notlegal" && (
              <>
                {notRoadLegalItems.map((item) => (
                  <div
                    key={`legal-${item.assetType}-${item.id}`}
                    className="maintenance-stat-panel-item"
                    role="button"
                    tabIndex={0}
                    onClick={() => openVehicleDetail({ vehicleId: item.id }, item.assetType)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        openVehicleDetail({ vehicleId: item.id }, item.assetType);
                      }
                    }}
                  >
                    <strong>{item.registration}</strong>
                    <span>{item.assetType === "trailer" ? "Trailer" : "Truck"}</span>
                    <p className="maintenance-vor-overdue">{item.reasons.join(" · ")}</p>
                  </div>
                ))}
                {notRoadLegalItems.length === 0 && <p className="finance-empty">Every truck and trailer is road-legal.</p>}
              </>
            )}
          </div>
        </div>
      )}

      <StateNotice loading={loading} error={error} />

      <nav className="maintenance-view-tabs" aria-label="Maintenance views" ref={tabsRef}>
        {maintenanceViews.map((view, index) => (
          <Fragment key={view.id}>
            {view.group !== maintenanceViews[index - 1]?.group && (
              <span className="maintenance-tab-group">{view.group === "daily" ? "Daily Work" : "DVSA Records"}</span>
            )}
            <button
              className={activeView === view.id ? "active" : ""}
              type="button"
              aria-pressed={activeView === view.id}
              onClick={() => setActiveView(view.id)}
            >
              {asLabel(view.label)}
            </button>
          </Fragment>
        ))}
      </nav>

      {activeView === "annual" && (
      <section className="content-card excel-schedule-card">
        <ExcelScheduleView data={data} onOpenVehicle={openVehicleDetail} />
      </section>
      )}

      {activeView === "fleet" && (
        <FleetChecks
          profiles={data?.vehicleProfiles || []}
          loading={loading}
          onOpen={(profile, type) => openVehicleDetail(profile, profile.assetType === "trailer" ? "trailer" : "vehicle", type)}
        />
      )}

      {["inspections", "mot", "controls"].includes(activeView) && <MaintenanceCompliancePanel section={activeView} newInspection={newInspection} />}


      {activeView === "records" && (
      <section className="content-grid">
        <MaintenanceDocuments
          documents={data?.documentsVault || []}
          loading={loading}
          onOpenJob={(id) => setDrawerJob((data?.jobs || []).find((job) => job.id === id))}
        />
      </section>
      )}

      {activeView === "records" && (
      <section className="mx-records">
        <div className="mx-records-col">
          <article className="content-card mx-records-card">
            <header className="mx-records-head">
              <h2>Maintenance Cost by Vehicle</h2>
              <span className="mx-records-meta">Recorded Cost and Open Estimates</span>
            </header>
            {(data?.costByVehicle || []).length > 0 ? (
              <div className="mx-records-table-shell">
                <table className="mx-records-table">
                  <thead>
                    <tr>
                      <th>Vehicle</th>
                      <th className="num">Completed</th>
                      <th className="num">Open</th>
                      <th className="num">Recorded Cost</th>
                      <th className="num">Open Estimate</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data?.costByVehicle || []).slice(0, 8).map((item) => (
                      <tr key={item.assetId || item.vehicle}>
                        <td>
                          <strong>{item.vehicle}</strong>
                          <small>{item.assetType === "trailer" ? "Trailer" : "Vehicle"}</small>
                        </td>
                        <td className="num">{item.completedJobs}</td>
                        <td className="num">{item.openJobs}</td>
                        <td className="num">
                          <span className={Number(item.actual || 0) ? "" : "mx-muted"}>{item.amountLabel}</span>
                          {item.unpricedJobs > 0 && <small className="mx-warn">{item.unpricedJobs} Without a Cost</small>}
                        </td>
                        <td className="num"><span className={Number(item.estimated || 0) ? "" : "mx-muted"}>{item.estimatedLabel}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              !loading && <p className="mx-records-empty">Costs appear here once jobs are added or completed.</p>
            )}
            {(data?.costByVehicle || []).length > 0 && (data?.costByVehicle || []).every((item) => !Number(item.actual || 0) && !Number(item.estimated || 0)) && (
              <p className="mx-records-hint">No costs recorded yet. Add the bill amount when completing a job to see spend here.</p>
            )}
          </article>

          <article className="content-card mx-records-card">
            <header className="mx-records-head">
              <h2>Defects, Vendors and Running Cost</h2>
            </header>
            <div className="mx-insights">
              <div>
                <h3>Repeated Defects</h3>
                {(data?.analytics?.repeatedDefects || []).length
                  ? (data.analytics.repeatedDefects).map((item) => <p key={item.type}><strong>{asLabel(item.type)}</strong><span>{item.count}×</span></p>)
                  : <p className="mx-muted">None Repeated</p>}
              </div>
              <div>
                <h3>Vendor Spend</h3>
                {(data?.analytics?.vendorSpend || []).length
                  ? (data.analytics.vendorSpend).map((item) => <p key={item.vendor}><strong>{item.vendor}</strong><span>{item.amountLabel}</span></p>)
                  : <p className="mx-muted">No Vendor Spend Yet</p>}
              </div>
              <div>
                <h3>Cost per Mile</h3>
                {(data?.analytics?.costPerKm || []).some((item) => item.costPerKm && item.costPerKm !== "-")
                  ? (data.analytics.costPerKm).slice(0, 5).map((item) => <p key={item.vehicle}><strong>{item.vehicle}</strong><span>{item.costPerKm && item.costPerKm !== "-" ? item.costPerKm : "—"}</span></p>)
                  : <p className="mx-muted">Needs costs and odometer readings</p>}
              </div>
            </div>
          </article>
        </div>

        <article className="content-card mx-records-card">
          <header className="mx-records-head">
            <h2>Recent Services, Inspections and Defects</h2>
            <span className="mx-records-meta">{Math.min(10, (data?.history || []).length)} of {data?.historyTotal ?? (data?.history || []).length}</span>
          </header>
          <ol className="mx-timeline">
            {(data?.history || []).slice(0, 10).map((item, index) => {
              const [day, month] = String(item.date || "").split(" ");
              const details = [
                item.assetType === "trailer" ? "Trailer" : "Vehicle",
                item.garageName && item.garageName !== "-" ? item.garageName : null,
                item.cost && item.cost !== "£0.00" ? item.cost : null
              ].filter(Boolean).join(" · ");
              return (
                <li className={`mx-timeline-item ${item.source}`} key={item.id || `${item.source}-${index}`}>
                  <span className="mx-timeline-date" aria-label={item.date}>
                    <strong>{day}</strong>
                    <small>{month}</small>
                  </span>
                  <div className="mx-timeline-body">
                    <p className="mx-timeline-title">
                      <strong>{asLabel(item.title, 14)}</strong>
                      <span className={`mx-kind ${item.source}`}>{item.source === "defect" ? "Defect Reported" : "Service"}</span>
                    </p>
                    <p className="mx-timeline-meta"><span className="mx-reg">{item.vehicle}</span> {details}</p>
                    {item.description && item.description !== "-" && <p className="mx-timeline-note">{item.description}</p>}
                  </div>
                </li>
              );
            })}
          </ol>
          {!loading && (data?.history || []).length === 0 && <p className="mx-records-empty">No maintenance history yet.</p>}
        </article>
      </section>
      )}

      {activeView === "assets" && (
      <section className="content-grid">
        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Parts Inventory</span>
              <h2>Stock And Reorder Watch</h2>
            </div>
            <StatusPill tone={(data?.inventory || []).some((item) => item.tone === "danger")
              ? "danger"
              : (data?.inventory || []).some((item) => item.tone === "warning") ? "warning" : "success"}>
              {(data?.inventory || []).length} Parts
            </StatusPill>
          </div>
          {!loading && (
            <InventoryManager
              items={data?.inventory || []}
              onChanged={load}
              onError={setError}
            />
          )}
        </article>

        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Tyre Management</span>
              <h2>Tread, Pressure And Replacement Watch</h2>
            </div>
            <StatusPill tone={(data?.tyres || []).some((tyre) => tyre.status === "replace") ? "danger" : "neutral"}>{(data?.tyres || []).length} Tyres</StatusPill>
          </div>
          {(data?.tyres || []).length > 0
            ? <DigitalTyreMonitor tyres={data.tyres} />
            : !loading && <p className="finance-empty">Tyre positions will appear after tyre records are added.</p>}
        </article>
      </section>
      )}

      <section className="content-card mx-defect-workflow">
        <div className="section-head">
          <div>
            <h2>Driver Defects Awaiting Repair</h2>
          </div>
          <StatusPill tone={(data?.defects || []).length ? "warning" : "success"}>{(data?.defects || []).length ? `${(data?.defects || []).length} Open` : "All Clear"}</StatusPill>
        </div>
        <div className="data-rows">
          {/* The defect a notification linked to is listed first, even when it is not in the top 8. */}
          {[...(data?.defects || [])]
            .sort((a, b) => (Number(b.id) === focusDefectId) - (Number(a.id) === focusDefectId))
            .slice(0, 8).map((defect) => (
            <div className={`data-row maintenance-defect-row${Number(defect.id) === focusDefectId ? " focused" : ""}`} id={`mx-defect-${defect.id}`} key={defect.id}>
              <div><strong>{defect.vehicle}</strong><p>{defect.defectType} · {defect.description}</p></div>
              <StatusPill tone={defect.severityTone}>{asLabel(defect.severity)}</StatusPill>
              <div className="finance-row-actions">
                <StatusPill tone={defect.workflowStatus === "verified" ? "success" : defect.workflowStatus === "fixed" ? "warning" : "neutral"}>{asLabel(defect.workflowStatus)}</StatusPill>
                {["reported", "reviewed", "booked", "fixed"].map((step) => (
                  defect.workflowStatus !== step && (
                    <button
                      className="header-action-button"
                      disabled={savingAction === `defect-flow-${defect.id}`}
                      key={step}
                      type="button"
                      onClick={() => handleDefectWorkflow(defect, step)}
                    >
                      {asLabel(step)}
                    </button>
                  )
                ))}
                {defect.jobId ? (
                  <StatusPill tone="success">{defect.jobNumber}</StatusPill>
                ) : (
                  <button className="header-action-button" disabled={savingAction === `defect-${defect.id}`} type="button" onClick={() => repairFromDefect(defect)}>Create Repair Job</button>
                )}
              </div>
            </div>
          ))}
          {!loading && (data?.defects || []).length === 0 && <p className="mx-records-empty">No open driver defects. New walkaround defects will appear here.</p>}
        </div>
      </section>

      {showModal && (
        <JobModal
          vehicles={data?.vehicles || []}
          defects={data?.defects || []}
          editingJob={editingJob}
          initialForm={modalForm}
          onClose={() => setShowModal(false)}
          onSaved={load}
        />
      )}
      {vehicleDetailTarget && (
        <VehicleDetailModal
          target={vehicleDetailTarget}
          profiles={data?.vehicleProfiles || []}
          onClose={() => setVehicleDetailTarget(null)}
          onSaved={load}
          onOpenCompliance={() => {
            setVehicleDetailTarget(null);
            setActiveView("inspections");
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      )}
      {showBreakdownModal && (
        <BreakdownModal
          vehicles={data?.vehicles || []}
          onClose={() => setShowBreakdownModal(false)}
          onSaved={load}
        />
      )}
      {showExportModal && (
        <ExportJobsModal
          vehicles={data?.vehicles || []}
          weeks={data?.yearPlan?.weeks || []}
          jobs={data?.jobs || []}
          onClose={() => setShowExportModal(false)}
        />
      )}
      {showVorModal && (
        <VorModal
          vehicles={data?.vehicles || []}
          profiles={data?.vehicleProfiles || []}
          onClose={() => setShowVorModal(false)}
          onSaved={load}
        />
      )}
      <JobDrawer
        job={drawerJob}
        history={data?.history || []}
        onClose={() => setDrawerJob(null)}
        onEdit={openEditJob}
        onComplete={handleComplete}
        onBillStatus={handleBillStatus}
        savingAction={savingAction}
      />
    </AdminWorkspaceLayout>
  );
}
