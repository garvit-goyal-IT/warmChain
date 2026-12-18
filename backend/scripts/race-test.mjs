// Fires several donors at the SAME need at the SAME moment.
// Proves that WarmChain never gives out more items than exist.
//
// Usage:  node scripts/race-test.mjs https://YOUR_API_ID.execute-api.REGION.amazonaws.com

const API = (process.argv[2] || "").replace(/\/$/, "");
if (!API) {
  console.error("Usage: node scripts/race-test.mjs <API base URL>");
  process.exit(1);
}

async function post(path, body) {
  const res = await fetch(API + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const AVAILABLE = 5;
const PER_DONOR = 3;
const donors = ["Asha", "Ravi", "Meera", "Kabir"];

const need = await post("/needs", {
  shelterName: "Race Test Shelter",
  item: "blankets",
  qtyNeeded: AVAILABLE,
  pincode: "110001",
  urgency: "high",
});
if (need.status !== 201) {
  console.error("Could not create the test need:", need);
  process.exit(1);
}
console.log(`Created a need for ${AVAILABLE} blankets. ${donors.length} donors each try to reserve ${PER_DONOR} at once...\n`);

const results = await Promise.all(
  donors.map((name) =>
    post(`/needs/${need.data.needId}/reserve`, { donorName: name, qty: PER_DONOR })
  )
);

results.forEach((r, i) => {
  console.log(
    `${donors[i].padEnd(6)} -> ` +
      (r.status === 201 ? `RESERVED ${PER_DONOR}` : `REJECTED (${r.status}): ${r.data.error}`)
  );
});

const won = results.filter((r) => r.status === 201).length;
console.log(`\n${won} donor(s) succeeded, ${won * PER_DONOR} of ${AVAILABLE} blankets reserved.`);
console.log(won * PER_DONOR <= AVAILABLE ? "PASS: no over-claiming." : "FAIL: over-claimed!");