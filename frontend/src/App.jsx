import { useEffect, useState } from "react";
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

export default function App() {
  const [needs, setNeeds] = useState([]);
  const [form, setForm] = useState(emptyForm);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  async function loadNeeds(pincode = filter) {
    setLoading(true);
    try {
      const url = pincode ? `${API}/needs?pincode=${pincode}` : `${API}/needs`;
      const res = await fetch(url);
      if (!res.ok) throw new Error("Could not load needs");
      setNeeds(await res.json());
      setError("");
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadNeeds("");
  }, []);

  async function submit(e) {
    e.preventDefault();
    setError("");
    const res = await fetch(`${API}/needs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...form, qtyNeeded: Number(form.qtyNeeded) }),
    });
    const data = await res.json();
    if (!res.ok) return setError(data.error || "Failed to post need");
    setForm(emptyForm);
    loadNeeds();
  }

  const set = (key) => (e) => setForm({ ...form, [key]: e.target.value });

  return (
    <main className="app">
      <h1>WarmChain</h1>
      <p className="sub">Winter donations, matched fairly. (Demo data only)</p>

      {error && <p className="error">{error}</p>}

      <section className="card">
        <h2>Shelter: post a need</h2>
        <form onSubmit={submit}>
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
          <input placeholder="Filter by pincode" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <button onClick={() => loadNeeds(filter)}>Search</button>
        </div>
        {loading && <p>Loading...</p>}
        {!loading && needs.length === 0 && <p>No needs found.</p>}
        <ul className="needs">
          {needs.map((n) => (
            <li key={n.needId} className={`need ${n.urgency}`}>
              <strong>{n.qtyNeeded - n.qtyReserved} {n.item}</strong> still needed
              <span className="meta">
                {n.shelterName} · {n.pincode} · {n.urgency} urgency
              </span>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}