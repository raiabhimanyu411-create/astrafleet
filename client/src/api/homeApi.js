import api from "./axios";

// "My dashboard" for the signed-in office user. Admins may preview a role: getHome("planner").
export const getHome = (view) => api.get("/api/home", { params: view ? { view } : undefined });
