import { asLabel } from "../../utils/titleCase";
import { statusLabel } from "../../components/StatusPill";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { getHome } from "../../api/homeApi";
import { NotificationBell } from "../../components/NotificationBell";
import { firstNameOf, useAuthSession } from "../../utils/authSession";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import "./RoleHomePage.css";
import { apiErrorMessage } from "../../utils/apiError";

// "My dashboard": one home screen per office role (server: backend/utils/homeDashboard.js).
// Reading order: the headline (hero, when the role has one) and what needs you now, side by side;
// then the few numbers the role is judged on; then work lists and small charts.
// Charts follow the dataviz rules: one series per chart, 4px rounded bar ends on the baseline,
// recessive axis, hover tooltip on every bar, legends with names and counts (never colour alone).

const REFRESH_MS = 60000;
const ukDate = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/London" });
const ukTime = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
const gbpWhole = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
const gbpCompact = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", notation: "compact", maximumFractionDigits: 1 });

function greeting(date) {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: "Europe/London" }).format(date));
  return hour < 12 ? "Good Morning" : hour < 18 ? "Good Afternoon" : "Good Evening";
}

function formatValue(value, format, { compact = false } = {}) {
  if (value == null) return "—";
  const number = Number(value);
  if (format === "money") {
    const text = (compact && Math.abs(number) >= 10000 ? gbpCompact : gbpWhole).format(Math.abs(number));
    return number < 0 ? `−${text}` : text;
  }
  if (format === "percent") return `${number}%`;
  return number.toLocaleString("en-GB");
}

const ICONS = {
  cash: "M3 6.5h14v8H3zM10 8.5a2 2 0 1 0 0 4a2 2 0 1 0 0-4M5.5 6.5v8M14.5 6.5v8",
  trend: "M3 14l4.5-4.5 3 3L17 6M12.5 6H17v4.5",
  truck: "M2 6h9.5v7.5H2zM11.5 8.5h3.2l2.8 2.8v2.2h-6M5 16a1.5 1.5 0 1 0 0-.01M14.5 16a1.5 1.5 0 1 0 0-.01",
  shield: "M10 2.5l6 2.5v4.5c0 3.8-2.6 6.6-6 8-3.4-1.4-6-4.2-6-8V5zM7.5 10l1.8 1.8 3.4-3.6",
  check: "M10 2.5a7.5 7.5 0 1 0 0 15a7.5 7.5 0 1 0 0-15M6.6 10.2l2.3 2.3 4.6-4.8",
  chart: "M3.5 16.5h13M6 13.5v-3M10 13.5v-7M14 13.5v-5",
  inbox: "M3 11l2-6.5h10L17 11v5H3zM3 11h4l1 2h4l1-2h4"
};

function Icon({ name, className = "" }) {
  if (!ICONS[name]) return null;
  return (
    <svg className={`rh-icon ${className}`} viewBox="0 0 20 20" aria-hidden="true"><path d={ICONS[name]} /></svg>
  );
}

