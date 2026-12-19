
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { SNSClient, PublishCommand } from "@aws-sdk/client-sns";
import { randomUUID } from "node:crypto";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sns = new SNSClient({});

const NEEDS = process.env.TABLE_NEEDS || "WarmChainNeeds";
const RESERVATIONS = process.env.TABLE_RESERVATIONS || "WarmChainReservations";

const HOLD_MINUTES = Number(process.env.RESERVATION_MINUTES || 30);

const ALERTS_TOPIC = process.env.ALERTS_TOPIC_ARN;
const URGENCIES = ["low", "medium", "high"];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}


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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isCancelled = (err) => err?.name === "TransactionCanceledException";


function conditionFailed(err) {
  const reasons = err.CancellationReasons;
  if (!Array.isArray(reasons)) return true; 
  return reasons.some((r) => r?.Code === "ConditionalCheckFailed");
}


async function transact(items, attempts = 6) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await db.send(new TransactWriteCommand({ TransactItems: items }));
      return "ok";
    } catch (err) {
      if (!isCancelled(err)) throw err;
      if (conditionFailed(err)) return "conditionFailed";
      await sleep(30 + Math.random() * 120 * attempt);
    }
  }
  return "busy";
}


async function notify(subject, message) {
  if (!ALERTS_TOPIC) return;
  try {
    await sns.send(
      new PublishCommand({
        TopicArn: ALERTS_TOPIC,
        Subject: subject.slice(0, 100),
        Message: message,
      })
    );
  } catch (err) {
    console.error("Notification failed (ignored)", err);
  }
}

export const handler = async (event) => {
  try {

    if (event.task === "expire") {
      const released = await releaseExpired();
      console.log(`Released ${released} expired reservation(s)`);
      return { released };
    }

    const method = event.requestContext.http.method;
    const path = event.rawPath;
    const query = event.queryStringParameters || {};

    if (method === "OPTIONS") return reply(200, {});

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
    qtyReserved: 0, 
    qtyReceived: 0, 
    status: "OPEN",
    createdAt: new Date().toISOString(),
  };

  await db.send(new PutCommand({ TableName: NEEDS, Item: need }));
  return reply(201, need);
}

async function listNeeds(query) {
  await releaseExpired(); // give back items from reservations that timed out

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

async function reserve(needId, input) {
  const donorName = String(input.donorName || "").trim();
  const qty = Number(input.qty);
  if (!donorName || donorName.length > 80)
    return reply(400, { error: "donorName is required (max 80 chars)" });
  if (!Number.isInteger(qty) || qty < 1)
    return reply(400, { error: "qty must be a whole number of at least 1" });

  await releaseExpired(); 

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


  const outcome = await transact([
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
  ]);

  if (outcome === "conditionFailed")
    return reply(409, {
      error:
        "Someone else just claimed these items. Refresh and try a smaller quantity.",
    });
  if (outcome === "busy")
    return reply(503, { error: "Very busy right now. Please try again." });

  return reply(201, reservation);
}


async function confirm(reservationId) {
  const { Item: r } = await db.send(
    new GetCommand({ TableName: RESERVATIONS, Key: { reservationId } })
  );
  if (!r) return reply(404, { error: "Reservation not found" });

  const nowIso = new Date().toISOString();
  const outcome = await transact(
    [
      {
        Update: {
          TableName: RESERVATIONS,
          Key: { reservationId },
          UpdateExpression: "SET #s = :confirmed, confirmedAt = :now",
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
    3
  );

  if (outcome === "conditionFailed")
    return reply(409, {
      error: "This reservation has expired or was already confirmed.",
    });
  if (outcome === "busy")
    return reply(503, { error: "Very busy right now. Please try again." });

  await notify(
    "WarmChain: donation confirmed",
    `${r.donorName} confirmed ${r.qty} x ${r.item} for ${r.shelterName}.`
  );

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
    const outcome = await transact(
      [
        {
          Update: {
            TableName: RESERVATIONS,
            Key: { reservationId: r.reservationId },
            UpdateExpression: "SET #s = :expired",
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
      2
    );
    if (outcome === "ok") released++;
  }
  return released;
}