import { asLabel } from "../../utils/titleCase";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { getSettingsSchema, updateSettings } from "../../api/settingsApi";
import { subscribeActivity } from "../../api/realtime";
import { confirmDialog, formDialog, toast } from "../../components/AppDialog";
import { AdminProfileSettings } from "./AdminProfileSettings";
import { CleanDatabaseCard } from "./CleanDatabaseCard";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import "./AdminSettingsPage.css";
import { apiErrorMessage } from "../../utils/apiError";
import { getAuthSession } from "../../utils/authSession";

// One tab per job to be done; each settings tab shows the groups (settingsController GROUPS) it holds.
const TABS = [
  { key: "account", label: "Your Account" },
  { key: "company", label: "Company", groups: ["company", "bank"] },
  { key: "costing", label: "Job Costing", groups: ["costing"] },
  { key: "invoices", label: "Invoices", groups: ["invoices"] },
  { key: "maintenance", label: "Maintenance", groups: ["reminders", "maintenance"] }
];
const BANK_KEYS = ["company_bank_account_name", "company_bank_sort_code", "company_bank_account_number"];

const isText = def => def.type === "text";
// Text settings compare as trimmed text, number settings as numbers.
const sameValue = (def, a, b) => (isText(def) ? String(a ?? "").trim() === String(b ?? "").trim() : Number(a) === Number(b));

// Saved in one unit, shown in another (Full service: km saved, miles shown).
const toShown = (def, raw) => (def.display && raw !== "" && Number.isFinite(Number(raw)) ? String(Math.round(Number(raw) / def.display.perUnit)) : raw);
const fromShown = (def, typed) => (def.display && typed !== "" && Number.isFinite(Number(typed)) ? String(Math.round(Number(typed) * def.display.perUnit)) : typed);
const shownNumber = (def, n) => (def.display ? Math.round(n / def.display.perUnit) : n);
const shownUnit = def => (def.display ? def.display.unit : def.unit);

