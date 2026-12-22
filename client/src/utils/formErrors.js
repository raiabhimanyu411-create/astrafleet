import { useCallback, useRef, useState } from "react";
import { apiErrorField, apiErrorMessage } from "./apiError";

// UK formats, same rules as the server, so mistakes show before Save is pressed.
const UK_POSTCODE = /^(GIR ?0AA|[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2})$/;
const UK_VAT = /^(GB)?(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function postcodeError(value) {
  const clean = String(value || "").toUpperCase().replace(/\s+/g, "");
  if (!clean) return "";
  const spaced = `${clean.slice(0, -3)} ${clean.slice(-3)}`;
  return UK_POSTCODE.test(spaced) ? "" : `"${String(value).trim()}" is not a UK postcode. Use the format DE74 2TZ.`;
}

// Letters and numbers only, 2-10 of them, at least one number (same rule as the server).
export function registrationError(value, label = "Registration") {
  const text = String(value || "").trim();
  if (!text) return "";
  const compact = text.toUpperCase().replace(/\s+/g, "");
  if (!/^[A-Z0-9]+$/.test(compact)) return `${label} can only contain letters and numbers, e.g. AB12 CDE. "${text}" has other characters.`;
  if (compact.length < 2 || compact.length > 10) return `${label} must be 2 to 10 letters and numbers, e.g. AB12 CDE. "${text}" has ${compact.length}.`;
  if (!/\d/.test(compact)) return `${label} must contain at least one number, e.g. AB12 CDE.`;
  return "";
}

export function vatError(value) {
  const clean = String(value || "").toUpperCase().replace(/\s+/g, "");
  if (!clean) return "";
  return UK_VAT.test(clean) ? "" : "A UK VAT number is GB followed by 9 digits, e.g. GB123456789.";
}

export function emailError(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  return EMAIL.test(text) ? "" : `"${text}" is not an email address. It should look like name@company.co.uk.`;
}

// Puts the cursor in the first wrong field (in page order) and scrolls it into view.
function focusFirst(form, fields) {
  if (!form || !fields.length) return;
  const wanted = new Set(fields);
  const target = [...form.querySelectorAll("[name]")].find(el => wanted.has(el.getAttribute("name")));
  if (!target) return;
  target.scrollIntoView({ block: "center", behavior: "smooth" });
  target.focus({ preventScroll: true });
}

// Field errors for a form. Give each input a `name` matching its key in `errors`.
//   show(errors)          after your own checks fail
//   showServer(err, msg)  after the API refuses; uses the server's `field` when it sends one
//   clear(name)           when the user edits that field
export function useFormErrors() {
  const formRef = useRef(null);
  const [errors, setErrors] = useState({});
  const [general, setGeneral] = useState("");

  const show = useCallback((fieldErrors, generalMessage = "") => {
    setErrors(fieldErrors);
    setGeneral(generalMessage);
    requestAnimationFrame(() => focusFirst(formRef.current, Object.keys(fieldErrors)));
  }, []);

  const showServer = useCallback((err, fallback) => {
    const message = apiErrorMessage(err, fallback);
    const field = apiErrorField(err);
    const hasInput = field && formRef.current?.querySelector(`[name="${field}"]`);
    if (hasInput) show({ [field]: message });
    else show({}, message);
  }, [show]);

  const clear = useCallback((name) => {
    setErrors(prev => {
      if (!prev[name]) return prev;
      const next = { ...prev };
      delete next[name];
      return next;
    });
  }, []);

  const reset = useCallback(() => { setErrors({}); setGeneral(""); }, []);

  const focusField = useCallback((name) => focusFirst(formRef.current, [name]), []);

  return { formRef, errors, setErrors, general, show, showServer, clear, reset, focusField };
}
