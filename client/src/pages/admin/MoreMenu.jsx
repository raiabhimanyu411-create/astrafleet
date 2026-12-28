import { useEffect, useRef, useState } from "react";

// A "More" button with the actions that are not needed every day. items: [{ label, onClick, disabled }].
export function MoreMenu({ items }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const button = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const outside = (event) => { if (!root.current?.contains(event.target)) setOpen(false); };
    const escape = (event) => { if (event.key === "Escape") { setOpen(false); button.current?.focus(); } };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  return (
    <div className="mp-menu" ref={root}>
      <button className="header-action-button" type="button" ref={button} aria-expanded={open} onClick={() => setOpen((current) => !current)}>More <span aria-hidden="true">▾</span></button>
      {open && (
        <div className="mp-menu-list">
          {items.map((item) => (
            <button key={item.label} type="button" disabled={item.disabled} onClick={() => { setOpen(false); item.onClick(); }}>{item.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}
