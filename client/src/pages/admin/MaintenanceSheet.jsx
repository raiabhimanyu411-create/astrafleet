import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getMaintenanceSheet, getMaintenanceSheetHistory, saveMaintenanceSheet } from "../../api/maintenanceApi";
import { StateNotice } from "../../components/StateNotice";
import { apiErrorMessage } from "../../utils/apiError";
import { addDays, parseClipboard, parseSheetDate, showDate, toClipboard, toCsv, weekStart } from "../../utils/sheetCells";
import "./MaintenanceSheet.css";

// kind "record": signed work with a document, opened in its own form. week: due by the end of that week.
const COLUMNS = [
  { id: "registration", label: "Reg", kind: "asset", width: 112 },
  { id: "fleetCode", label: "Fleet code", kind: "asset", width: 104 },
  { id: "status", label: "Dispatch", kind: "asset", width: 190 },
  { id: "inspection", label: "Safety inspection", kind: "record", service: "Safety inspection", week: true, legal: true, width: 138 },
  { id: "brake", label: "Brake test", kind: "record", service: "Brake test", week: true, width: 128 },
  { id: "mot", label: "MOT expiry", kind: "record", service: "MOT", legal: true, width: 112 },
  { id: "insurance", label: "Insurance expiry", kind: "date", legal: true, adminExtends: true, width: 124 },
  { id: "road_tax", label: "Road tax expiry", kind: "date", legal: true, adminExtends: true, width: 120 },
  { id: "tacho", label: "Tacho calibration", kind: "date", adminExtends: true, width: 130 },
  { id: "service_due", label: "Next full service", kind: "date", group: "service", width: 126 },
  { id: "garage", label: "Garage", kind: "text", group: "service", width: 170 },
  { id: "cost", label: "Est. cost", kind: "money", group: "service", width: 96 },
  { id: "notes", label: "Notes", kind: "text", group: "service", width: 240 }
];
const FILTERS = [
  { id: "all", label: "Everything" },
  { id: "late", label: "Late or expired" },
  { id: "soon", label: "Due soon" },
  { id: "blocked", label: "Cannot be dispatched" }
];
const MAX_AT_ONCE = 500;
const LAST_COLUMN = COLUMNS.length - 1;
const editable = (column) => ["date", "text", "money"].includes(column.kind);
const hasDate = (column) => column.kind === "record" || column.kind === "date";
const applies = (row, column) => column.kind === "asset" || column.id in row.values;
const cellKey = (row, column) => `${row.key}|${column.id}`;
const between = (value, a, b) => value >= Math.min(a, b) && value <= Math.max(a, b);

function rawValue(row, column) {
  if (column.id === "status") return row.blockers.join(", ") || "OK";
  return (column.kind === "asset" ? row[column.id] : row.values[column.id]) || "";
}

