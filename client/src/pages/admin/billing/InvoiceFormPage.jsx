import { asLabel } from "../../../utils/titleCase";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { createInvoice, getBillingFormData, getInvoiceById, updateInvoice } from "../../../api/adminApi";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { ukNow } from "../../../utils/ukJobTime";
import { getSettingsDefaults } from "../../../api/settingsApi";
import { FormField } from "../../../components/FormField";
import { FormErrorSummary } from "../../../components/FormErrorSummary";
import { useFormErrors } from "../../../utils/formErrors";
import { DateInput } from "../../../components/DateInput";
import { getAuthSession } from "../../../utils/authSession";

const LABELS = {
  invoice_no: "Invoice Number", trip_id: "Linked Job", client_name: "Client Name",
  customer_address: "Customer Billing Address", customer_vat_number: "Customer VAT Number",
  supplier_name: "Supplier Legal Name", supplier_address: "Supplier Address", supplier_vat_number: "Supplier VAT Number",
  service_description: "Service description", supply_date: "Supply / Tax Point Date", purchase_order_ref: "Customer PO Reference",
  net_amount_gbp: "Net Amount", vat_treatment: "VAT", issued_at: "Issued Date", due_date: "Due Date",
  payment_status: "Payment Status", payment_terms: "Payment terms", bank_details: "Bank / Remittance Details", notes: "Notes"
};

// Same rules as the server, all at once, so every problem shows together.
function validateInvoice(fields, netAmount, vatRate) {
  const errors = {};
  if ((fields.lines || []).some(line => !String(line.description).trim() || !(Number(line.net_amount_gbp) > 0))) errors.lines = "Every line needs a text and an amount of more than £0.";
  const text = key => String(fields[key] || "").trim();
  if (!text("client_name")) errors.client_name = "Enter the client name.";
  if (!(netAmount > 0)) errors.net_amount_gbp = "Enter the net amount in pounds. It must be more than £0.";
  if (!fields.issued_at) errors.issued_at = "Enter the issued date.";
  if (!fields.due_date) errors.due_date = "Enter the due date.";
  else if (fields.issued_at && fields.due_date < fields.issued_at) errors.due_date = "The due date is before the issued date. It must be on or after it.";
  if (fields.supply_date && fields.issued_at && fields.supply_date > fields.issued_at) errors.supply_date = "The supply date is after the issued date. It must be on or before it.";
  if (fields.payment_status !== "draft") {
    const later = " A sent invoice needs it (save as Draft to fill it in later).";
    if (!text("customer_address")) errors.customer_address = "Enter the customer billing address." + later;
    // Your company details come from Settings → Company (tester review), not typed on every invoice.
    if (!text("supplier_name")) errors.supplier_name = "Your company's legal name is missing. Add it in Settings → Company." + later;
    if (!text("supplier_address")) errors.supplier_address = "Your company's address is missing. Add it in Settings → Company." + later;
    if (!text("service_description")) errors.service_description = "Describe the service being invoiced." + later;
    if (!fields.supply_date && !errors.supply_date) errors.supply_date = "Enter the supply / tax point date." + later;
    if (vatRate > 0 && !text("supplier_vat_number")) errors.supplier_vat_number = "Your company's VAT number is missing. Add it in Settings → Company. It is required when VAT is charged.";
  }
  return errors;
}

const empty = {
  invoice_no: "",
  trip_id: "",
  client_name: "",
  customer_address: "",
  customer_vat_number: "",
  supplier_name: "",
  supplier_address: "",
  supplier_vat_number: "",
  service_description: "Road freight transport service",
  supply_date: ukNow().slice(0, 10),
  purchase_order_ref: "",
  net_amount_gbp: "",
  vat_rate: "20",
  vat_treatment: "standard",
  vat_amount_gbp: "0.00",
  amount_gbp: "",
  issued_at: ukNow().slice(0, 10),
  due_date: "",
  payment_status: "draft",
  pod_verified: false,
  notes: "",
  payment_terms: "Payment due by the stated due date",
  bank_details: ""
};

