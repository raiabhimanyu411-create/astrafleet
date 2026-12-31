import { asLabel } from "../../../utils/titleCase";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { createJob, estimateJobRoute, getJobById, getJobFormData, getLastJobOfClient, updateJob } from "../../../api/jobApi";
import { withComplianceOverride } from "../../../utils/complianceOverride";
import { getSettings } from "../../../api/settingsApi";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import "./JobFormPage.css";
import { fillStopTimes, plannedJobEnd, ukAddMinutes, ukInstant, ukMinutes, ukNow, formatUkWall, workMins } from '../../../utils/ukJobTime';
import { estimateJobCost } from "../../../utils/jobCost";
import { amountsOf, workAt } from "../../../utils/jobGoods";
import { GoodsEditor, GoodsTags, newGoodsLine } from "./GoodsEditor";
import { FormField } from "../../../components/FormField";
import { FormErrorSummary } from "../../../components/FormErrorSummary";
import { confirmDialog, toast } from "../../../components/AppDialog";
import { useFormErrors } from "../../../utils/formErrors";
import { apiErrorMessage } from "../../../utils/apiError";
import { DateTimeInput } from "../../../components/DateInput";

const Field = FormField;

const emptyFields = {
  customer_id: "",
  client_name: "",
  client_phone: "",
  route_id: "",
  pickup_address: "",
  drop_address: "",
  planned_departure: "",
  reference: "",
  load_id: "",
  dock_window: "",
  dispatcher_notes: "",
  freight_amount: "",
  planned_charges_gbp: "",
  driver_id: "",
  vehicle_id: "",
  trailer_id: "",
  loading_done_time: "",
  delivery_arrival_time: "",
  delivery_departure_time: "",
  loading_duration_mins: "90",
  unloading_duration_mins: "90"
};

function calcTiming(loadingDoneTime, travelMins, loadingMins, unloadingMins) {
  if (!loadingDoneTime || travelMins == null) return null;
  const departure = ukInstant(loadingDoneTime);
  if (!departure) return null;
  const arrival = new Date(departure.getTime() + Number(travelMins) * 60000);
  const unloadEnd = new Date(arrival.getTime() + unloadingMins * 60000);
  const totalMins = loadingMins + Number(travelMins) + unloadingMins;
  return { travelMins, arrival, unloadEnd, totalMins };
}


function fmtGBP(n) {
  return `£${Number(n).toFixed(2)}`;
}

function fmtTime(date) {
  if (!date) return "—";
  return date.toLocaleTimeString("en-GB", { timeZone: 'Europe/London', hour: "2-digit", minute: "2-digit" });
}

