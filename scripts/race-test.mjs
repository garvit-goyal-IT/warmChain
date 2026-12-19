
const API = (process.argv[2] || "").replace(/\/$/, "");
const DONORS = Number(process.argv[3] || 4);
const PER_DONOR = Number(process.argv[4] || 3);
const AVAILABLE = 5;

if (!API || !Number.isInteger(DONORS) || DONORS < 1 || !Number.isInteger(PER_DONOR) || PER_DONOR < 1) {
  console.error("Usage: node scripts/race-test.mjs <API base URL> [donors] [qtyPerDonor]");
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

// A real app retries when the service says "slow down" (429) or "busy" (503).
async function postWithRetry(path, body) {
  let r;
  for (let attempt = 0; attempt < 4; attempt++) {
    r = await post(path, body);
    if (![429, 502, 503, 504].includes(r.status)) return r;
    await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
  }
  return r;
}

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
console.log(
  `Created a need for ${AVAILABLE} blankets. ${DONORS} donors each try to reserve ${PER_DONOR} at once...\n`
);

const names = Array.from({ length: DONORS }, (_, i) => `Donor${i + 1}`);
const started = Date.now();
const results = await Promise.all(
  names.map((name) =>
    postWithRetry(`/needs/${need.data.needId}/reserve`, { donorName: name, qty: PER_DONOR })
  )
);
const seconds = ((Date.now() - started) / 1000).toFixed(1);

const won = results.filter((r) => r.status === 201).length;
const rejected = results.filter((r) => r.status === 409).length;
const other = results.length - won - rejected;

if (DONORS <= 10) {
  results.forEach((r, i) => {
    console.log(
      `${names[i].padEnd(8)} -> ` +
        (r.status === 201 ? `RESERVED ${PER_DONOR}` : `REJECTED (${r.status}): ${r.data.error}`)
    );
  });
  console.log("");
}

const reserved = won * PER_DONOR;
console.log(`Finished in ${seconds}s`);
console.log(`Reserved: ${won} donor(s), ${reserved} of ${AVAILABLE} blankets`);
console.log(`Turned away because stock ran out: ${rejected}`);
if (other > 0) console.log(`Other responses (errors or throttling): ${other}`);

if (reserved > AVAILABLE) {
  console.log("\nFAIL: over-claimed!");
  process.exit(1);
}
console.log("\nPASS: no over-claiming.");
if (reserved === AVAILABLE && PER_DONOR === 1)
  console.log(`Bonus: all ${AVAILABLE} blankets were given out, none wasted.`);