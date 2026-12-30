import { formDialog } from "../components/AppDialog";

// Asks for the repair record the server needs before a defect can be closed. Resolves to null on cancel.
export async function askRepairDetails(defectName) {
  const values = await formDialog({
    title: `Close Defect${defectName ? `: ${defectName}` : ""}`,
    message: "This is kept on the vehicle's record with your name as sign-off.",
    confirmLabel: "Close Defect",
    fields: [
      { name: "repair_notes", label: "Repair Done", type: "textarea", required: true, minLength: 5, placeholder: "E.g. Front brake pads and discs replaced, road tested" },
      { name: "repaired_by", label: "Repaired By", required: true, minLength: 2, placeholder: "Mechanic or garage name" }
    ]
  });
  return values || null;
}
