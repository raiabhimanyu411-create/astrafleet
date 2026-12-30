import api from "../api/axios";
import { getAuthSession } from "./authSession";

const PIECE = 5 * 60 * 1000;
let sent = 0;

// Tells the server at most once per five minutes that somebody is really using the page.
// A tab that is only left open sends nothing. Drivers are not measured.
function used() {
  const piece = Math.floor(Date.now() / PIECE);
  if (piece === sent) return;
  const session = getAuthSession();
  if (!session?.sessionToken || session.role === "driver") return;
  sent = piece;
  api.post("/api/auth/active").catch(() => { sent = 0; });
}

export function measureActiveTime() {
  for (const event of ["pointerdown", "keydown", "wheel", "touchmove"]) window.addEventListener(event, used, { passive: true, capture: true });
}
