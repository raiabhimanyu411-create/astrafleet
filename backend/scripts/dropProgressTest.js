// Statuses and timeline shown in the expanded job panel. No database needed.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
require.cache[path.resolve(__dirname, "../db/connection.js")] = { exports: { query: async () => [[]] } };
const { buildJobPoints } = require("../utils/jobPunctuality");
const { buildDriverTimeline, describeStops } = require("../utils/dropProgress");

const base = { driver_job_status: "in_transit", pickup_address: "Yard M17 1HG", pickup_arrived_at: "2026-12-20 07:00:00", actual_departure: "2026-12-20 08:00:00", primary_drop_status: "pending" };
const stop = (id, extra = {}) => ({ id, stop_type: "delivery", address: "L1 8JQ", status: "pending", ...extra });
const outcome = (value, notes, at, images = 0) => ({ outcome: value, notes, recorded_at: at, has_signature: images, has_photo: images });
const event = (status, atRaw, reason = "") => ({ id: `${status}-${atRaw}`, status, label: status, tone: "neutral", reason, atRaw, at: atRaw });
const describe = (trip, stops = [], outcomes = []) => describeStops(trip, buildJobPoints(trip, stops, []), stops, new Map(outcomes));
const short = timeline => timeline.map(e => [e.label, e.atRaw.slice(11), e.reason]);

test("each drop gets its status, reason, POD and timeline entries", () => {
  const trip = { ...base, primary_drop_status: "completed", primary_drop_arrived_at: "2026-12-20 09:00:00", primary_drop_completed_at: "2026-12-20 09:30:00" };
  const stops = [
    stop(71, { status: "skipped", actual_arrival: "2026-12-20 10:00:00", actual_departure: "2026-12-20 10:20:00" }),
    stop(72, { status: "skipped" }),
    stop(73, { status: "arrived", actual_arrival: "2026-12-20 11:00:00" }),
    stop(74)
  ];
  const progress = describe(trip, stops, [
    ["drop-1", outcome("delivered", "Received by: Sam", "2026-12-20 09:30:00", 1)],
    ["71", outcome("failed", "Gate locked", "2026-12-20 10:20:00")],
    ["72", outcome("failed", "Cancelled by phone", "2026-12-20 10:25:00")]
  ]);
  assert.deepEqual(progress.map(s => [s.label, s.statusLabel, s.reason, s.hasPhoto]), [
    ["Collection", "Collected", "", false], ["Drop 1", "Delivered", "", true], ["Drop 2", "Not delivered", "Gate locked", false],
    ["Drop 3", "Not delivered", "Cancelled by phone", false], ["Drop 4", "Arrived", "", false], ["Drop 5", "Pending", "", false]
  ]);
  const timeline = buildDriverTimeline([
    event("accepted", "2026-12-19T12:00"), event("in_transit", "2026-12-20T08:00"),
    event("arrived_drop", "2026-12-20T09:00", "Driver arrived at Drop 1."), event("in_transit", "2026-12-20T09:30", "Drop 1 delivered.")
  ], progress);
  assert.deepEqual(short(timeline), [
    ["accepted", "12:00", ""], ["in_transit", "08:00", ""], ["Arrived at Drop 1", "09:00", ""], ["Drop 1 delivered", "09:30", ""],
    ["Arrived at Drop 2", "10:00", ""], ["Drop 2 not delivered", "10:20", "Gate locked"], ["Drop 3 not delivered", "10:25", "Cancelled by phone"], ["Arrived at Drop 4", "11:00", ""]
  ]);
});

test("the last drop closes before the job does, and its reason is not repeated", () => {
  const trip = { ...base, driver_job_status: "delivered", primary_drop_status: "completed", primary_drop_arrived_at: "2026-12-20 09:00:00", primary_drop_completed_at: "2026-12-20 09:30:00" };
  const progress = describe(trip, [], [["drop-1", outcome("delivered", null, "2026-12-20 09:30:00", 1)]]);
  assert.deepEqual(short(buildDriverTimeline([event("delivered", "2026-12-20T09:30", "Drop 1 delivered.")], progress)),
    [["Arrived at Drop 1", "09:00", ""], ["Drop 1 delivered", "09:30", ""], ["Job completed", "09:30", ""]]);
});

test("a whole-job failure from an older app marks the open drops and keeps its own event", () => {
  const trip = { ...base, driver_job_status: "failed_delivery", failed_delivery_reason: "Refused", primary_drop_status: "arrived", primary_drop_arrived_at: "2026-12-20 09:00:00" };
  const progress = describe(trip);
  assert.deepEqual([progress[1].statusLabel, progress[1].reason], ["Not delivered", "Refused"]);
  assert.deepEqual(short(buildDriverTimeline([event("failed_delivery", "2026-12-20T09:40", "Refused")], progress)), [["Arrived at Drop 1", "09:00", ""], ["failed_delivery", "09:40", "Refused"]]);
});

test("a stale outcome never overrides the stop, and a skipped stop without an outcome is still listed", () => {
  const stops = [stop(71, { status: "pending" })];
  assert.equal(describe(base, stops, [["71", outcome("failed", "Old attempt", "2026-12-20 09:00:00")]])[2].statusLabel, "Pending");
  const timeline = buildDriverTimeline([event("in_transit", "2026-12-20T08:00")], describe({ ...base, primary_drop_status: "skipped" }));
  assert.deepEqual(timeline.map(e => [e.label, e.at]), [["in_transit", "2026-12-20T08:00"], ["Drop 1 not delivered", "Time not recorded"]]);
});

test("the return to yard and waypoints are completed, not delivered", () => {
  const stops = [stop(71, { stop_type: "waypoint", status: "completed", actual_arrival: "2026-12-20 10:00:00", actual_departure: "2026-12-20 10:05:00" }), stop(72, { address: "Yard M17 1HG" })];
  assert.deepEqual(describe(base, stops).slice(2).map(s => [s.label, s.statusLabel]), [["Waypoint", "Completed"], ["Return point", "Pending"]]);
});
