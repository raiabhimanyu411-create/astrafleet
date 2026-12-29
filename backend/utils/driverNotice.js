// A dispatch message in the driver's chat about a job. Saved with the change itself (same connection), and sent
// with send() only once that change is committed. Never put a client name or a price in the text.
const { emitDriverChatMessage } = require("../realtime");
const { fmtUkDateTime } = require("./jobDateTimes");

async function noteToDriver(conn, { driverId, tripId, body }) {
  if (!driverId) return { send() {} };
  const [[driver]] = await conn.query("SELECT full_name FROM drivers WHERE id=?", [driverId]);
  const [result] = await conn.query(
    "INSERT INTO driver_messages (driver_id, sender_role, sender_name, body, trip_id) VALUES (?, 'dispatch', 'Dispatch', ?, ?)",
    [driverId, body, tripId]
  );
  const [[saved]] = await conn.query("SELECT * FROM driver_messages WHERE id=?", [result.insertId]);
  const message = {
    id: saved.id, driverId: Number(driverId), driverName: driver?.full_name || "Driver",
    senderRole: saved.sender_role, senderName: saved.sender_name || "Dispatch", body: saved.body, tripId: saved.trip_id,
    isRead: false, at: fmtUkDateTime(saved.sent_at), sentAt: saved.sent_at ? new Date(saved.sent_at).toISOString() : null
  };
  return { send: () => emitDriverChatMessage(message) };
}

module.exports = { noteToDriver };
