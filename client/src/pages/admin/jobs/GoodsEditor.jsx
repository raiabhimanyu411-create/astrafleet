import "./GoodsEditor.css";
import { amountLabel, mostPallets, shortPlace } from "../../../utils/jobGoods";

export const newGoodsLine = () => ({ uid: `g${Math.random().toString(36).slice(2)}`, description: "", load: "pickup", unload: "drop-1", client_name: "", price: "" });

// What is loaded and unloaded at one address, shown under it.
export function GoodsTags({ goods, place, always = false }) {
  const off = goods.filter(line => line.unload === place && line.description.trim());
  const on = goods.filter(line => line.load === place && line.description.trim());
  if (!off.length && !on.length) return always ? <p className="job-goods-tags"><span className="none">No goods here yet. Add them under Goods below.</span></p> : null;
  return (
    <p className="job-goods-tags">
      {off.length > 0 && <span className="unload">Unload {amountLabel(off)}</span>}
      {on.length > 0 && <span className="load">Load {amountLabel(on)}</span>}
    </p>
  );
}

// Goods lines of the job form: what goes on where, comes off where, for which client and at what price.
// places: [{ key, label, address, kind }] in driving order.
export function GoodsEditor({ goods, places, customers, jobClient, error, onChange }) {
  const patch = (uid, change) => onChange(goods.map(line => line.uid === uid ? { ...line, ...change } : line));
  const position = key => places.findIndex(place => place.key === key);
  const option = place => <option key={place.key} value={place.key}>{place.label}{place.address ? `: ${shortPlace(place.address)}` : ""}</option>;
  const most = mostPallets(goods, places.map(place => place.key));
  return (
    <div className="job-goods">
      <div className="job-goods-head">
        <div>
          <p className="af-section-title" style={{ margin: "0 0 4px" }}>Goods</p>
          <p className="af-hint" style={{ margin: 0 }}>Say where each load goes on and where it comes off. One line is enough for a simple job.</p>
        </div>
        <button type="button" className="header-action-button" onClick={() => onChange([...goods, newGoodsLine()])}>+ Add goods</button>
      </div>
      <datalist id="job-goods-clients">{customers.map(customer => <option key={customer.id} value={customer.company_name} />)}</datalist>
      <div className="job-goods-row head" aria-hidden="true">
        <span>Goods <i>*</i></span><span>Load at</span><span>Unload at</span><span>Client</span><span>Price (£)</span><span />
      </div>
      {goods.map((line, index) => (
        <div className="job-goods-row" key={line.uid}>
          <input className="af-input" name={index ? undefined : "goods"} aria-label={`Goods ${index + 1}`} aria-invalid={Boolean(error) && !line.description.trim()} maxLength={255} placeholder="e.g. 12 pallets of tiles, 6 t" value={line.description} onChange={event => patch(line.uid, { description: event.target.value })} />
          <select className="af-select" aria-label={`Goods ${index + 1}: load at`} value={line.load} onChange={event => {
            const load = event.target.value;
            const later = places.slice(position(load) + 1);
            patch(line.uid, { load, unload: position(line.unload) > position(load) ? line.unload : (later.find(place => place.kind !== "return") || later[0]).key });
          }}>
            {places.filter((place, at) => place.kind !== "return" && at < places.length - 1).map(option)}
          </select>
          <select className="af-select" aria-label={`Goods ${index + 1}: unload at`} value={line.unload} onChange={event => patch(line.uid, { unload: event.target.value })}>
            {places.slice(position(line.load) + 1).map(option)}
          </select>
          <input className="af-input" list="job-goods-clients" aria-label={`Goods ${index + 1}: client`} maxLength={160} placeholder={jobClient || "Same client"} value={line.client_name} onChange={event => patch(line.uid, { client_name: event.target.value })} />
          <input className="af-input" type="number" min="0" step="0.01" aria-label={`Goods ${index + 1}: price in pounds`} placeholder="0.00" value={line.price} onChange={event => patch(line.uid, { price: event.target.value })} />
          <button type="button" className="job-goods-remove" aria-label={`Remove goods ${index + 1}`} disabled={goods.length === 1} onClick={() => onChange(goods.filter(item => item.uid !== line.uid))}>×</button>
        </div>
      ))}
      {error && <p className="af-field-error" role="alert">{error}</p>}
      {most > 0 && <p className="job-goods-most">Most on the truck at once: {most} pallet{most === 1 ? "" : "s"}. Trailer space is checked in Quick Dispatch.</p>}
    </div>
  );
}
