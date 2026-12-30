export const CHECKS = {
  ok: { tone: "ok", label: "Not Altered", text: "This entry is exactly as it was saved." },
  changed: { tone: "bad", label: "Altered", text: "Somebody edited this entry in the database after it was saved." },
  gap: { tone: "bad", label: "Entry Missing", text: "The entry saved just before this one was removed from the database." },
  old: { tone: "", label: "Cannot Be Checked", text: "Saved before the check was added on 30 Dec 2026." }
};
export const ROLES = { admin: "Admin", employee: "Employee", driver: "Driver", visitor: "", system: "" };
export const changeText = (change) => {
  if (change.from == null) return change.to == null ? "" : change.to;
  return change.to == null ? change.from : `${change.from} → ${change.to}`;
};

export function duration(minutes) {
  if (minutes < 1) return "Under 1 min";
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
