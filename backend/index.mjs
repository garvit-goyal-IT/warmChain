// WarmChain API - Day 2: needs, race-proof reservations, confirmation, expiry.
// One Lambda handles every route (simple for a solo hackathon).
// Runtime: Node.js (ES modules). The AWS SDK v3 is already included in the Lambda runtime.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const NEEDS = process.env.TABLE_NEEDS || "WarmChainNeeds";
const RESERVATIONS = process.env.TABLE_RESERVATIONS || "WarmChainReservations";
// How long a donor has to confirm. Set RESERVATION_MINUTES=1 for a quick demo.
const HOLD_MINUTES = Number(process.env.RESERVATION_MINUTES || 30);
const URGENCIES = ["low", "medium", "high"];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// CORS headers are set on API Gateway, not here.
const reply = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function parseBody(event) {
  try {
    return JSON.parse(event.body || "{}");
  } catch {
    throw new HttpError(400, "Body must be valid JSON");
  }
}

const isCancelled = (err) => err?.name === "TransactionCanceledException";

export const handler = async (event) => {
  try {
    // Scheduled trigger (EventBridge) sends {"task":"expire"}.
    if (event.task === "expire") {
      const released = await releaseExpired();
      console.log(`Released ${released} expired reservation(s)`);
      return { released };
    }

    const method = event.requestContext.http.method;
    const path = event.rawPath;
    const query = event.queryStringParameters || {};

    if (method === "OPTIONS") return reply(200, {}); // preflight safety net

    if (method === "GET" && path === "/needs") return await listNeeds(query);
    if (method === "POST" && path === "/needs")
      return await createNeed(parseBody(event));
    if (method === "GET" && path === "/reservations")
      return await listReservations(query);

    let m = method === "POST" && path.match(/^\/needs\/([^/]+)\/reserve$/);
    if (m) return await reserve(m[1], parseBody(event));

    m = method === "POST" && path.match(/^\/reservations\/([^/]+)\/confirm$/);
    if (m) return await confirm(m[1]);

    return reply(404, { error: "Route not found" });
  } catch (err) {
    if (err instanceof HttpError) return reply(err.status, { error: err.message });
    console.error("Unhandled error", err); // shows up in CloudWatch Logs
    return reply(500, { error: "Something went wrong" });
  }
};

// ---------- Needs ----------

async function createNeed(input) {
  const shelterName = String(input.shelterName || "").trim();
  const item = String(input.item || "").trim();
  const pincode = String(input.pincode || "").trim();
  const urgency = String(input.urgency || "").trim();
  const qtyNeeded = Number(input.qtyNeeded);

  // Never trust the browser: validate everything on the server.
  if (!shelterName || shelterName.length > 80)
    return reply(400, { error: "shelterName is required (max 80 chars)" });
  if (!item || item.length > 80)
    return reply(400, { error: "item is required (max 80 chars)" });
  if (!/^\d{6}$/.test(pincode))
    return reply(400, { error: "pincode must be 6 digits" });
  if (!URGENCIES.includes(urgency))
    return reply(400, { error: "urgency must be low, medium or high" });
  if (!Number.isInteger(qtyNeeded) || qtyNeeded < 1 || qtyNeeded > 10000)
    return reply(400, { error: "qtyNeeded must be a whole number from 1 to 10000" });

  const need = {
    needId: randomUUID(),
    shelterName,
    item,
    pincode,
    urgency,
    qtyNeeded,
    qtyReserved: 0, // items held by donors (pending + confirmed)
    qtyReceived: 0, // items donors have confirmed
    status: "OPEN",
    createdAt: new Date().toISOString(),
  };

  await db.send(new PutCommand({ TableName: NEEDS, Item: need }));
  return reply(201, need);
}

async function listNeeds(query) {
  await releaseExpired(); // give back items from reservations that timed out

  // Scan reads the whole table. Fine for a demo with sample data;
  // mention in your writeup that a pincode index would replace it at scale.
  const params = { TableName: NEEDS };
  if (query.pincode) {
    params.FilterExpression = "pincode = :p";
    params.ExpressionAttributeValues = { ":p": String(query.pincode) };
  }
  const result = await db.send(new ScanCommand(params));
  const rank = { high: 0, medium: 1, low: 2 };
  const needs = (result.Items || []).sort(
    (a, b) =>
      rank[a.urgency] - rank[b.urgency] ||
      b.createdAt.localeCompare(a.createdAt)
  );
  return reply(200, needs);
}

// ---------- Reservations ----------