// Same checks as the server (settingsController TEXT_FORMATS), so mistakes show next to the field before saving.
const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
const digitsOf = value => String(value || "").replace(/[\s-]/g, "");
const TEXT_FORMATS = {
  vat: v => (/^(GB)?(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/.test(v.toUpperCase().replace(/\s+/g, "")) ? "" : "Use GB followed by 9 digits, e.g. GB123456789."),
  name: v => (v.length >= 2 && /[A-Za-z]/.test(v) ? "" : "Enter the full company name."),
  address: v => (UK_POSTCODE.test(v) ? "" : "Add the postcode, e.g. NN11 8RE."),
  contact: v => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || v.replace(/\D/g, "").length >= 10 ? "" : "Enter a phone number or an email address."),
  accountName: v => (v.length >= 2 && /[A-Za-z]{2}/.test(v) && /^[A-Za-z0-9 &'.,()/-]+$/.test(v) ? "" : "Use letters, numbers and & ' . , - only."),
  sortCode: v => (/^\d{6}$/.test(digitsOf(v)) ? "" : "6 digits, e.g. 12-34-56."),
  accountNumber: v => (/^\d{8}$/.test(digitsOf(v)) ? "" : "8 digits.")
};

function fieldError(def, raw) {
  if (isText(def)) {
    const text = String(raw ?? "").trim();
    if (text.length > def.maxLength) return `Use at most ${def.maxLength} characters (now ${text.length}).`;
    return text && TEXT_FORMATS[def.format] ? TEXT_FORMATS[def.format](text) : "";
  }
  if (raw === "" || raw === null || raw === undefined) return "Enter a value.";
  const value = Number(raw);
  if (!Number.isFinite(value)) return "Enter a number.";
  if (def.options) return def.options.includes(value) ? "" : `Choose ${def.options.join(", ")}.`;
  if (def.integer && !def.display && !Number.isInteger(value)) return "Use a whole number.";
  if (value < def.min || value > def.max || (def.positive && value <= 0)) {
    return `Use ${def.positive ? "more than" : "from"} ${shownNumber(def, def.min).toLocaleString("en-GB")} up to ${shownNumber(def, def.max).toLocaleString("en-GB")}.`;
  }
  return "";
}

function formatValue(def, value) {
  if (isText(def)) return String(value || "").trim() || "(empty)";
  const number = Number(value);
  if (def.unit?.startsWith("£")) return `£${number.toFixed(2)}`;
  if (def.unit === "%") return `${number}%`;
  return `${shownNumber(def, number).toLocaleString("en-GB")} ${shownUnit(def)}`;
}

// 29% on top of cost is 22.5% of the price.
const marginOf = markup => (Number(markup) > -100 ? (Number(markup) / (100 + Number(markup))) * 100 : null);

function TextSettingRow({ def, value, onChange, error }) {
  const id = `setting-${def.key}`;
  const Control = def.multiline ? "textarea" : "input";
  return (
    <div className={`st-row st-row-text-setting${error ? " has-error" : ""}`}>
      <div className="st-row-text">
        <label htmlFor={id}>{asLabel(def.label)}</label>
        <p>{def.help}</p>
      </div>
      <div className="st-row-control">
        <Control
          id={id}
          className="st-text"
          rows={def.multiline ? 3 : undefined}
          maxLength={def.maxLength}
          inputMode={["sortCode", "accountNumber"].includes(def.format) ? "numeric" : undefined}
          autoComplete="off"
          value={value}
          onChange={(e) => onChange(def.key, e.target.value)}
          aria-invalid={Boolean(error)}
          aria-describedby={`${id}-meta`}
        />
        <div className="st-row-meta" id={`${id}-meta`}>
          {error ? <span className="st-error">{error}</span> : <span>{String(value || "").length}/{def.maxLength}</span>}
          {def.sensitive && <span className="st-lock">Password needed to change</span>}
        </div>
      </div>
    </div>
  );
}

function SettingRow({ def, value, onChange, error }) {
  if (isText(def)) return <TextSettingRow def={def} value={value} onChange={onChange} error={error} />;
  const isDefault = Number(value) === Number(def.default);
  const id = `setting-${def.key}`;
  const margin = def.key === "margin_pct" && value !== "" ? marginOf(value) : null;
  return (
    <div className={`st-row${error ? " has-error" : ""}`}>
      <div className="st-row-text">
        <label htmlFor={id}>{asLabel(def.label)}</label>
        <p>{def.help}</p>
      </div>
      <div className="st-row-control">
        <div className="st-input">
          {def.options ? (
            <select id={id} value={value} onChange={(e) => onChange(def.key, e.target.value)}>
              {def.options.map((option) => <option key={option} value={String(option)}>{asLabel(String(option))}</option>)}
            </select>
          ) : (
            <input
              id={id}
              type="number"
              inputMode="decimal"
              step={def.integer ? 1 : "any"}
              min={shownNumber(def, def.min)}
              max={shownNumber(def, def.max)}
              value={toShown(def, value)}
              onChange={(e) => onChange(def.key, fromShown(def, e.target.value))}
              aria-invalid={Boolean(error)}
              aria-describedby={`${id}-meta`}
            />
          )}
          <span className="st-unit">{shownUnit(def)}</span>
        </div>
        <div className="st-row-meta" id={`${id}-meta`}>
          {error ? (
            <span className="st-error">{error}</span>
          ) : margin !== null && Number.isFinite(margin) ? (
            <span>= {margin.toFixed(1)}% profit margin on the price · Default: {formatValue(def, def.default)}</span>
          ) : def.display && value !== "" ? (
            <span>Saved as {Number(value).toLocaleString("en-GB")} {def.unit} for odometers · Default: {formatValue(def, def.default)}</span>
          ) : (
            <span>Default: {formatValue(def, def.default)}</span>
          )}
          {!isDefault && (
            <button type="button" className="st-link" onClick={() => onChange(def.key, String(def.default))}>
              Reset
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function LastChanged({ entry }) {
  return (
    <p className="st-last-changed">
      {entry ? <>Last changed by <strong>{entry.by}</strong> · {entry.at}</> : "Not changed yet"}
    </p>
  );
}

export function AdminSettingsPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  // Clean Database is no longer a tab of its own (tester review): it sits at the end of Company.
  const askedTab = searchParams.get("tab") === "cleanup" ? "company" : searchParams.get("tab");
  const tab = TABS.some((t) => t.key === askedTab) ? askedTab : "account";
  const [groups, setGroups] = useState([]);
  const [defs, setDefs] = useState([]);
  const [saved, setSaved] = useState({});
  const [draft, setDraft] = useState({});
  const [oldBankDetails, setOldBankDetails] = useState("");
  const [lastChanged, setLastChanged] = useState({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [changedElsewhere, setChangedElsewhere] = useState("");
  const [confirming, setConfirming] = useState(false);
  const savedAt = useRef(0);

  // keepDraft: the keys whose typed values stay on screen (after another admin saved first).
  const applySchema = useCallback((data, keepDraft = []) => {
    const values = Object.fromEntries(data.settings.map((s) => [s.key, String(s.value)]));
    setGroups(data.groups);
    setDefs(data.settings);
    setSaved(values);
    setDraft((prev) => ({ ...values, ...Object.fromEntries(keepDraft.map((key) => [key, prev[key]])) }));
    setOldBankDetails(data.oldBankDetails || "");
    setLastChanged(data.lastChanged || {});
  }, []);

  useEffect(() => {
    getSettingsSchema()
      .then((res) => applySchema(res.data))
      .catch((err) => setLoadError(apiErrorMessage(err, "Settings could not be loaded.")))
      .finally(() => setLoading(false));
  }, [applySchema]);

  const changedKeys = useMemo(
    () => defs.filter((d) => !sameValue(d, draft[d.key], saved[d.key]) || (!isText(d) && draft[d.key] === "")).map((d) => d.key),
    [defs, draft, saved]
  );
  const dirty = changedKeys.length > 0;

  // Bank account: all three boxes, or none.
  const bankFilled = BANK_KEYS.map((key) => String(draft[key] ?? "").trim());
  const bankError = bankFilled.some(Boolean) && !bankFilled.every(Boolean) ? "Fill in all three bank boxes, or leave all three empty." : "";
  const errors = Object.fromEntries(defs.map((d) => [d.key, fieldError(d, draft[d.key])]));
  if (bankError) for (const key of BANK_KEYS) if (!String(draft[key] ?? "").trim() && !errors[key]) errors[key] = "Needed with the other two.";
  const hasErrors = Object.values(errors).some(Boolean);

  const tabDef = TABS.find((t) => t.key === tab);
  const tabDefs = defs.filter((d) => tabDef.groups?.includes(d.group));
  const allDefault = tabDefs.every((d) => isText(d) || Number(draft[d.key]) === Number(d.default));
  const maintenanceChanges = defs.filter((d) => d.group === "maintenance" && d.key !== "new_vehicle_inspection_weeks" && changedKeys.includes(d.key));

  const costPerMile = useMemo(() => {
    const mpg = Number(draft.mpg);
    const fuel = Number(draft.fuel_price_per_litre);
    return mpg > 0 && fuel > 0 ? (4.546 / mpg) * fuel : null;
  }, [draft.mpg, draft.fuel_price_per_litre]);

  // Another admin saved Settings: show it at once when nothing is being edited here, else say so.
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => subscribeActivity((event) => {
    if (event && !(event.module === "settings" && event.action === "update")) return;
    // Our own save is already on screen; a save by somebody else at the same moment still counts.
    if (event && Date.now() - savedAt.current < 4000 && event.actorName === getAuthSession()?.name) return;
    if (dirtyRef.current) {
      if (event) setChangedElsewhere(event.actorName || "Another admin");
      return;
    }
    getSettingsSchema().then((res) => {
      applySchema(res.data);
      if (event) toast(`Settings were just changed by ${event.actorName || "another admin"}. The page shows the new values.`, "neutral");
    }).catch(() => {});
  }), [applySchema]);

  // Leaving with unsaved changes: the browser asks on reload or close, the app asks on a link inside it.
  useEffect(() => {
    if (!dirty) return undefined;
    const onUnload = (e) => { e.preventDefault(); e.returnValue = ""; };
    const onClick = async (e) => {
      const link = e.target.closest?.("a[href]");
      if (!link || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || link.target === "_blank") return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname) return;
      e.preventDefault();
      e.stopPropagation();
      const leave = await confirmDialog({
        title: "Leave without saving?",
        message: `You have ${changedKeys.length} unsaved ${changedKeys.length === 1 ? "change" : "changes"} on Settings. They will be lost.`,
        confirmLabel: "Leave without saving", cancelLabel: "Stay and save", tone: "danger"
      });
      if (leave) {
        window.removeEventListener("beforeunload", onUnload);
        navigate(url.pathname + url.search + url.hash);
      }
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty, changedKeys.length, navigate]);

  function chooseTab(key) {
    setSearchParams(key === "account" ? {} : { tab: key }, { replace: true });
  }

  function setValue(key, value) {
    setSaveError("");
    setDraft((prev) => ({ ...prev, [key]: value }));
  }

  // The number settings of the open tab; your company details are never wiped by it.
  function resetAll() {
    setSaveError("");
    setDraft((prev) => ({ ...prev, ...Object.fromEntries(tabDefs.filter((d) => !isText(d)).map((d) => [d.key, String(d.default)])) }));
  }

  async function reloadFromServer() {
    const fresh = await getSettingsSchema();
    applySchema(fresh.data);
    setChangedElsewhere("");
    setSaveError("");
  }

  function requestSave() {
    if (!dirty || hasErrors || saving) return;
    if (maintenanceChanges.length) setConfirming(true);
    else save();
  }

  async function save() {
    setConfirming(false);
    setSaveError("");
    const byKey = Object.fromEntries(defs.map((d) => [d.key, d]));
    const payload = Object.fromEntries(changedKeys.map((key) => [key, isText(byKey[key]) ? String(draft[key] ?? "").trim() : Number(draft[key])]));
    payload.expected = Object.fromEntries(changedKeys.map((key) => [key, saved[key]]));
    const sensitive = changedKeys.filter((key) => byKey[key].sensitive);
    let message = sensitive.length
      ? `You are changing ${sensitive.map((key) => byKey[key].label.toLowerCase()).join(", ")}. Customers read these on every new invoice.`
      : "";

    setSaving(true);
    try {
      for (;;) {
        if (sensitive.length) {
          const answer = await formDialog({
            title: "Enter Your Password",
            message,
            confirmLabel: "Save Changes",
            fields: [{ name: "password", label: "Your password", type: "password", required: true, autoComplete: "current-password" }]
          });
          if (!answer) return;
          payload.currentPassword = answer.password;
        }
        try {
          const res = await updateSettings(payload);
          savedAt.current = Date.now();
          await reloadFromServer();
          toast(res.data.maintenanceRecalculated
            ? "Settings saved. Maintenance due dates are being recalculated; open Maintenance in a minute to see them."
            : "Settings saved.", "success");
          return;
        } catch (err) {
          const code = err?.response?.data?.code;
          if (code === "PASSWORD_WRONG") { message = "That password is not right. Try again."; continue; }
          if (code === "SETTINGS_CHANGED") {
            const fresh = await getSettingsSchema();
            applySchema(fresh.data, changedKeys);
            setChangedElsewhere("");
          }
          setSaveError(apiErrorMessage(err, "Settings could not be saved."));
          toast(apiErrorMessage(err, "Settings could not be saved."), "danger");
          return;
        }
      }
    } finally {
      setSaving(false);
    }
  }

  const changedIn = (t) => (t.groups ? changedKeys.filter((key) => t.groups.includes(defs.find((d) => d.key === key)?.group)).length : 0);
  const tabLast = (t) => (t.groups || []).map((g) => lastChanged[g]).filter(Boolean).sort((a, b) => String(b.raw).localeCompare(String(a.raw)))[0];

  return (
    <AdminWorkspaceLayout
      title="Settings"
      description="Company-wide values the app uses."
      highlights={[]}
      hideHeaderIntro
      className="settings-page-shell"
    >
      <div className="st-page">
        <header className="st-head">
          <div>
            <h1>Settings</h1>
            <p>Company-wide values used for pricing, invoices, reminders and maintenance. Every change is recorded in the Activity report.</p>
          </div>
          {tabDef.groups && tab !== "company" && (
            <button type="button" className="st-btn" onClick={resetAll} disabled={loading || allDefault || saving}>
              Reset All to Default
            </button>
          )}
        </header>

        <div className="st-tabs" role="tablist" aria-label="Settings sections">
          {TABS.map((t) => {
            const count = changedIn(t);
            return (
              <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} className={tab === t.key ? "active" : ""} onClick={() => chooseTab(t.key)}>
                {t.label}
                {count > 0 && <span className="st-tab-count" aria-label={`${count} unsaved`}>{count}</span>}
              </button>
            );
          })}
        </div>

        {changedElsewhere && (
          <div className="st-banner warning" role="status">
            <span>{changedElsewhere} just changed Settings. Reload to see their values; your unsaved changes here will be lost.</span>
            <button type="button" className="st-btn" onClick={() => reloadFromServer().catch(() => {})}>Reload</button>
          </div>
        )}

        {tab === "account" && (
          <section className="st-account" aria-label="Your account">
            <AdminProfileSettings />
          </section>
        )}


        {tabDef.groups && (
          <>
            {loading && <p className="st-muted">Loading Settings…</p>}
            {loadError && <div className="st-banner error" role="alert">{loadError}</div>}
            {!loading && !loadError && <LastChanged entry={tabLast(tabDef)} />}

            {groups.filter((group) => tabDef.groups.includes(group.key)).map((group) => {
              const rows = defs.filter((d) => d.group === group.key);
              if (!rows.length) return null;
              return (
                <section className={`st-card${group.caution ? " caution" : ""}`} key={group.key} aria-labelledby={`group-${group.key}`}>
                  <header className="st-card-head">
                    <div>
                      <h2 id={`group-${group.key}`}>{asLabel(group.title, 14)}</h2>
                      <p>{group.description}</p>
                    </div>
                    {group.key === "costing" && costPerMile !== null && (
                      <div className="st-stat">
                        <span>Fuel Cost per Mile</span>
                        <strong>£{costPerMile.toFixed(2)}</strong>
                      </div>
                    )}
                  </header>
                  {group.key === "bank" && oldBankDetails && (
                    <div className="st-banner warning st-old-bank">
                      <div>
                        <strong>Old bank details, still printed on invoices until you fill in the three boxes below:</strong>
                        <pre>{oldBankDetails}</pre>
                      </div>
                    </div>
                  )}
                  {group.key === "bank" && bankError && <p className="st-error st-group-error">{bankError}</p>}
                  {rows.map((def) => (
                    <SettingRow key={def.key} def={def} value={draft[def.key] ?? ""} onChange={setValue} error={errors[def.key]} />
                  ))}
                </section>
              );
            })}
            {tab === "company" && !loading && (
              <div className="st-danger-zone" id="clean-database">
                <CleanDatabaseCard />
              </div>
            )}
          </>
        )}

        {dirty && (
          <div className="st-savebar" role="region" aria-label="Unsaved changes">
            <div className="st-savebar-text">
              <span>
                {changedKeys.length} Unsaved {changedKeys.length === 1 ? "Change" : "Changes"}
                {hasErrors && " · fix the highlighted fields"}
              </span>
              {saveError && <span className="st-error" role="alert">{saveError}</span>}
            </div>
            <div className="st-savebar-actions">
              <button type="button" className="st-btn" onClick={() => { setDraft(saved); setSaveError(""); }} disabled={saving}>Discard</button>
              <button type="button" className="st-btn primary" onClick={requestSave} disabled={saving || hasErrors}>
                {saving ? "Saving…" : "Save Changes"}
              </button>
            </div>
          </div>
        )}
      </div>

      {confirming && (
        <div className="st-modal-backdrop" role="presentation" onClick={() => setConfirming(false)}>
          <div className="st-modal" role="dialog" aria-modal="true" aria-labelledby="st-confirm-title" onClick={(e) => e.stopPropagation()}>
            <h2 id="st-confirm-title">Recalculate Maintenance Due Dates?</h2>
            <p>The next due date of every truck and trailer will be worked out again from its last completed check:</p>
            <ul>
              {maintenanceChanges.map((def) => (
                <li key={def.key}>
                  <strong>{asLabel(def.label)}</strong>: {formatValue(def, saved[def.key])} → {formatValue(def, draft[def.key])}
                </li>
              ))}
            </ul>
            <p className="st-muted">You can switch back at any time with Reset to default.</p>
            <div className="st-modal-actions">
              <button type="button" className="st-btn" onClick={() => setConfirming(false)}>Cancel</button>
              <button type="button" className="st-btn primary" onClick={save} autoFocus>Save and Recalculate</button>
            </div>
          </div>
        </div>
      )}
    </AdminWorkspaceLayout>
  );
}
