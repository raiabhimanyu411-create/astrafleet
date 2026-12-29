import api from "./axios";

export const getSettings    = ()     => api.get("/api/settings");
export const updateSettings = (data) => api.put("/api/settings", data);
export const getSettingsSchema   = ()     => api.get("/api/settings/schema");
export const getSettingsDefaults = ()     => api.get("/api/settings/defaults");

// Settings → Clean database (admins only)
export const getCleanupItems   = (params)   => api.get("/api/settings/cleanup/items", { params });
export const previewCleanup    = (data)     => api.post("/api/settings/cleanup/preview", data);
export const runCleanup        = (data)     => api.post("/api/settings/cleanup", data);
export const getCleanupHistory = ()         => api.get("/api/settings/cleanup/history");
export const undoCleanup       = (id, data) => api.post(`/api/settings/cleanup/${id}/undo`, data);
