import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { getMySession, logout } from "../../api/authApi";
import { NotificationBell } from "../../components/NotificationBell";
import { PanelLayout } from "../../components/PanelLayout";
import { clearAuthSession, getAuthSession, saveAuthSession } from "../../utils/authSession";

export const adminMenu = [
  { to: "/admin",           label: "Overview",      end: true, icon: "overview" },
  { to: "/admin/home",      label: "Role dashboards", icon: "home" },
  { to: "/admin/planning",  label: "Planning board", icon: "board",         group: "Operations" },
  { to: "/admin/jobs",      label: "Jobs",           icon: "jobs",          group: "Operations" },
  { to: "/admin/trips",     label: "Dispatch",       icon: "dispatch",      group: "Operations" },
  { to: "/admin/tracking",  label: "Live tracking",  icon: "tracking",      group: "Operations" },
  { to: "/admin/customers", label: "Customers",      icon: "customers",     group: "Operations" },
  { to: "/admin/vehicles",  label: "Vehicles",       icon: "vehicles",      group: "Fleet" },
  { to: "/admin/drivers",   label: "Drivers",        icon: "drivers",       group: "Fleet" },
  { to: "/admin/maintenance", label: "Maintenance",  icon: "maintenance",   group: "Fleet" },
  { to: "/admin/finance",   label: "Finance",        icon: "finance",       group: "Money" },
  { to: "/admin/billing",   label: "Billing",        icon: "billing",       group: "Money" },
  { to: "/admin/alerts",    label: "Alerts",         icon: "alerts",        group: "Team & system" },
  { to: "/admin/notifications", label: "Notifications", icon: "notifications", group: "Team & system" },
  { to: "/admin/employees", label: "Employees",      icon: "employees",     group: "Team & system" },
  { to: "/admin/activity",  label: "Activity report", icon: "activity",     group: "Team & system" },
  { to: "/admin/settings",  label: "Settings",       icon: "settings",      group: "Team & system" }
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

// pageOwnsBell: the page puts the notification bell in its own header (no separate bell-only row on top).
export function AdminWorkspaceLayout({ badge, title, description, highlights, hideHeaderIntro = false, pageOwnsBell = false, className = "", children }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [session, setSession] = useState(() => getAuthSession());

  // Pick up name changes saved elsewhere (e.g. account settings) without a reload.
  useEffect(() => {
    const sync = () => setSession(getAuthSession());
    window.addEventListener("astrafleet:session", sync);
    return () => window.removeEventListener("astrafleet:session", sync);
  }, []);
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
  const visibleMenu = session?.role === "employee"
    ? [
        { to: "/admin/home", label: "My dashboard", end: true, icon: "home" },
        ...adminMenu.filter((item) => session.accessModules?.includes(menuAccessKey[item.to]))
      ]
    : adminMenu;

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
      roleLabel={isEmployee ? "Employee workspace" : "Admin workspace"}
      scopeNote={null}
      account={{ name: session?.name, role: isEmployee ? "Employee" : "Administrator", onLogout: handleLogout }}
      headerContent={!isEmployee && !pageOwnsBell
        ? <NotificationBell fetchUrl="/api/admin/notifications" viewAllTo="/admin/notifications" />
        : null}
      className={className}
    >
      {children}
    </PanelLayout>
  );
}
