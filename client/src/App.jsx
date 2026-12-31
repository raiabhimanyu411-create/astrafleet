import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useLocation, useParams } from "react-router-dom";
import "./App.css";
import { DialogHost } from "./components/AppDialog";
import { GlobalAdminNotifier } from "./components/GlobalAdminNotifier";
import { HomePage } from "./pages/HomePage";
import { getAuthSession } from "./utils/authSession";

// Pages load on first visit (code splitting): the login page no longer downloads the whole app.
const page = (load, name) => lazy(() => load().then((module) => ({ default: module[name] })));
const AdminAlertsPage = page(() => import("./pages/admin/AdminAlertsPage"), "AdminAlertsPage");
const AdminActivityPage = page(() => import("./pages/admin/AdminActivityPage"), "AdminActivityPage");
const AdminBillingPage = page(() => import("./pages/admin/AdminBillingPage"), "AdminBillingPage");
const AdminDriversPage = page(() => import("./pages/admin/AdminDriversPage"), "AdminDriversPage");
const AdminFinancePage = page(() => import("./pages/admin/AdminFinancePage"), "AdminFinancePage");
const AdminEmployeesPage = page(() => import("./pages/admin/AdminEmployeesPage"), "AdminEmployeesPage");
const AdminSettingsPage = page(() => import("./pages/admin/AdminSettingsPage"), "AdminSettingsPage");
const AdminMaintenancePage = page(() => import("./pages/admin/AdminMaintenancePage"), "AdminMaintenancePage");
const AdminPanel = page(() => import("./pages/admin/AdminPanel"), "AdminPanel");
const RoleHomePage = page(() => import("./pages/admin/RoleHomePage"), "RoleHomePage");
const AdminTrackingPage = page(() => import("./pages/admin/AdminTrackingPage"), "AdminTrackingPage");
const AdminTripAssignPage = page(() => import("./pages/admin/AdminTripAssignPage"), "AdminTripAssignPage");
const AdminTripDetailPage = page(() => import("./pages/admin/AdminTripDetailPage"), "AdminTripDetailPage");
const AdminTripsPage = page(() => import("./pages/admin/AdminTripsPage"), "AdminTripsPage");
const InvoiceDetailPage = page(() => import("./pages/admin/billing/InvoiceDetailPage"), "InvoiceDetailPage");
const InvoiceFormPage = page(() => import("./pages/admin/billing/InvoiceFormPage"), "InvoiceFormPage");
const CustomerDetailPage = page(() => import("./pages/admin/customers/CustomerDetailPage"), "CustomerDetailPage");
const CustomerFormPage = page(() => import("./pages/admin/customers/CustomerFormPage"), "CustomerFormPage");
const CustomersListPage = page(() => import("./pages/admin/customers/CustomersListPage"), "CustomersListPage");
const JobDetailPage = page(() => import("./pages/admin/jobs/JobDetailPage"), "JobDetailPage");
const JobFormPage = page(() => import("./pages/admin/jobs/JobFormPage"), "JobFormPage");
const JobsListPage = page(() => import("./pages/admin/jobs/JobsListPage"), "JobsListPage");
const DriverFormPage = page(() => import("./pages/admin/drivers/DriverFormPage"), "DriverFormPage");
const DriversListPage = page(() => import("./pages/admin/drivers/DriversListPage"), "DriversListPage");
const VehicleDetailPage = page(() => import("./pages/admin/vehicles/VehicleDetailPage"), "VehicleDetailPage");
const VehicleFormPage = page(() => import("./pages/admin/vehicles/VehicleFormPage"), "VehicleFormPage");
const VehiclesListPage = page(() => import("./pages/admin/vehicles/VehiclesListPage"), "VehiclesListPage");
const TrackingVehicleDetailPage = page(() => import("./pages/admin/tracking/TrackingVehicleDetailPage"), "TrackingVehicleDetailPage");
const DriverPanel = page(() => import("./pages/driver/DriverPanel"), "DriverPanel");


