import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import api from "../api/axios";
import { updateDriverLocation } from "../api/driverApi";
import { clearAuthSession, getAuthSession, saveAuthSession } from "../utils/authSession";
import { gpsErrorMessage, positionToPayload, requestDriverGpsAccess } from "../utils/driverGps";
import "./HomePage.css";
import { apiErrorMessage } from "../utils/apiError";

function IconAlertCircle({ color = "currentColor" }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="lp-alert-icon">
      <circle cx="8" cy="8" r="7" stroke={color} strokeWidth="1.5" fill="none" />
      <line x1="8" y1="5" x2="8" y2="8.5" stroke={color} strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="8" cy="11" r="0.8" fill={color} />
    </svg>
  );
}

function IconCheckCircle({ color = "currentColor" }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="lp-alert-icon">
      <circle cx="8" cy="8" r="7" stroke={color} strokeWidth="1.5" fill="none" />
      <path d="M5 8.2 L7 10.2 L11 6" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </svg>
  );
}

/* Brand panel art: a simple UK route map with one live truck. Decorative only. */
const CITIES = [
  { name: "Leeds", x: 275, y: 92, dx: 10, dy: 5 },
  { name: "Manchester", x: 208, y: 124, dx: -10, dy: 5, anchor: "end" },
  { name: "Leicester", x: 289, y: 203, dx: 10, dy: 5 },
  { name: "Birmingham", x: 222, y: 232, dx: -10, dy: 5, anchor: "end" },
  { name: "Felixstowe", x: 392, y: 262, dx: -10, dy: 9, anchor: "end" },
  { name: "Bristol", x: 162, y: 318, dx: -10, dy: 5, anchor: "end" },
  { name: "London", x: 350, y: 312, dx: 10, dy: 5 }
];

const ROADS = [
  "M268 0 L275 92",
  "M-30 98 L208 124 L275 92 L340 74 L510 80",
  "M208 124 L196 176 L222 232",
  "M275 92 L298 150 L289 203",
  "M222 232 L289 203 L392 262 L510 220",
  "M289 203 L310 262 L350 312",
  "M392 262 L350 312 L396 362 L440 400",
  "M222 232 L176 290 L162 318",
  "M-30 356 L92 340 L162 318 L252 330 L350 312",
  "M289 203 L380 210 L510 194"
];

const LIVE_ROUTE = "M222 232 L289 203 L298 150 L275 92";
const TRUCK = { x: 297, y: 147 };

function RouteMap() {
  return (
    <svg className="ln-map" viewBox="0 0 480 490" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
      <g transform="translate(-15 0)">
      <g className="ln-map-roads">
        {ROADS.map((d) => <path key={d} d={d} />)}
      </g>
      <path className="ln-map-route" d={LIVE_ROUTE} />
      {CITIES.map((c) => (
        <g key={c.name} className="ln-map-city">
          <circle cx={c.x} cy={c.y} r="4" />
          <text x={c.x + c.dx} y={c.y + c.dy} textAnchor={c.anchor || "start"}>{c.name}</text>
        </g>
      ))}
      <circle className="ln-map-pulse" cx={TRUCK.x} cy={TRUCK.y} r="10" />
      <circle className="ln-map-truck-ring" cx={TRUCK.x} cy={TRUCK.y} r="7" />
      <circle className="ln-map-truck" cx={TRUCK.x} cy={TRUCK.y} r="4" />
      </g>
    </svg>
  );
}

