const db = require("../db/connection");

// One search box for the whole TMS (top bar). Each group is only searched when the person may open
// that page, so an employee never sees names from a page that is not assigned to them.
const LIMIT = 6;

function canOpen(user, moduleKey) {
  return user?.role === "admin" || (user?.accessModules || []).includes(moduleKey);
}

function like(text) {
  return `%${String(text).replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

// Postcodes and registrations are typed with or without spaces; compare both without spaces.
function squash(text) {
  return String(text).replace(/\s+/g, "");
}

async function globalSearch(req, res) {
  const q = String(req.query.q || "").trim().slice(0, 80);
  if (q.length < 2) return res.json({ query: q, groups: [] });
  const user = req.sessionUser;
  const term = like(q);
  const flat = like(squash(q));
  const groups = [];

  try {
    if (canOpen(user, "jobs")) {
      const [rows] = await db.query(
        `SELECT t.id, t.trip_code, t.client_name, t.reference, t.dispatch_status, t.planned_departure, t.pickup_address, t.drop_address
           FROM trips t
          WHERE t.deleted_at IS NULL
            AND (t.trip_code LIKE ? OR t.client_name LIKE ? OR t.reference LIKE ? OR t.load_id LIKE ?
                 OR REPLACE(t.pickup_address, ' ', '') LIKE ? OR REPLACE(t.drop_address, ' ', '') LIKE ?)
          ORDER BY (t.trip_code = ?) DESC, t.planned_departure DESC, t.id DESC
          LIMIT ?`,
        [term, term, term, term, flat, flat, q, LIMIT]
      );
      groups.push({
        key: "jobs",
        label: "Jobs",
        items: rows.map((r) => ({
          id: r.id,
          title: r.trip_code,
          subtitle: [r.client_name, r.reference].filter(Boolean).join(" · "),
          status: r.dispatch_status,
          to: `/admin/jobs/${r.id}`
        }))
      });
    }

    if (canOpen(user, "customers")) {
      const [rows] = await db.query(
        `SELECT id, company_name, contact_name, postcode, account_status
           FROM customers
          WHERE company_name LIKE ? OR contact_name LIKE ? OR email LIKE ? OR phone LIKE ? OR REPLACE(postcode, ' ', '') LIKE ?
          ORDER BY (account_status = 'active') DESC, company_name
          LIMIT ?`,
        [term, term, term, term, flat, LIMIT]
      );
      groups.push({
        key: "customers",
        label: "Customers",
        items: rows.map((r) => ({
          id: r.id,
          title: r.company_name,
          subtitle: [r.contact_name, r.postcode].filter(Boolean).join(" · "),
          status: r.account_status,
          to: `/admin/customers/${r.id}`
        }))
      });
    }

    if (canOpen(user, "vehicles")) {
      const [vehicles] = await db.query(
        `SELECT id, registration_number, fleet_code, make, model, model_name
           FROM vehicles
          WHERE REPLACE(registration_number, ' ', '') LIKE ? OR fleet_code LIKE ? OR make LIKE ? OR model LIKE ? OR model_name LIKE ?
          ORDER BY registration_number
          LIMIT ?`,
        [flat, term, term, term, term, LIMIT]
      );
      const [trailers] = await db.query(
        `SELECT id, registration_number, trailer_code, trailer_type
           FROM trailers
          WHERE REPLACE(registration_number, ' ', '') LIKE ? OR trailer_code LIKE ? OR trailer_type LIKE ?
          ORDER BY trailer_code
          LIMIT ?`,
        [flat, term, term, LIMIT]
      );
      groups.push({
        key: "vehicles",
        label: "Vehicles",
        items: [
          ...vehicles.map((r) => ({
            id: r.id,
            title: r.registration_number,
            subtitle: [r.fleet_code, [r.make, r.model || r.model_name].filter(Boolean).join(" ")].filter(Boolean).join(" · "),
            to: `/admin/vehicles/${r.id}`
          })),
          ...trailers.map((r) => ({
            id: `t${r.id}`,
            title: r.trailer_code || r.registration_number,
            subtitle: ["Trailer", r.registration_number !== r.trailer_code ? r.registration_number : "", r.trailer_type].filter(Boolean).join(" · "),
            to: `/admin/vehicles?asset=trailers&trailer=${r.id}`
          }))
        ].slice(0, LIMIT)
      });
    }

    if (canOpen(user, "drivers")) {
      const [rows] = await db.query(
        `SELECT id, full_name, employee_code, phone
           FROM drivers
          WHERE full_name LIKE ? OR employee_code LIKE ? OR phone LIKE ? OR license_number LIKE ?
          ORDER BY full_name
          LIMIT ?`,
        [term, term, term, term, LIMIT]
      );
      groups.push({
        key: "drivers",
        label: "Drivers",
        items: rows.map((r) => ({
          id: r.id,
          title: r.full_name,
          subtitle: [r.employee_code, r.phone].filter(Boolean).join(" · "),
          to: `/admin/drivers/${r.id}`
        }))
      });
    }

    if (canOpen(user, "billing")) {
      const [rows] = await db.query(
        `SELECT id, invoice_no, client_name, amount_gbp, payment_status
           FROM invoices
          WHERE deleted_at IS NULL AND (invoice_no LIKE ? OR client_name LIKE ? OR purchase_order_ref LIKE ?)
          ORDER BY issued_at DESC, id DESC
          LIMIT ?`,
        [term, term, term, LIMIT]
      );
      groups.push({
        key: "invoices",
        label: "Invoices",
        items: rows.map((r) => ({
          id: r.id,
          title: r.invoice_no,
          subtitle: [r.client_name, r.amount_gbp != null ? `£${Number(r.amount_gbp).toFixed(2)}` : ""].filter(Boolean).join(" · "),
          status: r.payment_status,
          to: `/admin/billing/${r.id}`
        }))
      });
    }

    return res.json({ query: q, groups: groups.filter((group) => group.items.length) });
  } catch (error) {
    return res.status(500).json({ message: "Search failed", error: error.message });
  }
}

module.exports = { globalSearch };