const routeAccess = {
  "/admin/planning": "jobs",
  "/admin/jobs": "jobs",
  "/admin/customers": "customers",
  "/admin/trips": "trips",
  "/admin/drivers": "drivers",
  "/admin/vehicles": "vehicles",
  "/admin/maintenance": "maintenance",
  "/admin/finance": "finance",
  "/admin/billing": "billing",
  "/admin/tracking": "tracking",
  "/admin/alerts": "alerts"
};

// Employees land on their role dashboard ("My dashboard"), which links on to their pages.
function firstEmployeePath(session) {
  return session?.role === "employee" ? "/admin/home" : "/";
}

// "My dashboard": admins and approved employees.
function OfficeRoute({ children }) {
  const session = getAuthSession();
  if (!session) return <Navigate replace to="/" />;
  if (session.role === "driver") return <Navigate replace to="/driver" />;
  if (session.role !== "admin" && session.role !== "employee") return <Navigate replace to="/" />;
  return children;
}

function ProtectedRoute({ role, moduleKey, children }) {
  const session = getAuthSession();

  if (!session) {
    return <Navigate replace to="/" />;
  }

  if (session.role === "admin") {
    return children;
  }

  if (role && session.role !== role) {
    if (session.role === "employee") {
      return <Navigate replace to={firstEmployeePath(session)} />;
    }
    return <Navigate replace to={session.role === "driver" ? "/driver" : "/"} />;
  }

  if (session.role === "employee") {
    const allowed = moduleKey && session.accessModules?.includes(moduleKey);
    if (!allowed) {
      return <Navigate replace to={firstEmployeePath(session)} />;
    }
  }

  return children;
}

function AdminOrEmployeeRoute({ children }) {
  const location = useLocation();
  const path = location.pathname;
  const matched = Object.entries(routeAccess).find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  return <ProtectedRoute role={matched ? undefined : "admin"} moduleKey={matched?.[1]}>{children}</ProtectedRoute>;
}

// A driver has one place: the side panel on the Drivers page (tester review: the old profile page only repeated it).
function DriverProfileRedirect() {
  const { id } = useParams();
  return <Navigate replace to={`/admin/drivers?driver=${encodeURIComponent(id)}`} />;
}

// Planning Board and Dispatch now live in Jobs → Day Plan (plan step 4). The old addresses still work:
// they send people with Jobs access to the same place in Jobs. An employee who has only the old
// Dispatch access (no Jobs access yet) keeps the old Dispatch pages until the access script runs.
function hasJobsAccess() {
  const session = getAuthSession();
  return session?.role === "admin" || Boolean(session?.accessModules?.includes("jobs"));
}

function PlanningRedirect() {
  const { search } = useLocation();
  const day = new URLSearchParams(search).get("day");
  return <Navigate replace to={`/admin/jobs?tab=day${day ? `&day=${encodeURIComponent(day)}` : ""}`} />;
}

function DispatchRoute({ to, children }) {
  const { id } = useParams();
  if (hasJobsAccess()) return <Navigate replace to={typeof to === "function" ? to(id) : to} />;
  return <AdminOrEmployeeRoute>{children}</AdminOrEmployeeRoute>;
}

