import { asLabel } from "../../../utils/titleCase";
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { createCustomer, getCustomerById, updateCustomer } from "../../../api/customerApi";
import { getAuthSession } from "../../../utils/authSession";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { FormField } from "../../../components/FormField";
import { FormErrorSummary } from "../../../components/FormErrorSummary";
import { emailError, postcodeError, useFormErrors, vatError } from "../../../utils/formErrors";

const PAYMENT_TERMS = [
  { value: 7,  label: "Net 7 Days" },
  { value: 14, label: "Net 14 Days" },
  { value: 30, label: "Net 30 Days" },
  { value: 45, label: "Net 45 Days" },
  { value: 60, label: "Net 60 Days" },
  { value: 90, label: "Net 90 Days" }
];

const Field = FormField;

// Names as they appear on screen, for the error summary.
const LABELS = {
  company_name: "Company Name", vat_number: "VAT Number", tax_details: "Company or Tax Reference",
  contact_name: "Contact Name", phone: "Phone Number", email: "Email Address",
  address: "Full Address", billing_address: "Billing Address", postcode: "Postcode",
  saved_pickup_addresses: "Saved Pickup Addresses", saved_drop_addresses: "Saved Drop Addresses",
  payment_terms_days: "Payment Terms", credit_limit_gbp: "Credit Limit", rate_contract: "Rate Contract",
  account_status: "Account Status"
};

function validateCustomer(fields) {
  const errors = {};
  if (!fields.company_name.trim()) errors.company_name = "Enter the company name.";
  const vat = vatError(fields.vat_number);
  if (vat) errors.vat_number = vat;
  const email = emailError(fields.email);
  if (email) errors.email = email;
  const postcode = postcodeError(fields.postcode);
  if (postcode) errors.postcode = postcode;
  if (fields.credit_limit_gbp !== "" && !(Number(fields.credit_limit_gbp) >= 0)) errors.credit_limit_gbp = "Enter the credit limit as a number of pounds, e.g. 25000.";
  return errors;
}

// Same rule as the server (utils/workspaceRoles.js); an employee without a role does not see prices.
function canSeeMoney() {
  const session = getAuthSession();
  return session?.role !== "employee" || ["owner", "finance"].includes(session.workspaceRole);
}

const empty = {
  company_name: "", contact_name: "", email: "", phone: "",
  address: "", billing_address: "", saved_pickup_addresses: "", saved_drop_addresses: "",
  postcode: "", vat_number: "", tax_details: "", credit_limit_gbp: "",
  payment_terms_days: 30, account_status: "active", rate_contract: ""
};

