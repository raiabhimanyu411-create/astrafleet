import { io } from "socket.io-client";
import { getAuthSession } from "../utils/authSession";

let socket;
let adminChatSubscribers = 0;
let adminJobSubscribers = 0;
let driverStatusSubscribers = 0;

function getSocketUrl() {
  if (import.meta.env.VITE_API_BASE_URL) return import.meta.env.VITE_API_BASE_URL;
  if (import.meta.env.DEV) return "http://localhost:5001";
  return window.location.origin;
}

let socketToken = null;

function currentToken() {
  return getAuthSession()?.sessionToken || null;
}

export function getRealtimeSocket() {
  if (!socket) {
    socketToken = currentToken();
    socket = io(getSocketUrl(), {
      autoConnect: false,
      transports: ["websocket", "polling"],
      // The server checks this login before letting the socket join a room; read fresh on every reconnect.
      auth: (cb) => cb({ token: currentToken() })
    });
    socket.on("connect", () => {
      if (adminChatSubscribers > 0) socket.emit("admin-chat:join");
      if (adminJobSubscribers > 0) socket.emit("admin-jobs:join");
      if (driverStatusSubscribers > 0) socket.emit("admin-drivers:join");
    });
  } else if (socketToken !== currentToken()) {
    // A different user signed in on this tab: reconnect so the server sees the new login.
    socketToken = currentToken();
    if (socket.active) socket.disconnect().connect();
  }

  return socket;
}

export function joinAdminChatRoom() {
  const realtimeSocket = getRealtimeSocket();
  adminChatSubscribers += 1;
  if (adminChatSubscribers === 1) realtimeSocket.emit("admin-chat:join");
}

export function leaveAdminChatRoom() {
  adminChatSubscribers = Math.max(0, adminChatSubscribers - 1);
  if (adminChatSubscribers === 0 && socket) socket.emit("admin-chat:leave");
}

export function subscribeJobUpdates(handler) {
  const s = getRealtimeSocket();
  adminJobSubscribers += 1;
  if (adminJobSubscribers === 1 && s.connected) s.emit('admin-jobs:join');
  s.on('job:updated', handler);
  const resync = () => handler({ source: 'reconnect' });
  s.on('connect', resync);
  s.connect();
  return () => {
    s.off('job:updated', handler); s.off('connect', resync);
    adminJobSubscribers = Math.max(0, adminJobSubscribers - 1);
    if (!adminJobSubscribers) s.emit('admin-jobs:leave');
  };
}

// Calls handler when a driver's status may have changed (job or shift), and after a lost connection comes back.
export function subscribeDriverStatus(handler) {
  const s = getRealtimeSocket();
  driverStatusSubscribers += 1;
  if (driverStatusSubscribers === 1 && s.connected) s.emit("admin-drivers:join");
  s.on("driver-status:changed", handler);
  s.on("connect", handler);
  s.connect();
  return () => {
    s.off("driver-status:changed", handler);
    s.off("connect", handler);
    driverStatusSubscribers = Math.max(0, driverStatusSubscribers - 1);
    if (!driverStatusSubscribers) s.emit("admin-drivers:leave");
  };
}

// Admin only: calls handler for each recorded action (somebody signs in, asks for access, changes a record),
// and after a lost connection comes back.
export function subscribeActivity(handler) {
  const s = getRealtimeSocket();
  const join = () => { s.emit("admin-audit:join"); handler(null); };
  s.on("admin-audit:event", handler);
  s.on("connect", join);
  if (s.connected) s.emit("admin-audit:join");
  s.connect();
  return () => {
    s.off("admin-audit:event", handler);
    s.off("connect", join);
    s.emit("admin-audit:leave");
  };
}
