import { asLabel } from "../utils/titleCase";
import { Children, cloneElement, isValidElement, useId } from "react";

const CONTROLS = new Set(["input", "select", "textarea"]);

// Label + control + hint/error. The label is tied to the first input / select / textarea inside, so a
// click on the label focuses it and screen readers announce its name, hint and error.
export function FormField({ label, hint, error, required = false, children, className = "" }) {
  const autoId = useId();
  const items = Children.toArray(children);
  const control = items.find(child => isValidElement(child) && CONTROLS.has(child.type));
  const controlId = control ? control.props.id || autoId : undefined;
  const hintId = hint ? `${autoId}-hint` : undefined;
  const errorId = error ? `${autoId}-error` : undefined;
  const describedBy = [control?.props["aria-describedby"], errorId, hintId].filter(Boolean).join(" ") || undefined;

  return (
    <div className={`af-field${className ? ` ${className}` : ""}`}>
      <label className="af-label" htmlFor={controlId}>
        {asLabel(label)}{required && <span className="af-required" aria-hidden="true"> *</span>}
      </label>
      {items.map(child => (child === control
        ? cloneElement(child, { id: controlId, "aria-describedby": describedBy, "aria-invalid": error ? true : child.props["aria-invalid"], "aria-required": required || child.props["aria-required"] || undefined })
        : child))}
      {error && <p className="af-field-error" id={errorId}>{error}</p>}
      {hint && <p className="af-hint" id={hintId}>{hint}</p>}
    </div>
  );
}
