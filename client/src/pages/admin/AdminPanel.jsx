import { asLabel } from "../../utils/titleCase";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { getRealtimeSocket } from "../../api/realtime";
import { StateNotice } from "../../components/StateNotice";
import { statusTone } from "../../components/StatusChip";
import { usePanelData } from "../../hooks/usePanelData";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import "./AdminOverview.css";
import { ColumnChart, FleetMap, formatGbp, SERIES, STATUS_COLORS, StatusMeter } from "./OverviewCharts";
import { firstNameOf, useAuthSession } from "../../utils/authSession";
import { subscribeNotifications } from "../../utils/notificationsFeed";

// The four "today" cards. Three of them filter the Today's Jobs list below; Trucks Free opens Vehicles.
const TODAY_CARDS = [
  { key: "jobs", label: "Jobs Today", hint: "Planned today or on the road", icon: "M4 6.5h12v9H4zM7.5 6.5V4.5h5v2M4 10h12", filter: "all" },
  { key: "needsCover", label: "Need a Driver or Truck", hint: "No driver, truck or trailer yet", clear: "Every Job Has a Driver and Truck", icon: "M10 4a3 3 0 1 0 0 6a3 3 0 1 0 0-6M4.5 16.5c.8-3 2.9-4.5 5.5-4.5s4.7 1.5 5.5 4.5", filter: "needsCover", flag: true },
  { key: "late", label: "Running Late Today", hint: "Behind plan", clear: "Nothing Running Late", icon: "M10 3.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M10 6.5v4M10 13.5v.2", filter: "late", flag: true },
  { key: "trucksFree", label: "Trucks Free", hint: "Free and road-legal now", icon: "M2.5 6h9v7h-9zM11.5 8.5h3l2.5 2.5v2h-5.5M5 15.5a1.5 1.5 0 1 0 0-.01M14 15.5a1.5 1.5 0 1 0 0-.01", to: "/admin/vehicles" }
];

const JOB_STATUS_LABELS = {
  planned: "Planned",
  loading: "Loading",
  active: "On the Road",
  completed: "Delivered",
  blocked: "Blocked",
  failed: "Failed"
};

const ukDateLabel = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "long", day: "numeric", month: "long" });
const ukTimeLabel = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const ukHour = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "numeric", hourCycle: "h23" });

function greeting(date) {
  const hour = Number(ukHour.format(date));
  if (hour < 12) return "Good Morning";
  if (hour < 18) return "Good Afternoon";
  return "Good Evening";
}

// Same status always gets the same colour (see StatusChip); backend tone is only a fallback.
function OvBadge({ tone = "neutral", children }) {
  return <span className={`ov-badge ${statusTone(children, tone || "neutral")}`}>{asLabel(children)}</span>;
}

// "£7,650.00" → "£7,650"; pennies are kept when they are not zero.
function displayValue(value) {
  return typeof value === "string" ? value.replace(/\.00$/, "") : value;
}

function TodayCard({ card, value, active, onPick }) {
  const flagged = card.flag && value > 0;
  const allClear = card.clear && value === 0;
  const body = (
    <>
      <span className="ov-kpi-top">
        <span className="ov-kpi-label" title={card.label}>{card.label}</span>
        <span className="ov-kpi-icon"><svg viewBox="0 0 20 20" aria-hidden="true"><path d={card.icon} /></svg></span>
      </span>
      <strong className="ov-kpi-value">{value}</strong>
      <small className={`ov-kpi-hint${allClear ? " clear" : ""}`}>
        {allClear && <span aria-hidden="true">✓ </span>}
        {allClear ? card.clear : card.hint}
      </small>
    </>
  );
  const className = `ov-kpi${flagged ? " flagged" : ""}${active ? " active" : ""}`;
  if (card.to) return <Link className={className} to={card.to} aria-label={`${card.label}: ${value}. Open Vehicles`}>{body}</Link>;
  return (
    <button type="button" className={className} aria-pressed={active} onClick={() => onPick(card.filter)}
      aria-label={`${card.label}: ${value}. Show these jobs in the list below`}>
      {body}
    </button>
  );
}

