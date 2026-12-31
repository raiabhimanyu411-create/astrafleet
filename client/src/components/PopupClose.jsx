// The one close button for every popup and side panel: a cross at the top right (styles/popups.css).
export function PopupClose({ onClick, label = "Close" }) {
  return (
    <button type="button" className="af-popup-close" onClick={onClick} aria-label={label} title={label}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9" /></svg>
    </button>
  );
}
