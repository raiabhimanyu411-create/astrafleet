import { useEffect, useRef, useState } from "react";
import "./DateInput.css";

// UK date boxes. The browser's own date box shows the date in the browser's language (12/31/2026 on a
// US browser), so these always show DD/MM/YYYY and 24-hour time, but keep the same value format as the
// native boxes ("YYYY-MM-DD" and "YYYY-MM-DDTHH:mm") so forms and the server need no change.
// onChange and onBlur get an event-like object: event.target.value / event.target.name.

const pad = (n) => String(n).padStart(2, "0");

export function isoToUk(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
}

// "31/12/2026", "31-12-26", "31.12.2026", "31122026" or a pasted "2026-12-31" -> "2026-12-31"; else null.
export function ukToIso(text) {
  const t = String(text || "").trim();
  if (!t) return "";
  let d, mo, y;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (m) [, y, mo, d] = m;
  else if ((m = /^(\d{1,2})[/.\-\s](\d{1,2})[/.\-\s](\d{2}|\d{4})$/.exec(t))) [, d, mo, y] = m;
  else if ((m = /^(\d{2})(\d{2})(\d{4})$/.exec(t))) [, d, mo, y] = m;
  else return null;
  y = Number(y.length === 2 ? `20${y}` : y);
  mo = Number(mo);
  d = Number(d);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d || y < 1900 || y > 2200) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}

// "9:30", "0930", "21.15" -> "09:30"; else null.
export function parseTime(text) {
  const t = String(text || "").trim();
  if (!t) return "";
  const m = /^(\d{1,2})(?:[:.\s]?(\d{2}))?$/.exec(t);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2] || 0);
  if (h > 23 || min > 59) return null;
  return `${pad(h)}:${pad(min)}`;
}

const fakeEvent = (value, name) => ({ target: { value, name }, currentTarget: { value, name } });

function rangeProblem(iso, min, max) {
  if (!iso) return "";
  if (min && iso < min.slice(0, 10)) return `Choose ${isoToUk(min)} or later.`;
  if (max && iso > max.slice(0, 10)) return `Choose ${isoToUk(max)} or earlier.`;
  return "";
}

function CalendarButton({ value, min, max, disabled, onPick, label }) {
  const ref = useRef(null);
  function open() {
    const el = ref.current;
    if (!el) return;
    try { el.showPicker(); } catch { el.focus(); el.click(); }
  }
  return (
    <span className="uk-date-pick">
      <input
        ref={ref}
        type="date"
        tabIndex={-1}
        aria-hidden="true"
        value={value || ""}
        min={min ? min.slice(0, 10) : undefined}
        max={max ? max.slice(0, 10) : undefined}
        onChange={(e) => e.target.value && onPick(e.target.value)}
      />
      <button type="button" className="uk-date-btn" onClick={open} disabled={disabled} aria-label={`Open calendar${label ? ` for ${label}` : ""}`} title="Open calendar">
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M5 1a.75.75 0 0 1 .75.75V3h4.5V1.75a.75.75 0 0 1 1.5 0V3h1A1.75 1.75 0 0 1 14.5 4.75v8.5A1.75 1.75 0 0 1 12.75 15h-9.5A1.75 1.75 0 0 1 1.5 13.25v-8.5A1.75 1.75 0 0 1 3.25 3h1V1.75A.75.75 0 0 1 5 1ZM3 7v6.25c0 .14.11.25.25.25h9.5a.25.25 0 0 0 .25-.25V7H3Z" /></svg>
      </button>
    </span>
  );
}

