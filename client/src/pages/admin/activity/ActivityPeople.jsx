import { useCallback, useEffect, useState } from "react";
import { getActivityPeople, getActivityPerson, getActivityReport } from "../../../api/adminApi";
import { subscribeActivity } from "../../../api/realtime";
import { StateNotice } from "../../../components/StateNotice";
import { apiErrorMessage } from "../../../utils/apiError";
import { ukNow } from "../../../utils/ukJobTime";
import { ActivityRow } from "./ActivityRow";
import { duration } from "./activityWords";

const DAY_LABEL = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
const DAYS = 30;
const DAY_ENTRIES = 1000;
const today = () => ukNow().slice(0, 10);
const dayName = (day) => (day === today() ? "Today" : DAY_LABEL.format(new Date(`${day}T00:00:00Z`)));
const count = (number, word) => `${number.toLocaleString("en-GB")} ${word}${number === 1 ? "" : "s"}`;
const activeTime = (minutes) => (minutes == null ? "—" : minutes === 0 ? "0 min" : duration(minutes));
const ACCESS = { off: "Access Off", deleted: "Deleted", pending: "Pending Review" };

// Loads again after a new entry and once a minute, so "Online" and the active time stay right.
function useFresh(load) {
  useEffect(() => {
    load();
    let timer = null;
    const stop = subscribeActivity(() => { window.clearTimeout(timer); timer = window.setTimeout(load, 700); });
    const everyMinute = window.setInterval(load, 60000);
    return () => { window.clearTimeout(timer); window.clearInterval(everyMinute); stop(); };
  }, [load]);
}

function Status({ person }) {
  if (person.access !== "on") return <span className="act-state">{ACCESS[person.access]}</span>;
  if (person.online) return <span className="act-state active">Online</span>;
  return <span className="act-state">{person.lastLogin ? "Offline" : "Never Signed In"}</span>;
}

// The link is a condition of the free city data (CC BY 4.0).
export const CityNote = () => <>The city is an estimate from the network address. <a href="https://db-ip.com/" target="_blank" rel="noreferrer">IP Geolocation by DB-IP</a></>;

export function ActivityPeople({ onOpen }) {
  const [people, setPeople] = useState(null);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const load = useCallback(() => getActivityPeople()
    .then(({ data }) => { setPeople(data.people); setError(""); })
    .catch((err) => setError(apiErrorMessage(err, "The people could not be loaded."))), []);
  useFresh(load);

  const words = search.trim().toLowerCase();
  const shown = (people || []).filter((person) => `${person.name} ${person.email} ${person.role} ${person.jobTitle}`.toLowerCase().includes(words));
  return (
    <>
      <section className="act-filters" aria-label="Search">
        <input type="search" className="act-search" value={search} placeholder="Search a name or email" aria-label="Search" onChange={(e) => setSearch(e.target.value)} />
      </section>
      <StateNotice loading={!people && !error} error={error} />
      {people && !error && (
        <section className="act-list">
          {shown.length > 0 && (
            <div className="act-people" role="table" aria-label="People">
              <div className="act-person head" role="row">
                {["Name", "Status", "Last Login", "Active Today", "Actions Today"].map((label) => <span key={label} role="columnheader">{label}</span>)}
                <span aria-hidden="true" />
              </div>
              {shown.map((person) => (
                <div key={person.id} className="act-person" role="row" onClick={() => onOpen(person.id)}>
                  <span role="cell"><button type="button" onClick={(e) => { e.stopPropagation(); onOpen(person.id); }}>{person.name}</button><small>{[person.jobTitle || person.role, person.email].filter(Boolean).join(" · ")}</small></span>
                  <span role="cell" data-label="Status"><Status person={person} /></span>
                  <span role="cell" data-label="Last Login">{person.lastLogin || "—"}</span>
                  <span role="cell" data-label="Active Today">{activeTime(person.activeMinutes)}</span>
                  <span role="cell" data-label="Actions Today">{person.actions.toLocaleString("en-GB")}</span>
                  <span className="act-arrow" aria-hidden="true">›</span>
                </div>
              ))}
            </div>
          )}
          {shown.length === 0 && <p className="act-empty">{words ? "Nobody matches this search." : "Nobody yet."}</p>}
        </section>
      )}
    </>
  );
}