export function CustomerFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isEdit = Boolean(id);

  const [fields, setFields]     = useState(empty);
  const [loading, setLoading]   = useState(isEdit);
  const [showMoney, setShowMoney] = useState(canSeeMoney);
  const [loadErr, setLoadErr]   = useState("");
  const [submitting, setSubmitting] = useState(false);
  const formErrors = useFormErrors();
  const { errors } = formErrors;

  useEffect(() => {
    if (!isEdit) return;
    getCustomerById(id)
      .then(r => {
        const c = r.data;
        setShowMoney(c.showMoney);
        setFields({
          company_name:       c.companyName || "",
          contact_name:       c.contactName !== "—" ? c.contactName || "" : "",
          email:              c.email !== "—" ? c.email || "" : "",
          phone:              c.phone !== "—" ? c.phone || "" : "",
          address:            c.address || "",
          billing_address:    c.billingAddress || "",
          saved_pickup_addresses: c.savedPickupAddresses || "",
          saved_drop_addresses: c.savedDropAddresses || "",
          postcode:           c.postcode !== "—" ? c.postcode || "" : "",
          vat_number:         c.vatNumber || "",
          tax_details:        c.taxDetails || "",
          credit_limit_gbp:   c.creditLimitGbp ?? "",
          payment_terms_days: c.paymentTermsDays || 30,
          account_status:     c.status || "active",
          rate_contract:      c.rateContract || ""
        });
      })
      .catch(() => setLoadErr("Could not load customer. Please go back and try again."))
      .finally(() => setLoading(false));
  }, [id, isEdit]);

  function set(key, val) {
    setFields(prev => ({ ...prev, [key]: val }));
    formErrors.clear(key);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const found = validateCustomer(fields);
    if (Object.keys(found).length) {
      formErrors.show(found);
      return;
    }
    formErrors.reset();

    setSubmitting(true);
    try {
      if (isEdit) {
        await updateCustomer(id, fields);
        navigate(`/admin/customers/${id}`);
      } else {
        const res = await createCustomer(fields);
        navigate(`/admin/customers/${res.data.customer.id}`);
      }
    } catch (err) {
      formErrors.showServer(err, "Could not save the customer.");
    } finally {
      setSubmitting(false);
    }
  }

  const pageTitle = isEdit ? "Edit customer" : "Add new customer";

  return (
    <AdminWorkspaceLayout
      badge="Customer Accounts"
      title={pageTitle}
      description={isEdit ? "Update company details, contact info, and payment terms." : "Add a new client company to the system."}
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row">
          <button
            className="af-back-btn"
            type="button"
            onClick={() => navigate(isEdit ? `/admin/customers/${id}` : "/admin/customers")}
          >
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
            <div><strong>Loading...</strong><p>Fetching Customer Data</p></div>
          </div>
        ) : (
          <form className="af-form" onSubmit={handleSubmit} noValidate ref={formErrors.formRef}>

            {/* Company details */}
            <div className="af-section">
              <p className="af-section-title">Company Details</p>
              <div className="af-grid-2">
                <Field label="Company Name" required error={errors.company_name}>
                  <input
                    className="af-input"
                    type="text"
                    placeholder="E.g. Northline Retail Ltd"
                    value={fields.company_name}
                    name="company_name" onChange={e => set("company_name", e.target.value)}
                    required
                  />
                </Field>
                <Field label="VAT Number" hint="UK format: GB 123 4567 89" error={errors.vat_number}>
                  <input
                    className="af-input"
                    type="text"
                    placeholder="E.g. GB 123 4567 89"
                    value={fields.vat_number}
                    name="vat_number" onChange={e => set("vat_number", e.target.value)}
                  />
                </Field>
                <Field label="Company or Tax Reference (Optional)" hint="Company number, EORI or other reference. The VAT number goes in the box above." error={errors.tax_details}>
                  <input
                    className="af-input"
                    type="text"
                    placeholder="E.g. Company No. 01234567"
                    value={fields.tax_details}
                    name="tax_details" onChange={e => set("tax_details", e.target.value)}
                  />
                </Field>
              </div>
            </div>

            {/* Contact details */}
            <div className="af-section">
              <p className="af-section-title">Contact Details</p>
              <div className="af-grid-2">
                <Field label="Contact Name" error={errors.contact_name}>
                  <input
                    className="af-input"
                    type="text"
                    placeholder="E.g. James Williams"
                    value={fields.contact_name}
                    name="contact_name" onChange={e => set("contact_name", e.target.value)}
                  />
                </Field>
                <Field label="Phone Number" error={errors.phone}>
                  <input
                    className="af-input"
                    type="tel"
                    placeholder="E.g. 07911 123456"
                    value={fields.phone}
                    name="phone" onChange={e => set("phone", e.target.value)}
                  />
                </Field>
                <Field label="Email Address" error={errors.email}>
                  <input
                    className="af-input"
                    type="email"
                    placeholder="E.g. accounts@company.co.uk"
                    value={fields.email}
                    name="email" onChange={e => set("email", e.target.value)}
                  />
                </Field>
              </div>
            </div>

            {/* Address */}
            <div className="af-section">
              <p className="af-section-title">Address Details</p>
              <div className="af-grid-2">
                <Field label="Full Address" error={errors.address}>
                  <textarea
                    className="af-input"
                    style={{ minHeight: 80, resize: "vertical" }}
                    placeholder="E.g. 12 Warehouse Lane, Manchester"
                    value={fields.address}
                    name="address" onChange={e => set("address", e.target.value)}
                  />
                </Field>
                <Field label="Billing Address" error={errors.billing_address}>
                  <textarea
                    className="af-input"
                    style={{ minHeight: 80, resize: "vertical" }}
                    placeholder="Only if different. Empty means the same as the address"
                    value={fields.billing_address}
                    name="billing_address" onChange={e => set("billing_address", e.target.value)}
                  />
                </Field>
                <Field label="Postcode" error={errors.postcode}>
                  <input
                    className="af-input"
                    type="text"
                    placeholder="E.g. M1 2AB"
                    value={fields.postcode}
                    name="postcode" onChange={e => set("postcode", e.target.value)}
                  />
                </Field>
                <Field label="Saved Pickup Addresses" hint="One address per line" error={errors.saved_pickup_addresses}>
                  <textarea className="af-input" style={{ minHeight: 90, resize: "vertical" }} value={fields.saved_pickup_addresses} name="saved_pickup_addresses" onChange={e => set("saved_pickup_addresses", e.target.value)} />
                </Field>
                <Field label="Saved Drop Addresses" hint="One address per line" error={errors.saved_drop_addresses}>
                  <textarea className="af-input" style={{ minHeight: 90, resize: "vertical" }} value={fields.saved_drop_addresses} name="saved_drop_addresses" onChange={e => set("saved_drop_addresses", e.target.value)} />
                </Field>
              </div>
            </div>

            {/* Billing settings */}
            <div className="af-section">
              <p className="af-section-title">Billing Settings</p>
              <div className="af-grid-2">
                <Field label="Payment Terms" hint="Number of days allowed for invoice payment" error={errors.payment_terms_days}>
                  <select
                    className="af-select"
                    value={fields.payment_terms_days}
                    name="payment_terms_days" onChange={e => set("payment_terms_days", Number(e.target.value))}
                  >
                    {!PAYMENT_TERMS.some(t => t.value === fields.payment_terms_days) && <option value={fields.payment_terms_days}>Net {fields.payment_terms_days} Days</option>}
                    {PAYMENT_TERMS.map(t => (
                      <option key={t.value} value={t.value}>{asLabel(t.label)}</option>
                    ))}
                  </select>
                </Field>
                {showMoney && <Field label="Credit Limit (£)" hint="You get a warning on new jobs when the client owes more than this" error={errors.credit_limit_gbp}>
                  <input className="af-input" type="number" min="0" step="0.01" placeholder="E.g. 25000" value={fields.credit_limit_gbp} name="credit_limit_gbp" onChange={e => set("credit_limit_gbp", e.target.value)} />
                </Field>}
                {showMoney && <div style={{ gridColumn: "1 / -1" }}>
                  <Field label="Rate Contract per Customer" error={errors.rate_contract}>
                    <textarea className="af-input" style={{ minHeight: 90, resize: "vertical" }} placeholder="Lane rates, per-tonne rates, minimum charges, fuel surcharge rules..." value={fields.rate_contract} name="rate_contract" onChange={e => set("rate_contract", e.target.value)} />
                  </Field>
                </div>}
                {isEdit && (
                  <Field label="Account Status" error={errors.account_status}>
                    <select
                      className="af-select"
                      value={fields.account_status}
                      name="account_status" onChange={e => set("account_status", e.target.value)}
                    >
                      <option value="active">Active</option>
                      <option value="suspended">Suspended</option>
                      <option value="closed">Closed</option>
                    </select>
                  </Field>
                )}
              </div>
            </div>

            <FormErrorSummary errors={errors} general={formErrors.general} labels={LABELS} onPick={formErrors.focusField} />

            <div className="af-actions">
              <button
                type="button"
                className="header-action-button"
                onClick={() => navigate(isEdit ? `/admin/customers/${id}` : "/admin/customers")}
              >
                Cancel
              </button>
              <button type="submit" className="af-submit-btn" disabled={submitting}>
                {submitting ? "Saving..." : isEdit ? "Save Changes →" : "Create Customer →"}
              </button>
            </div>
          </form>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