function fmtMins(mins) {
  if (mins == null || Number.isNaN(mins)) return "—";
  if (mins < 0) return "Before collection";
  if (!mins) return "—";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const newStop = extra => ({ uid: `s${Math.random().toString(36).slice(2)}`, ...emptyStop, ...extra });
const isReturn = stop => stop.stop_type === "return";
const emptyStop = { address: "", stop_type: "delivery", contact_name: "", contact_phone: "", planned_arrival: "", planned_departure: "", notes: "" };

// Addresses are one line on the form; older ones were saved over several lines.
const oneLine = value => String(value || "").split(/\s*\r?\n\s*/).filter(Boolean).join(", ");
const known = value => value && value !== "—" ? value : "";
const hasPostcode = value => /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i.test(value || "");

// Goods lines and extra stops of a saved job, for the form. A copy gets no ids and no times.
function goodsOfJob(job, copy) {
  const placeKey = key => /^\d+$/.test(key) ? `s${key}` : key;
  if (!job.goods?.length) return [{ ...newGoodsLine(), description: known(job.load?.description) }];
  return job.goods.map(line => ({
    uid: `g${line.id}`, id: copy ? undefined : line.id, description: line.description, pallets: line.pallets, weightKg: line.weightKg,
    load: placeKey(line.loadPoint), unload: placeKey(line.unloadPoint), client_name: line.clientName, price: line.priceValue == null ? "" : String(line.priceValue)
  }));
}
function stopsOfJob(job, copy) {
  return (job.stops || []).map(s => ({
    id: copy ? undefined : s.id, uid: `s${s.id}`, address: oneLine(s.address),
    stop_type: job.points?.find(point => point.key === String(s.id))?.kind === "return" ? "return" : s.type || "delivery",
    contact_name: known(s.contactName), contact_phone: known(s.contactPhone),
    planned_arrival: copy ? "" : s.plannedArrivalRaw || "", planned_departure: copy ? "" : s.plannedDepartureRaw || "", notes: known(s.notes)
  }));
}
const amountText = value => known(value).replace("£", "").replace(/,/g, "");

// One place of the route on one line: address, arrival, departure.
function RouteRow({ badge, name, address, addressName, list, required, arrival, arrivalName, departure, departureName, autoArrival, autoDeparture, errors = [], tags, onAddress, onArrival, onDeparture, onRemove }) {
  const auto = (value, worked) => !value && worked ? <small className="job-route-auto">Auto: {formatUkWall(worked)}</small> : null;
  const error = text => text ? <p className="af-field-error">{text}</p> : null;
  return (
    <div className="job-route-row">
      <span className={`job-route-badge${/\d/.test(badge) ? "" : " end"}`} title={name}>{badge}</span>
      <div>
        <input className="af-input" name={addressName} list={list} aria-label={`${name}: address`} aria-required={required} aria-invalid={Boolean(errors[0])} autoComplete="off" placeholder={`${name} address`} title={address} value={address} onChange={e => onAddress(e.target.value)} />
        {error(errors[0])}{tags}
      </div>
      <div>
        <DateTimeInput className="af-input" name={arrivalName} aria-label={`${name}: arrival`} aria-invalid={Boolean(errors[1])} value={arrival} onChange={e => onArrival(e.target.value)} />
        {error(errors[1])}{auto(arrival, autoArrival)}
      </div>
      <div>
        <DateTimeInput className="af-input" name={departureName} aria-label={`${name}: departure`} aria-invalid={Boolean(errors[2])} value={departure} onChange={e => onDeparture(e.target.value)} />
        {error(errors[2])}{auto(departure, autoDeparture)}
      </div>
      {onRemove ? <button type="button" className="job-goods-remove" aria-label={`Remove ${name}`} title={`Remove ${name}`} onClick={onRemove}>×</button> : <span />}
    </div>
  );
}

function addressLines(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
}

// Names as they appear on screen, for the error summary.
const LABELS = {
  client_name: "Client Name", goods: "Goods", pickup_address: "Collection Address",
  planned_departure: "Collection Arrival", loading_done_time: "Collection Departure", drop_address: "Delivery Address",
  delivery_arrival_time: "Delivery Arrival", delivery_departure_time: "Delivery Departure",
  loading_duration_mins: "Loading Duration", unloading_duration_mins: "Unloading Duration", stops: "Extra Stops",
  dock_window: "Dock Window", dispatcher_notes: "Dispatcher Notes"
};

// Longest loading or unloading time accepted without a second look (a typo in a date can otherwise add days).
const MAX_DWELL_MINS = 12 * 60;
// Longest gap from leaving collection to arriving at delivery. UK jobs deliver within a few days even over a
// bank-holiday weekend; more is almost always a wrong date, and driver + truck hours would cost thousands.
// Same limit on the server (MAX_TRAVEL_MINS in jobController.js).
const MAX_TRAVEL_MINS = 4 * 24 * 60;

function describeGap(mins) {
  const days = Math.floor(mins / 1440);
  const hours = Math.round((mins % 1440) / 60);
  if (days >= 1) return `${days} day${days === 1 ? "" : "s"}${hours ? ` ${hours}h` : ""}`;
  return `${Math.round(mins / 60)} hours`;
}

function nonNegative(value) {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

function validateJobForm(fields, stops = [], goods = []) {
  const errors = {};
  if (!fields.client_name.trim()) errors.client_name = "Enter the client name.";
  if (!fields.pickup_address.trim()) errors.pickup_address = "Enter the collection address.";
  if (!fields.drop_address.trim()) errors.drop_address = "Enter the delivery address.";
  if (goods.some(line => !line.description.trim())) errors.goods = goods.length > 1 ? "Say what the goods are on every line, or remove the empty line." : "Say what the goods are, e.g. 12 pallets of tiles.";
  if (!fields.planned_departure) errors.planned_departure = "Enter the UK collection arrival date and time.";
  if (!fields.loading_done_time) errors.loading_done_time = "Enter the UK collection departure time.";
  if (fields.planned_departure && fields.loading_done_time && fields.loading_done_time < fields.planned_departure) {
    errors.loading_done_time = "Collection departure cannot be before collection arrival.";
  }
  if (fields.loading_done_time && fields.delivery_arrival_time && fields.delivery_arrival_time < fields.loading_done_time) {
    errors.delivery_arrival_time = "Delivery arrival cannot be before collection departure.";
  }
  const travelGap = ukMinutes(fields.loading_done_time, fields.delivery_arrival_time);
  if (!errors.delivery_arrival_time && travelGap != null && travelGap > MAX_TRAVEL_MINS) {
    errors.delivery_arrival_time = `Delivery arrival is ${describeGap(travelGap)} after collection departure. Check the delivery date: a job can be at most 4 days from collection to delivery.`;
  }
  if (fields.delivery_arrival_time && fields.delivery_departure_time && fields.delivery_departure_time < fields.delivery_arrival_time) {
    errors.delivery_departure_time = "Delivery departure cannot be before delivery arrival.";
  }
  const loadingWindow = ukMinutes(fields.planned_departure, fields.loading_done_time);
  if (!errors.loading_done_time && loadingWindow != null && loadingWindow > MAX_DWELL_MINS) {
    errors.loading_done_time = "Loading would take more than 12 hours. Check the collection dates and times.";
  }
  const unloadingWindow = ukMinutes(fields.delivery_arrival_time, fields.delivery_departure_time);
  if (!errors.delivery_departure_time && unloadingWindow != null && unloadingWindow > MAX_DWELL_MINS) {
    errors.delivery_departure_time = "Unloading would take more than 12 hours. Check the delivery dates and times.";
  }
  for (const key of ["loading_duration_mins", "unloading_duration_mins"]) {
    if (Number(fields[key]) > MAX_DWELL_MINS) errors[key] = `Must be 12 hours (720 minutes) or less. You entered ${fields[key]}.`;
  }
  const empty = stops.findIndex(stop => !stop.address.trim());
  if (empty >= 0) errors.stops = `Enter the address of Stop ${empty + 2}, or remove it.`;
  // Every stop comes after the one before it.
  let previous = fields.delivery_departure_time || fields.delivery_arrival_time || fields.loading_done_time;
  let previousName = "Stop 1";
  for (const [index, stop] of stops.entries()) {
    const name = isReturn(stop) ? "The return to the yard" : `Stop ${index + 2}`;
    if (errors.stops) break;
    if (stop.planned_arrival && previous && stop.planned_arrival < previous) errors.stops = `${name} arrives before ${previousName} is finished. Check its date and time.`;
    else if (stop.planned_departure && stop.planned_departure < (stop.planned_arrival || previous || "")) errors.stops = `${name} departs before it arrives. Check its date and time.`;
    previous = stop.planned_departure || stop.planned_arrival || previous;
    previousName = name;
  }
  return errors;
}

export function JobFormPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isEdit = Boolean(id);

  const [formData, setFormData] = useState({ customers: [], drivers: [], vehicles: [], routes: [] });
  const [fields, setFields] = useState(emptyFields);
  const [stops, setStops] = useState([]);
  const [goods, setGoods] = useState(() => [newGoodsLine()]);
  const [closedStatus, setClosedStatus] = useState("");
  const [searchParams] = useSearchParams();
  const redeliverJob = searchParams.get("redeliver"), redeliverGoods = searchParams.get("goods");
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const formErrors = useFormErrors();
  const fieldErrors = formErrors.errors;
  const setFieldErrors = formErrors.setErrors;
  const [sysSettings, setSysSettings] = useState(null);
  const [routeEstimate, setRouteEstimate] = useState(null);
  const [estimateBusy, setEstimateBusy] = useState(false);
  const [estimateErr, setEstimateErr] = useState("");
  const [copying, setCopying] = useState(false);
  const estimateRun = useRef(0);

  useEffect(() => {
    async function init() {
      setLoading(true);
      setFields(emptyFields);
      setStops([]);
      setGoods([newGoodsLine()]);
      setClosedStatus("");
      setRouteEstimate(null);
      try {
        const [fdRes, stRes] = await Promise.all([getJobFormData(), getSettings()]);
        setFormData(fdRes.data);
        setSysSettings(stRes.data);

        if (isEdit) {
          const jobRes = await getJobById(id);
          const j = jobRes.data;
          setFields({
            customer_id: j.form?.customer_id ? String(j.form.customer_id) : "",
            client_name: j.customer?.name !== "—" ? j.customer?.name || "" : "",
            client_phone: j.customer?.phone !== "—" ? j.customer?.phone || "" : "",
            route_id: j.form?.route_id ? String(j.form.route_id) : "",
            pickup_address: oneLine(j.route?.pickupAddress),
            drop_address: oneLine(j.route?.dropAddress),
            planned_departure: j.form?.planned_departure || "",
            reference: j.load?.reference !== "—" ? j.load?.reference || "" : "",
            load_id: j.load?.loadId !== "—" ? j.load?.loadId || "" : "",
            dock_window: j.schedule?.dockWindow && j.schedule.dockWindow !== "—" ? j.schedule.dockWindow : "",
            dispatcher_notes: j.dispatcherNotes && j.dispatcherNotes !== "—" ? j.dispatcherNotes : "",
            freight_amount: j.load?.freight !== "—" ? (j.load?.freight || "").replace("£", "").replace(/,/g, "") : "",
            planned_charges_gbp: j.form?.planned_charges_gbp != null ? String(j.form.planned_charges_gbp) : "",
            driver_id: j.form?.driver_id ? String(j.form.driver_id) : "",
            vehicle_id: j.form?.vehicle_id ? String(j.form.vehicle_id) : "",
            trailer_id: j.form?.trailer_id ? String(j.form.trailer_id) : "",
            loading_done_time: j.timing?.loadingDoneTime || "",
            delivery_arrival_time: j.timing?.calculatedArrival || "",
            delivery_departure_time: j.timing?.calculatedUnloadEnd || "",
            loading_duration_mins: j.timing?.loadingDurationMins ? String(j.timing.loadingDurationMins) : "90",
            unloading_duration_mins: j.timing?.unloadingDurationMins ? String(j.timing.unloadingDurationMins) : "90"
          });
          if (!j.form?.route_id && j.route?.distanceKm) {
            setRouteEstimate({
              distanceKm: Number(j.route.distanceKm),
              distanceMiles: Number(j.route.distanceMiles || j.route.distanceKm * 0.621371),
              legs: j.route.legs || null,
              firstLegMins: j.route.legs?.[0]?.mins,
              durationMins: j.route.etaHours ? Math.round(Number(j.route.etaHours) * 60) : null,
              standardEtaHours: j.route.etaHours || null,
              source: "saved-estimate"
            });
          }
          setClosedStatus(["completed", "cancelled", "failed"].includes(j.status) ? j.status : "");
          setGoods(goodsOfJob(j));
          setStops(stopsOfJob(j));
        } else if (redeliverJob) {
          // Goods refused on an earlier job, booked again: same goods, client and place.
          const { data: old } = await getJobById(redeliverJob);
          const line = old.goods?.find(item => String(item.id) === redeliverGoods);
          if (line) {
            const place = line.unloadPoint === "drop-1" ? old.route?.dropAddress : old.stops?.find(stop => String(stop.id) === line.unloadPoint)?.address;
            const sameClient = !line.clientName;
            setFields(prev => ({
              ...prev, customer_id: String((sameClient ? old.form?.customer_id : line.customerId) || ""), client_name: line.client === "—" ? "" : line.client,
              pickup_address: oneLine(fdRes.data.yardAddress || old.route?.pickupAddress), drop_address: oneLine(place), reference: old.load?.reference !== "—" ? old.load?.reference || "" : ""
            }));
            setGoods([{ ...newGoodsLine(), description: line.description, pallets: line.pallets, weightKg: line.weightKg }]);
          }
        }
      } catch {
        setLoadErr("Could not load form data. Please go back and try again.");
      } finally {
        setLoading(false);
      }
    }
    init();
  }, [id, isEdit, redeliverJob, redeliverGoods]);

  function clearRouteEstimate() {
    estimateRun.current += 1;
    setEstimateBusy(false);
    setEstimateErr("");
    setRouteEstimate(null);
  }

  function set(key, value) {
    if (["pickup_address", "drop_address", "route_id"].includes(key)) clearRouteEstimate();
    setFieldErrors(prev => ({ ...prev, [key]: "" }));
    setFields(prev => ({ ...prev, [key]: value }));
  }

  function updateStop(index, patch, shouldClearRoute = false) {
    if (shouldClearRoute) clearRouteEstimate();
    setStops(prev => prev.map((s, idx) => idx === index ? { ...s, ...patch } : s));
  }

  const backToYard = stops.some(isReturn);
  function toggleYard() {
    clearRouteEstimate();
    if (backToYard) return removeStop(stops.find(isReturn).uid);
    setStops(prev => [...prev, newStop({ stop_type: "return", address: oneLine(formData.yardAddress || fields.pickup_address) })]);
  }
  function addStop() {
    clearRouteEstimate();
    setStops(prev => [...prev.filter(stop => !isReturn(stop)), newStop(), ...prev.filter(isReturn)]);
  }
  function removeStop(uid) {
    clearRouteEstimate();
    const left = stops.filter(stop => stop.uid !== uid);
    setStops(left);
    // Goods of a removed stop go back to the collection or Stop 1.
    const order = ["pickup", "drop-1", ...left.map(stop => stop.uid)];
    setGoods(prev => prev.map(line => {
      const load = line.load === uid ? "pickup" : line.load;
      const unload = line.unload === uid ? order[order.indexOf(load) + 1] || "drop-1" : line.unload;
      return order.indexOf(unload) > order.indexOf(load) ? { ...line, load, unload } : { ...line, load: "pickup", unload };
    }));
  }
  const places = [
    { key: "pickup", label: "Collection", address: fields.pickup_address, kind: "pickup" },
    { key: "drop-1", label: "Stop 1", address: fields.drop_address, kind: "drop" },
    ...stops.map((stop, index) => ({ key: stop.uid, label: isReturn(stop) ? "Our Yard" : `Stop ${index + 2}`, address: stop.address, kind: isReturn(stop) ? "return" : "drop" }))
  ];
  // Priced goods lines add up to the freight; without prices the freight box is typed.
  const pricedGoods = goods.some(line => line.price !== "");
  const freightText = pricedGoods ? goods.reduce((sum, line) => sum + Number(line.price || 0), 0).toFixed(2) : fields.freight_amount;
  const goodsClients = new Set([fields.client_name, ...goods.map(line => line.client_name)].map(name => name.trim().toLowerCase()).filter(Boolean));

  function handleCustomerChange(customerId) {
    const customer = formData.customers.find(c => String(c.id) === customerId);
    const pickupOptions = customer ? addressLines(customer.saved_pickup_addresses || customer.address) : [];
    const dropOptions = customer ? addressLines(customer.saved_drop_addresses) : [];
    setFields(prev => ({
      ...prev,
      customer_id: customerId,
      client_name: customer ? customer.company_name : "",
      client_phone: customer ? customer.phone || "" : prev.client_phone,
      pickup_address: customer ? pickupOptions[0] || prev.pickup_address : prev.pickup_address,
      drop_address: customer ? dropOptions[0] || prev.drop_address : prev.drop_address
    }));
    setRouteEstimate(null);
    setEstimateErr("");
    setFieldErrors(prev => ({ ...prev, client_name: "", pickup_address: "", drop_address: "" }));
  }

  function handleRouteChange(routeId) {
    const route = formData.routes.find(r => String(r.id) === routeId);
    setFields(prev => {
      const routeStartTime = prev.loading_done_time || prev.planned_departure;
      return {
        ...prev,
        route_id: routeId,
        pickup_address: route ? route.origin_hub : prev.pickup_address,
        drop_address: route ? route.destination_hub : prev.drop_address
      };
    });
    setRouteEstimate(null);
    setEstimateErr("");
    if (route) setFieldErrors(prev => ({ ...prev, pickup_address: "", drop_address: "" }));
  }

  // The collection departure follows the arrival plus the loading minutes, until somebody types it.
  const departureTyped = useRef(isEdit);
  const leaveAfter = (arrival, minutes) => arrival && Number(minutes) >= 0 ? ukAddMinutes(arrival, Number(minutes || 90)) : "";
  function handleArrivalChange(value) {
    setFields(prev => ({ ...prev, planned_departure: value, loading_done_time: departureTyped.current ? prev.loading_done_time : leaveAfter(value, prev.loading_duration_mins) }));
    setFieldErrors(prev => ({ ...prev, planned_departure: "", loading_done_time: "" }));
  }
  function handleDepartureChange(value) {
    departureTyped.current = Boolean(value);
    set("loading_done_time", value);
  }
  function handleLoadingMins(value) {
    set("loading_duration_mins", value);
    if (!departureTyped.current) setFields(prev => ({ ...prev, loading_done_time: leaveAfter(prev.planned_departure, value) }));
  }

  // Everything that stays the same for a regular client; the times, reference and load ID are new every time.
  async function copyLastJob() {
    setCopying(true);
    try {
      const { data } = await getLastJobOfClient({ customer_id: fields.customer_id || undefined, client_name: fields.client_name.trim() });
      if (!data.id) return toast(`No earlier job found for ${fields.client_name.trim()}.`, "warning");
      const { data: job } = await getJobById(data.id);
      clearRouteEstimate();
      setFields(prev => ({
        ...prev, route_id: "", pickup_address: oneLine(job.route?.pickupAddress), drop_address: oneLine(job.route?.dropAddress), freight_amount: amountText(job.load?.freight),
        planned_charges_gbp: job.form?.planned_charges_gbp != null ? String(job.form.planned_charges_gbp) : "",
        loading_duration_mins: String(job.timing?.loadingDurationMins || 90), unloading_duration_mins: String(job.timing?.unloadingDurationMins || 90),
        delivery_arrival_time: "", delivery_departure_time: "",
        loading_done_time: departureTyped.current ? prev.loading_done_time : leaveAfter(prev.planned_departure, job.timing?.loadingDurationMins || 90)
      }));
      setStops(stopsOfJob(job, true));
      setGoods(goodsOfJob(job, true));
      setFieldErrors({});
      toast(`Copied from job ${data.code}. Check the prices and enter the collection time.`, "success");
    } catch (err) {
      toast(apiErrorMessage(err, "The last job could not be copied."), "danger");
    } finally {
      setCopying(false);
    }
    return undefined;
  }

  const selectedRoute = useMemo(
    () => formData.routes.find(r => String(r.id) === fields.route_id),
    [fields.route_id, formData.routes]
  );
  const selectedCustomer = useMemo(
    () => formData.customers.find(c => String(c.id) === fields.customer_id),
    [fields.customer_id, formData.customers]
  );
  const pickupOptions = useMemo(() => {
    if (!selectedCustomer) return [];
    return addressLines(selectedCustomer.saved_pickup_addresses || selectedCustomer.address);
  }, [selectedCustomer]);
  const dropOptions = useMemo(() => {
    if (!selectedCustomer) return [];
    return addressLines(selectedCustomer.saved_drop_addresses);
  }, [selectedCustomer]);

  const validStops = stops.filter(s => s.address.trim()).map(stop => ({ ...stop, work: workAt(stop.uid, goods) }));
  const dropWork = workAt("drop-1", goods);
  const loadingMins = nonNegative(ukMinutes(fields.planned_departure, fields.loading_done_time)) ?? Number(fields.loading_duration_mins || 90);
  // Typed times at Stop 1 give the unloading minutes, except where goods are loaded there too.
  const typedUnloading = ["both", "load"].includes(dropWork) ? null : nonNegative(ukMinutes(fields.delivery_arrival_time, fields.delivery_departure_time));
  const unloadingMins = typedUnloading ?? Number(fields.unloading_duration_mins || 90);
  const dropMins = workMins(dropWork, unloadingMins, loadingMins);
  // Without a collection departure time the truck leaves once loading is done, so loading time is added.
  const routeStartTime = fields.loading_done_time || (fields.planned_departure ? ukAddMinutes(fields.planned_departure, loadingMins) : "");
  const firstLegMins = routeEstimate?.firstLegMins ?? (!validStops.length ? (routeEstimate?.durationMins ?? (selectedRoute ? Number(selectedRoute.standard_eta_hours) * 60 : null)) : null);
  const etaPreview = firstLegMins == null ? '' : ukAddMinutes(routeStartTime, firstLegMins);

  const distanceKm = routeEstimate?.distanceKm ?? (selectedRoute ? Number(selectedRoute.distance_km) : null);
  const distanceMiles = routeEstimate?.distanceMiles || (selectedRoute ? selectedRoute.distance_km * 0.621371 : null);

  const timingCalc = useMemo(
    () => calcTiming(fields.loading_done_time, firstLegMins, loadingMins, dropMins),
    [fields.loading_done_time, firstLegMins, loadingMins, dropMins]
  );
  const manualDeliveryMins = ukMinutes(fields.delivery_arrival_time, fields.delivery_departure_time);
  const hasManualDeliveryTimes = manualDeliveryMins != null && manualDeliveryMins >= 0;
  const estimatedTravelMins = routeEstimate?.durationMins || (selectedRoute?.standard_eta_hours
    ? Math.round(Number(selectedRoute.standard_eta_hours) * 60)
    : null);
  const manualTravelMins = ukMinutes(fields.loading_done_time, fields.delivery_arrival_time);
  const manualUnloadingMins = manualDeliveryMins;
  // Delivery departure when left blank: the delivery arrival the user typed plus unloading time; only
  // without a typed arrival does it come from the route estimate. Used for the total, the summary and the save.
  const deliveryDepartureAuto = fields.delivery_departure_time
    || (fields.delivery_arrival_time ? ukAddMinutes(fields.delivery_arrival_time, dropMins) : '')
    || (timingCalc?.unloadEnd ? ukNow(timingCalc.unloadEnd) : '');
  const timedStop = stop => timedStops.find(item => item.uid === stop.uid);
  const timedStops = fillStopTimes(validStops, deliveryDepartureAuto, routeEstimate?.legs, unloadingMins, loadingMins);
  const lastDeparture = plannedJobEnd(timedStops, deliveryDepartureAuto, unloadingMins, loadingMins);
  const estimatedTotalMins = ukMinutes(fields.planned_departure, lastDeparture);

  // Same fallback as the saved job: travel + loading + unloading when the schedule is not complete yet.
  const fallbackTotalMins = estimatedTravelMins != null ? loadingMins + estimatedTravelMins + dropMins : null;
  const selectedVehicleMpg = (formData?.vehicles || []).find(v => String(v.id) === String(fields.vehicle_id))?.fuel_mpg ?? null;
  const costCalc = useMemo(
    () => estimateJobCost({
      distanceKm, plannedMins: nonNegative(estimatedTotalMins), fallbackMins: fallbackTotalMins, settings: sysSettings,
      vehicleMpg: selectedVehicleMpg, plannedCharges: fields.planned_charges_gbp
    }),
    [distanceKm, estimatedTotalMins, fallbackTotalMins, sysSettings, selectedVehicleMpg, fields.planned_charges_gbp]
  );

  // A delivery much later than the route needs usually means a wrong date; the extra hours are costed.
  const extraWaitMins = fields.delivery_arrival_time && manualTravelMins != null && timingCalc?.travelMins != null
    ? manualTravelMins - timingCalc.travelMins
    : null;
  const lateDeliveryWarning = extraWaitMins != null && extraWaitMins > 24 * 60
    ? `Delivery arrival is ${describeGap(extraWaitMins)} later than the route needs (${fmtMins(timingCalc.travelMins)}). Driver and truck time is costed for every hour, so check the delivery date.`
    : "";

  const freightValue = parseFloat(freightText) || 0;
  // A warning only: the job can still be saved.
  const creditWarning = (() => {
    const account = selectedCustomer || formData.customers.find(c => c.company_name.trim().toLowerCase() === fields.client_name.trim().toLowerCase());
    if (!account || account.over_limit == null) return "";
    if (account.credit_limit_gbp == null) return account.over_limit ? `${account.company_name} is over their credit limit. Please check with accounts first.` : "";
    const own = isEdit ? 0 : goods.length && pricedGoods ? goods.filter(line => !line.client_name.trim() || line.client_name.trim().toLowerCase() === fields.client_name.trim().toLowerCase()).reduce((sum, line) => sum + Number(line.price || 0), 0) : freightValue;
    if (account.owed_gbp + own <= account.credit_limit_gbp) return "";
    return `${account.company_name} owes ${fmtGBP(account.owed_gbp)}${own ? `, and with this job ${fmtGBP(account.owed_gbp + own)}` : ""}. Their credit limit is ${fmtGBP(account.credit_limit_gbp)}. You can still save the job.`;
  })();
  const profitLoss = costCalc && freightText !== '' ? freightValue - costCalc.totalCost : null;

  async function fetchRouteEstimate() {
    if (!fields.pickup_address.trim() || !fields.drop_address.trim()) {
      throw new Error("Enter pickup and delivery addresses with UK postcodes.");
    }
    const res = await estimateJobRoute({
      pickup_address: fields.pickup_address,
      drop_address: fields.drop_address,
      stops: validStops.map(stop => ({ address: stop.address }))
    });
    return res.data;
  }

  async function calculateRouteEstimate() {
    const run = ++estimateRun.current;   // an answer for addresses that changed meanwhile is dropped
    setEstimateErr("");
    setRouteEstimate(null);
    setEstimateBusy(true);
    try {
      const estimate = await fetchRouteEstimate();
      if (run === estimateRun.current) setRouteEstimate(estimate);
    } catch (err) {
      if (run === estimateRun.current) setEstimateErr(apiErrorMessage(err, "Could not calculate distance from postcodes."));
    } finally {
      if (run === estimateRun.current) setEstimateBusy(false);
    }
  }

  // Miles and times come by themselves shortly after the last address has its postcode.
  const addresses = [fields.pickup_address, fields.drop_address, ...validStops.map(stop => stop.address)];
  const addressKey = addresses.join("|");
  const readyToCalculate = !loading && !closedStatus && !routeEstimate && (!selectedRoute || validStops.length > 0) && addresses.every(hasPostcode);
  useEffect(() => {
    if (!readyToCalculate) return undefined;
    const timer = setTimeout(calculateRouteEstimate, 900);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyToCalculate, addressKey]);

  // Typed times stay when the route is calculated; this empties them, so the suggested ones are used.
  const plainUnloading = Number(fields.unloading_duration_mins || 90);
  const suggestedDeparture = etaPreview ? ukAddMinutes(etaPreview, workMins(dropWork, plainUnloading, loadingMins)) : "";
  const suggestedStops = etaPreview && routeEstimate?.legs
    ? fillStopTimes(validStops.map(stop => ({ ...stop, planned_arrival: "", planned_departure: "" })), suggestedDeparture, routeEstimate.legs, plainUnloading, loadingMins) : [];
  const differs = (typed, suggested) => Boolean(typed && suggested && typed !== suggested);
  const timesDiffer = Boolean(etaPreview) && (differs(fields.delivery_arrival_time, etaPreview) || differs(fields.delivery_departure_time, suggestedDeparture)
    || suggestedStops.some((stop, index) => differs(validStops[index].planned_arrival, stop.planned_arrival) || differs(validStops[index].planned_departure, stop.planned_departure)));
  function suggestTimes() {
    setFields(prev => ({ ...prev, delivery_arrival_time: etaPreview, delivery_departure_time: suggestedDeparture }));
    setStops(prev => prev.map(stop => {
      const next = suggestedStops.find(item => item.uid === stop.uid);
      return next ? { ...stop, planned_arrival: next.planned_arrival, planned_departure: next.planned_departure } : stop;
    }));
  }
  // The last delivery is the last stop that is not the way home.
  const lastDelivery = timedStops.filter(stop => !isReturn(stop)).at(-1)?.planned_arrival || "";

  async function saveClosed(e) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await updateJob(id, { reference: fields.reference, load_id: fields.load_id, dispatcher_notes: fields.dispatcher_notes });
      navigate(`/admin/jobs/${id}`);
    } catch (err) {
      formErrors.showServer(err, "Could not save the job.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const validationErrors = validateJobForm(fields, stops, goods);
    if (Object.keys(validationErrors).length > 0) {
      formErrors.show(validationErrors);
      return;
    }
    formErrors.reset();

    if (lateDeliveryWarning) {
      const ok = await confirmDialog({
        title: "Check the Delivery Date",
        message: `${lateDeliveryWarning}${costCalc ? ` Estimated cost with these times: ${fmtGBP(costCalc.totalCost)}.` : ""}`,
        confirmLabel: "Save Anyway",
        cancelLabel: "Fix the Date"
      });
      if (!ok) {
        formErrors.focusField("delivery_arrival_time");
        return;
      }
    }

    setSubmitting(true);

    let submitRouteEstimate = routeEstimate;
    // The route service being down must not stop the job being saved. It is saved without a road
    // distance and the server fills it in from the postcodes once the service answers again.
    let routeEstimateFailed = "";
    if (!submitRouteEstimate && (!selectedRoute || validStops.length > 0)) {
      try {
        submitRouteEstimate = await fetchRouteEstimate();
        setRouteEstimate(submitRouteEstimate);
      } catch (err) {
        routeEstimateFailed = err?.response?.status === 400 ? apiErrorMessage(err, "Check the postcodes.") : "The route service did not answer. Open Edit and save again later.";
      }
    }

    const submitDistanceMiles = submitRouteEstimate?.distanceMiles || distanceMiles;
    const submitTravelMins = submitRouteEstimate?.durationMins || estimatedTravelMins;
    const submitTimingCalc = submitRouteEstimate && fields.loading_done_time
      ? calcTiming(fields.loading_done_time, submitRouteEstimate.firstLegMins ?? (!validStops.length ? submitTravelMins : null), loadingMins, dropMins)
      : timingCalc;
    const submitTotalMins = estimatedTotalMins;
    const calcArrivalStr = fields.delivery_arrival_time || (submitTimingCalc?.arrival
      ? ukNow(submitTimingCalc.arrival)
      : null);
    const calcUnloadEndStr = fields.delivery_departure_time
      || (fields.delivery_arrival_time ? ukAddMinutes(fields.delivery_arrival_time, dropMins) : null)
      || (submitTimingCalc?.unloadEnd ? ukNow(submitTimingCalc.unloadEnd) : null);

    const payload = {
      customer_id: fields.customer_id ? Number(fields.customer_id) : null,
      client_name: fields.client_name || null,
      client_phone: fields.client_phone || null,
      route_id: fields.route_id ? Number(fields.route_id) : null,
      pickup_address: fields.pickup_address || null,
      drop_address: fields.drop_address || null,
      planned_departure: fields.planned_departure || null,
      reference: fields.reference || null,
      load_id: fields.load_id || null,
      dock_window: fields.dock_window.trim() || null,
      dispatcher_notes: fields.dispatcher_notes.trim() || null,
      load_type: "general",
      goods: goods.map(line => {
        const { pallets, weightKg } = amountsOf(line);
        const point = key => key.startsWith("s") ? `stop-${validStops.findIndex(stop => stop.uid === key)}` : key;
        return {
          id: line.id, description: line.description.trim(), pallets, weight_kg: weightKg, load_point: point(line.load), unload_point: point(line.unload),
          client_name: line.client_name.trim() || null, price_gbp: line.price === "" ? null : Number(line.price)
        };
      }),
      freight_amount: freightText !== "" ? Number(freightText) : null,
      planned_charges_gbp: fields.planned_charges_gbp === "" ? null : Number(fields.planned_charges_gbp),
      driver_id: fields.driver_id ? Number(fields.driver_id) : null,
      vehicle_id: fields.vehicle_id ? Number(fields.vehicle_id) : null,
      trailer_id: fields.trailer_id ? Number(fields.trailer_id) : null,
      loading_done_time: fields.loading_done_time || null,
      loading_duration_mins: loadingMins,
      unloading_duration_mins: unloadingMins,
      estimated_distance_km: submitRouteEstimate?.distanceKm || null,
      estimated_eta_mins: submitRouteEstimate?.durationMins || null,
      estimated_legs: submitRouteEstimate?.legs || undefined,
      redelivery_of_goods_id: redeliverJob && !isEdit ? Number(redeliverGoods) : undefined,
      calculated_arrival: calcArrivalStr,
      calculated_unload_end: calcUnloadEndStr,
      total_job_duration_mins: submitTotalMins || null,
      stops: validStops.map(s => ({
        id: s.id,
        address: s.address.trim(),
        stop_type: s.stop_type,
        contact_name: s.contact_name || null,
        contact_phone: s.contact_phone || null,
        planned_arrival: s.planned_arrival || null,
        planned_departure: s.planned_departure || null,
        notes: s.notes || null
      }))
    };

    if (routeEstimateFailed) {
      // Leave the distance out: on a new job the server works it out, on an edit it keeps or recalculates it.
      delete payload.estimated_distance_km;
      delete payload.estimated_eta_mins;
    }

    try {
      if (isEdit) {
        await withComplianceOverride(extra => updateJob(id, { ...payload, ...extra }));
        navigate(`/admin/jobs/${id}`);
      } else {
        const res = await withComplianceOverride(extra => createJob({ ...payload, ...extra }));
        navigate(`/admin/jobs/${res.data.job.id}`);
      }
      if (routeEstimateFailed) toast(`Job saved without the road distance. ${routeEstimateFailed}`, "warning");
    } catch (err) {
      formErrors.showServer(err, "Could not save the job.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AdminWorkspaceLayout
      badge="Job Management"
      title={isEdit ? "Edit Job" : "Add Job"}
      description={isEdit ? "" : "Client, route, times and goods. Miles, times and cost are worked out for you."}
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row">
          <button className="af-back-btn" type="button" onClick={() => navigate(isEdit ? `/admin/jobs/${id}` : "/admin/jobs")}>
            ← Back
          </button>
        </div>

        {loadErr && (
          <div className="state-card error" style={{ marginBottom: 20 }}>
            <span className="state-dot error" />
            <div><strong>Load Error</strong><p>{loadErr}</p></div>
          </div>
        )}

        {loading ? (
          <div className="state-card">
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Fetching Form Data</p></div>
          </div>
        ) : closedStatus ? (
          <form className="af-form" onSubmit={saveClosed} noValidate ref={formErrors.formRef}>
            <div className="af-section">
              <p className="af-section-title">This Job Is {asLabel(closedStatus)}</p>
              <p className="af-hint" style={{ margin: "0 0 16px" }}>
                {closedStatus === "completed" ? "Its addresses, times, goods and freight are locked, because they are already used for profit and invoices." : "Set it back to Planned on the Jobs page to change anything else."} The reference, load ID and dispatcher notes can still be corrected.
              </p>
              <div className="af-grid-2">
                <Field label="Reference" error={fieldErrors.reference}>
                  <input className="af-input" type="text" value={fields.reference} name="reference" onChange={e => set("reference", e.target.value)} />
                </Field>
                <Field label="Load ID" error={fieldErrors.load_id}>
                  <input className="af-input" type="text" value={fields.load_id} name="load_id" onChange={e => set("load_id", e.target.value)} />
                </Field>
              </div>
              <Field label="Dispatcher Notes" hint="For the office. Printed on the job sheet." error={fieldErrors.dispatcher_notes}>
                  <textarea className="af-input" rows={3} maxLength={2000} style={{ resize: "vertical" }} placeholder="E.g. Ring the site 30 minutes before arrival" value={fields.dispatcher_notes} name="dispatcher_notes" onChange={e => set("dispatcher_notes", e.target.value)} />
                </Field>
            </div>
            <FormErrorSummary errors={fieldErrors} general={formErrors.general} labels={LABELS} onPick={formErrors.focusField} />
            <div className="af-actions">
              <button type="button" className="header-action-button" onClick={() => navigate(`/admin/jobs/${id}`)}>Cancel</button>
              <button type="submit" className="af-submit-btn" disabled={submitting}>{submitting ? "Saving..." : "Save Changes →"}</button>
            </div>
          </form>
        ) : (
          <form className="af-form job-form" onSubmit={handleSubmit} noValidate ref={formErrors.formRef}>
            <div className="af-section">
              <div className="job-form-client">
                <Field label="Customer Account">
                  <select className="af-select" value={fields.customer_id} onChange={e => handleCustomerChange(e.target.value)}>
                    <option value="">No Account / Enter Manually</option>
                    {formData.customers.map(c => <option key={c.id} value={c.id}>{c.company_name}</option>)}
                  </select>
                </Field>
                <Field label="Client Name" required error={fieldErrors.client_name}>
                  <input className="af-input" type="text" placeholder="E.g. Northline Retail" value={fields.client_name} name="client_name" onChange={e => set("client_name", e.target.value)} />
                </Field>
                {!isEdit && (
                  <button className="header-action-button" type="button" disabled={!fields.client_name.trim() || copying} title="Fills the addresses, goods and prices of this client's last job. You only add the new times." onClick={copyLastJob}>
                    {copying ? "Copying…" : "Copy Last Job"}
                  </button>
                )}
              </div>
              {selectedCustomer && (
                <p className="af-hint job-form-contact">{selectedCustomer.contact_name || "Contact Not Set"} · {selectedCustomer.phone || "Phone Not Set"} · {selectedCustomer.email || "Email Not Set"}</p>
              )}
              {creditWarning && <p className="job-form-credit" role="status">{creditWarning}</p>}
              <div className="job-form-small">
                <Field label="Reference" error={fieldErrors.reference}>
                  <input className="af-input" type="text" placeholder="DE_1056839_1" value={fields.reference} name="reference" onChange={e => set("reference", e.target.value)} />
                </Field>
                <Field label="Load ID" error={fieldErrors.load_id}>
                  <input className="af-input" type="text" placeholder="656-953" value={fields.load_id} name="load_id" onChange={e => set("load_id", e.target.value)} />
                </Field>
                <Field label="Freight (£, excl. VAT)">
                  <input className="af-input" type="number" min="0" step="0.01" placeholder="1800.00" value={freightText} readOnly={pricedGoods} title={pricedGoods ? "Added up from the goods below" : undefined} name="freight_amount" onChange={e => set("freight_amount", e.target.value)} />
                </Field>
                <Field label="Tolls & Charges (£)">
                  <input className="af-input" type="number" min="0" step="0.01" placeholder="ULEZ, Dartford" value={fields.planned_charges_gbp} name="planned_charges_gbp" onChange={e => set("planned_charges_gbp", e.target.value)} />
                </Field>
                <Field label="Loading (Minutes)" error={fieldErrors.loading_duration_mins}>
                  <input className="af-input" type="number" min="15" max="720" step="15" placeholder="90" value={fields.loading_duration_mins} name="loading_duration_mins" onChange={e => handleLoadingMins(e.target.value)} />
                </Field>
                <Field label="Unloading (Minutes)" error={fieldErrors.unloading_duration_mins}>
                  <input className="af-input" type="number" min="15" max="720" step="15" placeholder="90" value={fields.unloading_duration_mins} name="unloading_duration_mins" onChange={e => set("unloading_duration_mins", e.target.value)} />
                </Field>
              </div>
            </div>

            <div className="af-section">
              <div className="job-form-head">
                <p className="af-section-title">Route <small>UK times. Blank delivery times are worked out for you.</small></p>
                <div className="job-stop-tools">
                  <label className="job-yard-tick">
                    <input type="checkbox" checked={backToYard} onChange={toggleYard} /> Come Back to Our Yard
                  </label>
                  <button type="button" className="header-action-button" onClick={addStop}>+ Add Stop</button>
                </div>
              </div>
              <datalist id="job-pickup-addresses">{pickupOptions.map((address, index) => <option key={index} value={address} />)}</datalist>
              <datalist id="job-drop-addresses">{dropOptions.map((address, index) => <option key={index} value={address} />)}</datalist>
              <div className="job-route">
                <div className="job-route-row head" aria-hidden="true"><span /><span>Address with Postcode</span><span>Arrival</span><span>Departure</span><span /></div>
                <RouteRow
                  badge="C" name="Collection" address={fields.pickup_address} addressName="pickup_address" list="job-pickup-addresses" required
                  arrival={fields.planned_departure} arrivalName="planned_departure" departure={fields.loading_done_time} departureName="loading_done_time"
                  errors={[fieldErrors.pickup_address, fieldErrors.planned_departure, fieldErrors.loading_done_time]}
                  onAddress={value => set("pickup_address", value)} onArrival={handleArrivalChange} onDeparture={handleDepartureChange}
                  tags={<GoodsTags goods={goods} place="pickup" />}
                />
                <RouteRow
                  badge="1" name="Delivery" address={fields.drop_address} addressName="drop_address" list="job-drop-addresses" required
                  arrival={fields.delivery_arrival_time} arrivalName="delivery_arrival_time" departure={fields.delivery_departure_time} departureName="delivery_departure_time"
                  autoArrival={etaPreview} autoDeparture={deliveryDepartureAuto}
                  errors={[fieldErrors.drop_address, fieldErrors.delivery_arrival_time, fieldErrors.delivery_departure_time]}
                  onAddress={value => set("drop_address", value)} onArrival={value => set("delivery_arrival_time", value)} onDeparture={value => set("delivery_departure_time", value)}
                  tags={<GoodsTags goods={goods} place="drop-1" always={stops.length > 0} />}
                />
                {stops.map((stop, i) => (
                  <RouteRow
                    key={stop.uid} badge={isReturn(stop) ? "R" : i + 2} name={isReturn(stop) ? "Our yard" : `Stop ${i + 2}`} address={stop.address} list={isReturn(stop) ? undefined : "job-drop-addresses"} required
                    arrival={stop.planned_arrival} departure={stop.planned_departure} autoArrival={timedStop(stop)?.planned_arrival} autoDeparture={timedStop(stop)?.planned_departure}
                    onAddress={value => updateStop(i, { address: value }, true)} onArrival={value => updateStop(i, { planned_arrival: value })} onDeparture={value => updateStop(i, { planned_departure: value })}
                    onRemove={() => removeStop(stop.uid)}
                    tags={isReturn(stop) ? null : <GoodsTags goods={goods} place={stop.uid} always />}
                  />
                ))}
              </div>
              {fieldErrors.stops && <p className="af-field-error" role="alert">{fieldErrors.stops}</p>}

              <div className="job-form-distance">
                <span>Distance <strong>{distanceMiles ? `${Math.round(distanceMiles * 10) / 10} mi` : estimateBusy ? "Working Out…" : "—"}</strong></span>
                <span>ETA <strong>{estimatedTravelMins ? `${fmtMins(estimatedTravelMins)} Travel${routeEstimate?.breakMins ? ` (incl. ${routeEstimate.breakMins} min driver break)` : ""}` : "—"}</strong></span>
                {lastDelivery ? (
                  <>
                    <span>First Delivery <strong>{etaPreview ? formatUkWall(etaPreview) : "—"}</strong></span>
                    <span>Last Delivery <strong>{formatUkWall(lastDelivery)}</strong></span>
                  </>
                ) : <span>Suggested Delivery <strong>{etaPreview ? formatUkWall(etaPreview) : "—"}</strong></span>}
                {routeEstimate?.pickupPostcode && <span className="job-form-postcodes">{[routeEstimate.pickupPostcode, routeEstimate.dropPostcode, ...(routeEstimate.stopPostcodes || [])].filter(Boolean).join(" → ")}</span>}
                <span className="job-form-distance-actions">
                  {timesDiffer && (
                    <button className="header-action-button" type="button" onClick={suggestTimes}>Use Suggested Times</button>
                  )}
                  <button className="header-action-button" type="button" disabled={estimateBusy} onClick={calculateRouteEstimate}>{estimateBusy ? "Calculating…" : validStops.length > 0 ? "Calculate with Stops" : "Calculate"}</button>
                </span>
              </div>
              {estimateErr && <p className="af-field-error" role="alert">{estimateErr}</p>}
              {routeEstimate?.overDailyDrivingLimit && <p className="af-field-error" role="alert">More than 9 hours of driving: plan a second driver or an overnight rest.</p>}

              <GoodsEditor goods={goods} places={places} customers={formData.customers} jobClient={fields.client_name} error={fieldErrors.goods} onChange={next => { setGoods(next); setFieldErrors(prev => ({ ...prev, goods: "" })); }} />
              {goodsClients.size > 1 && (
                <p className="af-hint" style={{ margin: "6px 0 0" }}>
                  {goods.some(line => line.price === "") ? "These goods belong to more than one client: enter a price on every line, so each client gets the right invoice." : "Each client gets their own invoice."}
                </p>
              )}
              {lateDeliveryWarning && (
                <div className="state-card error" role="alert" style={{ marginTop: 12 }}>
                  <span className="state-dot error" />
                  <div><strong>Delivery Date Looks Wrong</strong><p>{lateDeliveryWarning}</p></div>
                </div>
              )}

              {costCalc && (
                <details className="job-form-cost" open>
                  <summary>
                    <span>Total Time <strong>{fmtMins(estimatedTotalMins ?? fallbackTotalMins)}</strong></span>
                    <span>Cost <strong>{fmtGBP(costCalc.totalCost)}</strong></span>
                    <span>Suggested Price <strong>{fmtGBP(costCalc.suggestedPrice)}</strong></span>
                    {freightText !== "" && <span className={profitLoss >= 0 ? "good" : "bad"}>{profitLoss >= 0 ? "Profit" : "Loss"} <strong>{fmtGBP(Math.abs(profitLoss))}</strong></span>}
                    <em className="when-closed">Show the Calculation</em><em className="when-open">Hide the Calculation</em>
                  </summary>
                  <div className="job-economics-grid">
                    <div className="job-economics-row">
                      <span>Fuel ({costCalc.distanceMiles} mi × {fmtGBP(costCalc.fuelCostPerMile)}/mi)</span>
                      <strong>{fmtGBP(costCalc.fuelCost)}</strong>
                    </div>
                    <div className="job-economics-row">
                      <span>Driver ({fmtMins(costCalc.totalMins)} @ £{sysSettings?.driver_rate_per_hour}/hr)</span>
                      <strong>{fmtGBP(costCalc.driverCost)}</strong>
                    </div>
                    <div className="job-economics-row">
                      <span>Truck ({fmtMins(costCalc.totalMins)} @ {fmtGBP(costCalc.fleetCostPerHour)}/hr)</span>
                      <strong>{fmtGBP(costCalc.fleetCost)}</strong>
                    </div>
                    {costCalc.adblueCost > 0 && (
                      <div className="job-economics-row">
                        <span>AdBlue</span>
                        <strong>{fmtGBP(costCalc.adblueCost)}</strong>
                      </div>
                    )}
                    {costCalc.chargesCost > 0 && (
                      <div className="job-economics-row">
                        <span>Tolls & Charges</span>
                        <strong>{fmtGBP(costCalc.chargesCost)}</strong>
                      </div>
                    )}
                    {costCalc.overheadCost > 0 && (
                      <div className="job-economics-row">
                        <span>Overheads ({sysSettings?.overhead_pct}%)</span>
                        <strong>{fmtGBP(costCalc.overheadCost)}</strong>
                      </div>
                    )}
                    <div className="job-economics-row total">
                      <span>Total Cost</span>
                      <strong>{fmtGBP(costCalc.totalCost)}</strong>
                    </div>
                    <div className="job-economics-row suggested">
                      <span>Suggested price (cost + {sysSettings?.margin_pct}% markup)</span>
                      <strong>{fmtGBP(costCalc.suggestedPrice)}</strong>
                    </div>
                    {freightText !== "" && (
                      <div className={`job-economics-row profit ${profitLoss >= 0 ? "profit-pos" : "profit-neg"}`}>
                        <span>Estimated Contribution {profitLoss >= 0 ? "profit" : "loss"}</span>
                        <strong>{profitLoss >= 0 ? "+" : "-"}{fmtGBP(Math.abs(profitLoss))}</strong>
                      </div>
                    )}
                  </div>
                  <p className="job-economics-hint">
                    Estimate uses: fuel £{sysSettings?.fuel_price_per_litre}/L · {costCalc.mpgUsed} MPG{selectedVehicleMpg ? " (this truck)" : ""} · driver £{sysSettings?.driver_rate_per_hour}/hr · fleet {fmtGBP(sysSettings?.fleet_cost_per_hour)}/hr{costCalc.emptyMiles > 0 ? ` · ${costCalc.emptyMiles} empty return miles` : ""}. Tolls and charges are only included when entered above{selectedRoute?.toll_estimate_gbp > 0 ? ` (route toll estimate ${fmtGBP(selectedRoute.toll_estimate_gbp)})` : ""}. Same rules as the saved job.
                  </p>
                </details>
              )}
            </div>

            <div className="af-section">
              <p className="af-section-title">Dock Window and Dispatcher Notes</p>
              <div className="af-grid-2">
                <Field label="Dock Window (Optional)" hint="The time the site takes the truck, e.g. 07:00–09:00" error={fieldErrors.dock_window}>
                  <input className="af-input" type="text" maxLength={80} placeholder="07:00–09:00" value={fields.dock_window} name="dock_window" onChange={e => set("dock_window", e.target.value)} />
                </Field>
                <Field label="Dispatcher Notes" hint="For the office. Printed on the job sheet." error={fieldErrors.dispatcher_notes}>
                  <textarea className="af-input" rows={3} maxLength={2000} style={{ resize: "vertical" }} placeholder="E.g. Ring the site 30 minutes before arrival" value={fields.dispatcher_notes} name="dispatcher_notes" onChange={e => set("dispatcher_notes", e.target.value)} />
                </Field>
              </div>
            </div>

            <FormErrorSummary errors={fieldErrors} general={formErrors.general} labels={LABELS} onPick={formErrors.focusField} />

            <div className="af-actions">
              <button type="button" className="header-action-button" onClick={() => navigate(isEdit ? `/admin/jobs/${id}` : "/admin/jobs")}>
                Cancel
              </button>
              <button type="submit" className="af-submit-btn" disabled={submitting}>
                {submitting ? "Saving..." : isEdit ? "Save Changes →" : "Create Job →"}
              </button>
            </div>
          </form>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
