import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  createDriverDefectReport,
  createDriverExpense,
  endDriverShift,
  getDriverMessages,
  getDriverPanelData,
  logDriverOdometer,
  rescheduleDriverJob,
  sendDriverMessage,
  startDriverShift,
  submitDriverPod,
  submitDriverWalkaround,
  updateDriverJobEta,
  updateDriverJobStatus,
  updateDriverLocation,
  updateDriverPrimaryDropStatus,
  updateDriverStopStatus
} from "../../api/driverApi";
import { getRealtimeSocket } from "../../api/realtime";
import { logout } from "../../api/authApi";
import { NotificationBell } from "../../components/NotificationBell";
import { NotificationCenter } from "../../components/NotificationCenter";
import { PanelLayout } from "../../components/PanelLayout";
import { StatCard } from "../../components/StatCard";
import { StateNotice } from "../../components/StateNotice";
import { StatusPill } from "../../components/StatusPill";
import { clearAuthSession, firstNameOf, getAuthSession } from "../../utils/authSession";
import { gpsErrorMessage, positionToPayload, requestDriverGpsAccess, watchDriverGps } from "../../utils/driverGps";
import { formDialog } from "../../components/AppDialog";
import { apiErrorMessage } from "../../utils/apiError";

const WALKAROUND_CHECKS = [
  { key: "tyres",       label: "Tyres – pressure and condition" },
  { key: "lights",      label: "Lights and indicators" },
  { key: "brakes",      label: "Brakes – service and parking" },
  { key: "mirrors",     label: "Mirrors and windscreen" },
  { key: "fluids",      label: "Oil, coolant, and fluid levels" },
  { key: "coupling",    label: "Coupling and trailer security" },
  { key: "load",        label: "Load security and weight" },
  { key: "docs",        label: "Driver docs and vehicle paperwork" },
  { key: "bodywork",    label: "Bodywork and chassis" },
  { key: "horn",        label: "Horn and warning devices" },
  { key: "wipers",      label: "Wipers and washers" },
  { key: "speedometer", label: "Speedometer and instruments" },
];

const driverMenu = [
  { href: "#overview",   label: "Overview" },
  { href: "#live",       label: "Live work" },
  { href: "#notifications", label: "Notifications" },
  { href: "#pod",        label: "POD" },
  { href: "#reports",    label: "Reports" },
  { href: "#history",    label: "History" },
  { href: "#messages",   label: "Messages" },
];

const driverWorkspaces = [
  { key: "live", label: "Live work", detail: "Jobs + status + route" },
  { key: "pod", label: "POD + Shift", detail: "Proof and shift" },
  { key: "reports", label: "Reports", detail: "Expense or defect" },
  { key: "history", label: "History", detail: "Past activity" },
  { key: "messages", label: "Messages", detail: "Admin chat" },
  { key: "notifications", label: "Alerts", detail: "Inbox" },
  { key: "overview", label: "Overview", detail: "Driver summary" },
];

const allowedStatusTransitions = {
  offered: ["arrived_pickup", "failed_delivery"],
  accepted: ["arrived_pickup", "failed_delivery"],
  arrived_pickup: ["loaded", "failed_delivery"],
  loaded: ["in_transit", "failed_delivery"],
  in_transit: ["arrived_drop", "failed_delivery"],
  arrived_drop: ["failed_delivery"],
  delivered: [],
  failed_delivery: [],
  declined: []
};

const STOP_STATUS_TONE = {
  pending: "danger",
  arrived: "warning",
  completed: "success",
  skipped: "neutral"
};

const emptyPod     = { signatureData: "", photoData: "", deliveryNotes: "" };
const emptyExpense = { expenseType: "fuel", amount: "", fuelLitres: "", notes: "", receiptData: "" };
const emptyDefect  = { defectType: "Vehicle defect", severity: "medium", description: "" };

function readFileAsDataUrl(file, setter) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => setter(reader.result);
  reader.readAsDataURL(file);
}

function readCompressedImage(file, setter, { maxSize = 1280, quality = 0.72 } = {}) {
  if (!file) return;
  if (!file.type?.startsWith("image/")) {
    readFileAsDataUrl(file, setter);
    return;
  }

  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
      const width = Math.max(1, Math.round(img.width * scale));
      const height = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, width, height);
      setter(canvas.toDataURL("image/jpeg", quality));
    };
    img.onerror = () => setter(reader.result);
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

