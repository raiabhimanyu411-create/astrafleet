const { ensureHistorySchema, recordChange, takeSnapshot } = require("./jobHistory");

// A problem with the history never stops the driver's step.
const historyOff = error => { console.error("[Job history] Not saved:", error.message); return null; };

// Buffer HTTP responses and realtime events until the complete driver mutation commits.
function transactionalJobAction(pool, ensureSchema, emit, handler) {
  return async (req, res) => {
    let conn;
    try {
      await ensureSchema();
      await ensureHistorySchema().catch(historyOff);
      conn = await pool.getConnection();
      await conn.beginTransaction();
      await conn.query('SELECT id FROM trips WHERE id=? FOR UPDATE', [req.params.jobId]);
      const before = await takeSnapshot(conn, req.params.jobId).catch(historyOff);
      req.jobConnection = conn;
      req.jobEvents = [];
      let code = 200, body;
      const buffered = { status(value) { code = value; return this; }, json(value) { body = value; return this; } };
      await handler(req, buffered);
      if (code >= 400 || body === undefined) await conn.rollback();
      else {
        // Saved with the step itself, so the office sees both at the same moment.
        if (before) await recordChange(conn, before.trip.id, before, { source: "driver", reason: req.body?.reason, occurredAt: req.body?.occurredAt });
        await conn.commit(); for (const event of req.jobEvents) emit(event);
      }
      res.status(body === undefined ? 500 : code).json(body || { message: 'Job update could not be completed.' });
    } catch (error) {
      if (conn) await conn.rollback();
      res.status(500).json({ message: 'Job update failed. Please retry.' });
    } finally {
      conn?.release(); delete req.jobConnection; delete req.jobEvents;
    }
  };
}
module.exports = { transactionalJobAction };
