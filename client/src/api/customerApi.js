import api from "./axios";

export const getCustomers      = ()       => api.get("/api/customers");
export const getCustomerById   = (id)     => api.get(`/api/customers/${id}`);
export const createCustomer    = (data)   => api.post("/api/customers", data);
export const updateCustomer    = (id, data) => api.put(`/api/customers/${id}`, data);
export const updateCustomerInline = (id, data) => api.patch(`/api/customers/${id}/inline`, data);
export const updateCustomerStatus = (id, data) => api.patch(`/api/customers/${id}/status`, data);
export const deleteCustomer    = (id)     => api.delete(`/api/customers/${id}`);
export const removeCustomer    = (id, reason) => api.delete(`/api/customers/${id}/permanent`, { data: { reason } });
