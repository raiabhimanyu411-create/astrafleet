import { useEffect, useState } from "react";

const SESSION_KEY = "astrafleet_session";
const SESSION_EVENT = "astrafleet:session";

// "Keep me signed in" on: localStorage (survives closing the browser).
// Off: sessionStorage (signed out when the browser closes).
// Without `remember`, the session stays wherever it already lives.
function storeFor(remember) {
  if (remember === true) return window.localStorage;
  if (remember === false) return window.sessionStorage;
  return window.sessionStorage.getItem(SESSION_KEY) ? window.sessionStorage : window.localStorage;
}

export function saveAuthSession(session, { remember } = {}) {
  if (typeof window === "undefined") return;
  const store = storeFor(remember);
  const other = store === window.localStorage ? window.sessionStorage : window.localStorage;
  other.removeItem(SESSION_KEY);
  store.setItem(SESSION_KEY, JSON.stringify(session));
  window.dispatchEvent(new Event(SESSION_EVENT));
}

export function getAuthSession() {
  if (typeof window === "undefined") return null;

  try {
    const raw = window.localStorage.getItem(SESSION_KEY) || window.sessionStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearAuthSession() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(SESSION_KEY);
  window.sessionStorage.removeItem(SESSION_KEY);
}

// Live copy of the signed-in session: re-renders when the name or access changes.
export function useAuthSession() {
  const [session, setSession] = useState(() => getAuthSession());
  useEffect(() => {
    const sync = () => setSession(getAuthSession());
    window.addEventListener(SESSION_EVENT, sync);
    return () => window.removeEventListener(SESSION_EVENT, sync);
  }, []);
  return session;
}

// "Abhimanyu Rai" -> "Abhimanyu". Some accounts were saved with the email as the name:
// "jack.smith@firm.co.uk" -> "Jack"; anything that doesn't look like a name -> "" (greet without it).
export function firstNameOf(name) {
  const text = String(name || "").trim();
  if (text.includes("@")) {
    const part = text.split("@")[0].split(/[._\-+]/)[0] || "";
    return /^[a-z]{2,}$/i.test(part) ? part[0].toUpperCase() + part.slice(1).toLowerCase() : "";
  }
  return text.split(/\s+/)[0] || "";
}

// May the signed-in person open this page (key as in backend authController employeeModules)?
export function canOpenPage(key) {
  const session = getAuthSession();
  return session?.role !== "employee" || Boolean(session.accessModules?.includes(key));
}
