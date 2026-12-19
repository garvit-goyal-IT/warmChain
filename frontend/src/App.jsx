import { useCallback, useEffect, useState } from "react";
import "./App.css";

// Set in .env (local) and in Amplify environment variables (deployed).
const API = import.meta.env.VITE_API_URL;

const emptyForm = {
  shelterName: "",
  item: "",
  qtyNeeded: "",
  pincode: "",
  urgency: "medium",
};

// Small helper: call the API and turn error responses into exceptions.
async function api(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: options.body ? { "Content-Type": "application/json" } : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

function readName() {
  try {
    return localStorage.getItem("donorName") || "";
  } catch {
    return "";
  }
}
function writeName(value) {
  try {
    localStorage.setItem("donorName", value);
  } catch {
    /* storage can be unavailable; the name just won't be remembered */
  }
}

function countdown(expiresAt, now) {
  const ms = Date.parse(expiresAt) - now;
  if (ms <= 0) return "expiring...";
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} left`;
}

export default function App() {
  const [needs, setNeeds] = useState([]);
  const [reservations, setReservations] = useState([]);
  const [form, setForm] = useState(emptyForm);
  const [filter, setFilter] = useState("");
  const [appliedFilter, setAppliedFilter] = useState("");
  const [nameDraft, setNameDraft] = useState(readName);
  const [donorName, setDonorName] = useState(readName);
  const [qty, setQty] = useState({});
  const [message, setMessage] = useState(null); // { type: "ok" | "error", text }
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(Date.now());

  const loadNeeds = useCallback(async () => {
    try {
      const q = appliedFilter.trim();
      setNeeds(await api(q ? `/needs?pincode=${encodeURIComponent(q)}` : "/needs"));
    } catch (e) {
      setMessage({ type: "error", text: e.message });
    } finally {
      setLoading(false);
    }
  }, [appliedFilter]);

  const loadReservations = useCallback(async () => {
    if (!donorName) return setReservations([]);
    try {
      setReservations(
        await api(`/reservations?donorName=${encodeURIComponent(donorName)}`)
      );
    } catch (e) {
      setMessage({ type: "error", text: e.message });
    }
  }, [donorName]);

  // Refresh every 5 seconds so you can watch numbers change live.
  useEffect(() => {
    loadNeeds();
    loadReservations();
    const id = setInterval(() => {
      loadNeeds();
      loadReservations();
    }, 5000);
    return () => clearInterval(id);
  }, [loadNeeds, loadReservations]);

  // Ticks once a second for the countdown timers.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const set = (key) => (e) => setForm({ ...form, [key]: e.target.value });

  function commitName() {
    const name = nameDraft.trim();
    setDonorName(name);
    writeName(name);
  }

  async function postNeed(e) {
    e.preventDefault();
    try {
      await api("/needs", {
        method: "POST",
        body: JSON.stringify({ ...form, qtyNeeded: Number(form.qtyNeeded) }),
      });
      setForm(emptyForm);
      setMessage({ type: "ok", text: "Need posted." });
      loadNeeds();
    } catch (err) {
      setMessage({ type: "error", text: err.message });
    }
  }

  async function reserve(need) {
    if (!donorName)
      return setMessage({ type: "error", text: "Enter your name first (donor section)." });
    const n = Number(qty[need.needId] || 1);
    try {
      await api(`/needs/${need.needId}/reserve`, {
        method: "POST",
        body: JSON.stringify({ donorName, qty: n }),
      });
      setMessage({
        type: "ok",
        text: `Reserved ${n} x ${need.item}. Confirm it below before the timer runs out.`,
      });
    } catch (err) {
      setMessage({ type: "error", text: err.message });
    }
    loadNeeds();
    loadReservations();
  }

  async function confirm(r) {
    try {
      await api(`/reservations/${r.reservationId}/confirm`, { method: "POST" });
      setMessage({ type: "ok", text: `Thank you! ${r.qty} x ${r.item} confirmed.` });
    } catch (err) {
      setMessage({ type: "error", text: err.message });
    }
    loadNeeds();
    loadReservations();
  }

  // Impact numbers for the banner, worked out from the needs on screen.
  const confirmedItems = needs.reduce((sum, n) => sum + (n.qtyReceived || 0), 0);
  const heldItems = needs.reduce(
    (sum, n) => sum + Math.max(0, (n.qtyReserved || 0) - (n.qtyReceived || 0)),
    0
  );
  const metNeeds = needs.filter((n) => (n.qtyReceived || 0) >= n.qtyNeeded).length;

  return (
    <main className="app">
      <h1>WarmChain</h1>
      <p className="sub">Winter donations, matched fairly. (Demo data only)</p>

      {message && (
        <p className={message.type === "ok" ? "ok" : "error"}>{message.text}</p>
      )}

      <section className="stats">
        <div>
          <b>{confirmedItems}</b>
          <span>items donated</span>
        </div>
        <div>
          <b>{heldItems}</b>
          <span>on hold</span>
        </div>
        <div>
          <b>{metNeeds}</b>
          <span>needs fully met</span>
        </div>
      </section>

      <section className="card">
        <h2>Shelter: post a need</h2>
        <form onSubmit={postNeed}>
          <input placeholder="Shelter name" value={form.shelterName} onChange={set("shelterName")} required />
          <input placeholder="Item (e.g. blankets)" value={form.item} onChange={set("item")} required />
          <input type="number" min="1" placeholder="Quantity" value={form.qtyNeeded} onChange={set("qtyNeeded")} required />
          <input placeholder="Pincode (6 digits)" value={form.pincode} onChange={set("pincode")} required />
          <select value={form.urgency} onChange={set("urgency")}>
            <option value="low">Low urgency</option>
            <option value="medium">Medium urgency</option>
            <option value="high">High urgency</option>
          </select>
          <button type="submit">Post need</button>
        </form>
      </section>

      <section className="card">
        <h2>Donor: needs near you</h2>
        <div className="row">
          <input
            placeholder="Your name (demo donor)"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => e.key === "Enter" && commitName()}
          />
        </div>
        <div className="row spaced">
          <input placeholder="Filter by pincode" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <button onClick={() => setAppliedFilter(filter)}>Search</button>
        </div>
        {loading && <p>Loading...</p>}
        {!loading && needs.length === 0 && <p>No needs found.</p>}
        <ul className="needs">
          {needs.map((n) => {
            const reserved = n.qtyReserved || 0;
            const remaining = n.qtyNeeded - reserved;
            return (
              <li key={n.needId} className={`need ${n.urgency}`}>
                <strong>
                  {remaining > 0
                    ? `${remaining} ${n.item} still needed`
                    : `${n.item}: fully reserved`}
                </strong>
                <span className="meta">
                  {n.shelterName} · {n.pincode} · {n.urgency} urgency
                </span>
                <span className="meta">
                  {reserved} of {n.qtyNeeded} reserved · {n.qtyReceived || 0} confirmed
                </span>
                {remaining > 0 && (
                  <div className="actions">
                    <input
                      type="number"
                      min="1"
                      max={remaining}
                      value={qty[n.needId] ?? 1}
                      onChange={(e) => setQty({ ...qty, [n.needId]: e.target.value })}
                    />
                    <button onClick={() => reserve(n)}>Reserve</button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {donorName && (
        <section className="card">
          <h2>My reservations ({donorName})</h2>
          {reservations.length === 0 && <p>No reservations yet.</p>}
          <ul className="needs">
            {reservations.map((r) => (
              <li key={r.reservationId} className={`res ${r.status.toLowerCase()}`}>
                <strong>
                  {r.qty} x {r.item}
                </strong>
                <span className="meta">
                  {r.shelterName} ·{" "}
                  <span className="badge">{r.status}</span>
                  {r.status === "PENDING" && <> · {countdown(r.expiresAt, now)}</>}
                </span>
                {r.status === "PENDING" && (
                  <div className="actions">
                    <button onClick={() => confirm(r)}>Confirm donation</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}