import { asLabel } from "../utils/titleCase";
import { useEffect, useId, useRef, useState } from "react";
import "./AppDialog.css";
import { DateInput } from "./DateInput";

// The app's own dialogs and toasts, replacing window.confirm / prompt / alert.
// Promise based, so call sites stay one line:
//   if (!(await confirmDialog({ title: "Delete AB12CDE?", tone: "danger", confirmLabel: "Delete" }))) return;
//   const values = await formDialog({ title, fields: [{ name: "reason", label: "Reason", required: true }] });
//   if (!values) return;            // cancelled
//   toast("Could not save document.", "danger");
// <DialogHost /> is mounted once in App.jsx. Dialogs queue: a second request waits for the first.

let push = null;
let nextId = 1;
const queue = [];

function open(request) {
  return new Promise((resolve) => {
    const item = { ...request, resolve, id: nextId++ };
    if (push) push(item);
    else queue.push(item);
  });
}

export function confirmDialog({ title, message = "", confirmLabel = "Confirm", cancelLabel = "Cancel", tone = "primary" } = {}) {
  return open({ kind: "confirm", title, message, confirmLabel, cancelLabel, tone }).then(Boolean);
}

// Field: { name, label, type: "text"|"password"|"textarea"|"date"|"money"|"choice"|"select", required, minLength, min, max,
//          defaultValue, placeholder, hint, options: [{ value, label, disabled }] (choice / select), validate(value, values) -> error }
// Resolves to { [name]: value } or null when cancelled. Money fields resolve to numbers (or null when empty).
export function formDialog({ title, message = "", fields = [], confirmLabel = "Save", cancelLabel = "Cancel", tone = "primary" } = {}) {
  return open({ kind: "form", title, message, fields, confirmLabel, cancelLabel, tone });
}

// One-field shortcut, resolves to the trimmed text or null.
export async function promptDialog({ title, message = "", label = "Reason", required = true, minLength = 0, placeholder = "", defaultValue = "", multiline = true, confirmLabel = "Save", tone = "primary" } = {}) {
  const values = await formDialog({
    title, message, confirmLabel, tone,
    fields: [{ name: "value", label, required, minLength, placeholder, defaultValue, type: multiline ? "textarea" : "text" }]
  });
  return values ? values.value : null;
}

let pushToast = null;
export function toast(message, tone = "neutral") {
  if (pushToast) pushToast({ id: `${Date.now()}-${Math.random()}`, message, tone });
}

function initialValues(fields) {
  return Object.fromEntries(fields.map((field) => [field.name, field.defaultValue == null ? "" : String(field.defaultValue)]));
}

