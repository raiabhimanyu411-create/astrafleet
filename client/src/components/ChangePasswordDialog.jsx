import { useEffect, useState } from "react";
import { changeMyPassword } from "../api/authApi";
import { apiErrorField, apiErrorMessage } from "../utils/apiError";
import { toast } from "./AppDialog";
import "./AppDialog.css";

const FIELDS = [
  { name: "currentPassword", label: "Current Password", autoComplete: "current-password" },
  { name: "newPassword", label: "New Password", autoComplete: "new-password", hint: "At least 8 characters." },
  { name: "repeat", label: "Repeat New Password", autoComplete: "new-password" }
];

// An office employee changes their own password (admins do it in Settings). Stays open when the server refuses.
export function ChangePasswordDialog({ onClose }) {
  const [values, setValues] = useState({ currentPassword: "", newPassword: "", repeat: "" });
  const [error, setError] = useState({ field: "", text: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape" && !saving) onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  async function submit(event) {
    event.preventDefault();
    if (!values.currentPassword) return setError({ field: "currentPassword", text: "Enter your current password." });
    if (values.newPassword.trim().length < 8) return setError({ field: "newPassword", text: "Use at least 8 characters." });
    if (values.newPassword !== values.repeat) return setError({ field: "repeat", text: "The two new passwords are not the same." });
    setSaving(true);
    try {
      const { data } = await changeMyPassword({ currentPassword: values.currentPassword, newPassword: values.newPassword });
      toast(data.message);
      return onClose();
    } catch (err) {
      setError({ field: apiErrorField(err) || "repeat", text: apiErrorMessage(err, "Could not change your password.") });
      return setSaving(false);
    }
  }

  return (
    <div className="ad-backdrop">
      <form className="ad-panel ad-primary" role="dialog" aria-modal="true" aria-labelledby="own-password-title" onSubmit={submit} noValidate>
        <h2 id="own-password-title">Change Password</h2>
        <p className="ad-message">You stay signed in here. Your other devices are signed out.</p>
        {FIELDS.map((field, index) => (
          <div className={`ad-field${error.field === field.name ? " has-error" : ""}`} key={field.name}>
            <label htmlFor={`own-${field.name}`}>{field.label}</label>
            <input
              id={`own-${field.name}`}
              type="password"
              autoComplete={field.autoComplete}
              autoFocus={index === 0}
              value={values[field.name]}
              aria-invalid={error.field === field.name}
              onChange={(event) => { const { value } = event.target; setValues((now) => ({ ...now, [field.name]: value })); setError({ field: "", text: "" }); }}
            />
            {field.hint && <p className="ad-hint">{field.hint}</p>}
            {error.field === field.name && <p className="ad-error" role="alert">{error.text}</p>}
          </div>
        ))}
        <div className="ad-actions">
          <button className="ad-btn" type="button" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="ad-btn ad-confirm is-primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Change Password"}</button>
        </div>
      </form>
    </div>
  );
}