// THE CORE: reserve `qty` items without ever over-claiming.
async function reserve(needId, input) {
  const donorName = String(input.donorName || "").trim();
  const qty = Number(input.qty);
  if (!donorName || donorName.length > 80)
    return reply(400, { error: "donorName is required (max 80 chars)" });
  if (!Number.isInteger(qty) || qty < 1)
    return reply(400, { error: "qty must be a whole number of at least 1" });

  await releaseExpired(); // free up expired holds first

  const { Item: need } = await db.send(
    new GetCommand({ TableName: NEEDS, Key: { needId } })
  );
  if (!need) return reply(404, { error: "Need not found" });
  if (qty > need.qtyNeeded)
    return reply(400, { error: `This need is only for ${need.qtyNeeded}` });

  const now = new Date();
  const reservation = {
    reservationId: randomUUID(),
    needId,
    item: need.item,
    shelterName: need.shelterName,
    donorName,
    qty,
    status: "PENDING",
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + HOLD_MINUTES * 60 * 1000).toISOString(),
  };

  try {
    // One all-or-nothing transaction:
    //  1) add qty to the need's qtyReserved, BUT ONLY IF enough is still free
    //  2) create the reservation record
    // If two donors race for the last items, DynamoDB lets only one pass the
    // condition. The other transaction is cancelled and nothing changes.
    //
    // DynamoDB conditions can't do arithmetic, so we compute the limit here:
    // "qtyReserved + qty <= qtyNeeded" becomes "qtyReserved <= qtyNeeded - qty".
    // (qtyNeeded never changes, so this is safe.)
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: NEEDS,
              Key: { needId },
              UpdateExpression:
                "SET qtyReserved = if_not_exists(qtyReserved, :zero) + :qty",
              ConditionExpression:
                "attribute_not_exists(qtyReserved) OR qtyReserved <= :limit",
              ExpressionAttributeValues: {
                ":zero": 0,
                ":qty": qty,
                ":limit": need.qtyNeeded - qty,
              },
            },
          },
          {
            Put: {
              TableName: RESERVATIONS,
              Item: reservation,
              ConditionExpression: "attribute_not_exists(reservationId)",
            },
          },
        ],
      })
    );
  } catch (err) {
    if (isCancelled(err))
      return reply(409, {
        error:
          "Someone else just claimed these items. Refresh and try a smaller quantity.",
      });
    throw err;
  }

  return reply(201, reservation);
}

// Donor confirms before the hold runs out.
async function confirm(reservationId) {
  const { Item: r } = await db.send(
    new GetCommand({ TableName: RESERVATIONS, Key: { reservationId } })
  );
  if (!r) return reply(404, { error: "Reservation not found" });

  const nowIso = new Date().toISOString();
  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: RESERVATIONS,
              Key: { reservationId },
              UpdateExpression: "SET #s = :confirmed, confirmedAt = :now",
              // Only a still-pending, not-yet-expired reservation can be confirmed.
              // This also makes a double click harmless.
              ConditionExpression: "#s = :pending AND expiresAt > :now",
              ExpressionAttributeNames: { "#s": "status" },
              ExpressionAttributeValues: {
                ":confirmed": "CONFIRMED",
                ":pending": "PENDING",
                ":now": nowIso,
              },
            },
          },
          {
            Update: {
              TableName: NEEDS,
              Key: { needId: r.needId },
              UpdateExpression:
                "SET qtyReceived = if_not_exists(qtyReceived, :zero) + :qty",
              ExpressionAttributeValues: { ":zero": 0, ":qty": r.qty },
            },
          },
        ],
      })
    );
  } catch (err) {
    if (isCancelled(err))
      return reply(409, {
        error: "This reservation has expired or was already confirmed.",
      });
    throw err;
  }

  return reply(200, { ...r, status: "CONFIRMED", confirmedAt: nowIso });
}

async function listReservations(query) {
  await releaseExpired();

  const params = { TableName: RESERVATIONS };
  if (query.donorName) {
    params.FilterExpression = "donorName = :d";
    params.ExpressionAttributeValues = { ":d": String(query.donorName) };
  }
  const result = await db.send(new ScanCommand(params));
  const items = (result.Items || []).sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
  return reply(200, items);
}

// Give back items held by reservations nobody confirmed in time.
// Runs on a schedule (EventBridge) AND at the start of key requests,
// so the numbers are correct even if the schedule is late.
async function releaseExpired() {
  const nowIso = new Date().toISOString();
  const result = await db.send(
    new ScanCommand({
      TableName: RESERVATIONS,
      FilterExpression: "#s = :pending AND expiresAt < :now",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":pending": "PENDING", ":now": nowIso },
    })
  );

  let released = 0;
  for (const r of result.Items || []) {
    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: RESERVATIONS,
                Key: { reservationId: r.reservationId },
                UpdateExpression: "SET #s = :expired",
                // If it was confirmed or released in the meantime, do nothing.
                ConditionExpression: "#s = :pending",
                ExpressionAttributeNames: { "#s": "status" },
                ExpressionAttributeValues: {
                  ":expired": "EXPIRED",
                  ":pending": "PENDING",
                },
              },
            },
            {
              Update: {
                TableName: NEEDS,
                Key: { needId: r.needId },
                UpdateExpression: "SET qtyReserved = qtyReserved - :qty",
                ExpressionAttributeValues: { ":qty": r.qty },
              },
            },
          ],
        })
      );
      released++;
    } catch (err) {
      if (!isCancelled(err)) throw err; // someone else already handled it
    }
  }
  return released;
}