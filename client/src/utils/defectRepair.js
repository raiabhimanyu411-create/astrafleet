import { formDialog } from "../components/AppDialog";

// Asks for the repair record the server needs before a defect can be closed. Resolves to null on cancel.
export async function askRepairDetails(defectName) {
  const values = await formDialog({
    title: `Close defect${defectName ? `: ${defectName}` : ""}`,
    message: "This is kept on the vehicle's record with your name as sign-off.",
    confirmLabel: "Close defect",
    fields: [
      { name: "repair_notes", label: "Repair done", type: "textarea", required: true, minLength: 5, placeholder: "e.g. Front brake pads and discs replaced, road tested" },
      { name: "repaired_by", label: "Repaired by", required: true, minLength: 2, placeholder: "Mechanic or garage name" }
    ]
  });
  return values || null;
}