// Days until due, counted by the server on UK dates.
function dueText(days, due) {
  if (days == null) return due ? `Due ${due}` : "";
  if (days < 0) return `${-days} ${days === -1 ? "day" : "days"} overdue`;
  if (days === 0) return "Due today";
  return `Due in ${days} ${days === 1 ? "day" : "days"}`;
}

function KpiSkeleton() {
  return (
    <div className="ov-kpi ov-skeleton-card" aria-hidden="true">
      <span className="ov-skel" style={{ width: "40%" }} />
      <span className="ov-skel ov-skel-lg" style={{ width: "55%" }} />
      <span className="ov-skel" style={{ width: "70%" }} />
    </div>
  );
}

function CardSkeleton({ rows = 4 }) {
  return (
    <div className="ov-skeleton-rows" aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <span className="ov-skel" key={i} style={{ width: `${88 - i * 9}%` }} />
      ))}
    </div>
  );
}

// A name like "Fleet Admin" is a role, not a person; greet without it.
function personalFirstName(name) {
  if (!name || /\badmin(istrator)?\b/i.test(name)) return "";
  return firstNameOf(name);
}

function OvCard({ title, count, to, linkLabel = "View All", className = "", children }) {
  return (
    <section className={`ov-card ${className}`}>
      <header className="ov-card-head">
        <h2>
          {asLabel(title, 14)}
          {count !== undefined && <span className="ov-count">{count}</span>}
        </h2>
        {to && <Link className="ov-link" to={to}>{linkLabel}</Link>}
      </header>
      {children}
    </section>
  );
}

function OvEmpty({ children }) {
  return <p className="ov-empty">{children}</p>;
}

function AttentionIcon({ tone }) {
  if (tone === "danger") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="8" />
        <path d="M10 5.5v5.5M10 13.8v.2" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M10 2.8 18 17H2z" />
      <path d="M10 8v4M10 14.4v.2" />
    </svg>
  );
}

// The dashboards employees land on, by job role (keys and names as in backend utils/workspaceRoles.js).
// Admins open them from here instead of a separate "Role dashboards" menu item.
const ROLE_VIEWS = [
  ["owner", "Owner / Director"],
  ["transport_manager", "Transport Manager"],
  ["planner", "Traffic Planner"],
  ["workshop", "Workshop Manager"],
  ["finance", "Finance / Accounts"],
  ["customer_service", "Customer Service"]
];

