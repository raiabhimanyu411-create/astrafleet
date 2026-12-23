// Closing a defect clears a dispatch block, so every way of closing one (Vehicles, Maintenance, repair
// job) needs the same record: what was repaired and by whom. The signed-in user is stored as sign-off.
const text = value => String(value ?? "").trim();

// Returns { ok, error, repairNotes, repairedBy }.
function readRepairDetails({ notes, repairedBy }) {
  const details = { repairNotes: text(notes), repairedBy: text(repairedBy).slice(0, 120) };
  if (details.repairNotes.length < 5) {
    return { ok: false, error: { field: "repair_notes", message: "Describe the repair that was done (at least 5 characters) before closing this defect." } };
  }
  if (details.repairedBy.length < 2) {
    return { ok: false, error: { field: "repaired_by", message: "Enter the mechanic or garage that repaired this defect." } };
  }
  return { ok: true, ...details };
}

async function closeDefect(conn, req, defectId, { repairNotes, repairedBy }, workflowStatus = "verified") {
  await conn.query(
    `UPDATE defect_reports
     SET status='resolved', workflow_status=?, resolved_at=COALESCE(resolved_at, NOW()),
         repair_notes=?, repaired_by=?, verified_by=?
     WHERE id=?`,
    [workflowStatus, repairNotes, repairedBy, req.sessionUser?.name || "System", defectId]
  );
}

// A defect found on a DVSA inspection is closed there, with repair evidence and an independent check.
async function inspectionDefectBlock(conn, defectId) {
  try {
    const [[item]] = await conn.query(
      "SELECT id FROM compliance_inspection_items WHERE defect_id=? AND verified_at IS NULL LIMIT 1",
      [defectId]
    );
    return item ? "This defect came from a DVSA inspection. Add the repair evidence on that inspection in Maintenance to close it." : null;
  } catch (error) {
    if (error.code === "ER_NO_SUCH_TABLE") return null;
    throw error;
  }
}

module.exports = { closeDefect, inspectionDefectBlock, readRepairDetails };