// "2026-12-23" + 30 days -> "2027-01-22" (dates only, no time zone shift).
function addDays(dateKey, days) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ""))) return "";
  const date = new Date(`${dateKey}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + Number(days || 0));
  return date.toISOString().slice(0, 10);
}

// UK VAT treatments. Zero-rated, exempt and outside the scope all charge 0% but print differently.
const VAT_OPTIONS = [
  { value: "standard", rate: 20, label: "20% Standard Rate" },
  { value: "reduced", rate: 5, label: "5% Reduced Rate" },
  { value: "zero", rate: 0, label: "0% Zero-Rated" },
  { value: "exempt", rate: 0, label: "Exempt from VAT" },
  { value: "outside_scope", rate: 0, label: "Outside the Scope of VAT" }
];
const treatmentForRate = rate => ({ 20: "standard", 5: "reduced", 0: "zero" })[Number(rate)] || "standard";
const roundMoney = value => Math.round(Number(value) * 100) / 100;

const Field = FormField;

export function InvoiceFormPage() {
  const { id } = useParams();
  const isEdit = Boolean(id);
  const navigate = useNavigate();
  const isAdmin = getAuthSession()?.role === "admin";

  const [formData, setFormData] = useState({ trips: [] });
  const [fields, setFields] = useState(empty);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const formErrors = useFormErrors();
  const { errors } = formErrors;
  // The saved invoice when it has been sent: what it says is locked, except boxes that were empty.
  const [sentAs, setSentAs] = useState(null);
  // Back from Settings (opened in a new tab): take the company details again, unless the invoice is sent.
  useEffect(() => {
    if (sentAs) return undefined;
    function refreshCompany() {
      getSettingsDefaults()
        .then(r => {
          const company = r.data?.company;
          if (!company) return;
          setFields(prev => ({
            ...prev,
            supplier_name: company.legalName || "",
            supplier_address: company.address || "",
            supplier_vat_number: company.vatNumber || "",
            bank_details: company.bankDetails || ""
          }));
        })
        .catch(() => {});
    }
    window.addEventListener("focus", refreshCompany);
    return () => window.removeEventListener("focus", refreshCompany);
  }, [sentAs]);
  const locked = key => Boolean(sentAs && String(sentAs[key] ?? "").trim());
  const [warnings, setWarnings] = useState([]);
  const [submitting, setSubmitting] = useState(false);
  // Payment terms from admin Settings, used when the customer has none of their own.
  const [defaultTermsDays, setDefaultTermsDays] = useState(30);
  // The due date follows the issued date + payment terms until someone types a due date of their own.
  const dueDateAuto = useRef(!isEdit);
  const termsDays = useRef(30);

  useEffect(() => {
    Promise.all([
      getBillingFormData(),
      isEdit ? getInvoiceById(id) : Promise.resolve(null),
      getSettingsDefaults().catch(() => null)
    ])
      .then(([fdRes, invoiceRes, defaultsRes]) => {
        setFormData(fdRes.data);
        const defaults = defaultsRes?.data;
        if (defaults?.invoicePaymentTermsDays) setDefaultTermsDays(defaults.invoicePaymentTermsDays);
        if (invoiceRes) {
          const form = invoiceRes.data.form;
          const loaded = { ...form, vat_treatment: form.vat_treatment || treatmentForRate(form.vat_rate) };
          setFields(loaded);
          if (invoiceRes.data.locked) setSentAs({ ...loaded, statusLabel: invoiceRes.data.statusLabel });
        } else {
          // New invoice: next number in the series, your company details from Settings (an emptied box
          // stays empty), the default VAT rate, and a due date from the default terms.
          const company = defaults?.company || {};
          const terms = Number(defaults?.invoicePaymentTermsDays) || 30;
          termsDays.current = terms;
          setFields(prev => ({
            ...prev,
            invoice_no: fdRes.data.nextInvoiceNo || prev.invoice_no,
            supplier_name: company.legalName || "",
            supplier_address: company.address || "",
            supplier_vat_number: company.vatNumber || "",
            bank_details: company.bankDetails || "",
            due_date: prev.due_date || addDays(prev.issued_at, terms),
            payment_terms: `Net ${terms} days`,
            ...(defaults && Number.isFinite(defaults.invoiceVatRate)
              ? { vat_rate: String(defaults.invoiceVatRate), vat_treatment: treatmentForRate(defaults.invoiceVatRate) }
              : {})
          }));
        }
      })
      .catch(() => setLoadError("Billing form data could not be loaded."))
      .finally(() => setLoading(false));
  }, [id, isEdit]);

  // "Create invoice" on the Finance dashboard opens /admin/billing/new?trip=<job id>: pre-select that job once.
  const [searchParams] = useSearchParams();
  const tripParam = searchParams.get("trip");
  const clientParam = (searchParams.get("client") || "").trim().toLowerCase();
  const tripPrefilled = useRef(false);
  useEffect(() => {
    if (isEdit || !tripParam || tripPrefilled.current || loading) return;
    tripPrefilled.current = true;
    const trip = formData.trips.find(item => String(item.id) === tripParam && !item.invoiced && (!clientParam || item.clientName.trim().toLowerCase() === clientParam)) || formData.trips.find(item => String(item.id) === tripParam);
    if (trip) handleTripChange(trip.key);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, tripParam, loading, formData.trips]);

  const selectedTrip = useMemo(
    // A job with goods of several clients is listed once per client.
    () => {
      const parts = formData.trips.filter(trip => String(trip.id) === String(fields.trip_id));
      return parts.length > 1 ? parts.find(trip => trip.clientName.trim().toLowerCase() === (fields.client_name || "").trim().toLowerCase()) || parts[0] : parts[0];
    },
    [fields.trip_id, fields.client_name, formData.trips]
  );

  function set(key, value) {
    if (key === "due_date") dueDateAuto.current = false;
    setFields(prev => ({
      ...prev,
      [key]: value,
      ...(key === "issued_at" && dueDateAuto.current ? { due_date: addDays(value, termsDays.current) } : {})
    }));
    formErrors.clear(key);
    setWarnings([]);
    if (key === "issued_at") formErrors.clear("due_date");
  }

  function handleTripChange(value) {
    const trip = formData.trips.find(item => item.key === value);
    const tripTerms = Number(trip?.paymentTermsDays || defaultTermsDays);
    if (trip) {
      termsDays.current = tripTerms;
      dueDateAuto.current = true;
    }
    setWarnings([]);
    setFields(prev => {
      if (!trip) return { ...prev, trip_id: value ? prev.trip_id : "" };
      // Nothing of another customer or job may stay: what this job does not have is left empty.
      const sameClient = trip.clientName && prev.client_name.trim().toLowerCase() === trip.clientName.trim().toLowerCase();
      return {
      ...prev,
      trip_id: trip.id,
      client_name: trip.clientName || "",
      customer_address: trip.billingAddress || (sameClient ? prev.customer_address : ""),
      customer_vat_number: trip.vatNumber || (sameClient ? prev.customer_vat_number : ""),
      purchase_order_ref: trip.reference || "",
      supply_date: trip.deliveredOn || prev.supply_date,
      net_amount_gbp: trip.freightAmountGbp || "",
      service_description: `Road freight transport · ${trip.tripCode} · ${trip.clientsOnJob > 1 && trip.goods ? trip.goods : trip.lane}`,
      due_date: addDays(prev.issued_at, tripTerms),
      payment_terms: `Net ${tripTerms} days`,
      pod_verified: trip.podStatus === "verified"
      };
    });
  }

  // Money is rounded to pence, exactly as the server stores it.
  const lines = fields.lines || [];
  const netAmount = lines.length ? roundMoney(lines.reduce((sum, line) => sum + roundMoney(line.net_amount_gbp || 0), 0)) : roundMoney(fields.net_amount_gbp || 0);
  const setLine = (index, change) => set("lines", lines.map((line, i) => (i === index ? { ...line, ...change } : line)));
  const vatOption = VAT_OPTIONS.find(option => option.value === fields.vat_treatment);
  const vatRate = vatOption ? vatOption.rate : Number(fields.vat_rate || 0);
  const vatAmount = Number.isFinite(netAmount * vatRate) ? roundMoney(netAmount * vatRate / 100) : 0;
  const grossAmount = roundMoney(netAmount + vatAmount);
  // Only completed jobs are offered; one that already has an invoice is marked. The job already on
  // this invoice stays selectable when editing.
  const tripOptions = formData.trips.filter(trip => !trip.invoiced || trip.key === selectedTrip?.key);
  const currentTripMissing = fields.trip_id && !formData.trips.some(trip => String(trip.id) === String(fields.trip_id));

  async function handleSubmit(e, confirmed = false) {
    e?.preventDefault();
    const found = validateInvoice(fields, netAmount, vatRate);
    if (Object.keys(found).length) {
      formErrors.show(found);
      return;
    }
    formErrors.reset();
    setWarnings([]);
    setSubmitting(true);
    try {
      const payload = {
        ...fields,
        trip_id: fields.trip_id || null,
        net_amount_gbp: netAmount,
        vat_rate: vatRate,
        vat_treatment: fields.vat_treatment || null,
        vat_amount_gbp: vatAmount,
        amount_gbp: grossAmount,
        pod_verified: Boolean(fields.pod_verified),
        lines: lines.length ? lines : undefined,
        confirmed
      };
      if (isEdit) {
        await updateInvoice(id, payload);
        navigate(`/admin/billing/${id}`);
      } else {
        const res = await createInvoice(payload);
        navigate(`/admin/billing/${res.data.id}`);
      }
    } catch (err) {
      if (err.response?.data?.code === "CHECK_FIRST") setWarnings(err.response.data.warnings);
      else formErrors.showServer(err, "Could not save the invoice.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AdminWorkspaceLayout
      badge="Invoicing & Billing"
      title={isEdit ? "Edit Invoice" : "Create Invoice"}
      description={isEdit ? "Update invoice amount, due date, POD verification, and payment status." : "Raise a freight invoice and optionally link it to a dispatch trip."}
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row">
          <button className="af-back-btn" type="button" onClick={() => navigate(isEdit ? `/admin/billing/${id}` : "/admin/billing")}>
            ← Back
          </button>
        </div>

        {loadError && (
          <div className="state-card error">
            <span className="state-dot error" />
            <div><strong>Load Error</strong><p>{loadError}</p></div>
          </div>
        )}

        {loading ? (
          <div className="state-card">
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Preparing Invoice Form</p></div>
          </div>
        ) : (
          <form className="af-form" onSubmit={event => handleSubmit(event)} noValidate ref={formErrors.formRef}>
            {sentAs && <p className="billing-locked-note">This invoice has been sent, so what it says is locked. You can change the PO reference, due date, payment terms, POD and notes. For a wrong amount use Credit note on the invoice.</p>}
            <div className="af-section">
              <p className="af-section-title">Invoice Details</p>
              {/* Your company (name, address, VAT, bank) comes from Settings → Company: one place to keep it right.
                  A sent invoice keeps the details it was sent with. */}
              <div className={`invoice-from${errors.supplier_name || errors.supplier_address || errors.supplier_vat_number ? " has-error" : ""}`}>
                <div>
                  <span className="fl-field-label">From</span>
                  {fields.supplier_name
                    ? <p><strong>{fields.supplier_name}</strong>{fields.supplier_vat_number && <> · VAT {fields.supplier_vat_number}</>}<br /><span className="invoice-from-muted">{[fields.supplier_address, fields.bank_details].filter(Boolean).join(" · ").replace(/\n/g, ", ")}</span></p>
                    : <p className="invoice-from-missing">Your company details are not in Settings yet.</p>}
                  {[errors.supplier_name, errors.supplier_address, errors.supplier_vat_number].filter(Boolean).map(message => <p key={message} className="af-field-error" role="alert">{message}</p>)}
                </div>
                {!sentAs && isAdmin && <a className="header-action-button" href="/admin/settings?tab=company" target="_blank" rel="noreferrer">Change in Settings</a>}
              </div>
              <div className="af-grid-3">
                <Field label="Invoice Number" error={errors.invoice_no}>
                  <input className="af-input" value={fields.invoice_no} readOnly={locked("invoice_no")} name="invoice_no" onChange={e => set("invoice_no", e.target.value.toUpperCase())} placeholder="E.g. INV-5001" required />
                </Field>
                <Field label="Linked Job" error={errors.trip_id} hint={lines.length ? "The jobs of this invoice are listed below" : selectedTrip ? [selectedTrip.lane, `POD ${selectedTrip.podStatus}`, selectedTrip.clientsOnJob > 1 && `${selectedTrip.clientsOnJob} clients on this job, one invoice each`, selectedTrip.notDelivered && `not billed because it was not delivered: ${selectedTrip.notDelivered}`].filter(Boolean).join(" · ") : "Completed jobs that are not invoiced yet"}>
                  <select className="af-select" value={selectedTrip?.key || fields.trip_id || ""} disabled={lines.length > 0 || Boolean(sentAs)} name="trip_id" onChange={e => { handleTripChange(e.target.value); formErrors.clear("trip_id"); }}>
                    <option value="">No Linked Job</option>
                    {currentTripMissing && <option value={fields.trip_id}>{fields.trip_code || `Job #${fields.trip_id}`} (Current)</option>}
                    {tripOptions.map(trip => (
                      <option key={trip.key} value={trip.key}>
                        {trip.tripCode} · {trip.clientName || "Internal Dispatch"}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Client Name" error={errors.client_name}>
                  <input className="af-input" value={fields.client_name} readOnly={locked("client_name")} name="client_name" onChange={e => set("client_name", e.target.value)} placeholder="Customer or billing entity" required />
                </Field>
                <Field label="Customer Billing Address" error={errors.customer_address}>
                  <textarea className="af-input" value={fields.customer_address || ""} readOnly={locked("customer_address")} name="customer_address" onChange={e => set("customer_address", e.target.value)} placeholder="Registered or billing address" required={fields.payment_status !== "draft"} />
                </Field>
                <Field label="Customer VAT Number" hint="Required where applicable" error={errors.customer_vat_number}>
                  <input className="af-input" value={fields.customer_vat_number || ""} readOnly={locked("customer_vat_number")} name="customer_vat_number" onChange={e => set("customer_vat_number", e.target.value.toUpperCase())} placeholder="GB 123 4567 89" />
                </Field>
                <Field label="Service Description" error={errors.service_description}>
                  <textarea className="af-input" value={fields.service_description || ""} readOnly={locked("service_description")} name="service_description" onChange={e => set("service_description", e.target.value)} required={fields.payment_status !== "draft"} />
                </Field>
                <Field label="Supply / Tax Point Date" error={errors.supply_date}>
                  <DateInput className="af-input" value={fields.supply_date || ""} readOnly={locked("supply_date")} name="supply_date" onChange={e => set("supply_date", e.target.value)} required={fields.payment_status !== "draft"} />
                </Field>
                <Field label="Customer PO Reference" error={errors.purchase_order_ref}>
                  <input className="af-input" value={fields.purchase_order_ref || ""} name="purchase_order_ref" onChange={e => set("purchase_order_ref", e.target.value)} placeholder="Optional PO / booking reference" />
                </Field>
                <Field label="Net Amount (£, Excluding VAT)" error={errors.net_amount_gbp}>
                  <input className="af-input" type="number" min="0.01" step="0.01" value={lines.length ? netAmount : fields.net_amount_gbp} readOnly={lines.length > 0 || locked("net_amount_gbp")} name="net_amount_gbp" onChange={e => set("net_amount_gbp", e.target.value)} required />
                </Field>
                <Field label="VAT" error={errors.vat_treatment}>
                  <select className="af-select" value={fields.vat_treatment || ""} disabled={Boolean(sentAs)} name="vat_treatment" onChange={e => set("vat_treatment", e.target.value)}>
                    {VAT_OPTIONS.map(option => <option key={option.value} value={option.value}>{asLabel(option.label)}</option>)}
                  </select>
                </Field>
                <Field label="VAT Amount">
                  <input className="af-input" value={`£${vatAmount.toFixed(2)}`} readOnly />
                </Field>
                <Field label="Total Due">
                  <input className="af-input" value={`£${grossAmount.toFixed(2)}`} readOnly />
                </Field>
                <Field label="Issued Date" error={errors.issued_at}>
                  <DateInput className="af-input" value={fields.issued_at} readOnly={locked("issued_at")} name="issued_at" onChange={e => set("issued_at", e.target.value)} required />
                </Field>
                <Field label="Due Date" error={errors.due_date}>
                  <DateInput className="af-input" value={fields.due_date} name="due_date" onChange={e => set("due_date", e.target.value)} required />
                </Field>
                <Field label="Payment Status" error={errors.payment_status}>
                  <select className="af-select" value={fields.payment_status} disabled={Boolean(sentAs)} name="payment_status" onChange={e => set("payment_status", e.target.value)}>
                    {sentAs ? <option value={fields.payment_status}>{sentAs.statusLabel}</option> : <>
                      <option value="draft">Draft</option>
                      <option value="sent">Sent</option>
                      <option value="hold">On Hold</option>
                    </>}
                  </select>
                </Field>
                <Field label="POD Verified">
                  <label style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 42, color: "#414D5C", fontWeight: 700 }}>
                    <input type="checkbox" checked={fields.pod_verified} name="pod_verified" onChange={e => set("pod_verified", e.target.checked)} />
                    Verified
                  </label>
                </Field>
              </div>
              {lines.length > 0 && (
                <div className="invoice-line-editor">
                  <p className="af-section-title">Jobs and charges on this invoice</p>
                  {lines.map((line, index) => (
                    <div className="invoice-line-row" key={line.trip_id || `new-${index}`}>
                      <input className="af-input" aria-label={`Line ${index + 1}, what it is for`} value={line.description} readOnly={Boolean(sentAs)} maxLength={500} placeholder="E.g. Waiting time, 2 hours" onChange={e => setLine(index, { description: e.target.value })} />
                      <input className="af-input" aria-label={`Line ${index + 1}, amount without VAT`} type="number" min="0.01" step="0.01" placeholder="£" value={line.net_amount_gbp} readOnly={Boolean(sentAs)} onChange={e => setLine(index, { net_amount_gbp: e.target.value })} />
                      {!sentAs && <button className="header-action-button" type="button" disabled={lines.length === 1} onClick={() => set("lines", lines.filter((_, i) => i !== index))}>Remove</button>}
                    </div>
                  ))}
                  {errors.lines && <p className="billing-modal-error" role="alert">{errors.lines}</p>}
                  {!sentAs && <button className="header-action-button" type="button" onClick={() => set("lines", [...lines, { trip_id: null, description: "", net_amount_gbp: "" }])}>+ Add a Charge</button>}
                </div>
              )}
              <div className="af-grid-3">
                <Field label="Payment Terms" error={errors.payment_terms}>
                  <input className="af-input" value={fields.payment_terms || ""} name="payment_terms" onChange={e => set("payment_terms", e.target.value)} />
                </Field>
              </div>
              <Field label="Notes" error={errors.notes}>
                <textarea className="af-input" style={{ minHeight: 78, resize: "vertical" }} value={fields.notes || ""} name="notes" onChange={e => set("notes", e.target.value)} placeholder="Billing notes, exception reason, approval note..." />
              </Field>
            </div>

            <FormErrorSummary errors={errors} general={formErrors.general} labels={LABELS} onPick={formErrors.focusField} />

            {warnings.length > 0 && (
              <div className="billing-check" role="alert">
                <strong>Please Check Before Saving</strong>
                <ul>{warnings.map(text => <li key={text}>{text}</li>)}</ul>
                <button className="header-action-button" type="button" disabled={submitting} onClick={() => handleSubmit(null, true)}>It Is Right, Save Anyway</button>
              </div>
            )}

            <div className="af-actions">
              <button className="header-action-button" type="button" onClick={() => navigate(isEdit ? `/admin/billing/${id}` : "/admin/billing")}>
                Cancel
              </button>
              <button className="af-submit-btn" type="submit" disabled={submitting}>
                {submitting ? "Saving..." : isEdit ? "Save Invoice →" : "Create Invoice →"}
              </button>
            </div>
          </form>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
