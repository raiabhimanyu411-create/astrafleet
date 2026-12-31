import { asLabel } from "../../../utils/titleCase";

// The paper the driver takes: who, which truck, every stop in order with its time and contact, and the office notes.
// Printed from the job page (components/PrintSheet.jsx), the same paper style as the invoices.
const shown = (value) => (value && value !== "—" ? value : "");

export function TripSheetDoc({ job }) {
  const stops = [
    { key: "c", label: "Collection", address: job.route?.pickupAddress, time: job.schedule?.collectionArrival, contact: shown(job.customer?.phone) },
    ...(job.stops || []).length
      ? (job.stops || []).map((stop, index) => ({
          key: stop.id,
          label: asLabel(job.points?.find((point) => point.key === String(stop.id))?.label || `Stop ${index + 1}`),
          address: stop.address,
          time: shown(stop.plannedArrival),
          contact: [shown(stop.contactName), shown(stop.contactPhone)].filter(Boolean).join(" · ")
        }))
      : [{ key: "d", label: "Delivery", address: job.route?.dropAddress, time: job.schedule?.plannedDeliveryArrival, contact: "" }]
  ];
  const facts = [
    ["Collection", job.schedule?.collectionArrival],
    ["Dock Window", job.schedule?.dockWindow],
    ["Reference", job.load?.reference],
    ["Load ID", job.load?.loadId],
    ["Distance", job.route?.distanceMiles ? `${job.route.distanceMiles} mi` : ""]
  ].filter(([, value]) => shown(value));
  return (
    <article className="paper one-page trip-sheet">
      <header>
        <div className="brand"><img src="/invoice-logo.png" alt="" /><span>ASTRA<b>FLEET</b></span></div>
        <div className="doc-title"><h1>Trip Sheet</h1><p>{job.code}</p></div>
      </header>
      <section className="parties">
        <div>
          <h2>Customer</h2>
          <strong className="party-name">{job.customer?.name || "—"}</strong>
          {shown(job.customer?.phone) && <p>{job.customer.phone}</p>}
        </div>
        <div>
          <h2>Driver and Truck</h2>
          <strong className="party-name">{job.driver?.name || "No Driver Yet"}</strong>
          {shown(job.driver?.phone) && <p>{job.driver.phone}</p>}
          <p>Truck: {job.vehicle?.registration || "Not Assigned Yet"}</p>
          <p>Trailer: {job.trailer ? job.trailer.code !== "—" ? job.trailer.code : job.trailer.registration : "None"}</p>
        </div>
        <dl className="facts">{facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      </section>
      <table>
        <thead><tr><th>Stop</th><th>Address</th><th>Planned (UK)</th><th>Contact</th></tr></thead>
        <tbody>
          {stops.map((stop) => (
            <tr key={stop.key}>
              <td className="date"><strong>{stop.label}</strong></td>
              <td>{stop.address || "—"}</td>
              <td className="date">{stop.time || "—"}</td>
              <td>{stop.contact || "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(job.goods || []).length > 0 && (
        <table style={{ marginTop: 16 }}>
          <thead><tr><th>Goods</th><th>Load At</th><th>Unload At</th></tr></thead>
          <tbody>{job.goods.map((line) => <tr key={line.id}><td>{line.description}</td><td>{line.loadLabel}</td><td>{line.unloadLabel}</td></tr>)}</tbody>
        </table>
      )}
      <section style={{ marginTop: 18 }}>
        <h2>Dispatcher Notes</h2>
        <p className="lines">{shown(job.dispatcherNotes) || "None"}</p>
      </section>
    </article>
  );
}