export function HomePage() {
  const [mode, setMode] = useState("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [department, setDepartment] = useState("finance");
  const [jobTitle, setJobTitle] = useState("");
  const [showPass, setShowPass] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [loading, setLoading] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const [forgotOpen, setForgotOpen] = useState(false);
  const [remember, setRemember] = useState(true);
  const navigate = useNavigate();

  useEffect(() => {
    const session = getAuthSession();

    if (session?.role === "admin") {
      navigate("/admin", { replace: true });
    } else if (session?.role === "driver") {
      navigate("/driver", { replace: true });
    } else if (session?.role === "employee") {
      navigate("/admin/home", { replace: true });
    }
  }, [navigate]);

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    setSuccess("");
    setLoading(true);
    try {
      const { data } = await api.post("/api/auth/login", { email: email.trim().toLowerCase(), password });

      if (data.role === "driver") {
        saveAuthSession({
          id: data.id,
          name: data.name,
          role: data.role,
          sessionToken: data.sessionToken,
          accessModules: data.accessModules || [],
          approvalStatus: data.approvalStatus
        }, { remember });
        try {
          const position = await requestDriverGpsAccess();
          await updateDriverLocation(data.id, positionToPayload(position));
        } catch (gpsError) {
          clearAuthSession();
          setError(gpsErrorMessage(gpsError));
          return;
        }
      }

      if (data.role !== "driver") {
        saveAuthSession({
          id: data.id,
          name: data.name,
          role: data.role,
          sessionToken: data.sessionToken,
          accessModules: data.accessModules || [],
          approvalStatus: data.approvalStatus,
          workspaceRole: data.workspaceRole || null
        }, { remember });
      }
      if (data.role === "admin") {
        navigate("/admin");
      } else if (data.role === "employee") {
        navigate("/admin/home");
      } else {
        navigate("/driver");
      }
    } catch (err) {
      setError(apiErrorMessage(err, "Could not sign you in."));
    } finally {
      setLoading(false);
    }
  }

  async function handleRegister(e) {
    e.preventDefault();
    setError("");
    setSuccess("");
    setLoading(true);
    try {
      const { data } = await api.post("/api/auth/employees/register", {
        name: name.trim(),
        email: email.trim().toLowerCase(),
        password,
        phone: phone.trim(),
        department,
        jobTitle: jobTitle.trim()
      });
      setSuccess(data.message || "Registration submitted. Admin approval is required.");
      setMode("login");
      setPassword("");
      setName("");
      setPhone("");
      setJobTitle("");
    } catch (err) {
      setError(apiErrorMessage(err, "Could not send your access request."));
    } finally {
      setLoading(false);
    }
  }


  function switchMode(next) {
    setMode(next);
    setError("");
    setSuccess("");
  }

  const isLogin = mode === "login";

  // Display only: warn when Caps Lock is on while typing the password.
  function trackCapsLock(event) {
    if (typeof event.getModifierState === "function") setCapsLock(event.getModifierState("CapsLock"));
  }

  return (
    <div className="ln-page">
      {/* ── Brand panel (hidden on mobile) ── */}
      <aside className="ln-brand" aria-hidden="true">
        <RouteMap />
        <div className="ln-logo">
          <span className="ln-logo-mark"><img src="/favicon.png" alt="" /></span>
          <span>AstraFleet</span>
        </div>

        <div className="ln-brand-copy">
          <h1>Run your fleet from<br />one control tower.</h1>
          <p>Jobs, dispatch, live tracking and billing for UK hauliers.</p>
        </div>
      </aside>

      {/* ── Form panel ── */}
      <main className="ln-main">
        <div className="ln-form-wrap">
          <div className="ln-mobile-logo">
            <span className="ln-logo-mark"><img src="/favicon.png" alt="" /></span>
            <span>AstraFleet</span>
          </div>

          <div className="ln-head">
            <h2>{isLogin ? "Sign In" : "Request Access"}</h2>
            <p>
              {isLogin
                ? "Welcome back. Enter your details to continue."
                : "Create your login. An administrator will approve your access."}
            </p>
          </div>

          <form className="ln-form" onSubmit={isLogin ? handleSubmit : handleRegister}>
            {!isLogin && (
              <>
                <div className="ln-field">
                  <label htmlFor="lp-name">Full Name</label>
                  <input
                    id="lp-name"
                    className="ln-input"
                    type="text"
                    autoComplete="name"
                    placeholder="Your Full Name"
                    maxLength={100}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    required
                  />
                </div>

                <div className="ln-field">
                  <label htmlFor="lp-dept">Work Area</label>
                  <select id="lp-dept" className="ln-input" value={department} onChange={(e) => setDepartment(e.target.value)} required>
                    <option value="finance">Finance</option>
                    <option value="billing">Billing</option>
                    <option value="trips">Dispatch Planning</option>
                    <option value="jobs">Job Management</option>
                    <option value="customers">Customers</option>
                    <option value="tracking">Live Tracking</option>
                    <option value="drivers">Driver Management</option>
                    <option value="vehicles">Vehicle Management</option>
                    <option value="maintenance">Maintenance</option>
                  </select>
                </div>

                <div className="ln-field">
                  <label htmlFor="lp-title">Job Title</label>
                  <input
                    id="lp-title"
                    className="ln-input"
                    type="text"
                    autoComplete="organization-title"
                    maxLength={120}
                    placeholder="E.g. Finance Executive"
                    value={jobTitle}
                    onChange={(e) => setJobTitle(e.target.value)}
                    required
                  />
                </div>

                <div className="ln-field">
                  <label htmlFor="lp-phone">Phone <span className="ln-optional">(optional)</span></label>
                  <input
                    id="lp-phone"
                    className="ln-input"
                    type="tel"
                    autoComplete="tel"
                    maxLength={30}
                    placeholder="07911 123456"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                  />
                </div>
              </>
            )}

            <div className="ln-field">
              <label htmlFor="lp-email">Work Email</label>
              <input
                id="lp-email"
                className="ln-input"
                type="email"
                autoComplete="email"
                autoFocus
                placeholder="name@company.co.uk"
                maxLength={150}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div className="ln-field">
              <label htmlFor="lp-password">Password</label>
              <div className="ln-password">
                <input
                  id="lp-password"
                  className="ln-input"
                  type={showPass ? "text" : "password"}
                  autoComplete={isLogin ? "current-password" : "new-password"}
                  placeholder={isLogin ? "" : "At least 8 characters"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={trackCapsLock}
                  onKeyUp={trackCapsLock}
                  onBlur={() => setCapsLock(false)}
                  aria-describedby={capsLock ? "lp-caps" : undefined}
                  required
                />
                <button
                  type="button"
                  className="ln-show"
                  onClick={() => setShowPass((v) => !v)}
                  aria-label={showPass ? "Hide password" : "Show password"}
                  aria-pressed={showPass}
                >
                  {showPass ? "Hide" : "Show"}
                </button>
              </div>
              {capsLock && <p className="ln-caps" id="lp-caps">Caps Lock Is On</p>}
            </div>

            {isLogin && (
              <div className="ln-options">
                <label className="ln-remember">
                  <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                  <span>Keep Me Signed In</span>
                </label>
                <button type="button" className="ln-link" aria-expanded={forgotOpen} aria-controls="lp-forgot" onClick={() => setForgotOpen((v) => !v)}>
                  Forgot Password?
                </button>
              </div>
            )}
            {isLogin && forgotOpen && (
              <p className="ln-forgot" id="lp-forgot" role="status">
                Office staff: ask your admin to reset it from the Employees page. Drivers: ask your transport office.
              </p>
            )}

            {error && (
              <div className="ln-alert error" role="alert">
                <IconAlertCircle color="#C62828" />
                <span>{error}</span>
              </div>
            )}
            {success && (
              <div className="ln-alert success" role="status">
                <IconCheckCircle color="#1A7F37" />
                <span>{success}</span>
              </div>
            )}

            <button type="submit" className="ln-submit" disabled={loading}>
              {loading && <span className="ln-spinner" aria-hidden="true" />}
              {loading
                ? (isLogin ? "Signing In…" : "Submitting…")
                : (isLogin ? "Sign In" : "Submit for Approval")}
            </button>
          </form>

          <p className="ln-access">
            {isLogin ? (
              <>Need access? <button type="button" className="ln-link" onClick={() => switchMode("register")}>Request Employee Access</button></>
            ) : (
              <>Already have a login? <button type="button" className="ln-link" onClick={() => switchMode("login")}>Sign In</button></>
            )}
          </p>
        </div>

        <footer className="ln-footer">
          <span>© {new Intl.DateTimeFormat("en-GB", { year: "numeric", timeZone: "Europe/London" }).format(new Date())} AstraFleet TMS</span>
          <span>Built by Devmora Technology</span>
        </footer>
      </main>
    </div>
  );
}