function shownValue(row, column) {
  const value = rawValue(row, column);
  if (hasDate(column)) return value && (column.week ? `w/c ${showDate(weekStart(value))}` : showDate(value));
  if (column.kind === "money" && value) return `£${Number(value).toLocaleString("en-GB", { minimumFractionDigits: Number(value) % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
  return value;
}

// late: past its last day. soon: within 30 days, for the 6-weekly work within 14 (or every row would be yellow). missing: a legal date nobody has recorded.
function toneOf(row, column, today) {
  if (!applies(row, column)) return "off";
  if (column.id === "status") return row.blockers.length ? "late" : "ok";
  if (!hasDate(column)) return "";
  const value = row.values[column.id];
  if (!value) return column.legal ? "missing" : "";
  if ((column.week ? addDays(weekStart(value), 6) : value) < today) return "late";
  return value <= addDays(today, column.week ? 14 : 30) ? "soon" : "";
}

// Returns { value } to store, or { error } to show.
function readTyped(column, typed, today) {
  const text = String(typed ?? "").trim();
  if (column.kind === "date") {
    if (!text) return { value: "" };
    const value = parseSheetDate(text, today);
    return value ? { value } : { error: `"${text}" is not a date. Type it like 31/03/2027.` };
  }
  if (column.kind === "money") {
    const amount = text.replace(/[£,\s]/g, "");
    if (!amount) return { value: "" };
    return /^\d+(\.\d{1,2})?$/.test(amount) ? { value: String(Number(amount)) } : { error: `"${text}" is not an amount. Type it like 450 or 450.50.` };
  }
  return { value: text };
}

function CellEditor({ start, kind, label, onFinish }) {
  const [text, setText] = useState(start);
  const finished = useRef(false);
  const input = useRef(null);
  useLayoutEffect(() => { input.current.focus(); input.current.setSelectionRange(start.length, start.length); }, [start]);
  const finish = (result) => {
    if (finished.current) return;
    finished.current = true;
    onFinish(result);
  };
  return (
    <input
      className="mx-sheet-input"
      ref={input}
      aria-label={label}
      value={text}
      inputMode={kind === "money" ? "decimal" : undefined}
      placeholder={kind === "date" ? "dd/mm/yyyy" : undefined}
      onChange={(event) => setText(event.target.value)}
      onBlur={() => finish({ text, move: null })}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") finish({ cancel: true });
        else if (event.key === "Enter") { event.preventDefault(); finish({ text, move: [event.shiftKey ? -1 : 1, 0] }); }
        else if (event.key === "Tab") { event.preventDefault(); finish({ text, move: [0, event.shiftKey ? -1 : 1] }); }
      }}
      onPaste={(event) => event.stopPropagation()}
      onCopy={(event) => event.stopPropagation()}
    />
  );
}

const SheetRow = memo(function SheetRow({ row, index, today, activeColumn, from, to, editing, issues, actions }) {
  return (
    <tr aria-rowindex={index + 2}>
      {COLUMNS.map((column, c) => {
        const issue = issues?.[column.id];
        const isActive = c === activeColumn;
        const tone = toneOf(row, column, today);
        const shown = shownValue(row, column);
        const classes = ["mx-cell", `mx-cell-${column.kind}`];
        if (tone) classes.push(`tone-${tone}`);
        if (from !== null && c >= from && c <= to) classes.push("selected");
        if (isActive) classes.push("active");
        if (issue) classes.push(issue.state);
        const Tag = column.id === "registration" ? "th" : "td";
        return (
          <Tag
            key={column.id}
            className={classes.join(" ")}
            scope={column.id === "registration" ? "row" : undefined}
            data-cell={`${index}:${c}`}
            tabIndex={isActive ? 0 : -1}
            aria-colindex={c + 1}
            aria-selected={from !== null && c >= from && c <= to}
            aria-readonly={!editable(column) || tone === "off" || undefined}
            aria-invalid={issue && issue.state !== "saving" ? true : undefined}
            title={issue?.message || (column.id === "status" || column.id === "notes" ? shown : undefined)}
            onMouseDown={(event) => actions.pointerDown(event, index, c)}
            onMouseEnter={(event) => actions.pointerEnter(event, index, c)}
            onDoubleClick={() => actions.open(index, c)}
          >
            {isActive && editing ? (
              <CellEditor
                start={editing.text}
                kind={column.kind}
                label={`${row.registration} ${column.label}`}
                onFinish={actions.finishEdit}
              />
            ) : tone === "off" ? <span aria-label="Does not apply">–</span>
              : tone === "missing" && !shown ? <span className="mx-cell-missing">Not recorded</span>
                : column.id === "status" && row.blockers.length > 1 ? `${row.blockers[0]} +${row.blockers.length - 1}`
                  : shown}
          </Tag>
        );
      })}
    </tr>
  );
});

export default function MaintenanceSheet({ pageData, onOpenAsset, onOpenRecord, onLeaveChanged }) {
  const [sheet, setSheet] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");
  const [assetType, setAssetType] = useState("all");
  const [sort, setSort] = useState({ column: "", down: false });
  const [order, setOrder] = useState([]);
  const [active, setActive] = useState({ r: 0, c: 0 });
  const [anchor, setAnchor] = useState({ r: 0, c: 0 });
  const [editing, setEditing] = useState(null);
  const [issues, setIssues] = useState({}); // row key -> column id -> { state, message, typed, current }
  const [notice, setNotice] = useState("");
  const [history, setHistory] = useState(null);
  const [steps, setSteps] = useState({ undo: [], redo: [] });
  const [waiting, setWaiting] = useState(0);

  const gridRef = useRef(null);
  const saved = useRef(new Map()); // cell -> the value the server last told us
  const inFlight = useRef(new Map()); // cell -> how many saves still wait for an answer
  const queue = useRef(Promise.resolve());
  const loadedAt = useRef(0);
  const changed = useRef(false);
  const dragging = useRef(false);
  const wantsFocus = useRef(false);
  const live = useRef({});

  const today = sheet?.today || "";
  const byKey = useMemo(() => new Map((sheet?.rows || []).map((row) => [row.key, row])), [sheet]);
  const rows = useMemo(() => order.map((key) => byKey.get(key)).filter(Boolean), [order, byKey]);

  const remember = (list) => {
    for (const row of list) for (const [field, value] of Object.entries(row.values)) saved.current.set(`${row.key}|${field}`, value);
  };

  const load = useCallback(() => {
    setLoading(true);
    return getMaintenanceSheet()
      .then(({ data }) => {
        if (inFlight.current.size) return; // a save is on its way: its answer brings the newer row
        loadedAt.current = Date.now();
        remember(data.rows);
        setSheet({ ...data, loads: loadedAt.current });
        setLoadError("");
      })
      .catch((err) => setLoadError(apiErrorMessage(err, "Could not load the sheet.")))
      .finally(() => setLoading(false));
  }, []);

  // First load, and again whenever the page itself reloads (a form was saved, Refresh was pressed).
  useEffect(() => { load(); }, [load, pageData]);

  // Back on this window after a while: show what others changed meanwhile.
  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - loadedAt.current > 60000 && !live.current.editing && !inFlight.current.size) load();
    };
    const onUnload = (event) => { if (inFlight.current.size) event.preventDefault(); };
    const onUp = () => { dragging.current = false; };
    window.addEventListener("focus", onFocus);
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("mouseup", onUp);
    };
  }, [load]);

  // The rest of the page still shows what it loaded earlier: refresh it when it comes into view.
  const refreshPage = useRef(onLeaveChanged);
  refreshPage.current = onLeaveChanged;
  const reloadPage = () => {
    if (!changed.current) return;
    changed.current = false;
    refreshPage.current?.();
  };
  useEffect(() => () => { queue.current.then(reloadPage); }, []);

  // Which rows, in which order. Worked out on a load or when a filter changes, not after each typed cell: a row must
  // not jump away or vanish while someone is working on it.
  useEffect(() => {
    if (!sheet) return;
    const words = search.trim().toLowerCase();
    const plain = words.replace(/\s/g, "");
    const list = sheet.rows.filter((row) => {
      if (assetType !== "all" && row.type !== assetType) return false;
      if (words && ![row.registration, row.fleetCode].some((text) => text.toLowerCase().replace(/\s/g, "").includes(plain))
        && ![row.model, row.company, row.values.garage, row.values.notes].some((text) => String(text || "").toLowerCase().includes(words))) return false;
      if (filter === "blocked") return row.blockers.length > 0;
      if (filter === "all") return true;
      return COLUMNS.some((column) => hasDate(column) && toneOf(row, column, sheet.today) === filter);
    });
    const column = COLUMNS.find((item) => item.id === sort.column);
    if (column) {
      list.sort((a, b) => {
        const [x, y] = [rawValue(a, column), rawValue(b, column)];
        if (!x || !y) return (x ? 0 : 1) - (y ? 0 : 1); // empty cells last, both ways
        const result = column.kind === "money" ? Number(x) - Number(y) : x.localeCompare(y, "en-GB", { numeric: true });
        return sort.down ? -result : result;
      });
    }
    setOrder(list.map((row) => row.key));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheet?.loads, search, filter, assetType, sort]);

  useEffect(() => {
    const last = Math.max(0, rows.length - 1);
    if (active.r > last || anchor.r > last) {
      setActive((cell) => ({ ...cell, r: Math.min(cell.r, last) }));
      setAnchor((cell) => ({ ...cell, r: Math.min(cell.r, last) }));
    }
  }, [rows.length, active.r, anchor.r]);

  const setIssue = (key, field, issue) => setIssues((all) => {
    const row = { ...all[key] };
    if (issue) row[field] = issue; else delete row[field];
    const next = { ...all, [key]: row };
    if (!Object.keys(row).length) delete next[key];
    return next;
  });

  const putValues = (list) => setSheet((current) => {
    const byRow = new Map();
    for (const { key, field, value } of list) byRow.set(key, { ...byRow.get(key), [field]: value });
    return { ...current, rows: current.rows.map((row) => (byRow.has(row.key) ? { ...row, values: { ...row.values, ...byRow.get(row.key) } } : row)) };
  });

  // list: [{ key, field, value, from? }]. from: what the person saw; left out, it is what the server last told us.
  function save(list, kind = "edit") {
    const batch = list.map((change) => {
      const cell = `${change.key}|${change.field}`;
      const waitingAlready = inFlight.current.has(cell);
      inFlight.current.set(cell, (inFlight.current.get(cell) || 0) + 1);
      return { ...change, cell, from: change.from ?? (waitingAlready ? undefined : saved.current.get(cell) ?? "") };
    });
    setWaiting((count) => count + 1);
    putValues(batch);
    for (const { key, field } of batch) setIssue(key, field, { state: "saving", message: "Saving…" });
    // One save after the other, so quick edits of the same cell arrive in the order they were typed.
    queue.current = queue.current.then(async () => {
      const done = [];
      for (let start = 0; start < batch.length; start += MAX_AT_ONCE) {
        const part = batch.slice(start, start + MAX_AT_ONCE).map((change) => ({ ...change, from: change.from ?? saved.current.get(change.cell) ?? "" }));
        let answer;
        let failure = "";
        try {
          answer = (await saveMaintenanceSheet(part.map(({ key, field, value, from }) => ({ row: key, field, value, from })))).data;
          changed.current = true;
          remember(answer.rows);
        } catch (err) {
          failure = apiErrorMessage(err, "This was not saved.");
        }
        part.forEach((change, i) => {
          const left = inFlight.current.get(change.cell) - 1;
          if (left) inFlight.current.set(change.cell, left); else inFlight.current.delete(change.cell);
          const result = answer?.results[i] || { ok: false, message: failure };
          if (result.ok) {
            done.push(change);
            if (!left) setIssue(change.key, change.field, null);
          } else if (!left) {
            setIssue(change.key, change.field, result.conflict
              ? { state: "conflict", typed: change.value, current: result.current, message: `${result.changedBy || "Someone else"} changed this cell at the same time.` }
              : { state: "error", typed: change.value, message: result.message });
          }
        });
        // Show the server's rows; a cell with a newer edit on its way keeps what was typed.
        const fresh = new Map((answer?.rows || []).map((row) => [row.key, row]));
        const keys = new Set(part.map((change) => change.key));
        setSheet((current) => ({
          ...current,
          rows: current.rows.map((row) => {
            if (!keys.has(row.key)) return row;
            const next = fresh.get(row.key) || row;
            const values = { ...next.values };
            for (const field of Object.keys(values)) {
              const cell = `${row.key}|${field}`;
              values[field] = inFlight.current.has(cell) ? row.values[field] : saved.current.get(cell);
            }
            return { ...next, values };
          })
        }));
      }
      if (done.length) {
        const back = done.map(({ key, field, value, from }) => ({ key, field, value: from, from: value }));
        setSteps(({ undo, redo }) => {
          if (kind === "undo") return { undo, redo: [...redo, back] };
          return { undo: [...undo.slice(-99), back], redo: kind === "redo" ? redo : [] };
        });
      }
      setWaiting((count) => count - 1);
    });
  }

  // cells: [{ row, column, typed }]
  function enter(cells) {
    const list = [];
    let closed = 0;
    for (const { row, column, typed } of cells) {
      if (!editable(column) || !applies(row, column)) {
        if (String(typed).trim() && String(typed).trim() !== shownValue(row, column)) closed += 1;
        continue;
      }
      const { value, error } = readTyped(column, typed, today);
      if (error) setIssue(row.key, column.id, { state: "error", typed, message: error });
      else if (value !== row.values[column.id]) list.push({ key: row.key, field: column.id, value });
      else if (issues[row.key]?.[column.id]?.state !== "saving") setIssue(row.key, column.id, null);
    }
    setNotice(closed ? `${closed} ${closed === 1 ? "cell was" : "cells were"} left as ${closed === 1 ? "it was" : "they were"}: registration, inspection, brake test and MOT are changed in their own form.` : "");
    if (list.length) save(list);
  }

  // Focus moves in the same step as the selection, so a fast typist never loses the next key.
  useLayoutEffect(() => {
    if (!wantsFocus.current || editing) return;
    wantsFocus.current = false;
    const cell = gridRef.current?.querySelector(`[data-cell="${active.r}:${active.c}"]`);
    cell?.focus({ preventScroll: true });
    cell?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, editing]);

  function go(r, c, extend = false) {
    const next = { r: Math.max(0, Math.min(rows.length - 1, r)), c: Math.max(0, Math.min(LAST_COLUMN, c)) };
    setActive(next);
    if (!extend) setAnchor(next);
    wantsFocus.current = true;
  }

  function open(r, c, typed) {
    const row = rows[r];
    const column = COLUMNS[c];
    if (!row || !applies(row, column)) return;
    if (!editable(column)) {
      if (typed === undefined) queue.current.then(() => {
        if (column.service) onOpenRecord(row, column.service); // leaving the sheet refreshes the page
        else { reloadPage(); onOpenAsset(row); }
      });
      return;
    }
    const issue = issues[row.key]?.[column.id];
    setActive({ r, c });
    setAnchor({ r, c });
    setHistory(null);
    const value = rawValue(row, column);
    setEditing({ text: typed ?? (issue?.state === "error" ? String(issue.typed) : column.kind === "date" ? showDate(value) : value) });
  }

  function finishEdit({ cancel, text, move }) {
    setEditing(null);
    if (!cancel) enter([{ row: rows[active.r], column: COLUMNS[active.c], typed: text }]);
    if (move) {
      // Tab runs over the cells that can be typed and carries on in the next row.
      let { r, c } = active;
      if (move[1]) {
        do {
          c += move[1];
          if (c > LAST_COLUMN) { c = 0; r += 1; } else if (c < 0) { c = LAST_COLUMN; r -= 1; }
        } while (rows[r] && !(editable(COLUMNS[c]) && applies(rows[r], COLUMNS[c])));
        if (!rows[r]) ({ r, c } = active);
      } else r += move[0];
      go(r, c);
    } else if (cancel) wantsFocus.current = true;
  }

  function selectedCells() {
    const cells = [];
    for (let r = Math.min(active.r, anchor.r); r <= Math.max(active.r, anchor.r); r += 1) {
      for (let c = Math.min(active.c, anchor.c); c <= Math.max(active.c, anchor.c); c += 1) if (rows[r]) cells.push({ row: rows[r], column: COLUMNS[c], r, c });
    }
    return cells;
  }

  function step(kind) {
    const list = steps[kind].at(-1);
    if (!list) return;
    setSteps((all) => ({ ...all, [kind]: all[kind].slice(0, -1) }));
    setNotice("");
    save(list, kind);
  }

  function onKeyDown(event) {
    if (editing || !rows.length || event.target.closest("thead")) return;
    const { r, c } = active;
    const command = event.ctrlKey || event.metaKey;
    const key = event.key;
    const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], PageUp: [-15, 0], PageDown: [15, 0] };
    if (moves[key]) {
      event.preventDefault();
      const [dr, dc] = moves[key];
      if (command) go(dr ? (dr < 0 ? 0 : rows.length - 1) : r, dc ? (dc < 0 ? 0 : LAST_COLUMN) : c, event.shiftKey);
      else go(r + dr, c + dc, event.shiftKey);
    } else if (key === "Home" || key === "End") {
      event.preventDefault();
      const end = key === "End";
      go(command ? (end ? rows.length - 1 : 0) : r, end ? LAST_COLUMN : 0, event.shiftKey);
    } else if (key === "Tab") {
      const next = c + (event.shiftKey ? -1 : 1);
      if (next < 0 || next > LAST_COLUMN) return; // leaves the sheet at either end, so the keyboard is never trapped
      event.preventDefault();
      go(r, next);
    } else if (key === "Enter" || key === "F2") {
      event.preventDefault();
      open(r, c);
    } else if (key === "Escape") {
      setAnchor(active);
      setHistory(null);
    } else if (key === "Delete" || key === "Backspace") {
      event.preventDefault();
      enter(selectedCells().filter(({ row, column }) => rawValue(row, column)).map(({ row, column }) => ({ row, column, typed: "" })));
    } else if (command && key.toLowerCase() === "z") {
      event.preventDefault();
      step(event.shiftKey ? "redo" : "undo");
    } else if (command && key.toLowerCase() === "y") {
      event.preventDefault();
      step("redo");
    } else if (command && key.toLowerCase() === "d") {
      event.preventDefault();
      const top = Math.min(active.r, anchor.r);
      enter(selectedCells().filter((cell) => cell.r > top && editable(cell.column) && applies(rows[top], cell.column))
        .map(({ row, column }) => ({ row, column, typed: rawValue(rows[top], column) })));
    } else if (!command && !event.altKey && key.length === 1) {
      event.preventDefault();
      open(r, c, key);
    }
  }

  function onCopy(event) {
    if (editing || !rows.length) return;
    const lines = new Map();
    for (const { row, column, r } of selectedCells()) lines.set(r, [...(lines.get(r) || []), applies(row, column) ? shownValue(row, column) : ""]);
    event.clipboardData.setData("text/plain", toClipboard([...lines.values()]));
    event.preventDefault();
  }

  function onPaste(event) {
    if (editing || !rows.length) return;
    event.preventDefault();
    const block = parseClipboard(event.clipboardData.getData("text/plain"));
    const top = Math.min(active.r, anchor.r);
    const left = Math.min(active.c, anchor.c);
    const chosen = selectedCells();
    if (block.length === 1 && block[0].length === 1 && chosen.length > 1) {
      enter(chosen.map(({ row, column }) => ({ row, column, typed: block[0][0] })));
      return;
    }
    const cells = [];
    block.forEach((line, dr) => line.forEach((typed, dc) => {
      if (rows[top + dr] && COLUMNS[left + dc]) cells.push({ row: rows[top + dr], column: COLUMNS[left + dc], typed });
    }));
    enter(cells);
    if (top + block.length > rows.length) setNotice(`Only ${rows.length - top} of the ${block.length} pasted rows fit below this cell. The rest was not used.`);
    setActive({ r: Math.min(rows.length - 1, top + block.length - 1), c: Math.min(LAST_COLUMN, left + Math.max(...block.map((line) => line.length)) - 1) });
    setAnchor({ r: top, c: left });
  }

  function download() {
    const lines = [COLUMNS.map((column) => column.label), ...rows.map((row) => COLUMNS.map((column) => {
      if (!applies(row, column)) return "";
      if (hasDate(column)) return showDate(rawValue(row, column));
      return rawValue(row, column);
    }))];
    const url = URL.createObjectURL(new Blob([toCsv(lines)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `maintenance-sheet-${today}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function showHistory() {
    const row = rows[active.r];
    const column = COLUMNS[active.c];
    const target = { title: `${row.registration} · ${column.label}`, kind: column.kind };
    setHistory({ ...target, loading: true });
    getMaintenanceSheetHistory(row.key, column.id)
      .then(({ data }) => setHistory({ ...target, changes: data.changes }))
      .catch((err) => setHistory({ ...target, error: apiErrorMessage(err, "Could not load the history.") }));
  }

  // Rows are only redrawn when something in them changes, so their handlers stay the same objects.
  live.current = { active, editing, rows, open, finishEdit, go };
  const actions = useMemo(() => ({
    open: (r, c) => live.current.open(r, c),
    finishEdit: (result) => live.current.finishEdit(result),
    pointerDown: (event, r, c) => {
      const { active: current, editing: open_, go: select, open: openCell } = live.current;
      if (event.button !== 0) return;
      if (open_ && current.r === r && current.c === c) return; // clicking inside the box being typed in
      event.preventDefault();
      document.activeElement?.blur?.(); // saves the cell being typed in
      const again = !open_ && current.r === r && current.c === c && !event.shiftKey;
      dragging.current = true;
      if (again && editable(COLUMNS[c])) openCell(r, c);
      else select(r, c, event.shiftKey);
    },
    pointerEnter: (event, r, c) => {
      if (dragging.current && event.buttons === 1 && !live.current.editing) setActive({ r, c });
    }
  }), []);

  const problems = [];
  for (const [key, fields] of Object.entries(issues)) {
    for (const [field, issue] of Object.entries(fields)) {
      if (issue.state !== "saving" && byKey.has(key)) problems.push({ key, field, issue, row: byKey.get(key), column: COLUMNS.find((column) => column.id === field) });
    }
  }
  const activeRow = rows[active.r];
  const activeColumn = COLUMNS[active.c];
  const canType = Boolean(activeRow) && editable(activeColumn) && applies(activeRow, activeColumn);
  const typedText = (column, value) => (column.kind === "date" ? showDate(value) || value : value) || "empty";
  const top = Math.min(active.r, anchor.r);
  const bottom = Math.max(active.r, anchor.r);

  let hint = "";
  if (activeRow) {
    if (!applies(activeRow, activeColumn)) hint = "Does not apply to trailers.";
    else if (activeColumn.kind === "record") hint = "Needs a signature and document. Press Enter or double-click to open the form.";
    else if (activeColumn.id === "status") hint = activeRow.blockers.length ? "" : "No maintenance reason to stop it.";
    else if (activeColumn.adminExtends && !sheet.isAdmin) hint = "Only an admin can move this date later. Record the renewal instead.";
    else if (activeColumn.group === "service" && activeColumn.id !== "service_due" && !activeRow.values.service_due) hint = "Belongs to the next full service. Enter that date first.";
  }

  return (
    <div className="mx-sheet">
      <div className="mx-sheet-toolbar">
        <input type="search" placeholder="Search reg, fleet code, garage or notes" aria-label="Search the sheet" value={search} onChange={(event) => setSearch(event.target.value)} />
        <select aria-label="Show" value={filter} onChange={(event) => setFilter(event.target.value)}>
          {FILTERS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        <select aria-label="Trucks or trailers" value={assetType} onChange={(event) => setAssetType(event.target.value)}>
          <option value="all">Trucks and trailers</option>
          <option value="vehicle">Trucks</option>
          <option value="trailer">Trailers</option>
        </select>
        <div className="mx-sheet-buttons">
          <button type="button" disabled={!steps.undo.length || waiting > 0} onClick={() => step("undo")} title="Ctrl+Z">Undo</button>
          <button type="button" disabled={!steps.redo.length || waiting > 0} onClick={() => step("redo")} title="Ctrl+Y">Redo</button>
          <button type="button" disabled={!canType} onClick={showHistory}>Cell history</button>
          <button type="button" disabled={!rows.length} onClick={download} title="Opens in Excel">Download for Excel</button>
        </div>
        <span className={`mx-sheet-saved${problems.length ? " bad" : ""}`} role="status">
          {waiting ? "Saving…" : problems.length ? `${problems.length} not saved` : steps.undo.length || steps.redo.length ? "All changes saved" : `${rows.length} of ${sheet?.rows.length || 0} rows`}
        </span>
      </div>

      <StateNotice loading={loading && !sheet} error={loadError} />

      {activeRow && (
        <div className="mx-sheet-bar">
          <strong>{activeRow.registration} · {activeColumn.label}</strong>
          <span>{applies(activeRow, activeColumn) ? shownValue(activeRow, activeColumn) : ""}</span>
          {hint && <em>{hint}</em>}
        </div>
      )}
      {notice && <p className="mx-sheet-notice">{notice} <button type="button" onClick={() => setNotice("")}>OK</button></p>}
      {problems.length > 0 && (
        <ul className="mx-sheet-problems" aria-label="Cells that were not saved">
          {problems.slice(0, 5).map(({ key, field, issue, row, column }) => (
            <li key={`${key}|${field}`} className={issue.state}>
              <span>
                <strong>{row.registration} · {column.label}:</strong> {issue.message}
                {issue.state === "conflict" && <> Theirs: <b>{typedText(column, issue.current)}</b>. Yours: <b>{typedText(column, issue.typed)}</b>.</>}
              </span>
              {issue.state === "conflict" ? (
                <>
                  <button type="button" onClick={() => setIssue(key, field, null)}>Keep theirs</button>
                  <button type="button" onClick={() => save([{ key, field, value: issue.typed, from: issue.current }])}>Use mine</button>
                </>
              ) : (
                <>
                  {order.includes(key) && <button type="button" onClick={() => open(order.indexOf(key), COLUMNS.indexOf(column))}>Correct it</button>}
                  <button type="button" onClick={() => setIssue(key, field, null)}>Leave as it was</button>
                </>
              )}
            </li>
          ))}
          {problems.length > 5 && <li>and {problems.length - 5} more, marked red in the sheet.</li>}
        </ul>
      )}
      {history && (
        <div className="mx-sheet-history">
          <div>
            <strong>{history.title}</strong>
            <button type="button" onClick={() => setHistory(null)}>Close</button>
          </div>
          {history.loading && <p>Loading…</p>}
          {history.error && <p>{history.error}</p>}
          {history.changes?.length === 0 && <p>Nobody has changed this cell in the sheet yet.</p>}
          {history.changes?.length > 0 && (
            <ul>
              {history.changes.map((change) => (
                <li key={change.id}>
                  <span>{showDate(change.at)} {change.at.slice(11)}</span> {change.by}: {typedText(history, change.from)} → <b>{typedText(history, change.to)}</b>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {sheet && (
        <div className="mx-sheet-scroll" ref={gridRef} onKeyDown={onKeyDown} onCopy={onCopy} onPaste={onPaste}>
          <table role="grid" aria-label="Maintenance sheet" aria-rowcount={rows.length + 1} aria-colcount={COLUMNS.length} aria-multiselectable="true">
            <colgroup>{COLUMNS.map((column) => <col key={column.id} style={{ width: column.width }} />)}</colgroup>
            <thead>
              <tr aria-rowindex={1}>
                {COLUMNS.map((column) => (
                  <th
                    key={column.id}
                    scope="col"
                    className={column.group ? "service" : undefined}
                    aria-sort={sort.column === column.id ? (sort.down ? "descending" : "ascending") : undefined}
                  >
                    <button
                      type="button"
                      onClick={() => setSort((current) => (current.column !== column.id ? { column: column.id, down: false } : current.down ? { column: "", down: false } : { column: column.id, down: true }))}
                    >
                      {column.label}{sort.column === column.id ? (sort.down ? " ▼" : " ▲") : ""}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, r) => {
                const inside = between(r, top, bottom);
                return (
                  <SheetRow
                    key={row.key}
                    row={row}
                    index={r}
                    today={today}
                    activeColumn={r === active.r ? active.c : -1}
                    from={inside ? Math.min(active.c, anchor.c) : null}
                    to={inside ? Math.max(active.c, anchor.c) : null}
                    editing={r === active.r ? editing : null}
                    issues={issues[row.key]}
                    actions={actions}
                  />
                );
              })}
            </tbody>
          </table>
          {!rows.length && <p className="mx-sheet-empty">{sheet.rows.length ? "Nothing matches this search or filter." : "No trucks or trailers yet."}</p>}
        </div>
      )}
      <p className="mx-sheet-help">Type in a cell and press Enter. Paste from Excel with Ctrl+V. Grey cells open a form, because the law needs a signature and document. Red is late, yellow is due within 30 days (inspection and brake test: 14 days).</p>
    </div>
  );
}
