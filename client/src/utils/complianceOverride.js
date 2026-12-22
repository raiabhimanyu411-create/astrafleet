import { describeBooking } from "./schedule";
import { promptDialog } from "../components/AppDialog";

// Sends a job / trip save. If the server gives a soft compliance warning (a date not recorded, inspection overdue,
// driver under review, licence / DVLA check, a serious defect), the admin can give a written override reason and it is sent
// once more. Cancelling the dialog keeps the original error so the page shows why it was refused.
// Hard blocks (VOR, expired MOT / insurance / road tax, blocked driver) never reach here: no override exists.
export async function withComplianceOverride(send) {
  try {
    return await send({});
  } catch (err) {
    const data = err?.response?.data;
    if (data?.code !== "COMPLIANCE_BLOCKED") throw err;
    const reason = await promptDialog({
      title: "Dispatch despite a compliance warning?",
      message: `${data.message.replace(/^Do not dispatch\. /, "").replace(/ An admin override needs a written reason\.$/, "")}\n\nThis override is logged with your name and shown to the Transport Manager.`,
      label: "Override reason",
      placeholder: "e.g. Licence checked in person today; DVLA record not updated yet",
      minLength: 5,
      confirmLabel: "Dispatch anyway",
      tone: "danger"
    });
    if (!reason) throw err;
    return send({ compliance_override_reason: reason });
  }
}

// State for a pick-list option. A blocked asset never also reads "available": the block comes first.
//   "Do not dispatch: MOT expired" / "booked Tue 09:00–15:00" / "available"
export function assetStateText(asset, clash, statusText) {
  const reasons = asset?.dispatch_blockers || [];
  const booked = clash ? `booked ${describeBooking(clash)}` : "";
  if (reasons.length) return `Do not dispatch: ${reasons.join(", ")}${booked ? ` · ${booked}` : ""}`;
  return booked || String(statusText || "").replace(/_/g, " ");
}

// Short label for pick-lists, e.g. " · Do not dispatch: MOT expired".
export function dispatchBlockLabel(asset) {
  const reasons = asset?.dispatch_blockers || [];
  return reasons.length ? ` · Do not dispatch: ${reasons.join(", ")}` : "";
}