function fmtTimer(secs) {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function actionErrorMessage(err) {
  const data = err?.response?.data;
  if (data?.message) return data.message;
  if (typeof data === "string" && data.trim()) {
    const text = data.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    if (/413|request entity too large/i.test(text)) {
      return "POD photo is too large. Please clear it and upload a smaller photo.";
    }
    return text.slice(0, 180);
  }
  if (err?.response?.status === 413) return "POD photo is too large. Please clear it and upload a smaller photo.";
  if (err?.message) return err.message;
  return "Action failed. Please try again.";
}

// ── Canvas signature pad ────────────────────────────────────────
function SignatureCanvas({ onCapture }) {
  const canvasRef = useRef(null);
  const drawing   = useRef(false);

  function getPos(e, canvas) {
    const rect   = canvas.getBoundingClientRect();
    const scaleX = canvas.width  / rect.width;
    const scaleY = canvas.height / rect.height;
    if (e.touches) {
      return { x: (e.touches[0].clientX - rect.left) * scaleX, y: (e.touches[0].clientY - rect.top) * scaleY };
    }
    return { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY };
  }

  function startDraw(e) {
    e.preventDefault();
    drawing.current = true;
    const canvas = canvasRef.current;
    const ctx    = canvas.getContext("2d");
    const pos    = getPos(e, canvas);
    ctx.beginPath();
    ctx.moveTo(pos.x, pos.y);
  }

  function draw(e) {
    e.preventDefault();
    if (!drawing.current) return;
    const canvas = canvasRef.current;
    const ctx    = canvas.getContext("2d");
    const pos    = getPos(e, canvas);
    ctx.lineWidth   = 2.5;
    ctx.lineCap     = "round";
    ctx.strokeStyle = "#0F141A";
    ctx.lineTo(pos.x, pos.y);
    ctx.stroke();
  }

  function endDraw(e) {
    e.preventDefault();
    if (!drawing.current) return;
    drawing.current = false;
    onCapture(canvasRef.current.toDataURL());
  }

  function clearCanvas() {
    const canvas = canvasRef.current;
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
    onCapture("");
  }

  return (
    <div className="sig-canvas-wrap">
      <canvas
        ref={canvasRef}
        width={500}
        height={150}
        className="sig-canvas"
        onMouseDown={startDraw}
        onMouseMove={draw}
        onMouseUp={endDraw}
        onMouseLeave={endDraw}
        onTouchStart={startDraw}
        onTouchMove={draw}
        onTouchEnd={endDraw}
      />
      <button type="button" className="header-action-button" onClick={clearCanvas}>Clear signature</button>
    </div>
  );
}

// ── Sub-components ──────────────────────────────────────────────
function JobButton({ job, active, onClick }) {
  return (
    <button className={`driver-job-button ${active ? "active" : ""}`} onClick={onClick} type="button">
      <div>
        <strong>{job.code}</strong>
        <p>{job.route.from} to {job.route.to}</p>
        <span>{job.schedule.plannedDeparture}</span>
      </div>
      <StatusPill tone={job.statusTone}>{job.statusLabel}</StatusPill>
    </button>
  );
}

function Detail({ label, value }) {
  return (
    <div>
      <span>{label}</span>
      <strong>{value || "—"}</strong>
    </div>
  );
}

function TimelineStep({ active, done, label }) {
  return (
    <div className={`driver-step ${active ? "active" : ""} ${done ? "done" : ""}`}>
      <span />
      <p>{label}</p>
    </div>
  );
}

// ── Main component ──────────────────────────────────────────────
export function DriverPanel() {
  const [data,          setData]          = useState(null);
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [loading,       setLoading]       = useState(true);
  const [error,         setError]         = useState("");
  const [notice,        setNotice]        = useState("");
  const [busy,          setBusy]          = useState("");
  const [noticeError,   setNoticeError]   = useState(false);
  const [gpsBlocked,    setGpsBlocked]    = useState(false);

  const [pod,        setPod]        = useState(emptyPod);
  const [expense,    setExpense]    = useState(emptyExpense);
  const [defect,     setDefect]     = useState(emptyDefect);
  const [shiftNote,  setShiftNote]  = useState("");
  const [useSigPad,  setUseSigPad]  = useState(false);

  // Walkaround
  const [walkaround, setWalkaround] = useState({ checks: {}, issues: "", done: false });

  // Odometer
  const [odometer, setOdometer] = useState({ reading: "", type: "start" });

  // ETA update
  const [etaInput, setEtaInput] = useState("");

  // Break/rest timer
  const [breakActive,  setBreakActive]  = useState(false);
  const [breakSeconds, setBreakSeconds] = useState(0);
  const breakTimerRef = useRef(null);
  const panelLoadVersionRef = useRef(0);

  // Messaging
  const [messages,    setMessages]    = useState([]);
  const [msgLoading,  setMsgLoading]  = useState(false);
  const [newMessage,  setNewMessage]  = useState("");
  const [msgSending,  setMsgSending]  = useState(false);
  const [messageAlert, setMessageAlert] = useState(null);

  // Failed delivery reschedule
  const [reschedule, setReschedule] = useState({ visible: false, date: "", reason: "" });
  const [jobFilter, setJobFilter] = useState("open");
  const [activeSection, setActiveSection] = useState("live");

  const navigate         = useNavigate();
  const session          = getAuthSession();
  const userId           = session?.id;
  const selectedJobIdRef = useRef(selectedJobId);
  const gpsLogoutRef     = useRef(false);

  const jobs = useMemo(() => {
    const combined = data?.jobs || [...(data?.todayJobs || []), ...(data?.upcomingJobs || []), data?.activeJob].filter(Boolean);
    return combined.filter((job, idx, arr) => arr.findIndex(j => j.id === job.id) === idx);
  }, [data]);

  const selectedJob    = jobs.find(j => j.id === selectedJobId) || data?.activeJob || jobs[0] || null;
  const deliveryFlow   = (data?.statusFlow || []).filter(s => !["offered", "declined"].includes(s.value));
  const statusButtonFlow = deliveryFlow.filter(s => s.value !== "delivered");
  const statusIndex    = deliveryFlow.findIndex(s => s.value === selectedJob?.status);
  const incompleteJobs = jobs.filter(j => !["delivered", "failed_delivery", "declined"].includes(j.status));
  const completedJobs  = jobs.filter(j => ["delivered", "failed_delivery", "declined"].includes(j.status));
  const todayJobs      = jobs.filter(j => data?.todayJobs?.some(today => today.id === j.id));
  const filteredJobs   = jobFilter === "today"
    ? todayJobs
    : jobFilter === "upcoming"
      ? (data?.upcomingJobs || [])
      : jobFilter === "completed"
        ? completedJobs
        : incompleteJobs;
  const selectedStatus = selectedJob?.status || "accepted";
  const allowedNextStatuses = new Set([selectedStatus, ...(allowedStatusTransitions[selectedStatus] || [])]);
  const driverPanelMenu = useMemo(() => driverMenu.map(item => ({
    ...item,
    onClick: () => setActiveSection(item.href.replace("#", "") || "live")
  })), []);

  function selectSection(section) {
    setActiveSection(section);
    window.history.replaceState(null, "", `#${section}`);
  }

  useEffect(() => {
    function syncHashSection() {
      const hashSection = window.location.hash.replace("#", "");
      if (driverWorkspaces.some(item => item.key === hashSection)) {
        setActiveSection(hashSection);
      }
    }

    syncHashSection();
    window.addEventListener("hashchange", syncHashSection);
    return () => window.removeEventListener("hashchange", syncHashSection);
  }, []);

  // ── Break timer persistence ─────────────────────────────────
  useEffect(() => {
    try {
      const stored = localStorage.getItem("astrafleet_break_start");
      if (stored) {
        const elapsed = Math.floor((Date.now() - Number(stored)) / 1000);
        setBreakSeconds(elapsed);
        setBreakActive(true);
        breakTimerRef.current = setInterval(() => setBreakSeconds(s => s + 1), 1000);
      }
    } catch { /* ignore */ }
    return () => clearInterval(breakTimerRef.current);
  }, []);

  function startBreak() {
    setBreakActive(true);
    setBreakSeconds(0);
    breakTimerRef.current = setInterval(() => setBreakSeconds(s => s + 1), 1000);
    try { localStorage.setItem("astrafleet_break_start", Date.now()); } catch { /* ignore */ }
  }

  function endBreak() {
    setBreakActive(false);
    clearInterval(breakTimerRef.current);
    setBreakSeconds(0);
    try { localStorage.removeItem("astrafleet_break_start"); } catch { /* ignore */ }
  }

  // ── Data loading ────────────────────────────────────────────
  async function loadPanel(nextSelectedId) {
    if (!userId) return;
    const version = ++panelLoadVersionRef.current;
    try {
      if (!data) setLoading(true);
      const res = await getDriverPanelData(userId);
      if (version !== panelLoadVersionRef.current) return;
      setData(res.data);
      setError("");
      setSelectedJobId(nextSelectedId || res.data.activeJob?.id || res.data.todayJobs?.[0]?.id || res.data.upcomingJobs?.[0]?.id || null);
    } catch (err) {
      if (version === panelLoadVersionRef.current) setError(apiErrorMessage(err, "Could not load driver panel."));
    } finally {
      if (version === panelLoadVersionRef.current) setLoading(false);
    }
  }

  async function loadMessages() {
    if (!userId) return;
    try {
      setMsgLoading(true);
      const res = await getDriverMessages(userId);
      setMessages(res.data.messages || []);
    } catch { /* silent */ } finally {
      setMsgLoading(false);
    }
  }

  useEffect(() => { selectedJobIdRef.current = selectedJobId; }, [selectedJobId]);

  useEffect(() => {
    if (session?.role === "driver" && !session?.sessionToken) {
      clearAuthSession();
      navigate("/", { replace: true });
      return undefined;
    }
    loadPanel();
    loadMessages();
    const panelTimer = setInterval(() => loadPanel(selectedJobIdRef.current), 30000);
    const msgTimer   = setInterval(() => loadMessages(), 60000);
    return () => { clearInterval(panelTimer); clearInterval(msgTimer); };
  }, [navigate, session?.role, session?.sessionToken, userId]);

  useEffect(() => {
    const driverId = data?.driver?.id;
    if (!driverId) return undefined;

    const socket = getRealtimeSocket();
    function handleChatMessage(message) {
      if (Number(message.driverId) !== Number(driverId)) return;
      setMessages(prev => prev.some(item => item.id === message.id) ? prev : [...prev, message]);
      if (message.senderRole !== "driver") {
        setMessageAlert(message);
      }
    }
    function handleJobAssigned(payload) {
      if (Number(payload.driverId) !== Number(driverId)) return;
      loadPanel(payload.jobId);
      loadMessages();
    }

    function reconnect() { socket.emit('driver-chat:join', driverId); loadPanel(selectedJobIdRef.current); loadMessages(); }
    function handleJobUpdated() { loadPanel(selectedJobIdRef.current); }
    socket.on('connect', reconnect);
    socket.on('job:updated', handleJobUpdated);
    socket.connect();
    if (socket.connected) reconnect();
    socket.on("driver-chat:message", handleChatMessage);
    socket.on("driver-job:assigned", handleJobAssigned);

    return () => {
      socket.off("driver-chat:message", handleChatMessage);
      socket.off("driver-job:assigned", handleJobAssigned);
      socket.off('connect', reconnect);
      socket.off('job:updated', handleJobUpdated);
      socket.emit("driver-chat:leave", driverId);
    };
  }, [data?.driver?.id]);

  useEffect(() => {
    if (!userId) return undefined;

    function handleGpsBlocked(err) {
      if (gpsLogoutRef.current) return;
      gpsLogoutRef.current = true;
      setGpsBlocked(true);
      setNotice(`${gpsErrorMessage(err)} The office cannot see your location until it is on.`);
      setNoticeError(true);
    }

    return watchDriverGps({
      onPosition: (position) => {
        gpsLogoutRef.current = false;
        setGpsBlocked(false);
        updateDriverLocation(userId, positionToPayload(position)).catch(() => {});
      },
      onBlocked: handleGpsBlocked
    });
  }, [navigate, userId]);

  async function handleLogout() {
    try {
      await logout();
    } catch {
      // Still clear the local session if the backend is temporarily unavailable.
    }
    clearAuthSession();
    navigate("/", { replace: true });
  }

  async function handleRetryGps() {
    try {
      setBusy("gps");
      const position = await requestDriverGpsAccess();
      await updateDriverLocation(userId, positionToPayload(position));
      gpsLogoutRef.current = false;
      setGpsBlocked(false);
      setNotice("GPS tracking restored.");
      setNoticeError(false);
    } catch (err) {
      setNotice(gpsErrorMessage(err));
      setNoticeError(true);
    } finally {
      setBusy("");
    }
  }

  // ── Generic action runner ───────────────────────────────────
  async function runAction(label, action) {
    try {
      setBusy(label);
      setNotice("");
      setNoticeError(false);
      const result = await action();
      setNotice(result?.data?.message || "Updated successfully.");
      setNoticeError(false);
      await loadPanel(selectedJob?.id);
    } catch (err) {
      setNotice(actionErrorMessage(err));
      setNoticeError(true);
    } finally {
      setBusy("");
    }
  }

  // ── Handlers ────────────────────────────────────────────────
  async function handleStatus(status) {
    if (!selectedJob) return;
    let reason = "";
    if (status === "failed_delivery") {
      // Big tap targets instead of typing in the cab; notes only needed for "Other".
      const values = await formDialog({
        title: "Why could you not deliver?",
        confirmLabel: "Report failed delivery",
        tone: "danger",
        fields: [
          {
            name: "reason", label: "Reason", type: "choice", required: true,
            options: [
              { value: "Nobody to receive the goods / site closed", label: "Nobody to receive / site closed" },
              { value: "Wrong or incomplete address", label: "Wrong or incomplete address" },
              { value: "Goods refused or damaged", label: "Goods refused or damaged" },
              { value: "No access / missed booking slot", label: "No access / missed booking slot" },
              { value: "Vehicle problem", label: "Vehicle problem" },
              { value: "Other", label: "Other" }
            ]
          },
          {
            name: "notes", label: "Notes for the office", type: "textarea", placeholder: "Optional, unless you picked Other",
            validate: (value, all) => (all.reason === "Other" && !value.trim() ? "Tell the office what happened." : "")
          }
        ]
      });
      if (!values) return;
      reason = values.notes ? `${values.reason}: ${values.notes}` : values.reason;
      setReschedule(r => ({ ...r, visible: true }));
    }
    runAction(status, () => updateDriverJobStatus(userId, selectedJob.id, { status, reason: reason || "" }));
  }

  function handlePodSubmit(event) {
    event.preventDefault();
    if (!selectedJob) return;
    runAction("pod", async () => {
      const result = await submitDriverPod(userId, selectedJob.id, pod);
      setPod(emptyPod);
      return result;
    });
  }

  function handleExpenseSubmit(event) {
    event.preventDefault();
    runAction("expense", async () => {
      const result = await createDriverExpense(userId, { ...expense, tripId: selectedJob?.id });
      setExpense(emptyExpense);
      return result;
    });
  }

  function handleDefectSubmit(event) {
    event.preventDefault();
    runAction("defect", async () => {
      const result = await createDriverDefectReport(userId, defect);
      setDefect(emptyDefect);
      return result;
    });
  }

  function handleShiftStart() {
    runAction("shift-start", async () => {
      const result = await startDriverShift(userId, { note: shiftNote });
      setShiftNote("");
      return result;
    });
  }

  function handleShiftEnd() {
    runAction("shift-end", async () => {
      const result = await endDriverShift(userId, { note: shiftNote });
      setShiftNote("");
      return result;
    });
  }

  function handleWalkaroundSubmit(event) {
    event.preventDefault();
    const allClear = WALKAROUND_CHECKS.every(c => walkaround.checks[c.key] === true);
    runAction("walkaround", async () => {
      const result = await submitDriverWalkaround(userId, {
        tripId: selectedJob?.id,
        checks: walkaround.checks,
        allClear,
        issues: walkaround.issues
      });
      setWalkaround({ checks: {}, issues: "", done: true });
      return result;
    });
  }

  function handleOdometerSubmit(event) {
    event.preventDefault();
    if (!odometer.reading) return;
    runAction("odometer", async () => {
      const result = await logDriverOdometer(userId, {
        tripId: selectedJob?.id,
        readingKm: odometer.reading,
        logType: odometer.type
      });
      setOdometer({ reading: "", type: "start" });
      return result;
    });
  }

  function handleEtaUpdate(event) {
    event.preventDefault();
    if (!selectedJob || !etaInput) return;
    runAction("eta", async () => {
      const result = await updateDriverJobEta(userId, selectedJob.id, { eta: etaInput });
      setEtaInput("");
      return result;
    });
  }

  function handleStopStatus(point, status) {
    if (!selectedJob || !point?.stopId) return;
    runAction(`stop-${point.stopId}-${status}`, () => (
      updateDriverStopStatus(userId, selectedJob.id, point.stopId, { status })
    ));
  }

  function handlePrimaryDropStatus(point, status) {
    if (!selectedJob || !point?.isPrimaryDrop) return;
    runAction(`primary-drop-${status}`, () => (
      updateDriverPrimaryDropStatus(userId, selectedJob.id, { status })
    ));
  }

  async function handleSendMessage(event) {
    event.preventDefault();
    if (!newMessage.trim() || msgSending) return;
    try {
      setMsgSending(true);
      await sendDriverMessage(userId, { body: newMessage.trim(), tripId: selectedJob?.id });
      setNewMessage("");
      await loadMessages();
    } catch (err) {
      setNotice(apiErrorMessage(err, "Message failed to send."));
      setNoticeError(true);
    } finally {
      setMsgSending(false);
    }
  }

  function handleRescheduleSubmit(event) {
    event.preventDefault();
    if (!reschedule.date || !selectedJob) return;
    runAction("reschedule", async () => {
      const result = await rescheduleDriverJob(userId, selectedJob.id, {
        newDate: reschedule.date,
        reason: reschedule.reason
      });
      setReschedule({ visible: false, date: "", reason: "" });
      return result;
    });
  }

  const walkaroundAllChecked = WALKAROUND_CHECKS.every(c => walkaround.checks[c.key] !== undefined);
  const walkaroundAllClear   = WALKAROUND_CHECKS.every(c => walkaround.checks[c.key] === true);
  const hasPodEvidence       = Boolean(pod.signatureData || pod.photoData);
  const pendingDeliveryStops = (selectedJob?.stops || []).filter(stop => (
    !stop.isReturnPoint && !["completed", "skipped"].includes(stop.status)
  ));
  const primaryDropPoint = selectedJob?.routePoints?.find(point => point.isPrimaryDrop);
  const primaryDropPending = Boolean(primaryDropPoint && !["completed", "skipped"].includes(primaryDropPoint.status));
  const podBlockedReason = !selectedJob
    ? "Select a job before submitting POD."
    : ["failed_delivery", "declined"].includes(selectedJob.status)
      ? "POD cannot be submitted for a failed or declined job."
      : primaryDropPending
        ? "Complete Drop 1 before submitting POD."
      : pendingDeliveryStops.length > 0
        ? `Complete ${pendingDeliveryStops.length} delivery stop(s) before submitting POD.`
        : !hasPodEvidence
          ? "Signature or delivery photo is required before POD submission."
          : "";

  // The one thing to do now, shown at the top so the driver does not scroll for it.
  // It calls the same handlers as the buttons further down.
  const nextStep = (() => {
    if (!selectedJob || ["declined", "failed_delivery", "delivered"].includes(selectedJob.status)) return null;
    if (selectedJob.status === "arrived_drop") {
      if (primaryDropPending) {
        return { label: "Complete drop 1", busyKey: "primary-drop-completed", place: primaryDropPoint.address, run: () => handlePrimaryDropStatus(primaryDropPoint, "completed") };
      }
      const stop = pendingDeliveryStops[0];
      if (stop) {
        const point = selectedJob.routePoints?.find(item => String(item.stopId) === String(stop.id));
        if (!point) return null;
        const to = point.status === "pending" ? "arrived" : "completed";
        return { label: `${to === "arrived" ? "Arrived at" : "Complete"} ${point.label}`, busyKey: `stop-${point.stopId}-${to}`, place: point.address, run: () => handleStopStatus(point, to) };
      }
      if (selectedJob.podStatus === "verified") return null;
      return { label: "Submit POD", place: "Signature or photo needed", run: () => selectSection("pod") };
    }
    const next = statusButtonFlow.find(status => status.value !== selectedJob.status && status.value !== "failed_delivery" && allowedNextStatuses.has(status.value));
    if (!next) return null;
    const pickupPoint = selectedJob.routePoints?.[0];
    const atPickup = ["arrived_pickup", "loaded"].includes(next.value) || next.value === "accepted";
    return { label: next.label, busyKey: next.value, place: (atPickup ? pickupPoint : primaryDropPoint)?.address, run: () => handleStatus(next.value) };
  })();

  // Show whoever is signed in: the live driver record first, the login copy as a fallback.
  const driverName = data?.driver?.name || session?.name || "";
  const driverFirstName = firstNameOf(driverName);

  return (
    <PanelLayout
      badge={data?.header?.badge || "Driver panel"}
      title={driverFirstName ? `Welcome, ${driverFirstName}` : (data?.header?.title || "Driver workspace")}
      description="Your jobs, proof of delivery, shifts and reports."
      highlights={[]}
      menu={driverPanelMenu}
      roleLabel="Driver workspace"
      scopeNote={null}
      account={{ name: driverName, role: "Driver", onLogout: handleLogout }}
      className="driver-panel-shell"
      headerContent={(
        <>
          <NotificationBell
            fetchUrl="/api/drivers/me/notifications"
            paramKey="userId"
            paramValue={userId}
            viewAllTo="#notifications"
          />
          <button className="header-action-button" onClick={() => loadPanel(selectedJob?.id)} type="button">Refresh</button>
        </>
      )}
    >
      <StateNotice loading={loading} error={error} />

      {messageAlert && (
        <div className="driver-message-alert" role="status" aria-live="polite">
          <button
            className="driver-message-alert-main"
            onClick={() => {
              setActiveSection("messages");
              setMessageAlert(null);
              window.history.replaceState(null, "", "#messages");
            }}
            type="button"
          >
            <span className="card-label">New admin message</span>
            <strong>{messageAlert.senderName || "Dispatch"}</strong>
            <p>{messageAlert.body}</p>
          </button>
          <button
            aria-label="Dismiss message alert"
            className="driver-message-alert-close"
            onClick={() => setMessageAlert(null)}
            type="button"
          >
            ×
          </button>
        </div>
      )}

      {/* ── Document expiry warnings ── */}
      {(data?.docWarnings || []).length > 0 && (
        <div className="doc-expiry-banner">
          <strong>Document expiry alert</strong>
          <div className="doc-expiry-list">
            {data.docWarnings.map(w => (
              <span key={w.label} className={`doc-expiry-chip ${w.tone}`}>
                {w.label}: {w.days < 0 ? "EXPIRED" : `${w.days}d left`} ({w.expiry})
              </span>
            ))}
          </div>
        </div>
      )}

      {notice && (
        <div className={`state-card ${noticeError ? "error" : "driver-notice"}${gpsBlocked ? " driver-gps-card" : ""}`} aria-live="polite">
          <span className={`state-dot ${noticeError ? "error" : "success"}`} />
          <div><strong>{noticeError ? "Action needed" : "Driver update"}</strong><p>{notice}</p></div>
          {gpsBlocked && (
            <button className="header-action-button" disabled={busy === "gps"} onClick={handleRetryGps} type="button">
              {busy === "gps" ? "Checking..." : "Retry GPS"}
            </button>
          )}
        </div>
      )}

      <nav className="driver-workspace-tabs" aria-label="Driver workspace sections">
        {driverWorkspaces.map(item => (
          <button
            className={activeSection === item.key ? "active" : ""}
            aria-current={activeSection === item.key ? "true" : undefined}
            key={item.key}
            onClick={() => selectSection(item.key)}
            type="button"
          >
            <strong>{item.label}</strong>
            <span>{item.detail}</span>
          </button>
        ))}
      </nav>

      {activeSection === "notifications" && (
        <NotificationCenter
          fetchUrl="/api/drivers/me/notifications"
          paramKey="userId"
          paramValue={userId}
          title="Driver notification inbox"
          eyebrow="Driver alerts"
          emptyBody="No driver jobs, POD reminders, or shift alerts need attention right now."
        />
      )}

      {activeSection === "overview" && (
        <>
          {/* ── Stats ── */}
          <section className="stats-grid" id="overview">
            {(data?.stats || []).map(item => <StatCard item={item} key={item.label} />)}
          </section>

          {/* ── Driver command strip ── */}
          <section className="driver-command-strip">
            <article>
              <span className="card-label">Driver</span>
              <strong>{data?.driver?.name || "—"}</strong>
              <p>{data?.driver?.employeeCode || "No employee code"} · {data?.driver?.homeDepot || "Depot not set"}</p>
            </article>
            <article>
              <span className="card-label">Contact</span>
              <strong>{data?.driver?.phone || "—"}</strong>
              <p>{data?.driver?.email || "Email not linked"}</p>
            </article>
            <article>
              <span className="card-label">Readiness</span>
              <strong>{data?.driver?.shiftStatus || "rest"}</strong>
              <p>Compliance: {data?.driver?.complianceStatus || "review"}</p>
            </article>
            <article>
              <span className="card-label">Queue</span>
              <strong>{incompleteJobs.length} open</strong>
              <p>{completedJobs.length} completed or closed</p>
            </article>
          </section>

          {/* ── Break / rest timer ── */}
          <section className="break-timer-bar">
            <div className="break-timer-info">
              <span className="card-label">Break / rest timer</span>
              <strong className={`break-timer-display ${breakActive ? "running" : ""}`}>
                {fmtTimer(breakSeconds)}
              </strong>
              {breakActive && breakSeconds >= 2700 && (
                <span className="break-timer-badge success">45 min target reached</span>
              )}
            </div>
            <div className="driver-action-row" style={{ marginTop: 0 }}>
              <button
                className="af-submit-btn"
                type="button"
                disabled={breakActive}
                onClick={startBreak}
              >
                Start break
              </button>
              <button
                className="header-action-button danger"
                type="button"
                disabled={!breakActive}
                onClick={endBreak}
              >
                End break
              </button>
            </div>
          </section>
        </>
      )}

      {/* ── Next step ── */}
      {activeSection === "live" && nextStep && (
        <section className="content-card driver-next-step" aria-label="Next step">
          <div>
            <span className="card-label">Next step · {selectedJob.code}</span>
            {nextStep.place && nextStep.place !== "—" && <p>{nextStep.place}</p>}
          </div>
          <div className="driver-next-actions">
            <button className="af-submit-btn" type="button" disabled={Boolean(busy)} onClick={nextStep.run}>
              {busy && busy === nextStep.busyKey ? "Updating..." : nextStep.label}
            </button>
            <a className="header-action-button driver-nav-link" href={selectedJob.route.navigationUrl} rel="noreferrer" target="_blank">Open navigation</a>
          </div>
        </section>
      )}

      {/* ── Jobs + Job spotlight ── */}
      {activeSection === "live" && <section className="content-grid" id="live">
        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Today&apos;s duties</span>
              <h2>Assigned jobs</h2>
            </div>
            <StatusPill tone={data?.shift ? "success" : "warning"}>{data?.shift ? "Shift active" : "Off shift"}</StatusPill>
          </div>
          <div className="driver-job-tabs" role="group" aria-label="Job filters">
            <button className={jobFilter === "open" ? "active" : ""} aria-pressed={jobFilter === "open"} onClick={() => setJobFilter("open")} type="button">Open ({incompleteJobs.length})</button>
            <button className={jobFilter === "today" ? "active" : ""} aria-pressed={jobFilter === "today"} onClick={() => setJobFilter("today")} type="button">Today ({todayJobs.length})</button>
            <button className={jobFilter === "upcoming" ? "active" : ""} aria-pressed={jobFilter === "upcoming"} onClick={() => setJobFilter("upcoming")} type="button">Upcoming ({data?.upcomingJobs?.length || 0})</button>
            <button className={jobFilter === "completed" ? "active" : ""} aria-pressed={jobFilter === "completed"} onClick={() => setJobFilter("completed")} type="button">Closed ({completedJobs.length})</button>
          </div>
          <div className="driver-job-list">
            {filteredJobs.length ? filteredJobs.map(job => (
              <JobButton
                active={selectedJob?.id === job.id}
                job={job}
                key={job.id}
                onClick={() => setSelectedJobId(job.id)}
              />
            )) : <p className="driver-empty">No jobs in this view.</p>}
          </div>
        </article>

        <article className="content-card trip-spotlight">
          <div className="section-head">
            <div>
              <span className="card-label">Selected job</span>
              <h2>{selectedJob?.code || "No job selected"}</h2>
            </div>
            {selectedJob && <StatusPill tone={selectedJob.statusTone}>{selectedJob.statusLabel}</StatusPill>}
          </div>

          {selectedJob ? (
            <>
              <div className="driver-route-timeline">
                {(selectedJob.routePoints || [
                  {
                    id: "pickup",
                    label: "Pickup",
                    address: selectedJob.route.pickupAddress,
                    arrival: selectedJob.schedule.plannedDeparture,
                    departure: selectedJob.schedule.plannedDeparture,
                    status: "pending",
                    statusLabel: "Pending"
                  },
                  {
                    id: "drop-1",
                    label: "Drop 1",
                    address: selectedJob.route.dropAddress,
                    arrival: selectedJob.schedule.eta,
                    departure: "—",
                    status: "pending",
                    statusLabel: "Pending"
                  }
                ]).map((point) => {
                  const stopBusyPrefix = point.stopId ? `stop-${point.stopId}-` : "";
                  return (
                    <div className={`driver-route-point ${point.type || ""} ${point.status || "pending"}`} key={point.id || point.label}>
                      <div className="driver-route-point-head">
                        <span className="card-label">{point.label}</span>
                        <StatusPill tone={STOP_STATUS_TONE[point.status] || "neutral"}>{point.statusLabel || point.status || "Pending"}</StatusPill>
                      </div>
                      <strong>{point.address}</strong>
                      <div>
                        <p>Arrival: {point.arrival || "—"}</p>
                        <p>Departure: {point.departure || "—"}</p>
                      </div>
                      {(point.contactName && point.contactName !== "—") || (point.contactPhone && point.contactPhone !== "—") ? (
                        <div className="driver-route-contact">
                          {point.contactName && point.contactName !== "—" && <span>Contact: {point.contactName}</span>}
                          {point.contactPhone && point.contactPhone !== "—" && <span>Phone: {point.contactPhone}</span>}
                        </div>
                      ) : null}
                      {point.notes && point.notes !== "—" && (
                        <p className="driver-route-note">{point.notes}</p>
                      )}
                      {point.isReturnPoint && (
                        <p className="driver-route-return-note">Return to pickup postcode after delivery.</p>
                      )}
                      {point.isPrimaryDrop && point.status === "arrived" && (
                        <div className="driver-stop-actions">
                          <button
                            className="header-action-button"
                            disabled={Boolean(busy)}
                            onClick={() => handlePrimaryDropStatus(point, "completed")}
                            type="button"
                          >
                            {busy === "primary-drop-completed" ? "Updating..." : "Complete drop 1"}
                          </button>
                        </div>
                      )}
                      {point.stopId && (
                        <div className="driver-stop-actions">
                          {point.status === "pending" && (
                            <button
                              className="header-action-button"
                              disabled={Boolean(busy)}
                              onClick={() => handleStopStatus(point, "arrived")}
                              type="button"
                            >
                              {busy === `${stopBusyPrefix}arrived` ? "Updating..." : "Arrived"}
                            </button>
                          )}
                          {point.status !== "completed" && (
                            <button
                              className="header-action-button"
                              disabled={Boolean(busy)}
                              onClick={() => handleStopStatus(point, "completed")}
                              type="button"
                            >
                              {busy === `${stopBusyPrefix}completed` ? "Updating..." : "Complete"}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="detail-grid">
                <Detail label="Reference"    value={selectedJob.reference} />
                <Detail label="Load ID"      value={selectedJob.loadId} />
                <Detail label="Vehicle"      value={selectedJob.vehicle} />
                <Detail label="Trailer" value={selectedJob.trailer} />
                <Detail label="Load detail"  value={selectedJob.load.description} />
              </div>

              {/* ETA update */}
              <form className="eta-update-row" onSubmit={handleEtaUpdate}>
                <span className="card-label" style={{ alignSelf: "center" }}>Update ETA</span>
                <input
                  className="af-input"
                  type="datetime-local"
                  aria-label="ETA date and time in UK time"
                  value={etaInput}
                  onChange={e => setEtaInput(e.target.value)}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button className="header-action-button" type="submit" disabled={!etaInput || busy === "eta"}>
                  {busy === "eta" ? "Saving..." : "Set ETA"}
                </button>
              </form>

              {/* Odometer logging */}
              <form className="odometer-row" onSubmit={handleOdometerSubmit}>
                <span className="card-label" style={{ alignSelf: "center" }}>Odometer</span>
                <select
                  className="af-select"
                  aria-label="Odometer reading type"
                  value={odometer.type}
                  onChange={e => setOdometer(o => ({ ...o, type: e.target.value }))}
                  style={{ width: "auto" }}
                >
                  <option value="start">Trip start</option>
                  <option value="end">Trip end</option>
                </select>
                <input
                  className="af-input"
                  type="number"
                  min="0"
                  step="0.1"
                  value={odometer.reading}
                  onChange={e => setOdometer(o => ({ ...o, reading: e.target.value }))}
                  placeholder="Reading (km)"
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button className="header-action-button" type="submit" disabled={!odometer.reading || busy === "odometer"}>
                  {busy === "odometer" ? "Saving..." : "Log"}
                </button>
              </form>

              <div className="driver-action-row">
                <a className="af-submit-btn driver-nav-link" href={selectedJob.route.navigationUrl} rel="noreferrer" target="_blank">Open navigation</a>
                {pendingDeliveryStops.length === 0 && selectedJob.status === "arrived_drop" && selectedJob.podStatus !== "verified" && (
                  <button className="header-action-button" type="button" onClick={() => setActiveSection("pod")}>
                    Submit POD
                  </button>
                )}
              </div>
            </>
          ) : <p className="driver-empty">Select a job to see route, customer, and load details.</p>}
        </article>
      </section>}

      {/* ── Job status ── */}
      {activeSection === "live" && <section className="content-card" id="status" style={{ marginBottom: 16 }}>
        <div className="section-head">
          <div>
            <span className="card-label">Job status update</span>
            <h2>Update where you are on this job</h2>
          </div>
          <StatusPill tone="neutral">Office sees it live</StatusPill>
        </div>
        {(
          <>
            <div className="driver-stepper" aria-label="Selected job progress">
              {deliveryFlow.map((status, index) => (
                <TimelineStep
                  active={selectedJob?.status === status.value}
                  done={statusIndex > index || selectedJob?.status === "delivered"}
                  key={status.value}
                  label={status.label}
                />
              ))}
            </div>
            <div className="driver-status-grid">
              {statusButtonFlow.map(status => {
                const allowed = allowedNextStatuses.has(status.value);
                return (
                <button
                  className={selectedJob?.status === status.value ? "driver-status-button active" : "driver-status-button"}
                  disabled={!selectedJob || Boolean(busy) || !allowed || ["declined", "failed_delivery", "delivered"].includes(selectedJob?.status)}
                  key={status.value}
                  onClick={() => handleStatus(status.value)}
                  title={!allowed ? "Complete the previous job step first." : undefined}
                  type="button"
                >
                  {busy === status.value ? "Updating..." : status.label}
                </button>
              );
              })}
            </div>
            {selectedJob?.status === "arrived_drop" && (
              <div className="driver-action-row" style={{ marginTop: 10 }}>
                <p className="driver-empty" style={{ margin: 0 }}>Submit POD with a signature or photo to complete this job.</p>
                {pendingDeliveryStops.length === 0 && (
                  <button className="header-action-button" type="button" onClick={() => setActiveSection("pod")}>
                    Submit POD
                  </button>
                )}
              </div>
            )}
          </>
        )}

        {/* Failed delivery reschedule form */}
        {reschedule.visible && selectedJob?.status === "failed_delivery" && (
          <form className="reschedule-form" onSubmit={handleRescheduleSubmit}>
            <div className="section-head" style={{ marginBottom: 10 }}>
              <div>
                <span className="card-label">Reschedule delivery</span>
                <h3>Set new delivery date</h3>
              </div>
            </div>
            <div className="af-grid-2">
              <label className="af-field">
                <span className="af-label">New delivery date / time</span>
                <input
                  className="af-input"
                  type="datetime-local"
                  value={reschedule.date}
                  onChange={e => setReschedule(r => ({ ...r, date: e.target.value }))}
                  required
                />
              </label>
              <label className="af-field">
                <span className="af-label">Reschedule reason</span>
                <input
                  className="af-input"
                  value={reschedule.reason}
                  onChange={e => setReschedule(r => ({ ...r, reason: e.target.value }))}
                  placeholder="Customer unavailable, access issue..."
                />
              </label>
            </div>
            <div className="driver-action-row">
              <button className="af-submit-btn" type="submit" disabled={!reschedule.date || busy === "reschedule"}>
                {busy === "reschedule" ? "Rescheduling..." : "Confirm reschedule"}
              </button>
              <button
                type="button"
                className="header-action-button"
                onClick={() => setReschedule({ visible: false, date: "", reason: "" })}
              >
                Dismiss
              </button>
            </div>
          </form>
        )}
      </section>}

      {/* ── POD + Shift ── */}
      {activeSection === "pod" && <section className="content-grid" id="pod">
        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Proof of delivery</span>
              <h2>Signature, photo, notes</h2>
            </div>
            <StatusPill tone={selectedJob?.podStatus === "verified" ? "success" : "warning"}>
              POD: {selectedJob?.podStatus || "pending"}
            </StatusPill>
          </div>

          <form className="af-form" onSubmit={handlePodSubmit}>
            {/* Signature — canvas or file */}
            <div className="af-field">
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
                <label className="af-label" style={{ margin: 0 }}>Customer signature</label>
                <button
                  type="button"
                  className="header-action-button"
                  style={{ padding: "3px 10px", fontSize: "var(--fs-12)" }}
                  onClick={() => setUseSigPad(v => !v)}
                >
                  {useSigPad ? "Use file upload" : "Use signature pad"}
                </button>
                {pod.signatureData && (
                  <button
                    type="button"
                    className="header-action-button danger"
                    style={{ padding: "3px 10px", fontSize: "var(--fs-12)" }}
                    onClick={() => setPod(p => ({ ...p, signatureData: "" }))}
                  >
                    Clear signature
                  </button>
                )}
              </div>

              {useSigPad ? (
                <SignatureCanvas onCapture={dataUrl => setPod(p => ({ ...p, signatureData: dataUrl }))} />
              ) : (
                <input
                  className="af-input"
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={e => readFileAsDataUrl(e.target.files?.[0], value => setPod(p => ({ ...p, signatureData: value })))}
                />
              )}
            </div>

            <div className="af-field">
              <div className="pod-field-head">
                <label className="af-label">Delivery photo</label>
                {pod.photoData && (
                  <button
                    className="header-action-button danger"
                    type="button"
                    onClick={() => setPod(p => ({ ...p, photoData: "" }))}
                  >
                    Delete photo
                  </button>
                )}
              </div>
              <input
                className="af-input"
                type="file"
                accept="image/*"
                capture="environment"
                onChange={e => readCompressedImage(e.target.files?.[0], value => setPod(p => ({ ...p, photoData: value })))}
              />
            </div>

            <label className="af-field">
              <span className="af-label">Delivery notes</span>
              <textarea
                className="af-input"
                value={pod.deliveryNotes}
                onChange={e => setPod(p => ({ ...p, deliveryNotes: e.target.value }))}
                placeholder="Receiver name, condition, exceptions..."
              />
            </label>

            <div className="pod-preview-grid">
              <div>
                <span className="card-label">Signature preview</span>
                {pod.signatureData
                  ? <img alt="Signature preview" src={pod.signatureData} />
                  : <p>No signature captured.</p>}
              </div>
              <div>
                <div className="pod-preview-head">
                  <span className="card-label">Delivery photo preview</span>
                  {pod.photoData && (
                    <button
                      className="header-action-button danger"
                      type="button"
                      onClick={() => setPod(p => ({ ...p, photoData: "" }))}
                    >
                      Delete
                    </button>
                  )}
                </div>
                {pod.photoData
                  ? <img alt="Delivery proof preview" src={pod.photoData} />
                  : <p>No delivery photo selected.</p>}
              </div>
            </div>

            <button className="af-submit-btn" disabled={Boolean(podBlockedReason) || busy === "pod"} type="submit">
              {busy === "pod" ? "Submitting..." : "Submit POD"}
            </button>
            {podBlockedReason && <p className="driver-empty">{podBlockedReason}</p>}
            {!podBlockedReason && !data?.shift && (
              <p className="driver-empty">Shift is not active. Submitting POD will start the shift record automatically.</p>
            )}
          </form>
        </article>

        {/* ── Shift ── */}
        <article className="content-card" id="shift">
          <div className="section-head">
            <div>
              <span className="card-label">Shift</span>
              <h2>Start / end shift</h2>
            </div>
            <StatusPill tone={data?.shift ? "success" : "neutral"}>{data?.shift?.startedAt || "Not started"}</StatusPill>
          </div>

          <div className="driver-shift-panel">
            <Detail label="Current state" value={data?.shift ? "Shift active" : "Off shift"} />
            <Detail label="Started"       value={data?.shift?.startedAt} />
          </div>

          <textarea
            className="af-input"
            value={shiftNote}
            onChange={e => setShiftNote(e.target.value)}
            placeholder="Optional shift note: vehicle checks, handover, delay reason..."
          />
          <div className="driver-action-row">
            <button className="af-submit-btn"           disabled={Boolean(data?.shift) || Boolean(busy)} onClick={handleShiftStart} type="button">Start shift</button>
            <button className="header-action-button danger" disabled={!data?.shift || Boolean(busy)}       onClick={handleShiftEnd}   type="button">End shift</button>
          </div>

          {/* Shift history */}
          {(data?.shiftHistory || []).length > 0 && (
            <div style={{ marginTop: 16 }}>
              <span className="card-label">Recent shifts</span>
              <div className="data-rows compact" style={{ marginTop: 8 }}>
                {data.shiftHistory.map(s => (
                  <div className="data-row" key={s.id}>
                    <div>
                      <strong>{s.start}</strong>
                      <p>Ended: {s.end}</p>
                    </div>
                    <div style={{ textAlign: "right" }}>
                      <span>{s.hours}</span>
                      <p>{s.status}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </article>
      </section>}

      {/* ── Reports ── */}
      {activeSection === "reports" && <section className="content-grid" id="reports">
        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Expense / fuel entry</span>
              <h2>Record cost</h2>
            </div>
          </div>
          <form className="af-form" onSubmit={handleExpenseSubmit}>
            <div className="af-grid-2">
              <select className="af-select" value={expense.expenseType} onChange={e => setExpense(p => ({ ...p, expenseType: e.target.value, amount: "", fuelLitres: "" }))}>
                <option value="fuel">Fuel</option>
                <option value="toll">Toll</option>
                <option value="parking">Parking</option>
                <option value="repair">Repair</option>
                <option value="meal">Meal</option>
                <option value="other">Other</option>
              </select>
              {expense.expenseType === "fuel" ? (
                <input className="af-input" type="number" min="0" step="0.01" value={expense.fuelLitres} onChange={e => setExpense(p => ({ ...p, fuelLitres: e.target.value }))} placeholder="Litres filled" required />
              ) : (
                <input className="af-input" type="number" min="0" step="0.01" value={expense.amount} onChange={e => setExpense(p => ({ ...p, amount: e.target.value }))} placeholder="Amount GBP" required />
              )}
            </div>
            <input className="af-input" type="file" accept="image/*,.pdf" onChange={e => readFileAsDataUrl(e.target.files?.[0], value => setExpense(p => ({ ...p, receiptData: value })))} />
            <textarea className="af-input" value={expense.notes} onChange={e => setExpense(p => ({ ...p, notes: e.target.value }))} placeholder={expense.expenseType === "fuel" ? "Receipt ref, pump number, notes..." : "Receipt ref, notes..."} />
            <button className="af-submit-btn" disabled={busy === "expense"} type="submit">{busy === "expense" ? "Saving..." : "Save expense"}</button>
          </form>
        </article>

        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Vehicle defect report</span>
              <h2>Report issue</h2>
            </div>
          </div>
          <form className="af-form" onSubmit={handleDefectSubmit}>
            <div className="af-grid-2">
              <input className="af-input" value={defect.defectType} onChange={e => setDefect(p => ({ ...p, defectType: e.target.value }))} placeholder="Defect type" required />
              <select className="af-select" value={defect.severity} onChange={e => setDefect(p => ({ ...p, severity: e.target.value }))}>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="critical">Critical</option>
              </select>
            </div>
            <textarea className="af-input" value={defect.description} onChange={e => setDefect(p => ({ ...p, description: e.target.value }))} placeholder="Describe the issue..." required />
            <button className="af-submit-btn" disabled={busy === "defect"} type="submit">{busy === "defect" ? "Submitting..." : "Submit defect"}</button>
          </form>
        </article>
      </section>}

      {/* ── Expenses + Upcoming jobs ── */}
      {activeSection === "history" && <section className="content-grid">
        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Recent expenses</span>
              <h2>Submitted costs</h2>
            </div>
            <StatusPill tone="neutral">{data?.expenses?.length || 0} entries</StatusPill>
          </div>
          <div className="data-rows compact">
            {(data?.expenses || []).length ? data.expenses.map(item => (
              <div className="data-row" key={item.id}>
                <div>
                  <strong>{item.type}</strong>
                  <p>{item.jobCode} · {item.note}</p>
                </div>
                <div>
                  <span>{item.amount}</span>
                  <p>{item.at}</p>
                </div>
                <StatusPill tone="neutral">sent</StatusPill>
              </div>
            )) : <p className="driver-empty">No expense entries submitted yet.</p>}
          </div>
        </article>

        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Upcoming work</span>
              <h2>Next assigned jobs</h2>
            </div>
            <StatusPill tone="neutral">{data?.upcomingJobs?.length || 0} jobs</StatusPill>
          </div>
          <div className="data-rows compact">
            {(data?.upcomingJobs || []).length ? data.upcomingJobs.slice(0, 5).map(job => (
              <button className="driver-mini-row" key={job.id} onClick={() => setSelectedJobId(job.id)} type="button">
                <div>
                  <strong>{job.code}</strong>
                  <p>{job.route.from} to {job.route.to}</p>
                </div>
                <span>{job.schedule.plannedDeparture}</span>
              </button>
            )) : <p className="driver-empty">No upcoming jobs in the queue.</p>}
          </div>
        </article>
      </section>}

      {/* ── History: Defects + POD ── */}
      {activeSection === "history" && <section className="content-grid" id="history">
        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Defect history</span>
              <h2>Recent vehicle reports</h2>
            </div>
            <StatusPill tone="neutral">{data?.defectHistory?.length || 0} reports</StatusPill>
          </div>
          <div className="data-rows compact">
            {(data?.defectHistory || []).length ? data.defectHistory.map(d => (
              <div className="data-row" key={d.id}>
                <div>
                  <strong>{d.type}</strong>
                  <p>{d.vehicle} · {d.at}</p>
                </div>
                <div style={{ textAlign: "right" }}>
                  <StatusPill tone={d.severity === "critical" || d.severity === "high" ? "danger" : d.severity === "medium" ? "warning" : "neutral"}>{d.severity}</StatusPill>
                  <p style={{ fontSize: "var(--fs-12)", color: "#5F6B7A", marginTop: 4 }}>{d.status}</p>
                </div>
              </div>
            )) : <p className="driver-empty">No defect reports submitted yet.</p>}
          </div>
        </article>

        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">POD History</span>
              <h2>Delivered jobs</h2>
            </div>
            <StatusPill tone="neutral">{data?.podHistory?.length || 0} deliveries</StatusPill>
          </div>
          <div className="data-rows compact">
            {(data?.podHistory || []).length ? data.podHistory.map(p => (
              <div className="data-row" key={p.id}>
                <div>
                  <strong>{p.code}</strong>
                  <p>Drop: {p.to}</p>
                  {p.notes && <p style={{ color: "#5F6B7A", fontSize: "var(--fs-12)" }}>{p.notes}</p>}
                </div>
                <StatusPill tone={p.podStatus === "verified" ? "success" : p.podStatus === "uploaded" ? "warning" : "neutral"}>
                  {p.podStatus || "pending"}
                </StatusPill>
              </div>
            )) : <p className="driver-empty">No delivered jobs yet.</p>}
          </div>
        </article>
      </section>}

      {/* ── In-app messaging ── */}
      {activeSection === "messages" && <section className="content-card" id="messages" style={{ marginBottom: 16 }}>
        <div className="section-head">
          <div>
            <span className="card-label">In-app messaging</span>
            <h2>Driver ↔ admin support</h2>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button className="header-action-button" type="button" onClick={loadMessages}>Refresh</button>
          </div>
        </div>

        <div className="message-thread">
          {msgLoading && <p className="driver-empty">Loading messages...</p>}
          {!msgLoading && messages.length === 0 && (
            <p className="driver-empty">No messages yet. Send one below to contact admin support.</p>
          )}
          {messages.map(msg => (
            <div key={msg.id} className={`message-bubble ${msg.senderRole === "driver" ? "outgoing" : "incoming"}`}>
              <span className="message-meta">{msg.senderName} · {msg.at}</span>
              <p>{msg.body}</p>
            </div>
          ))}
        </div>

        <form className="message-compose" onSubmit={handleSendMessage}>
          <textarea
            className="af-input"
            value={newMessage}
            onChange={e => setNewMessage(e.target.value)}
            placeholder="Type a message to admin support..."
            rows={2}
          />
          <button
            className="af-submit-btn"
            type="submit"
            disabled={!newMessage.trim() || msgSending}
            style={{ width: "auto" }}
          >
            {msgSending ? "Sending..." : "Send to admin"}
          </button>
        </form>
      </section>}
    </PanelLayout>
  );
}