function fieldError(field, raw, values) {
  const value = String(raw ?? "").trim();
  if (field.required && !value) return `${field.label} is required.`;
  // Custom rules run even on an empty field (e.g. "notes are needed when Other is picked").
  const custom = field.validate ? field.validate(value, values) || "" : "";
  if (custom) return custom;
  if (!value) return "";
  if (field.minLength && value.length < field.minLength) return `${field.label} must be at least ${field.minLength} characters.`;
  if (field.type === "money") {
    const number = Number(value);
    if (!Number.isFinite(number)) return `${field.label} must be an amount in pounds.`;
    if (field.min != null && number < field.min) return `${field.label} cannot be less than £${Number(field.min).toFixed(2)}.`;
  }
  if (field.type === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${field.label} must be a valid date.`;
    if (field.max && value > field.max) return `${field.label} cannot be after ${field.max.split("-").reverse().join("/")}.`;
    if (field.min && value < field.min) return `${field.label} cannot be before ${field.min.split("-").reverse().join("/")}.`;
  }
  return "";
}

function Field({ field, value, error, onChange, autoFocus }) {
  const id = useId();
  const describedBy = [field.hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(" ") || undefined;
  const common = {
    id,
    name: field.name,
    value,
    autoFocus,
    "aria-invalid": Boolean(error),
    "aria-describedby": describedBy,
    onChange: (event) => onChange(event.target.value)
  };
  return (
    <div className={`ad-field${error ? " has-error" : ""}`}>
      {field.type === "choice" ? (
        <fieldset className="ad-choices" aria-describedby={describedBy}>
          <legend>{asLabel(field.label)}{field.required && <span className="ad-req" aria-hidden="true"> *</span>}</legend>
          {field.options.map((option, index) => (
            <label className={`ad-choice${value === option.value ? " selected" : ""}`} key={option.value}>
              <input type="radio" name={field.name} value={option.value} checked={value === option.value} autoFocus={autoFocus && index === 0} onChange={() => onChange(option.value)} />
              <span>{asLabel(option.label)}</span>
            </label>
          ))}
        </fieldset>
      ) : (
        <>
          <label htmlFor={id}>{asLabel(field.label)}{field.required && <span className="ad-req" aria-hidden="true"> *</span>}</label>
          {field.type === "select" ? (
            <select {...common}>
              {field.options.map((option) => (
                <option key={option.value} value={option.value} disabled={option.disabled}>{asLabel(option.label)}</option>
              ))}
            </select>
          ) : field.type === "textarea" ? (
            <textarea {...common} rows={3} placeholder={field.placeholder} />
          ) : field.type === "money" ? (
            <div className="ad-money">
              <span aria-hidden="true">£</span>
              <input {...common} type="number" inputMode="decimal" step="0.01" min={field.min ?? 0} placeholder={field.placeholder || "0.00"} />
            </div>
          ) : field.type === "date" ? (
            <DateInput {...common} min={field.min} max={field.max} />
          ) : (
            <input
              {...common}
              type={field.type === "password" ? "password" : "text"}
              autoComplete={field.autoComplete || (field.type === "password" ? "new-password" : undefined)}
              min={field.type === "date" ? field.min : undefined}
              max={field.type === "date" ? field.max : undefined}
              placeholder={field.placeholder}
            />
          )}
        </>
      )}
      {field.hint && <p className="ad-hint" id={`${id}-hint`}>{field.hint}</p>}
      {error && <p className="ad-error" id={`${id}-error`} role="alert">{error}</p>}
    </div>
  );
}

function Dialog({ request, onClose }) {
  const titleId = useId();
  const messageId = useId();
  const panelRef = useRef(null);
  const fields = request.kind === "form" ? request.fields : [];
  const [values, setValues] = useState(() => initialValues(fields));
  const [errors, setErrors] = useState({});

  function finish(result) {
    onClose(result);
  }

  function submit(event) {
    event?.preventDefault();
    if (request.kind === "confirm") return finish(true);
    const nextErrors = {};
    for (const field of fields) {
      const error = fieldError(field, values[field.name], values);
      if (error) nextErrors[field.name] = error;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) return undefined;
    const result = Object.fromEntries(fields.map((field) => {
      const raw = String(values[field.name] ?? "").trim();
      if (field.type === "money") return [field.name, raw === "" ? null : Number(raw)];
      return [field.name, raw];
    }));
    return finish(result);
  }

  // Keep keyboard focus inside the dialog; Escape cancels.
  useEffect(() => {
    const panel = panelRef.current;
    if (request.kind === "confirm") panel?.querySelector(".ad-confirm")?.focus();
    function onKey(event) {
      if (event.key === "Escape") { event.preventDefault(); finish(request.kind === "confirm" ? false : null); return; }
      if (event.key !== "Tab" || !panel) return;
      const focusable = [...panel.querySelectorAll("button, input, textarea, select, [tabindex]:not([tabindex='-1'])")].filter((el) => !el.disabled);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const cancelValue = request.kind === "confirm" ? false : null;
  return (
    <div className="ad-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) finish(cancelValue); }}>
      <form
        ref={panelRef}
        className={`ad-panel ad-${request.tone}`}
        role={request.kind === "confirm" ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={request.message ? messageId : undefined}
        onSubmit={submit}
        noValidate
      >
        <h2 id={titleId}>{asLabel(request.title, 14)}</h2>
        {request.message && <p className="ad-message" id={messageId}>{request.message}</p>}
        {fields.map((field, index) => (
          <Field
            key={field.name}
            field={field}
            value={values[field.name]}
            error={errors[field.name]}
            autoFocus={index === 0}
            onChange={(value) => {
              setValues((current) => ({ ...current, [field.name]: value }));
              if (errors[field.name]) setErrors((current) => ({ ...current, [field.name]: "" }));
            }}
          />
        ))}
        <div className="ad-actions">
          <button className="ad-btn" type="button" onClick={() => finish(cancelValue)}>{request.cancelLabel}</button>
          <button className={`ad-btn ad-confirm ${request.tone === "danger" ? "is-danger" : "is-primary"}`} type="submit">{request.confirmLabel}</button>
        </div>
      </form>
    </div>
  );
}

export function DialogHost() {
  const [current, setCurrent] = useState(null);
  const [toasts, setToasts] = useState([]);
  const returnFocus = useRef(null);
  const pending = useRef([]);

  useEffect(() => {
    push = (item) => {
      setCurrent((active) => {
        if (active) { pending.current.push(item); return active; }
        returnFocus.current = document.activeElement;
        return item;
      });
    };
    while (queue.length) push(queue.shift());
    pushToast = (item) => {
      setToasts((list) => [...list.slice(-3), item]);
      window.setTimeout(() => setToasts((list) => list.filter((entry) => entry.id !== item.id)), item.tone === "danger" ? 7000 : 4000);
    };
    return () => { push = null; pushToast = null; };
  }, []);

  function close(result) {
    current.resolve(result);
    const next = pending.current.shift() || null;
    setCurrent(next);
    if (!next) {
      const target = returnFocus.current;
      window.setTimeout(() => target?.focus?.(), 0);
    }
  }

  return (
    <>
      {current && <Dialog key={current.id} request={current} onClose={close} />}
      <div className="ad-toasts" role="status" aria-live="polite">
        {toasts.map((item) => (
          <div className={`ad-toast ad-toast-${item.tone}`} key={item.id}>
            <span>{item.message}</span>
            <button type="button" aria-label="Dismiss" onClick={() => setToasts((list) => list.filter((entry) => entry.id !== item.id))}>×</button>
          </div>
        ))}
      </div>
    </>
  );
}