function App() {
  return (
    <>
      <DialogHost />
      <GlobalAdminNotifier />
      <Suspense fallback={<div className="app-page-loading" role="status" aria-live="polite">Loading…</div>}>
      <Routes>
      <Route path="/" element={<HomePage />} />
      <Route
        path="/admin"
        element={(
          <ProtectedRoute role="admin">
            <AdminPanel />
          </ProtectedRoute>
        )}
      />
      <Route
        path="/admin/planning"
        element={(
          <AdminOrEmployeeRoute>
            <PlanningRedirect />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/home"
        element={(
          <OfficeRoute>
            <RoleHomePage />
          </OfficeRoute>
        )}
      />
      <Route
        path="/admin/activity"
        element={(
          <ProtectedRoute role="admin">
            <AdminActivityPage />
          </ProtectedRoute>
        )}
      />
      <Route
        path="/admin/settings"
        element={(
          <ProtectedRoute role="admin">
            <AdminSettingsPage />
          </ProtectedRoute>
        )}
      />
      <Route
        path="/admin/employees"
        element={(
          <ProtectedRoute role="admin">
            <AdminEmployeesPage />
          </ProtectedRoute>
        )}
      />
      <Route
        path="/admin/drivers"
        element={(
          <AdminOrEmployeeRoute>
            <DriversListPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/drivers/new"
        element={(
          <AdminOrEmployeeRoute>
            <DriverFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/drivers/:id"
        element={(
          <AdminOrEmployeeRoute>
            <DriverProfileRedirect />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/drivers/:id/edit"
        element={(
          <AdminOrEmployeeRoute>
            <DriverFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/vehicles"
        element={(
          <AdminOrEmployeeRoute>
            <VehiclesListPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/vehicles/new"
        element={(
          <AdminOrEmployeeRoute>
            <VehicleFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/vehicles/:id"
        element={(
          <AdminOrEmployeeRoute>
            <VehicleDetailPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/vehicles/:id/edit"
        element={(
          <AdminOrEmployeeRoute>
            <VehicleFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/maintenance"
        element={(
          <AdminOrEmployeeRoute>
            <AdminMaintenancePage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/finance"
        element={(
          <AdminOrEmployeeRoute>
            <AdminFinancePage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/trips"
        element={(
          <DispatchRoute to="/admin/jobs?tab=day">
            <AdminTripsPage />
          </DispatchRoute>
        )}
      />
      <Route
        path="/admin/trips/assign"
        element={(
          <DispatchRoute to="/admin/jobs?tab=day">
            <AdminTripAssignPage />
          </DispatchRoute>
        )}
      />
      <Route
        path="/admin/trips/:id"
        element={(
          <DispatchRoute to={(id) => `/admin/jobs/${id}`}>
            <AdminTripDetailPage />
          </DispatchRoute>
        )}
      />
      <Route
        path="/admin/trips/:id/edit"
        element={(
          <DispatchRoute to={(id) => `/admin/jobs/${id}/edit`}>
            <AdminTripAssignPage />
          </DispatchRoute>
        )}
      />
      <Route
        path="/admin/billing"
        element={(
          <AdminOrEmployeeRoute>
            <AdminBillingPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/billing/new"
        element={(
          <AdminOrEmployeeRoute>
            <InvoiceFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/billing/:id"
        element={(
          <AdminOrEmployeeRoute>
            <InvoiceDetailPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/billing/:id/edit"
        element={(
          <AdminOrEmployeeRoute>
            <InvoiceFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/tracking"
        element={(
          <AdminOrEmployeeRoute>
            <AdminTrackingPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/tracking/vehicles/:id"
        element={(
          <AdminOrEmployeeRoute>
            <TrackingVehicleDetailPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/alerts"
        element={(
          <AdminOrEmployeeRoute>
            <AdminAlertsPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/notifications"
        element={(
          <ProtectedRoute role="admin">
            {/* Notifications now live on the Alerts page ("All updates" tab); old links still work. */}
            <Navigate replace to="/admin/alerts?tab=updates" />
          </ProtectedRoute>
        )}
      />
      {/* Jobs */}
      <Route
        path="/admin/jobs"
        element={(
          <AdminOrEmployeeRoute>
            <JobsListPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/jobs/new"
        element={(
          <AdminOrEmployeeRoute>
            <JobFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/jobs/:id"
        element={(
          <AdminOrEmployeeRoute>
            <JobDetailPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/jobs/:id/edit"
        element={(
          <AdminOrEmployeeRoute>
            <JobFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      {/* Customers */}
      <Route
        path="/admin/customers"
        element={(
          <AdminOrEmployeeRoute>
            <CustomersListPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/customers/new"
        element={(
          <AdminOrEmployeeRoute>
            <CustomerFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/customers/:id"
        element={(
          <AdminOrEmployeeRoute>
            <CustomerDetailPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/admin/customers/:id/edit"
        element={(
          <AdminOrEmployeeRoute>
            <CustomerFormPage />
          </AdminOrEmployeeRoute>
        )}
      />
      <Route
        path="/driver"
        element={(
          <ProtectedRoute role="driver">
            <DriverPanel />
          </ProtectedRoute>
        )}
      />
      <Route path="*" element={<Navigate replace to="/" />} />
      </Routes>
      </Suspense>
    </>
  );
}

export default App;
