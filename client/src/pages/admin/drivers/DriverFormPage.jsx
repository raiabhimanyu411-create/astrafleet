import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { createDriver, getDriverById, updateDriver } from "../../../api/driverApi";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { FormField } from "../../../components/FormField";
import { FormErrorSummary } from "../../../components/FormErrorSummary";
import { emailError, useFormErrors } from "../../../utils/formErrors";

const Field = FormField;

const LABELS = { full_name: "Name", phone: "Contact number", email: "Login email", password: "Password" };

const empty = {
  full_name: "",
  phone: "",
  email: "", password: ""
};

export function DriverFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isEdit = Boolean(id);

  const [fields, setFields]       = useState(empty);
  const [hasLogin, setHasLogin]   = useState(false);
  const [loading, setLoading]     = useState(isEdit);
  const [loadErr, setLoadErr]     = useState("");
  const [submitting, setSubmitting] = useState(false);
  const formErrors = useFormErrors();
  const { errors } = formErrors;

  useEffect(() => {
    if (!isEdit) return;
    getDriverById(id)
      .then(r => {
        const d = r.data;
        setFields({
          full_name: d.fullName || "",
          phone: d.phone || "",
          email: d.email || "", password: ""
        });
        setHasLogin(Boolean(d.email));
      })
      .catch(() => setLoadErr("Could not load driver. Please go back and try again."))
      .finally(() => setLoading(false));
  }, [id, isEdit]);

  function set(key, val) {
    setFields(prev => ({ ...prev, [key]: val }));
    formErrors.clear(key);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const email = fields.email.trim();
    const password = fields.password;
    const payload = { full_name: fields.full_name.trim(), phone: fields.phone.trim() };

    // Login fields go together; a lone email used to be dropped without telling anyone.
    const found = {};
    if (!payload.full_name) found.full_name = "Enter the driver's name.";
    if (hasLogin) {
      if (password) payload.password = password;
    } else if (email || password) {
      if (!email) found.email = "Enter a login email too, or clear the password to skip the driver login.";
      else if (emailError(email)) found.email = emailError(email);
      if (!password) found.password = "Enter a password too, or clear the email to skip the driver login.";
      payload.email = email;
      payload.password = password;
    }
    if (payload.password && payload.password.length < 8) {
      found.password = `Password must be at least 8 characters. It has ${payload.password.length}.`;
    }
    if (Object.keys(found).length) {
      formErrors.show(found);
      return;
    }
    formErrors.reset();

    setSubmitting(true);
    try {
      if (isEdit) {
        await updateDriver(id, payload);
        navigate(`/admin/drivers/${id}`);
      } else {
        const res = await createDriver(payload);
        navigate(`/admin/drivers/${res.data.id}`);
      }
    } catch (err) {
      formErrors.showServer(err, "Could not save the driver.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AdminWorkspaceLayout
      badge="Driver management"
      title={isEdit ? "Edit driver" : "Add new driver"}
      description={isEdit ? "Update the driver's basic profile." : "Register a driver with the basic details needed to start."}
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row">
          <button className="af-back-btn" type="button" onClick={() => navigate(isEdit ? `/admin/drivers/${id}` : "/admin/drivers")}>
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
            <div><strong>Loading...</strong><p>Fetching driver data</p></div>
          </div>
        ) : (
          <form className="af-form" onSubmit={handleSubmit} noValidate ref={formErrors.formRef}>

            {/* Personal info */}
            <div className="af-section">
              <p className="af-section-title">Personal details</p>
              <div className="af-grid-3">
                <Field label="Name" required error={errors.full_name}>
                  <input className="af-input" type="text" placeholder="e.g. James Williams" value={fields.full_name} name="full_name" onChange={e => set("full_name", e.target.value)} required />
                </Field>
                <Field label="Contact number" error={errors.phone}>
                  <input className="af-input" type="tel" placeholder="e.g. 07911 123456" value={fields.phone} name="phone" onChange={e => set("phone", e.target.value)} />
                </Field>
              </div>
            </div>

            {/* Driver app login: create one, or reset the password of an existing one */}
            <div className="af-section">
              <p className="af-section-title">Driver app login</p>
              <p style={{ fontSize: "var(--fs-12)", color: "#5F6B7A", margin: "0 0 14px" }}>
                {hasLogin
                  ? "This driver already has a login. Enter a new password only if you want to reset it; they will be signed out of every device."
                  : "Optional. Add an email and an initial password so the driver can use the driver app. Leave both empty to skip."}
              </p>
              <div className="af-grid-3">
                <Field label="Login email" hint={hasLogin ? "Login email cannot be changed here." : undefined} error={errors.email}>
                  <input className="af-input" type="email" placeholder="driver@company.co.uk" value={fields.email} name="email" onChange={e => set("email", e.target.value)} disabled={hasLogin} autoComplete="off" />
                </Field>
                <Field label={hasLogin ? "New password" : "Password"} hint="Minimum 8 characters" error={errors.password}>
                  <input className="af-input" type="password" placeholder={hasLogin ? "Leave blank to keep current" : "Set initial password"} value={fields.password} name="password" onChange={e => set("password", e.target.value)} autoComplete="new-password" />
                </Field>
              </div>
            </div>

            <FormErrorSummary errors={errors} general={formErrors.general} labels={LABELS} onPick={formErrors.focusField} />

            <div className="af-actions">
              <button type="button" className="header-action-button" onClick={() => navigate(isEdit ? `/admin/drivers/${id}` : "/admin/drivers")}>
                Cancel
              </button>
              <button type="submit" className="af-submit-btn" disabled={submitting}>
                {submitting ? "Saving..." : isEdit ? "Save changes →" : "Register driver →"}
              </button>
            </div>
          </form>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