function ToneIcon({ tone }) {
  if (tone === "danger") {
    return (
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" />
        <path d="M10 6v4.8M10 13.6v.2" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M10 3 18 16.5H2z" />
      <path d="M10 8v3.8M10 14v.2" />
    </svg>
  );
}

// ── Needs you now ────────────────────────────────────────────────────────
function Attention({ items, total, role }) {
  if (!items.length) {
    return (
      <div className="rh-clear" role="status">
        <Icon name="check" />
        <div>
          <strong>All Clear</strong>
          <span>Nothing needs you right now{role ? ` as ${role}` : ""}. This page checks again every minute.</span>
        </div>
      </div>
    );
  }
  return (
    <ol className="rh-attention" aria-label="Needs you now">
      {items.map((item, index) => (
        <li className={`rh-att rh-${item.tone}`} key={`${item.title}-${index}`}>
          <span className="rh-att-icon"><ToneIcon tone={item.tone} /></span>
          <div className="rh-att-text">
            <strong>{asLabel(item.title, 14)}</strong>
            <span>{item.detail}</span>
          </div>
          {item.action && (
            <Link className={`rh-btn ${item.tone === "danger" ? "rh-btn-primary" : ""}`} to={item.action.to}>
              {asLabel(item.action.label)}
            </Link>
          )}
        </li>
      ))}
      {total > items.length && (
        <li className="rh-att-more">+ {total - items.length} more on the related pages. Start with the ones above.</li>
      )}
    </ol>
  );
}

// ── Hero: one headline number + 8-week column chart ──────────────────────
function WeekChart({ series, format }) {
  const [active, setActive] = useState(null);
  // Draw at the container's real width so axis text keeps its real size on phones.
  const boxRef = useRef(null);
  const [width, setWidth] = useState(560);
  useEffect(() => {
    const node = boxRef.current;
    if (!node || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(260, Math.round(entry.contentRect.width))));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const narrow = width < 420;
  const height = 168;
  const top = 12;
  const bottom = 26;
  const values = series.map((item) => Number(item.value) || 0);
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  const span = max - min || 1;
  const plot = height - top - bottom;
  const y = (value) => top + ((max - value) / span) * plot;
  const zeroY = y(0);
  const slot = width / series.length;
  const barWidth = Math.min(36, slot * 0.56);
  const shown = active ?? series.length - 1;
  const item = series[shown];

  return (
    <div className="rh-chart" ref={boxRef}>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Profit per week: ${series.map((point) => `${point.label} ${formatValue(point.value, format)}`).join(", ")}`} onMouseLeave={() => setActive(null)}>
        {[max, max / 2].filter((value) => value > 0).map((value) => (
          <g key={value}>
            <line className="rh-grid" x1="0" x2={width} y1={y(value)} y2={y(value)} />
            <text className="rh-axis" x="0" y={y(value) - 4}>{formatValue(value, format, { compact: true })}</text>
          </g>
        ))}
        <line className="rh-baseline" x1="0" x2={width} y1={zeroY} y2={zeroY} />
        {series.map((point, index) => {
          const value = Number(point.value) || 0;
          const x = index * slot + (slot - barWidth) / 2;
          const barTop = value >= 0 ? y(value) : zeroY;
          const barHeight = Math.max(value === 0 ? 0 : 2, Math.abs(y(value) - zeroY));
          const radius = Math.min(4, barHeight / 2, barWidth / 2);
          // Rounded data end only (the end away from the baseline).
          const path = value >= 0
            ? `M${x},${zeroY} V${barTop + radius} Q${x},${barTop} ${x + radius},${barTop} H${x + barWidth - radius} Q${x + barWidth},${barTop} ${x + barWidth},${barTop + radius} V${zeroY} Z`
            : `M${x},${zeroY} V${barTop + barHeight - radius} Q${x},${barTop + barHeight} ${x + radius},${barTop + barHeight} H${x + barWidth - radius} Q${x + barWidth},${barTop + barHeight} ${x + barWidth},${barTop + barHeight - radius} V${zeroY} Z`;
          return (
            <g key={point.label}>
              {barHeight > 0 && <path className={`rh-bar ${value < 0 ? "is-negative" : ""} ${point.current ? "is-current" : ""} ${shown === index ? "is-active" : ""}`} d={path} />}
              {value === 0 && <rect className="rh-bar-zero" x={x} y={zeroY - 1} width={barWidth} height="2" rx="1" />}
              <text className={`rh-axis rh-axis-x ${point.current ? "is-current" : ""}`} x={x + barWidth / 2} y={height - 8} textAnchor="middle">
                {point.current ? (narrow ? "Now" : "This Wk") : narrow ? point.label.replace("w/c ", "").split(" ")[0] : point.label.replace("w/c ", "")}
              </text>
              {/* Hit target bigger than the bar */}
              <rect className="rh-hit" x={index * slot} y="0" width={slot} height={height} tabIndex={0}
                onMouseEnter={() => setActive(index)} onFocus={() => setActive(index)} onBlur={() => setActive(null)}
                aria-label={`${point.label}: profit ${formatValue(point.value, format)}, revenue ${formatValue(point.revenue, "money")}, ${point.jobs} jobs`} />
            </g>
          );
        })}
      </svg>
      <div className="rh-chart-readout" aria-live="polite">
        <strong>{item.current ? "This Week" : item.label}</strong>
        <span>Profit {formatValue(item.value, format)}</span>
        <span>Revenue {formatValue(item.revenue, "money")}</span>
        <span>Cost {formatValue(item.cost, "money")}</span>
        <span>{item.jobs} Job{item.jobs === 1 ? "" : "s"}</span>
      </div>
    </div>
  );
}

function Hero({ hero }) {
  const navigate = useNavigate();
  return (
    <section className="rh-card rh-hero" aria-labelledby="rh-hero-label">
      <div className="rh-hero-top">
        <div>
          <p className="rh-hero-label" id="rh-hero-label">{asLabel(hero.label)}</p>
          <p className={`rh-hero-value ${Number(hero.value) < 0 ? "is-negative" : ""} ${hero.empty ? "is-muted" : ""}`}>{formatValue(hero.value, hero.format)}</p>
          {hero.delta && (
            <p className={`rh-delta ${hero.delta.good ? "is-good" : "is-bad"}`}>
              <span aria-hidden="true">{hero.delta.direction === "up" ? "▲" : "▼"}</span> {hero.delta.text}
            </p>
          )}
        </div>
        <dl className="rh-facts">
          {hero.facts.map((fact) => (
            <div key={fact.label}>
              <dt>{asLabel(fact.label)}</dt>
              <dd>{formatValue(fact.value, fact.format)}</dd>
            </div>
          ))}
        </dl>
      </div>
      {hero.empty ? (
        <div className="rh-hero-empty">
          <Icon name="chart" />
          <div>
            <strong>{asLabel(hero.empty.title, 14)}</strong>
            <span>{hero.empty.body}</span>
          </div>
          {hero.empty.action && <button className="rh-btn rh-btn-primary" type="button" onClick={() => navigate(hero.empty.action.to)}>{asLabel(hero.empty.action.label)}</button>}
        </div>
      ) : (
        <>
          <p className="rh-chart-title">{hero.seriesTitle}</p>
          <WeekChart series={hero.series} format={hero.format} />
        </>
      )}
    </section>
  );
}

// ── Numbers ──────────────────────────────────────────────────────────────
function Kpi({ kpi }) {
  const segTotal = (kpi.segments || []).reduce((sum, part) => sum + Number(part.value || 0), 0);
  const body = (
    <>
      <span className="rh-kpi-top">
        <span className="rh-kpi-label">{asLabel(kpi.label)}</span>
        {kpi.icon && <span className={`rh-kpi-icon rh-tone-${kpi.tone || "neutral"}`}><Icon name={kpi.icon} /></span>}
      </span>
      <strong className={`rh-kpi-value ${kpi.tone === "danger" && Number(kpi.value) && !kpi.segments ? "is-danger" : ""} ${kpi.muted ? "is-muted" : ""}`}>{formatValue(kpi.value, kpi.format)}</strong>
      {kpi.segments && segTotal > 0 && (
        <span className="rh-thin-bar" role="img" aria-label={kpi.segments.map((part) => `${part.label} ${formatValue(part.value, kpi.format)}`).join(", ")}>
          {kpi.segments.filter((part) => Number(part.value) > 0).map((part) => (
            <span key={part.label} className={`rh-thin-part rh-fill-${part.tone}`} style={{ flexGrow: Number(part.value) }} title={`${part.label}: ${formatValue(part.value, kpi.format)}`} />
          ))}
        </span>
      )}
      {kpi.meter && (
        <span className="rh-meter" role="meter" aria-valuemin={0} aria-valuemax={kpi.meter.max} aria-valuenow={kpi.meter.value} aria-label={kpi.label}>
          <span style={{ width: `${Math.min(100, (kpi.meter.value / (kpi.meter.max || 1)) * 100)}%` }} />
        </span>
      )}
      {kpi.hint && <span className={`rh-kpi-hint ${kpi.tone === "danger" && kpi.segments ? "is-danger" : ""}`}>{asLabel(kpi.hint)}</span>}
    </>
  );
  return kpi.to
    ? <Link className="rh-kpi is-link" to={kpi.to}>{body}</Link>
    : <div className="rh-kpi">{body}</div>;
}

// ── Work lists & small charts ────────────────────────────────────────────
function PanelEmpty({ panel }) {
  const navigate = useNavigate();
  return (
    <div className={`rh-empty ${panel.emptyTone === "success" ? "is-good" : ""}`}>
      <Icon name={panel.emptyTone === "success" ? "check" : "inbox"} />
      <span>{panel.empty}</span>
      {panel.emptyAction && <button className="rh-link-btn" type="button" onClick={() => navigate(panel.emptyAction.to)}>{asLabel(panel.emptyAction.label)} →</button>}
    </div>
  );
}

function Segments({ panel }) {
  const parts = panel.segments.filter((part) => Number(part.value) > 0);
  const total = panel.segments.reduce((sum, part) => sum + Number(part.value || 0), 0);
  if (!total) return <PanelEmpty panel={panel} />;
  return (
    <div className="rh-segments">
      <div className="rh-seg-bar" role="img" aria-label={panel.segments.map((part) => `${part.label} ${part.value}`).join(", ")}>
        {parts.map((part) => {
          const share = Math.round((part.value / total) * 100);
          return (
            <span key={part.key} className="rh-seg" style={{ flexGrow: part.value, background: part.color }} title={`${part.label}: ${part.value} (${share}%)`}>
              {share >= 14 && <span className="rh-seg-text">{part.value}</span>}
            </span>
          );
        })}
      </div>
      <ul className="rh-legend">
        {panel.segments.map((part) => (
          <li key={part.key} className={Number(part.value) ? "" : "is-zero"}>
            <span className="rh-swatch" style={{ background: part.color }} aria-hidden="true" />
            <span className="rh-legend-label">{asLabel(part.label)}</span>
            <strong>{part.value}</strong>
          </li>
        ))}
      </ul>
    </div>
  );
}

function BarRows({ panel }) {
  return (
    <ul className="rh-barrows">
      {panel.rows.map((row, index) => (
        <li key={`${row.primary}-${index}`}>
          <Link className="rh-barrow" to={row.to || "#"}>
            <span className="rh-barrow-head">
              <span className="rh-row-primary">{row.primary}</span>
              <span className={`rh-row-meta rh-meta-${row.tone || "neutral"}`}>{statusLabel(row.meta)}{row.detail ? <small> · {row.detail}</small> : null}</span>
            </span>
            <span className="rh-barrow-track" aria-hidden="true">
              <span className={`rh-barrow-fill rh-fill-${row.tone || "neutral"}`} style={{ width: `${Math.max(2, Math.abs(row.ratio || 0) * 100)}%` }} />
            </span>
            {row.secondary && <span className="rh-row-secondary">{row.secondary}</span>}
          </Link>
        </li>
      ))}
    </ul>
  );
}

function ListRows({ panel }) {
  return (
    <ul className="rh-rows">
      {panel.rows.map((row, index) => {
        const content = (
          <>
            <span className={`rh-row-dot rh-fill-${row.tone || "neutral"}`} aria-hidden="true" />
            <span className="rh-row-text">
              <span className="rh-row-primary">{row.primary}</span>
              {row.secondary && <span className="rh-row-secondary">{row.secondary}</span>}
            </span>
            {row.meta && <span className={`rh-row-meta rh-meta-${row.tone || "neutral"}`}>{statusLabel(row.meta)}</span>}
          </>
        );
        return (
          <li key={`${row.primary}-${index}`}>
            {row.to ? <Link className="rh-row" to={row.to}>{content}</Link> : <div className="rh-row">{content}</div>}
          </li>
        );
      })}
    </ul>
  );
}

function Panel({ panel }) {
  const empty = panel.kind === "segments" ? false : panel.rows.length === 0;
  return (
    <section className="rh-card rh-panel" aria-labelledby={`rh-panel-${panel.key}`}>
      <header className="rh-panel-head">
        <h2 id={`rh-panel-${panel.key}`}>
          {asLabel(panel.title, 14)}
          {panel.kind !== "segments" && <span className="rh-count">{panel.total}</span>}
          {panel.subtitle && <small>{panel.subtitle}</small>}
        </h2>
        {panel.to && <Link className="rh-link" to={panel.to}>View All</Link>}
      </header>
      {panel.kind === "segments" ? <Segments panel={panel} />
        : empty ? <PanelEmpty panel={panel} />
          : panel.kind === "bars" ? <BarRows panel={panel} />
            : <ListRows panel={panel} />}
      {panel.kind !== "segments" && panel.total > panel.rows.length && panel.to && (
        <Link className="rh-panel-more" to={panel.to}>Show All {panel.total}</Link>
      )}
    </section>
  );
}

function Skeleton() {
  return (
    <div className="rh-skeleton" aria-hidden="true">
      <div className="rh-top has-hero"><span className="rh-skel rh-skel-hero" /><span className="rh-skel rh-skel-hero" /></div>
      <div className="rh-kpis">{[0, 1, 2, 3].map((i) => <span className="rh-skel rh-skel-kpi" key={i} />)}</div>
    </div>
  );
}

function SearchBox({ search }) {
  const navigate = useNavigate();
  const [text, setText] = useState("");
  return (
    <form className="rh-search" role="search" onSubmit={(event) => { event.preventDefault(); if (text.trim()) navigate(`${search.to}${encodeURIComponent(text.trim())}`); }}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m13 13 4 4" /></svg>
      <input type="search" value={text} onChange={(event) => setText(event.target.value)} placeholder={search.placeholder} aria-label={search.placeholder} />
      <button className="rh-btn rh-btn-primary" type="submit">Find</button>
    </form>
  );
}

export function RoleHomePage() {
  const session = useAuthSession();
  const [params, setParams] = useSearchParams();
  const view = params.get("view") || "";
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [syncedAt, setSyncedAt] = useState(null);
  const requestRef = useRef(0);

  const load = useCallback(async (showSpinner) => {
    const request = ++requestRef.current;
    if (showSpinner) setLoading(true);
    try {
      const { data: body } = await getHome(view || undefined);
      if (request !== requestRef.current) return;
      setData(body);
      setError("");
      setSyncedAt(new Date());
    } catch (err) {
      if (request !== requestRef.current) return;
      setError(apiErrorMessage(err, "The dashboard could not be loaded."));
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [view]);

  useEffect(() => {
    setData(null);
    load(true);
  }, [load]);

  useEffect(() => {
    const tick = () => { if (document.visibilityState === "visible") load(false); };
    const timer = window.setInterval(tick, REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [load]);

  const isAdmin = session?.role === "admin";
  const firstName = session?.name && !/\badmin(istrator)?\b/i.test(session.name) ? firstNameOf(session.name) : "";
  const now = syncedAt || new Date();
  const dangerCount = (data?.attention || []).filter((item) => item.tone === "danger").length;

  return (
    <AdminWorkspaceLayout title="My Dashboard" description="" highlights={[]} hideHeaderIntro pageOwnsBell className="role-home-shell">
      <div className="rh-page">
        <header className="rh-head">
          <div className="rh-head-text">
            <p className="rh-eyebrow">{ukDate.format(now)}{data?.roleLabel ? ` · ${data.roleLabel}` : ""}</p>
            <h1>{greeting(now)}{firstName ? `, ${firstName}` : ""}</h1>
            {data && (
              <p className="rh-summary">
                {data.attentionTotal === 0
                  ? <span className="rh-pill is-good">Nothing needs you right now</span>
                  : (
                    <>
                      <span className={`rh-pill ${dangerCount ? "is-danger" : "is-warning"}`}>
                        {data.attentionTotal} thing{data.attentionTotal === 1 ? "" : "s"} need{data.attentionTotal === 1 ? "s" : ""} you
                      </span>
                      {dangerCount > 0 && dangerCount < data.attentionTotal && <span className="rh-summary-note">{dangerCount} Urgent</span>}
                    </>
                  )}
                <span className="rh-summary-note">{data.roleSummary}</span>
              </p>
            )}
          </div>
          <div className="rh-head-actions">
            {isAdmin && <Link className="rh-back-overview" to="/admin">← Overview</Link>}
            {data?.canSwitchRole && (
              <label className="rh-view">
                <span>View As</span>
                <select value={data.role} onChange={(event) => setParams(event.target.value === "owner" ? {} : { view: event.target.value }, { replace: true })}>
                  {(data.roles || []).map((role) => <option key={role.key} value={role.key}>{asLabel(role.label)}</option>)}
                </select>
              </label>
            )}
            <button className="rh-sync" type="button" onClick={() => load(false)} title="Refresh Now">
              <span className="rh-live" aria-hidden="true" />
              {syncedAt ? `Updated ${ukTime.format(syncedAt)}` : "Connecting…"}
            </button>
            {isAdmin && <NotificationBell fetchUrl="/api/admin/notifications" viewAllTo="/admin/alerts?tab=updates" />}
          </div>
        </header>

        {error && (
          <div className="rh-error" role="alert">
            <span>{error}</span>
            <button className="rh-btn" type="button" onClick={() => load(true)}>Try Again</button>
          </div>
        )}

        {loading && !data && !error && <Skeleton />}

        {data && (
          <>
            {data.search && <SearchBox search={data.search} />}

            <div className={`rh-top ${data.hero ? "has-hero" : ""}`}>
              {data.hero && <Hero hero={data.hero} />}
              <section className="rh-section" aria-labelledby="rh-now">
                <h2 id="rh-now" className="rh-section-title">
                  Needs You Now
                  {data.attentionTotal > 0 && <span className={`rh-count ${dangerCount ? "is-danger" : ""}`}>{data.attentionTotal}</span>}
                </h2>
                <Attention items={data.attention} total={data.attentionTotal} role={data.roleLabel} />
              </section>
            </div>

            <section className="rh-kpis" aria-label="Key numbers" style={{ "--rh-kpi-count": data.kpis.length }}>
              {data.kpis.map((kpi) => <Kpi kpi={kpi} key={kpi.label} />)}
            </section>

            <div className="rh-panels">
              {data.panels.map((panel) => <Panel panel={panel} key={panel.key} />)}
            </div>
          </>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
