// One place that turns a failed API call into a message a user can act on.
// - No answer from the server: say it is the connection, not their data.
// - Server fault (5xx): the server's own text is technical ("Vehicle update error"), so use
//   the screen's plain fallback and tell them what to do next.
// - Their input was refused (4xx): the server explains what is wrong, so show that.
export function apiErrorMessage(err, fallback = "Something went wrong.") {
  const res = err?.response;
  if (!res) {
    // Our own thrown Error (e.g. "Route not found") is meant for people; a code crash is not.
    if (err && !err.isAxiosError) {
      const codeCrash = err instanceof TypeError || err instanceof ReferenceError;
      return err.message && !codeCrash ? err.message : fallback;
    }
    return "Can't reach AstraFleet. Check your internet connection, then try again.";
  }
  const data = res.data || {};
  const serverText = typeof data === "string" ? "" : (data.message || data.error || "");
  if (res.status === 401) {
    if (data.code === "SESSION_EXPIRED" || !serverText) return "Your login has expired. Please sign in again.";
    return serverText;
  }
  if (res.status === 413) return serverText || "That file is too large. Please use a smaller one.";
  if (res.status === 429) return serverText || "Too many tries. Please wait a minute and try again.";
  if (res.status >= 500) {
    const base = String(fallback).replace(/\s*Please try again\.?$/i, "").trim();
    return `${base} This is a problem on our side, not with what you entered. Please try again; if it keeps happening, tell your admin.`;
  }
  return serverText || fallback;
}

// The form field the server says is wrong (validation responses carry `field`), if any.
export function apiErrorField(err) {
  const field = err?.response?.data?.field;
  return typeof field === "string" && field ? field : null;
}
