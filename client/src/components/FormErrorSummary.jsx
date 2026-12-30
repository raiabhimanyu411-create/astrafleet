// Shown next to the Save button when a form can't be saved. Names every wrong field in words
// the user sees on screen, and each name jumps to that field.
export function FormErrorSummary({ errors = {}, general = "", labels = {}, onPick, action = "save" }) {
  // Same order as the fields on the page (labels are listed in page order).
  const order = Object.keys(labels);
  const rank = name => (order.includes(name) ? order.indexOf(name) : order.length);
  const items = Object.entries(errors).filter(([, message]) => message).sort((a, b) => rank(a[0]) - rank(b[0]));
  if (!items.length && !general) return null;

  const title = items.length
    ? `Couldn't ${action} yet: please fix ${items.length === 1 ? "1 thing" : `${items.length} things`}`
    : `Couldn't ${action}`;

  return (
    <div className="state-card error af-error-summary" role="alert">
      <span className="state-dot error" />
      <div>
        <strong>{asLabel(title, 14)}</strong>
        {general && <p>{general}</p>}
        {items.length > 0 && (
          <ul>
            {items.map(([name, message]) => (
              <li key={name}>
                <button type="button" className="af-error-link" onClick={() => onPick?.(name)}>
                  {labels[name] || name}
                </button>
                <span>: {message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}import { asLabel } from "../utils/titleCase";

