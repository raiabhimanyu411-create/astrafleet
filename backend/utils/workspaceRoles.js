// Job roles in a UK haulage office. A role decides three things for an employee:
//   modules  the pages they get (preset; the admin can still add or remove pages per person)
//   money    whether job cost / profit numbers are sent to them at all (stripped on the server)
//   home     which "My dashboard" they land on (utils/homeDashboard.js)
// An employee without a role keeps the pages ticked for them, but sees no cost or profit.
const WORKSPACE_ROLES = {
  owner: {
    label: "Owner / Director",
    summary: "Profit, cash owed and business risk at a glance.",
    modules: ["jobs", "customers", "trips", "drivers", "vehicles", "maintenance", "finance", "billing", "tracking", "alerts"],
    money: true
  },
  transport_manager: {
    label: "Transport Manager",
    summary: "Legal compliance: trucks, trailers and drivers (O-licence).",
    modules: ["drivers", "vehicles", "maintenance", "jobs", "trips", "tracking", "alerts"],
    money: false
  },
  planner: {
    label: "Traffic Planner",
    summary: "Today's exceptions, tomorrow's plan, free trucks and drivers.",
    modules: ["jobs", "trips", "tracking", "customers", "drivers", "vehicles", "alerts"],
    money: false
  },
  workshop: {
    label: "Workshop Manager",
    summary: "Defects, off-road vehicles and this week's workshop plan.",
    modules: ["vehicles", "maintenance", "alerts"],
    money: false
  },
  finance: {
    label: "Finance / Accounts",
    summary: "Jobs ready to invoice, money owed and payments due.",
    modules: ["billing", "finance", "jobs", "customers"],
    money: true
  },
  customer_service: {
    label: "Customer Service",
    summary: "Where every load is, and which customers to call first.",
    modules: ["jobs", "customers", "tracking"],
    money: false
  }
};

const ROLE_KEYS = Object.keys(WORKSPACE_ROLES);

function isWorkspaceRole(key) {
  return Object.hasOwn(WORKSPACE_ROLES, key);
}

// List for pick-lists and the admin preview switcher.
function workspaceRoleList() {
  return ROLE_KEYS.map(key => ({ key, label: WORKSPACE_ROLES[key].label, summary: WORKSPACE_ROLES[key].summary, modules: WORKSPACE_ROLES[key].modules, money: WORKSPACE_ROLES[key].money }));
}

// Can this signed-in user see job cost, profit and margin? Admins always; employees only when their
// role allows it. No role = hidden (Rai, 30 Dec 2026).
function canSeeMoney(sessionUser) {
  if (!sessionUser || sessionUser.role === "admin") return true;
  if (sessionUser.role !== "employee") return false;
  const role = sessionUser.workspaceRole;
  return isWorkspaceRole(role) && WORKSPACE_ROLES[role].money;
}

// Drivers' bank account and National Insurance number: admins, owners and accounts only (UK GDPR).
function canSeeBankDetails(sessionUser) {
  if (sessionUser?.role === "admin") return true;
  return sessionUser?.role === "employee" && ["owner", "finance"].includes(sessionUser.workspaceRole);
}

module.exports = { WORKSPACE_ROLES, ROLE_KEYS, isWorkspaceRole, workspaceRoleList, canSeeMoney, canSeeBankDetails };