export function AdminPanel() {
  const navigate = useNavigate();
  const { data, error, loading, refreshFailed, refetch } = usePanelData("/api/admin/overview");
  const [lastSync, setLastSync] = useState(null);
  const [chartView, setChartView] = useState("jobs");
  const [jobFilter, setJobFilter] = useState("all");
  const [showAllJobs, setShowAllJobs] = useState(false);
  const session = useAuthSession();
  const firstName = personalFirstName(session?.name);
  const now = lastSync || new Date();

  // "Needs attention" is the Alerts page in short. It reads the shared notifications poller.
  const [liveProblems, setLiveProblems] = useState([]);
  useEffect(() => subscribeNotifications("/api/admin/notifications", undefined, ({ data: feed }) => {
    if (!feed) return;
    setLiveProblems((feed.notifications || [])
      .filter((item) => item.type === "danger" || item.type === "warning")
      .map((item) => ({ title: item.title, description: item.body, tone: item.type, to: item.link || "/admin/alerts" })));
  }), []);
  const alerts = [...liveProblems]
    .sort((a, b) => Number(b.tone === "danger") - Number(a.tone === "danger"));
  const today = data?.today;
  const todayJobs = today?.jobs || [];
  const counts = today?.counts || { jobs: 0, needsCover: 0, late: 0, trucksFree: 0 };
  const money = data?.money;
  const trackingBoard = data?.trackingBoard || [];
  const pendingEmployees = data?.employeeRequests || [];
  const pendingEmployeeCount = data?.pendingEmployeeCount ?? pendingEmployees.length;
  const invoices = data?.finance || [];
  const trend = data?.monthlyTrend || [];
  const fleetMap = data?.fleetMap || [];

  const filteredJobs = todayJobs.filter((job) => (jobFilter === "late" ? job.late : jobFilter === "needsCover" ? job.needsCover : true));
  const JOBS_SHOWN = 8;
  const visibleJobs = showAllJobs ? filteredJobs : filteredJobs.slice(0, JOBS_SHOWN);
  const filterName = { all: "All", late: "Running Late", needsCover: "Need a Driver or Truck" }[jobFilter];

  // With little history, 12 mostly empty months read as "no data"; show the last 6 instead.
  const activeMonths = trend.filter((m) => m.jobs || m.invoiced).length;
  const chartMonths = trend.length > 6 && activeMonths <= 3 ? trend.slice(-6) : trend;
  const trendJobs = chartMonths.map((m) => ({ ...m, open: Math.max(0, m.jobs - m.completed) }));
  const yearJobs = chartMonths.reduce((sum, m) => sum + m.jobs, 0);
  const yearInvoiced = chartMonths.reduce((sum, m) => sum + m.invoiced, 0);
  const firstLoad = loading && !data;

  const summary = data?.fleetSummary;
  const fleetCounts = {
    available: summary?.free || 0,
    onRoad: summary?.onRoad || 0,
    booked: summary?.booked || 0,
    offRoad: summary?.offRoad || 0,
    notLegal: summary?.notLegal || 0
  };

  const summaryParts = [
    `${counts.jobs} ${counts.jobs === 1 ? "job" : "jobs"} today`,
    counts.late ? `${counts.late} running late` : "nothing running late",
    alerts.length ? `${alerts.length} ${alerts.length === 1 ? "alert" : "alerts"} to review` : "no open alerts"
  ];

  function pickFilter(filter) {
    setShowAllJobs(false);
    setJobFilter((current) => (current === filter ? "all" : filter));
  }

  useEffect(() => {
    if (data) setLastSync(new Date());
  }, [data]);

  useEffect(() => {
    const socket = getRealtimeSocket();

    function handleLocationUpdate() {
      refetch(false);
    }

    socket.connect();
    socket.emit("admin-tracking:join");
    socket.on("driver-location:updated", handleLocationUpdate);

    return () => {
      socket.off("driver-location:updated", handleLocationUpdate);
      socket.emit("admin-tracking:leave");
    };
  }, [refetch]);

  // A failed refresh must not look live: the dot turns red and says how old the numbers are.
  const offline = refreshFailed && Boolean(data);

  return (
    <AdminWorkspaceLayout
      title="Overview"
      description="Today across dispatch, fleet and finance."
      highlights={[]}
      hideHeaderIntro
      className="overview-page-shell"
    >
      <div className="ov-page">
        <header className="ov-head">
          <div className="ov-head-text">
            <h1>{greeting(now)}{firstName ? `, ${firstName}` : ""}</h1>
            <p className="ov-head-summary"><span className="ov-head-date">{ukDateLabel.format(now)}</span> · {summaryParts.join(" · ")}</p>
          </div>
          <div className="ov-head-actions">
            <button className={`ov-sync${offline ? " failed" : ""}`} type="button" onClick={() => refetch(false)}
              title={offline ? "Could not refresh. Click to try again" : "Refresh Now"}>
              <span className="ov-live-dot" aria-hidden="true" />
              {offline
                ? `Not updating · last ${ukTimeLabel.format(lastSync)}`
                : lastSync ? `Updated ${ukTimeLabel.format(lastSync)}` : "Connecting…"}
            </button>
            <label className="ov-role-view">
              <span>Role View</span>
              <select value="" aria-label="See the dashboard a role gets" onChange={(event) => { if (event.target.value) navigate(event.target.value === "owner" ? "/admin/home" : `/admin/home?view=${event.target.value}`); }}>
                <option value="">Choose a Role…</option>
                {ROLE_VIEWS.map(([key, label]) => <option key={key} value={key}>{asLabel(label)}</option>)}
              </select>
            </label>
            <Link className="ov-btn" to="/admin/tracking">Live Map</Link>
            <Link className="ov-btn" to="/admin/jobs?tab=day">Day Plan</Link>
            <Link className="ov-btn primary" to="/admin/jobs/new">
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
              New Job
            </Link>
          </div>
        </header>

        <StateNotice loading={false} error={error} />
        {offline && (
          <div className="ov-stale" role="alert">
            <strong>Overview is not updating.</strong>
            <span>The numbers below are from {ukTimeLabel.format(lastSync)}. Check the internet connection.</span>
            <button type="button" className="ov-btn" onClick={() => refetch(false)}>Try Again</button>
          </div>
        )}

        <section className="ov-kpis" aria-label="Today at a glance" aria-busy={firstLoad}>
          {firstLoad
            ? TODAY_CARDS.map((card) => <KpiSkeleton key={card.key} />)
            : TODAY_CARDS.map((card) => (
              <TodayCard key={card.key} card={card} value={Number(counts[card.key] || 0)}
                active={card.filter && card.filter !== "all" && jobFilter === card.filter} onPick={pickFilter} />
            ))}
        </section>

        <div className="ov-grid">
          <div className="ov-col">
            <section className="ov-card">
              <header className="ov-card-head">
                <h2>
                  Today&apos;s Jobs
                  <span className="ov-count">{filteredJobs.length}</span>
                </h2>
                <div className="ov-card-tools">
                  {jobFilter !== "all" && (
                    <button type="button" className="ov-chip" onClick={() => pickFilter(jobFilter)} aria-label={`Clear filter ${filterName}`}>
                      {filterName} <span aria-hidden="true">×</span>
                    </button>
                  )}
                  <Link className="ov-link" to="/admin/jobs">All Jobs</Link>
                </div>
              </header>
              {firstLoad ? <CardSkeleton rows={4} /> : filteredJobs.length ? (
                <div className="ov-table-shell">
                  <table className="ov-table ov-today-table">
                    <thead>
                      <tr><th>Time</th><th>Customer</th><th>From → To</th><th>Driver · Truck</th><th>Status</th></tr>
                    </thead>
                    <tbody>
                      {visibleJobs.map((job) => (
                        <tr key={job.id} className="ov-row-link" tabIndex={0} role="link"
                          aria-label={`Open job ${job.code}`}
                          onClick={() => navigate(`/admin/jobs/${job.id}`)}
                          onKeyDown={(event) => { if (event.key === "Enter") navigate(`/admin/jobs/${job.id}`); }}>
                          <td className="ov-nowrap ov-strong">{job.time}</td>
                          <td>
                            <Link className="ov-cell-link" to={`/admin/jobs/${job.id}`} onClick={(event) => event.stopPropagation()}>{job.customer || job.code}</Link>
                            <small className="ov-sub">{job.code}</small>
                          </td>
                          <td className="ov-route-cell" title={`${job.from || "?"} → ${job.to || "?"}`}>
                            {job.from || job.to ? `${job.from || "?"} → ${job.to || "?"}` : <span className="ov-missing">No Address</span>}
                          </td>
                          <td className="ov-muted-cell">
                            <span className="ov-assets">
                              {job.driver ? <span>{job.driver}</span> : <span className="ov-missing">No Driver</span>}
                              {job.truck ? <span>{job.truck}</span> : <span className="ov-missing">No Truck</span>}
                              {job.trailerMissing && <span className="ov-missing">No Trailer</span>}
                            </span>
                          </td>
                          <td className="ov-status-cell">
                            <OvBadge>{JOB_STATUS_LABELS[job.status] || job.status}</OvBadge>
                            {job.late && <OvBadge tone="danger">Late</OvBadge>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <OvEmpty>
                  {jobFilter === "late" ? "Nothing running late today ✓"
                    : jobFilter === "needsCover" ? "Every job today has a driver and a truck ✓"
                      : "No jobs planned for today."}
                </OvEmpty>
              )}
              {filteredJobs.length > JOBS_SHOWN && (
                <button type="button" className="ov-more" onClick={() => setShowAllJobs((v) => !v)}>
                  {showAllJobs ? "Show Fewer" : `Show All ${filteredJobs.length} Jobs`}
                </button>
              )}
              {today?.olderNotStarted > 0 && (
                <Link className="ov-older" to="/admin/jobs?tab=overdue">
                  <AttentionIcon tone="warning" />
                  <span>{today.olderNotStarted} {today.olderNotStarted === 1 ? "job" : "jobs"} from earlier days never started</span>
                  <strong>Review</strong>
                </Link>
              )}
            </section>

            <OvCard title="Needs Attention" count={alerts.length} to="/admin/alerts">
              {firstLoad ? <CardSkeleton /> : alerts.length ? (
                <>
                  <ul className="ov-attention-list">
                    {alerts.slice(0, 5).map((alert, index) => (
                      <li className={`ov-attention-item ${alert.tone || "warning"}`} key={`${alert.title}-${index}`}>
                        <span className="ov-attention-icon"><AttentionIcon tone={alert.tone} /></span>
                        <div className="ov-attention-text">
                          <strong>{asLabel(alert.title, 14)}</strong>
                          <p title={alert.description}>{alert.description}</p>
                        </div>
                        <Link className="ov-row-action" to={alert.to || "/admin/alerts"}>Review</Link>
                      </li>
                    ))}
                  </ul>
                  {alerts.length > 5 && (
                    <Link className="ov-more" to="/admin/alerts">+{alerts.length - 5} More</Link>
                  )}
                </>
              ) : (
                <OvEmpty>All clear. Nothing needs action right now ✓</OvEmpty>
              )}
            </OvCard>
          </div>

          <div className="ov-col">
            <OvCard title="Fleet" count={summary?.total ?? trackingBoard.length} to="/admin/tracking" linkLabel="Live Map" className="ov-fleet-card">
              <StatusMeter
                parts={[
                  { label: "Available", value: fleetCounts.available, color: STATUS_COLORS.success },
                  { label: "On the Road", value: fleetCounts.onRoad, color: STATUS_COLORS.info },
                  { label: "Booked", value: fleetCounts.booked, color: STATUS_COLORS.neutral },
                  { label: "Off Road", value: fleetCounts.offRoad, color: STATUS_COLORS.danger },
                  ...(fleetCounts.notLegal ? [{ label: "Not Road-Legal", value: fleetCounts.notLegal, color: STATUS_COLORS.warning }] : [])
                ]}
              />
              <FleetMap points={fleetMap} />
              <ul className="ov-truck-list">
                {trackingBoard.slice(0, 4).map((truck) => (
                  <li key={truck.id || truck.truck}>
                    <Link className="ov-truck-link" to={truck.id ? `/admin/tracking/vehicles/${truck.id}` : "/admin/tracking"}>
                      <span className="ov-plate">{truck.truck}</span>
                      <span className="ov-truck-driver">
                        <span className={truck.driver === "Unassigned" ? "ov-faint" : ""}>{truck.driver === "Unassigned" ? "No Driver" : truck.driver}</span>
                        {truck.location && truck.location !== "No ping" && <small title={truck.location}>{truck.location}</small>}
                      </span>
                      <OvBadge tone={truck.tone}>{truck.status}</OvBadge>
                    </Link>
                  </li>
                ))}
              </ul>
            </OvCard>

            <OvCard title="Money" to="/admin/finance" linkLabel="Finance" className="ov-money-card">
              {money ? (
                <dl className="ov-money">
                  <div title={money.profitNote}>
                    <dt>Profit So Far <small>since the start</small></dt>
                    <dd className={money.profitNegative ? "ov-negative" : ""}>{displayValue(money.profit)}</dd>
                  </div>
                  <div>
                    <dt>Unpaid <small>{money.unpaidCount} {money.unpaidCount === 1 ? "invoice" : "invoices"}</small></dt>
                    <dd>{displayValue(money.unpaidAmount)}</dd>
                  </div>
                  <div>
                    <dt>Overdue <small>past the due date</small></dt>
                    <dd className={money.overdueCount ? "ov-negative" : ""}>{money.overdueCount}</dd>
                  </div>
                </dl>
              ) : firstLoad ? <CardSkeleton rows={2} /> : null}
              {invoices.length > 0 && (
                <ul className="ov-list">
                  {invoices.map((invoice) => (
                    <li key={invoice.id || invoice.invoice}>
                      <Link className="ov-list-link" to={invoice.id ? `/admin/billing/${invoice.id}` : "/admin/billing"}>
                        <div>
                          <strong>{invoice.client}</strong>
                          <small>
                            {invoice.invoice} ·{" "}
                            <span className={invoice.dueDays != null && invoice.dueDays < 0 ? "ov-overdue" : ""}>
                              {dueText(invoice.dueDays, invoice.due)}
                            </span>
                          </small>
                        </div>
                        <div className="ov-list-end">
                          <strong>{invoice.amount}</strong>
                          <OvBadge tone={invoice.tone}>{invoice.status}</OvBadge>
                        </div>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
              {money && money.unpaidCount > invoices.length && (
                <Link className="ov-more" to="/admin/finance">+{money.unpaidCount - invoices.length} More Unpaid</Link>
              )}
              {money && !money.unpaidCount && <OvEmpty>No unpaid invoices.</OvEmpty>}
            </OvCard>

            {pendingEmployeeCount > 0 && (
              <OvCard title="Employee Approvals" count={pendingEmployeeCount} to="/admin/employees" linkLabel="Manage">
                <ul className="ov-list">
                  {pendingEmployees.map((employee) => (
                    <li key={employee.id}>
                      <Link className="ov-list-link" to="/admin/employees">
                        <div>
                          <strong>{employee.name}</strong>
                          <small>{employee.department || employee.email}</small>
                        </div>
                        <OvBadge tone="warning">Pending Review</OvBadge>
                      </Link>
                    </li>
                  ))}
                </ul>
                {pendingEmployeeCount > pendingEmployees.length && (
                  <Link className="ov-more" to="/admin/employees">+{pendingEmployeeCount - pendingEmployees.length} More</Link>
                )}
              </OvCard>
            )}
          </div>
        </div>

        <section className="ov-card ov-chart-card">
          <header className="ov-card-head">
            <div>
              <h2>Last {chartMonths.length} Months</h2>
              <p className="ov-card-sub">
                {chartView === "jobs"
                  ? `${yearJobs} ${yearJobs === 1 ? "Job" : "Jobs"} Booked`
                  : `${formatGbp(yearInvoiced)} Invoiced, No VAT`}
              </p>
            </div>
            <div className="ov-segment" role="tablist" aria-label="Chart">
              <button type="button" role="tab" aria-selected={chartView === "jobs"} className={chartView === "jobs" ? "active" : ""} onClick={() => setChartView("jobs")}>Jobs</button>
              <button type="button" role="tab" aria-selected={chartView === "revenue"} className={chartView === "revenue" ? "active" : ""} onClick={() => setChartView("revenue")}>Revenue</button>
            </div>
          </header>
          {chartView === "jobs" ? (
            <>
              <div className="ov-legend">
                <span><i style={{ background: STATUS_COLORS.success }} />Completed</span>
                <span><i style={{ background: STATUS_COLORS.neutral }} />Open or Cancelled</span>
              </div>
              <ColumnChart
                data={trendJobs}
                height={200}
                series={[
                  { key: "completed", label: "Completed", color: STATUS_COLORS.success },
                  { key: "open", label: "Open or Cancelled", color: STATUS_COLORS.neutral }
                ]}
                formatAxis={(v) => (Number.isInteger(v) ? String(v) : "")}
                ariaLabel={`Jobs per month for the last ${chartMonths.length} months, completed and open or cancelled`}
              />
            </>
          ) : (
            <ColumnChart
              data={chartMonths}
              height={200}
              series={[{ key: "invoiced", label: "Invoiced (no VAT)", color: SERIES[0] }]}
              formatValue={(v) => formatGbp(v)}
              formatAxis={(v) => formatGbp(v, true)}
              ariaLabel={`Invoiced revenue without VAT per month for the last ${chartMonths.length} months, drafts not counted`}
            />
          )}
        </section>

      </div>
    </AdminWorkspaceLayout>
  );
}