// Everything one person did on one day, from the first sign-in to the last.
function DayStory({ personId, day, stamp }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState(null);
  useEffect(() => {
    let current = true;
    getActivityReport({ person: personId, from: day, to: day, limit: DAY_ENTRIES })
      .then(({ data: next }) => { if (current) { setData(next); setError(""); } })
      .catch((err) => { if (current) setError(apiErrorMessage(err, "This day could not be loaded.")); });
    return () => { current = false; };
  }, [personId, day, stamp]);
  if (error || !data) return <StateNotice loading={!error} error={error} />;
  if (!data.logs.length) return <p className="act-empty">Nothing recorded on this day.</p>;
  return (
    <>
      {data.total > data.logs.length && <p className="act-empty">Only the last {data.logs.length.toLocaleString("en-GB")} entries of this day are shown. The Actions tab has all of them.</p>}
      <ul className="act-story">
        {[...data.logs].reverse().map((log) => <ActivityRow key={log.id} log={log} inDay open={openId === log.id} onToggle={() => setOpenId(openId === log.id ? null : log.id)} />)}
      </ul>
    </>
  );
}

function Login({ login }) {
  const end = login.state === "ended" ? `Signed out ${login.out.slice(-5)}` : login.state === "expired" ? `Ran out, last seen ${login.lastSeen || "—"}` : "Still signed in";
  return (
    <li>
      <strong>{login.in.slice(-5)}</strong>
      <span>{end}</span>
      <span>{login.device || "Unknown device"}</span>
      <span>{login.city ? `${login.city} (approx.)` : "City not known"}</span>
      <span>{login.ipAddress}</span>
      {login.notes.map((note) => <em key={note} className="act-note">{note}</em>)}
    </li>
  );
}

function Day({ item, personId, open, onToggle, stamp }) {
  const first = item.logins[0];
  const cities = [...new Set(item.logins.map((login) => login.city).filter(Boolean))];
  const devices = [...new Set(item.logins.map((login) => login.device).filter(Boolean))];
  const notes = [...new Set(item.logins.flatMap((login) => login.notes))];
  if (item.wrongPasswords >= 3) notes.push(`${item.wrongPasswords} Wrong Passwords`);
  const facts = [
    first ? `First sign-in ${first.in.slice(-5)}${item.logins.length > 1 ? ` · ${item.logins.length} sign-ins` : ""}` : "Signed in earlier",
    devices.join(" and "),
    cities.length ? `${cities.join(" and ")} (approx.)` : ""
  ].filter(Boolean);
  return (
    <li className={`act-item act-day${open ? " open" : ""}`}>
      <button type="button" className="act-day-line" aria-expanded={open} onClick={onToggle}>
        <span className="act-day-name"><strong>{dayName(item.day)}</strong><small>{facts.join(" · ")}</small></span>
        <span className="act-day-notes">{notes.map((note) => <em key={note} className="act-note">{note}</em>)}</span>
        <span className="act-day-number"><small>Active</small>{activeTime(item.activeMinutes)}</span>
        <span className="act-day-number"><small>Actions</small>{item.actions.toLocaleString("en-GB")}</span>
        <span className="act-arrow" aria-hidden="true">›</span>
      </button>
      {open && (
        <div className="act-day-body">
          {item.logins.length > 0 && <><h3>Sign-Ins</h3><ul className="act-logins">{item.logins.map((login) => <Login key={login.id} login={login} />)}</ul></>}
          <h3>What Happened</h3>
          <DayStory personId={personId} day={item.day} stamp={stamp} />
        </div>
      )}
    </li>
  );
}

export function ActivityProfile({ id, onBack }) {
  const [days, setDays] = useState(DAYS);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [openDay, setOpenDay] = useState(null);
  const [stamp, setStamp] = useState(0);
  const load = useCallback(() => getActivityPerson(id, { days })
    .then(({ data: next }) => { setData(next); setError(""); setStamp((now) => now + 1); })
    .catch((err) => setError(apiErrorMessage(err, "The profile could not be loaded."))), [id, days]);
  useFresh(load);

  const person = data?.person;
  return (
    <>
      <div className="act-profile-head">
        <button type="button" className="act-btn" onClick={onBack}>‹ All People</button>
        {person && <div><h2>{person.name}</h2><p>{[person.jobTitle || person.role, person.email, ACCESS[person.access]].filter(Boolean).join(" · ")}</p></div>}
      </div>
      <StateNotice loading={!data && !error} error={error} />
      {data && !error && (
        <section className="act-list">
          <ul>{data.days.map((item) => <Day key={item.day} item={item} personId={id} stamp={stamp} open={openDay === item.day} onToggle={() => setOpenDay(openDay === item.day ? null : item.day)} />)}</ul>
          {data.days.length === 0 && <p className="act-empty">This person has not signed in yet.</p>}
          {data.days.length > 0 && (
            <footer>
              <span>Showing {data.days.length} of {count(data.total, "day")}</span>
              {data.days.length < data.total && <button type="button" className="act-btn" onClick={() => setDays(days + DAYS)}>Show More</button>}
            </footer>
          )}
        </section>
      )}
      <p className="act-small">Active time is an estimate: the time with mouse, keyboard or touch, in steps of 5 minutes. <CityNote /></p>
    </>
  );
}
