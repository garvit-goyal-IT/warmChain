# WarmChain

**Winter donations, matched fairly.** Shelters post what they need. Donors reserve items. The same blanket is never promised to two people, and a reservation nobody confirms flows back automatically.

Built solo for **WeMakeDevs x AWS Winter Hacks 2026** (Bharat Builds Tour).

- Live app: https://warmchain.amplify.app
- Demo video: 
- All data in the demo is sample data.

## The problem

During cold waves, shelters and donors coordinate through messages and calls. Items get double-promised, offers are forgotten, and nobody knows what is still needed. WarmChain keeps one live list of needs and makes every promise either confirmed or released.

## How it works

1. A **shelter** posts a need: item, quantity, pincode, urgency.
2. A **donor** sees needs sorted by urgency, filters by pincode, and **reserves** a quantity. The items are held for a limited time (30 minutes by default).
3. The donor **confirms** before the timer ends. The shelter gets an email alert.
4. If the donor does not confirm, the hold **expires** and the items return to the list.

## The hard part: never over-claiming

If two donors try to take the last items at the same moment, exactly one must win.

- **Reserve** is one DynamoDB transaction: it increases the need's reserved count only if enough stock remains, and creates the reservation record in the same step. If the condition fails, nothing changes.
- DynamoDB conditions cannot do arithmetic, so the code reads the need first and checks `reserved <= needed - requested`. This is safe because the needed quantity never changes.
- If a transaction is cancelled only because another request touched the same item at that instant, the server retries. A real "stock ran out" answer is sent only when the condition genuinely fails.
- **Confirm** only works on a pending, unexpired reservation, so a double click does nothing.
- **Expiry** only releases items from reservations that are still pending, so it cannot clash with a confirmation.

### Proof

`scripts/race-test.mjs` fires many donors at one need at once.

```
node scripts/race-test.mjs <API URL>            # 4 donors x 3 items, 5 available
node scripts/race-test.mjs <API URL> 30 1       # 30 donors x 1 item, 5 available
```

Result from my run (4 donors each asking for 3 of the 5 available blankets):

```
Created a need for 5 blankets. 4 donors each try to reserve 3 at once...

Donor1   -> REJECTED (409): Someone else just claimed these items. Refresh and try a smaller quantity.
Donor2   -> RESERVED 3
Donor3   -> REJECTED (409): Someone else just claimed these items. Refresh and try a smaller quantity.
Donor4   -> REJECTED (409): Someone else just claimed these items. Refresh and try a smaller quantity.

Finished in 1.5s
Reserved: 1 donor(s), 3 of 5 blankets
Turned away because stock ran out: 3

PASS: no over-claiming.
```

Only one donor could take 3 from a stock of 5, so the other three were turned away instead of being promised items that do not exist.


## Architecture

```
React (Vite) on AWS Amplify
        |
        v
Amazon API Gateway (HTTP API)
        |
        v
AWS Lambda (Node.js) -----> Amazon DynamoDB (needs, reservations)
        ^        |
        |        +--------> Amazon SNS (email on confirmed donation)
        |
Amazon EventBridge Scheduler (every minute: release expired holds)
        |
Amazon CloudWatch Logs (debugging)
```

| AWS service | What it does here |
|---|---|
| Amplify Hosting | Builds and hosts the React app from GitHub |
| API Gateway | Public HTTPS API with CORS |
| Lambda | All business logic (one function) |
| DynamoDB | Two tables: `WarmChainNeeds`, `WarmChainReservations`; transactions with conditions |
| EventBridge Scheduler | Runs the expiry job every minute |
| SNS | Email alert when a donation is confirmed |
| CloudWatch | Logs for debugging |

## API

| Method and path | Purpose |
|---|---|
| `GET /needs?pincode=` | List needs, most urgent first |
| `POST /needs` | Post a need |
| `POST /needs/{id}/reserve` | Reserve a quantity (`donorName`, `qty`) |
| `POST /reservations/{id}/confirm` | Confirm a pending reservation |
| `GET /reservations?donorName=` | A donor's reservations |

## Project layout

```
backend/index.mjs     Lambda function (all routes + expiry job)
frontend/             React app (Vite)
scripts/race-test.mjs Concurrency test
AI_USAGE.md           AI tools used
```

## Run the frontend locally

```
cd frontend
npm install
echo 'VITE_API_URL=<your API base URL>' > .env
npm run dev
```

## Honest limits and what I would do next

- Lists use a table scan, which is fine for a demo but would be replaced by an index on pincode at scale.
- Sign-in is a demo name, not real accounts. Production would use Amazon Cognito and shelter verification.
- Matching is by pincode filter and urgency. Real distance-based matching would use Amazon Location Service.
- The API is open for the demo. Production would add authorisation and rate limits.

## AI use

I used Claude (Anthropic) as a coding and learning assistant. Details are in [AI_USAGE.md](AI_USAGE.md).