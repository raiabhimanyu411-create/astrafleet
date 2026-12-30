// Who may join which realtime room. Checked on every join, and again for the rooms a connection is
// already in when that person's access, password or login changes (recheckRooms).
const db = require("../db/connection");
const { getRealtimeServer } = require("../realtime");
const { parseAccessModules, verifyActiveSession } = require("../controllers/authController");

// Room -> employee pages that may listen. Admins may join every room.
// null = admin only.
const ROOM_MODULES = {
  "admin-tracking": ["tracking"],
  "admin-chat": ["drivers"],
  "admin-jobs": ["jobs", "trips"],
  "admin-drivers": ["drivers"],
  "admin-audit": null
};

function socketToken(socket) {
  return socket.handshake?.auth?.token || socket.handshake?.headers?.["x-session-token"] || null;
}

async function socketUser(socket) {
  const payload = await verifyActiveSession(socketToken(socket));
  if (!payload) return null;
  const [[user]] = await db.query(
    "SELECT id, role, approval_status, access_modules FROM users WHERE id = ?",
    [payload.id]
  );
  if (!user) return null;
  let driverId = null;
  if (user.role === "driver") {
    const [[driver]] = await db.query("SELECT id FROM drivers WHERE user_id = ? LIMIT 1", [user.id]);
    driverId = driver?.id ?? null;
  }
  return {
    role: user.role,
    active: user.role !== "employee" || user.approval_status === "active",
    modules: parseAccessModules(user.access_modules),
    driverId
  };
}

function hasModule(user, modules) {
  if (!user?.active) return false;
  if (user.role === "admin") return true;
  return user.role === "employee" && Array.isArray(modules) && modules.some((key) => user.modules.includes(key));
}

async function canJoinAdminRoom(socket, room) {
  return hasModule(await socketUser(socket), ROOM_MODULES[room]);
}

// Driver rooms carry one driver's chat and job events, so a join needs the driver's own login
// (or an employee with the Drivers page, the same as the chat in the API). Token-less joins from the old driver app build are
// refused unless SOCKET_LEGACY_DRIVER_JOIN=true is set on purpose: without a token anyone who can
// reach the server could read a driver's chat. Chat itself still works over the logged-in
// /api/drivers/me/messages calls; only the live push in the old app needs the token.
const LEGACY_DRIVER_JOIN = process.env.SOCKET_LEGACY_DRIVER_JOIN === "true";

async function canJoinDriverRoom(socket, driverId) {
  if (!socketToken(socket)) return LEGACY_DRIVER_JOIN;
  const user = await socketUser(socket);
  if (!user?.active) return false;
  if (user.role === "driver") return Number(user.driverId) === Number(driverId);
  return hasModule(user, ["drivers"]);
}

// The user a connection says it belongs to. Only used to find connections; the join checks verify the token.
function claimedUserId(socket) {
  try {
    return Number(JSON.parse(Buffer.from(String(socketToken(socket)).split(".")[0], "base64url").toString("utf8")).id) || null;
  } catch {
    return null;
  }
}

// Takes open connections out of every room they may no longer be in. userId null = everybody.
async function recheckRooms(userId = null) {
  const io = getRealtimeServer();
  if (!io) return;
  for (const socket of [...io.sockets.sockets.values()]) {
    if (userId != null && claimedUserId(socket) !== Number(userId)) continue;
    for (const room of [...socket.rooms]) {
      if (room === socket.id) continue;
      const allowed = room.startsWith("driver-chat:")
        ? await canJoinDriverRoom(socket, room.slice("driver-chat:".length))
        : await canJoinAdminRoom(socket, room);
      if (!allowed) socket.leave(room);
    }
  }
}

// Logins also run out by themselves (12 hours in the office).
setInterval(() => {
  recheckRooms().catch(error => console.error("[Realtime] Room check failed:", error.message));
}, 5 * 60 * 1000).unref();

if (LEGACY_DRIVER_JOIN) {
  console.warn("[Realtime] SOCKET_LEGACY_DRIVER_JOIN=true: driver chat rooms can be joined WITHOUT a login. "
    + "Remove it (or set false) once every driver phone runs an app build that sends its login token.");
}

module.exports = { ROOM_MODULES, canJoinAdminRoom, canJoinDriverRoom, recheckRooms };
