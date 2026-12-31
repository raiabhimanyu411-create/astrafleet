import { useEffect, useRef, useState } from "react";
import { asLabel } from "../utils/titleCase";

// One "More ▾" button for a page's less used actions (tester review: one blue button on the title
// line, everything else under More). items: [{ label, onClick, danger?, disabled?, title? }]
export function MoreMenu({ items, label = "More", className = "header-action-button" }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => { if (!wrapRef.current?.contains(event.target)) setOpen(false); };
    const onKey = (event) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);
  const visible = items.filter(Boolean);
  if (!visible.length) return null;
  return (
    <div className="af-more" ref={wrapRef}>
      <button className={className} type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {label} ▾
      </button>
      {open && (
        <div className="af-more-list" role="menu">
          {visible.map(item => (
            <button key={item.label} role="menuitem" type="button" className={item.danger ? "danger" : ""} disabled={item.disabled} title={item.title}
              onClick={() => { setOpen(false); item.onClick(); }}>
              {asLabel(item.label)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