export function DateInput({
  value, defaultValue, onChange, onBlur, min, max, required, disabled, readOnly,
  name, id, className = "", style, placeholder = "DD/MM/YYYY", ...rest
}) {
  const controlled = value !== undefined;
  const [inner, setInner] = useState(defaultValue || "");
  const iso = controlled ? (value || "") : inner;
  const [text, setText] = useState(isoToUk(iso));
  const inputRef = useRef(null);

  // Follow changes made from outside (a reset, an auto-filled date), but not while the person is typing.
  useEffect(() => {
    const typed = ukToIso(text);
    if (typed !== (iso || "") && !(typed === null && document.activeElement === inputRef.current)) setText(isoToUk(iso));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [iso]);

  const parsed = ukToIso(text);
  const problem = parsed === null ? "Enter the date as DD/MM/YYYY." : rangeProblem(parsed, min, max);
  useEffect(() => { inputRef.current?.setCustomValidity(problem); }, [problem]);

  function commit(next) {
    if (!controlled) setInner(next);
    if (next !== iso) onChange?.(fakeEvent(next, name));
  }

  function handleText(e) {
    const t = e.target.value.replace(/[^\d/.\-\s]/g, "").slice(0, 10);
    setText(t);
    // Only a finished date is used while typing ("3/1/20" could still become 2026); a short year counts on leaving the box.
    const next = ukToIso(t);
    if (next !== null && (t === "" || /\d{4}$|^\d{4}-/.test(t.trim()))) commit(next);
  }

  function handleBlur() {
    const next = ukToIso(text);
    if (next !== null) commit(next);
    if (next) setText(isoToUk(next));
    onBlur?.(fakeEvent(next === null ? iso : next, name));
  }

  return (
    <span className={`uk-date${disabled ? " is-disabled" : ""}`} style={style}>
      <input
        {...rest}
        ref={inputRef}
        id={id}
        name={name}
        className={`${className} uk-date-text`.trim()}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder={placeholder}
        value={text}
        required={required}
        disabled={disabled}
        readOnly={readOnly}
        aria-invalid={rest["aria-invalid"] ?? (problem && text ? true : undefined)}
        title={problem || rest.title}
        onChange={handleText}
        onBlur={handleBlur}
      />
      {!readOnly && (
        <CalendarButton
          value={parsed || iso}
          min={min}
          max={max}
          disabled={disabled}
          label={rest["aria-label"]}
          onPick={(picked) => { setText(isoToUk(picked)); commit(picked); onBlur?.(fakeEvent(picked, name)); }}
        />
      )}
    </span>
  );
}

// Date and time together, value "YYYY-MM-DDTHH:mm" like a datetime-local box ("" until both are filled).
export function DateTimeInput({ value, onChange, min, max, required, disabled, readOnly, name, className = "", style, ...rest }) {
  const datePart = (value || "").slice(0, 10);
  const timePart = (value || "").slice(11, 16);
  const [date, setDate] = useState(datePart);
  const [timeText, setTimeText] = useState(timePart);
  const timeRef = useRef(null);

  useEffect(() => {
    const mine = date && parseTime(timeText) ? `${date}T${parseTime(timeText)}` : "";
    if (mine !== (value || "")) { setDate(datePart); setTimeText(timePart); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const time = parseTime(timeText);
  useEffect(() => { timeRef.current?.setCustomValidity(time === null ? "Enter the time as HH:MM (24-hour)." : ""); }, [time]);

  function emit(nextDate, nextTime) {
    const next = nextDate && nextTime ? `${nextDate}T${nextTime}` : "";
    if (next !== (value || "")) onChange?.(fakeEvent(next, name));
  }

  return (
    <span className={`uk-datetime${disabled ? " is-disabled" : ""}`} style={style}>
      <DateInput
        {...rest}
        name={name}
        className={className}
        value={date}
        min={min}
        max={max}
        required={required}
        disabled={disabled}
        readOnly={readOnly}
        onChange={(e) => { setDate(e.target.value); emit(e.target.value, parseTime(timeText)); }}
      />
      <input
        ref={timeRef}
        className={`${className} uk-time-text`.trim()}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder="HH:MM"
        maxLength={5}
        value={timeText}
        required={required}
        disabled={disabled}
        readOnly={readOnly}
        aria-label={rest["aria-label"] ? `${rest["aria-label"]} time` : "Time"}
        aria-invalid={rest["aria-invalid"] || (time === null ? true : undefined)}
        onChange={(e) => {
          const t = e.target.value.replace(/[^\d:.]/g, "").slice(0, 5);
          setTimeText(t);
          const parsedTime = parseTime(t);
          if (parsedTime !== null && (t === "" || /^\d{4}$|\d[:.]\d{2}$/.test(t))) emit(date, parsedTime);
        }}
        onBlur={() => { if (time !== null) emit(date, time); if (time) setTimeText(time); }}
      />
    </span>
  );
}
