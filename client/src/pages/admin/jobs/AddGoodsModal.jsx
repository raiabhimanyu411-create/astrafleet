import { useEffect, useState } from "react";
import { PopupClose } from "../../../components/PopupClose";
import { createPortal } from "react-dom";
import { addJobGoods } from "../../../api/jobApi";
import { toast } from "../../../components/AppDialog";
import { FormField } from "../../../components/FormField";
import { apiErrorMessage } from "../../../utils/apiError";
import { readAmounts, shortPlace } from "../../../utils/jobGoods";
import { addressOfPoint, isDone } from "./jobPoints";

// Adds an order to a job that exists, also while it is on the road. Only places the driver has not left are offered.
export function AddGoodsModal({ job, onClose, onSaved }) {
  const points = job.punctuality?.points || [];
  const open = points.filter(point => !isDone(point));
  const name = point => `${point.label}: ${shortPlace(addressOfPoint(job, point.key))}`;
  const loadPlaces = open.filter(point => point.kind !== "return" && point.kind !== "waypoint");
  // A new stop can stand after Drop 1 or later, not before a point the driver is already at.
  const backAt = points.findIndex(point => point.kind === "return");
  const route = backAt < 0 ? points : points.slice(0, backAt);
  const afterPlaces = route.filter((point, index) => index >= 1 && !(route[index + 1] && (isDone(route[index + 1]) || route[index + 1].actualArrival)));
  const last = afterPlaces[afterPlaces.length - 1]?.key || "drop-1";
  const [form, setForm] = useState({ description: "", client: "", price: "", load: loadPlaces[0]?.key || "new", loadAddress: "", loadAfter: last, unload: "new", unloadAddress: "", unloadAfter: "" });
  const [saving, setSaving] = useState(false), [error, setError] = useState("");
  const set = (key, value) => { setError(""); setForm(current => ({ ...current, [key]: value })); };
  useEffect(() => {
    const onKey = event => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const position = key => points.findIndex(point => point.key === key);
  const from = form.load === "new" ? position(form.loadAfter) : position(form.load);
  const unloadPlaces = open.filter(point => position(point.key) > from && point.kind !== "waypoint");
  const unload = form.unload === "new" || unloadPlaces.some(point => point.key === form.unload) ? form.unload : "new";
  const unloadAfterPlaces = afterPlaces.filter(point => position(point.key) >= from);
  const unloadAfter = [form.load === "new" && "load", ...unloadAfterPlaces.map(point => point.key)].includes(form.unloadAfter) ? form.unloadAfter
    : form.load === "new" && form.loadAfter === last ? "load" : unloadAfterPlaces[unloadAfterPlaces.length - 1]?.key || "load";

  async function save(event) {
    event.preventDefault();
    if (!form.description.trim()) return setError("Say what the goods are, e.g. 8 pallets of paper.");
    if (form.load === "new" && !form.loadAddress.trim()) return setError("Enter the address where the goods are loaded.");
    if (unload === "new" && !form.unloadAddress.trim()) return setError("Enter the address where the goods are unloaded.");
    setSaving(true);
    try {
      const amounts = readAmounts(form.description);
      const { data } = await addJobGoods(job.id, {
        description: form.description.trim(), pallets: amounts.pallets, weight_kg: amounts.weightKg, client_name: form.client.trim() || null, price_gbp: form.price === "" ? null : Number(form.price),
        load_at: form.load === "new" ? { address: form.loadAddress.trim(), after: form.loadAfter } : form.load,
        unload_at: unload === "new" ? { address: form.unloadAddress.trim(), after: unloadAfter } : unload
      });
      toast(data.message, "success");
      await onSaved?.();
      onClose();
    } catch (err) { setError(apiErrorMessage(err, "The goods could not be added.")); }
    finally { setSaving(false); }
    return undefined;
  }

  const running = job.status !== "planned";
  return createPortal(
    <div className="relay-modal-overlay" onClick={onClose}>
      <form className="relay-modal job-add-goods" role="dialog" aria-modal="true" aria-label={`Add order to ${job.code}`} onClick={event => event.stopPropagation()} onSubmit={save} noValidate>
        <div className="relay-modal-header"><strong>Add Order to {job.code}</strong><span>{running ? "The driver gets the new stops on their phone. Drops already done do not change." : "New goods on this job, for the same or another client."}</span><PopupClose onClick={onClose} /></div>
        <div className="relay-modal-body">
          <FormField label="Goods" required><input className="af-input" autoFocus maxLength={255} placeholder="E.g. 8 pallets of paper, 4 t" value={form.description} onChange={event => set("description", event.target.value)} /></FormField>
          <div className="af-grid-2">
            <FormField label="Client"><input className="af-input" maxLength={160} placeholder={job.customer} value={form.client} onChange={event => set("client", event.target.value)} /></FormField>
            <FormField label="Price (£, Excluding VAT)"><input className="af-input" type="number" min="0" step="0.01" placeholder="0.00" value={form.price} onChange={event => set("price", event.target.value)} /></FormField>
          </div>
          <FormField label="Load At" required><select className="af-select" value={form.load} onChange={event => set("load", event.target.value)}>{loadPlaces.map(point => <option key={point.key} value={point.key}>{name(point)}</option>)}<option value="new">New Address…</option></select></FormField>
          {form.load === "new" && <div className="af-grid-2 job-add-place">
            <FormField label="Loading Address" required><input className="af-input" placeholder="Address with Postcode" value={form.loadAddress} onChange={event => set("loadAddress", event.target.value)} /></FormField>
            <FormField label="Go There After"><select className="af-select" value={form.loadAfter} onChange={event => set("loadAfter", event.target.value)}>{afterPlaces.map(point => <option key={point.key} value={point.key}>{name(point)}</option>)}</select></FormField>
          </div>}
          <FormField label="Unload At" required><select className="af-select" value={unload} onChange={event => set("unload", event.target.value)}>{unloadPlaces.map(point => <option key={point.key} value={point.key}>{point.kind === "return" ? "Our Yard" : name(point)}</option>)}<option value="new">New Address…</option></select></FormField>
          {unload === "new" && <div className="af-grid-2 job-add-place">
            <FormField label="Unloading Address" required><input className="af-input" placeholder="Address with Postcode" value={form.unloadAddress} onChange={event => set("unloadAddress", event.target.value)} /></FormField>
            <FormField label="Go There After"><select className="af-select" value={unloadAfter} onChange={event => set("unloadAfter", event.target.value)}>{form.load === "new" && <option value="load">The New Loading Stop</option>}{unloadAfterPlaces.map(point => <option key={point.key} value={point.key}>{name(point)}</option>)}</select></FormField>
          </div>}
          {error && <p className="af-field-error" role="alert">{error}</p>}
        </div>
        <div className="relay-modal-footer"><button className="header-action-button" type="button" onClick={onClose}>Cancel</button><button className="af-submit-btn" type="submit" disabled={saving}>{saving ? "Adding…" : "Add Order"}</button></div>
      </form>
    </div>, document.body);
}
