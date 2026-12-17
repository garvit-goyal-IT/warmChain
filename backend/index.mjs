// WarmChain API - Day 1: post a need, list needs.
// One Lambda function handles every route (simple for a solo hackathon).
// Runtime: Node.js (ES modules). The AWS SDK v3 is already included in the Lambda runtime.

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.TABLE_NEEDS || "WarmChainNeeds";
const URGENCIES = ["low", "medium", "high"];

// Helper: build a JSON response. CORS headers are set on API Gateway, not here.
const reply = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export const handler = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    if (method === "OPTIONS") return reply(200, {}); // preflight safety net

    if (method === "GET" && path === "/needs") {
      return await listNeeds(event.queryStringParameters || {});
    }
    if (method === "POST" && path === "/needs") {
      return await createNeed(JSON.parse(event.body || "{}"));
    }
    return reply(404, { error: "Route not found" });
  } catch (err) {
    console.error("Unhandled error", err); // shows up in CloudWatch Logs
    return reply(500, { error: "Something went wrong" });
  }
};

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
    qtyReserved: 0, // Day 2: increased by reservations
    qtyReceived: 0, // Day 2: increased when shelter confirms receipt
    status: "OPEN",
    createdAt: new Date().toISOString(),
  };

  await db.send(new PutCommand({ TableName: TABLE, Item: need }));
  return reply(201, need);
}

async function listNeeds(query) {
  // Scan reads the whole table. Fine for a demo with sample data;
  // mention in your writeup that a pincode index would replace it at scale.
  const params = { TableName: TABLE };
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