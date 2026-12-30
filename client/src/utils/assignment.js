import { replaceJobVehicle, updateJobAssignment } from "../api/jobApi";
import { formDialog } from "../components/AppDialog";
import { withComplianceOverride } from "./complianceOverride";

// Saves a driver, truck or trailer change. A job that has started is handed over: the office gives the reason and
// where they meet, and the job carries on from where it is. Resolves to the server's message, or null when cancelled.
export async function saveAssignment(job, payload) {
  const what = "driver_id" in payload ? "driver" : "vehicle_id" in payload ? "truck" : "trailer";
  const send = more => withComplianceOverride(extra => updateJobAssignment(job.id, { ...payload, ...more, ...extra })).then(res => res.data?.message || "Saved.");

  async function askAndSend() {
    const answer = await formDialog({
      title: `Change the ${what} on ${job.code}?`,
      message: `This job has already started. Nothing starts again: it carries on from the next stop, and the driver is told on their phone.`,
      fields: [
        what === "truck" && { name: "broken", label: "What Happened", type: "choice", required: true, defaultValue: "yes", options: [
          { value: "yes", label: "The old truck broke down: take it off the road" }, { value: "no", label: "The Old Truck Is Fine: Only Swap It" }] },
        { name: "reason", label: "Reason", type: "textarea", required: true, minLength: 3,
          placeholder: what === "driver" ? "E.g. Driver is ill, sent home from Keele services" : `E.g. ${what === "truck" ? "Brake failure on the M6, waiting for recovery" : "Trailer light fault, loads moved over"}`,
          hint: what === "driver" ? "Seen by the office only, not by the new driver." : undefined },
        { name: "place", label: "Meeting Place", type: "text", placeholder: "E.g. Keele services, M6 northbound", hint: "Sent to the driver. Leave it empty if it is not needed." }
      ].filter(Boolean),
      confirmLabel: `Change ${what}`
    });
    if (!answer) return null;
    if (answer.broken === "yes") {
      const res = await withComplianceOverride(extra => replaceJobVehicle(job.id, { vehicle_id: payload.vehicle_id, reason: answer.reason, meeting_place: answer.place, ...extra }));
      return res.data?.message || "Truck replaced.";
    }
    return send({ change_reason: answer.reason, meeting_place: answer.place });
  }

  const empty = Object.values(payload).every(value => !value);
  if (job.started && !(empty && what !== "trailer")) return askAndSend();
  try {
    return await send({});
  } catch (error) {
    // The driver started it while this page was open.
    if (error?.response?.data?.code === "HANDOVER_REASON_NEEDED") return askAndSend();
    throw error;
  }
}
