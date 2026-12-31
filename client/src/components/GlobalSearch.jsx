import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import api from "../api/axios";
import { StatusPill } from "./StatusPill";
import { jobStatusName } from "../utils/names";
import "./GlobalSearch.css";

// One search box for the whole TMS (tester review, Dec 2026): jobs, customers, trucks, trailers,
// drivers and invoices, only from the pages the person may open. Ctrl+K (⌘K) or "/" opens it anywhere.
function SearchIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="gs-icon">
      <circle cx="8.5" cy="8.5" r="5.5" />
      <path d="M12.6 12.6 17 17" />
    </svg>
  );
}

function isTyping(target) {
  const tag = target?.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable;
}

export function GlobalSearch({ variant = "box", shortcut = false }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!shortcut) return undefined;
    function onKey(event) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen(true);
      } else if (event.key === "/" && !isTyping(event.target)) {
        event.preventDefault();
        setOpen(true);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [shortcut]);

  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || "");

  return (
    <>
      {variant === "icon" ? (
        <button type="button" className="gs-trigger-icon" aria-label="Search" onClick={() => setOpen(true)}>
          <SearchIcon />
        </button>
      ) : (
        <button type="button" className="gs-trigger" onClick={() => setOpen(true)}>
          <SearchIcon />
          <span className="gs-trigger-text">Search</span>
          <kbd>{isMac ? "⌘K" : "Ctrl K"}</kbd>
        </button>
      )}
      {open && createPortal(<SearchPalette onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function SearchPalette({ onClose }) {
  const navigate = useNavigate();
  const inputRef = useRef(null);
  const [query, setQuery] = useState("");
  const [groups, setGroups] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [active, setActive] = useState(0);

  useEffect(() => { inputRef.current?.focus(); }, []);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setGroups([]);
      setError("");
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      api.get("/api/admin/search", { params: { q } })
        .then(({ data }) => {
          if (cancelled) return;
          setGroups(data.groups || []);
          setError("");
          setActive(0);
        })
        .catch(() => { if (!cancelled) setError("Search is not working right now. Try again."); })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, 220);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query]);

  const flat = useMemo(() => groups.flatMap((group) => group.items.map((item) => ({ ...item, group: group.key }))), [groups]);

  function go(item) {
    if (!item) return;
    onClose();
    navigate(item.to);
  }

  function onKeyDown(event) {
    if (event.key === "Escape") { event.preventDefault(); onClose(); }
    else if (event.key === "ArrowDown") { event.preventDefault(); setActive((i) => Math.min(flat.length - 1, i + 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
    else if (event.key === "Enter") { event.preventDefault(); go(flat[active]); }
  }

  useEffect(() => {
    document.querySelector(`.gs-item[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const q = query.trim();
  let index = -1;

  return (
    <div className="gs-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="gs-dialog" role="dialog" aria-modal="true" aria-label="Search the TMS">
        <div className="gs-input-row">
          <SearchIcon />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Job number, customer, registration, driver, invoice…"
            aria-label="Search"
            role="combobox"
            aria-expanded={flat.length > 0}
            aria-controls="gs-results"
            aria-activedescendant={flat.length ? `gs-item-${active}` : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          <button type="button" className="gs-close" onClick={onClose} aria-label="Close search">Esc</button>
        </div>
        <div className="gs-results" id="gs-results" role="listbox">
          {q.length < 2 && <p className="gs-hint">Type at least 2 letters. Postcodes and registrations work with or without the space.</p>}
          {q.length >= 2 && loading && !flat.length && <p className="gs-hint">Searching…</p>}
          {error && <p className="gs-hint gs-error">{error}</p>}
          {q.length >= 2 && !loading && !error && !flat.length && <p className="gs-hint">Nothing found for “{q}”.</p>}
          {groups.map((group) => (
            <section key={group.key} className="gs-group">
              <h3>{group.label}</h3>
              {group.items.map((item) => {
                index += 1;
                const i = index;
                return (
                  <button
                    key={`${group.key}-${item.id}`}
                    id={`gs-item-${i}`}
                    data-index={i}
                    type="button"
                    role="option"
                    aria-selected={i === active}
                    className={`gs-item${i === active ? " active" : ""}`}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => go(item)}
                  >
                    <span className="gs-item-text">
                      <strong>{item.title}</strong>
                      {item.subtitle && <small>{item.subtitle}</small>}
                    </span>
                    {item.status && <StatusPill>{group.key === "jobs" ? jobStatusName(item.status) : item.status}</StatusPill>}
                  </button>
                );
              })}
            </section>
          ))}
        </div>
        <footer className="gs-foot"><span>↑ ↓ to move</span><span>Enter to open</span><span>Esc to close</span></footer>
      </div>
    </div>
  );
}
