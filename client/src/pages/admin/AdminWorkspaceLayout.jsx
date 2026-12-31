import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { getMySession, logout } from "../../api/authApi";
import { ChangePasswordDialog } from "../../components/ChangePasswordDialog";
import { NotificationBell } from "../../components/NotificationBell";
import { PanelLayout } from "../../components/PanelLayout";
import { UrgentAlertsButton } from "../../components/UrgentAlertsButton";
import { clearAuthSession, getAuthSession, saveAuthSession } from "../../utils/authSession";

export const adminMenu = [
  { to: "/admin",           label: "Overview",      end: true, icon: "overview" },
  { to: "/admin/jobs",      label: "Jobs",           icon: "jobs",          group: "Operations" },
  { to: "/admin/trips",     label: "Dispatch",       icon: "dispatch",      group: "Operations" },
  { to: "/admin/tracking",  label: "Live Tracking",  icon: "tracking",      group: "Operations" },
  { to: "/admin/customers", label: "Customers",      icon: "customers",     group: "Operations" },
  { to: "/admin/vehicles",  label: "Vehicles",       icon: "vehicles",      group: "Fleet" },
  { to: "/admin/drivers",   label: "Drivers",        icon: "drivers",       group: "Fleet" },
  { to: "/admin/maintenance", label: "Maintenance",  icon: "maintenance",   group: "Fleet" },
  { to: "/admin/finance",   label: "Finance",        icon: "finance",       group: "Money" },
  { to: "/admin/billing",   label: "Billing",        icon: "billing",       group: "Money" },
  { to: "/admin/alerts",    label: "Alerts",         icon: "alerts",        group: "Team & System" },
  { to: "/admin/employees", label: "Employees",      icon: "employees",     group: "Team & System" },
  { to: "/admin/activity",  label: "Activity Report", icon: "activity",     group: "Team & System" },
  { to: "/admin/settings",  label: "Settings",       icon: "settings",      group: "Team & System" }
];

const menuAccessKey = {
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

// The urgent-alerts button and the bell always sit in the same top-right corner, on the title's line
// (PanelLayout.css), so no page carries its own bell.
export function AdminWorkspaceLayout({ badge, title, description, highlights, hideHeaderIntro = false, className = "", children }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [session, setSession] = useState(() => getAuthSession());

  // Pick up name changes saved elsewhere (e.g. account settings) without a reload.
  useEffect(() => {
    const sync = () => setSession(getAuthSession());
    window.addEventListener("astrafleet:session", sync);
    return () => window.removeEventListener("astrafleet:session", sync);
  }, []);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const isEmployee = session?.role === "employee";

  // Refresh the signed-in user's name (and, for employees, their assigned pages)
  // instead of trusting the copy saved at login.
  useEffect(() => {
    if (!session?.role) return undefined;
    let cancelled = false;
    getMySession()
      .then(({ data }) => {
        if (cancelled) return;
        if (!isEmployee) {
          const current = getAuthSession() || {};
          if (data.name && data.name !== current.name) {
            const next = { ...current, name: data.name };
            saveAuthSession(next);
            setSession(next);
          }
          return;
        }
        if (data.role !== "employee" || data.approvalStatus !== "active") {
          clearAuthSession();
          navigate("/", { replace: true });
          return;
        }
        const current = getAuthSession() || {};
        const next = { ...current, name: data.name, approvalStatus: data.approvalStatus, accessModules: data.accessModules, workspaceRole: data.workspaceRole || null };
        saveAuthSession(next);
        setSession(next);
        const routeKey = menuAccessKey[location.pathname.replace(/\/$/, "")];
        if (routeKey && !data.accessModules.includes(routeKey)) {
          navigate("/admin/home", { replace: true });
        }
      })
      .catch(() => {
        // Expired sessions are handled by the axios interceptor; keep the cached menu otherwise.
      });
    return () => { cancelled = true; };
  }, [isEmployee, location.pathname, navigate, session?.role]);
  // Dispatch moved into Jobs → Day Plan. Its menu entry stays only for an employee who has the old
  // Dispatch access but no Jobs access (until the access script gives them Jobs).
  const hasJobs = session?.role !== "employee" || session.accessModules?.includes("jobs");
  const menu = adminMenu.filter((item) => !(item.to === "/admin/trips" && hasJobs));
  const visibleMenu = session?.role === "employee"
    ? [
        { to: "/admin/home", label: "My Dashboard", end: true, icon: "home" },
        ...menu.filter((item) => session.accessModules?.includes(menuAccessKey[item.to]))
      ]
    : menu;

  async function handleLogout() {
    try {
      await logout();
    } catch {
      // Local logout should still complete if the network request fails.
    }
    clearAuthSession();
    navigate("/", { replace: true });
  }

  return (
    <PanelLayout
      badge={badge}
      title={title}
      description={description}
      highlights={highlights}
      hideHeaderIntro={hideHeaderIntro}
      menu={visibleMenu}
      roleLabel={isEmployee ? "Employee Workspace" : "Admin Workspace"}
      scopeNote={null}
      search
      account={{ name: session?.name, role: isEmployee ? "Employee" : "Administrator", onLogout: handleLogout, onChangePassword: isEmployee ? () => setPasswordOpen(true) : null }}
      headerContent={!isEmployee
        ? (
          <>
            <UrgentAlertsButton />
            <NotificationBell fetchUrl="/api/admin/notifications" viewAllTo="/admin/alerts?tab=updates" />
          </>
        )
        : null}
      className={className}
    >
      {children}
      {passwordOpen && <ChangePasswordDialog onClose={() => setPasswordOpen(false)} />}
    </PanelLayout>
  );
}
