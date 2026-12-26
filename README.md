# Krikbuzz Live

A real-time cricket match centre built for the India AI Open (Round 2). Fans watch an always-live demo match with ball-by-ball updates, predictions, a leaderboard, fan chat, AI commentary and "Ask the match". The score reaches every connected fan within a second, and a fan who loses network catches up without missing a ball.

- **Live app:** = https://krikbuzz-live-match-platform.onrender.com
- **Repository:** =https://github.com/Roshani-Rai/Krikbuzz-live-match-platform
- **Demo match id:** `demo` (a ball is bowled about every 2.5 to 3 seconds, looping forever)

## What it does

| Area | Feature |
|---|---|
| Auth and roles | Sign up, log in, Google sign-in, forgot and reset password. Roles `fan` and `admin` are enforced on the server. |
| Live feed | Every delivery is stored with a strictly increasing `seq`. Scoreboard shows runs, wickets, overs (legal balls only) and run rate. |
| Realtime | WebSocket fan-out to every fan of a match. A reconnecting client sends its last `seq` and receives every missed ball in order before live ones. |
| Predictions | Fans predict the runs bucket (`0-5`, `6-10`, `11+`) for the next over. Locked when the over starts, one per fan per over, scored once, live leaderboard. |
| Fan chat | Realtime chat per match, a rate limit of 5 messages per 10 seconds, and AI moderation that blocks abuse (HTTP 422). |
| AI commentary | One line per ball generated from that ball's data only. It never blocks the live feed. |
| Ask the match | Answers questions such as "who is the top scorer?" from stored data. The AI never writes numbers, and refuses what the data cannot answer. |
| Product quality | Responsive full-screen dashboard (3 columns on desktop, drawer and bottom tabs on phones), loading, empty and error states, keyboard and screen-reader support, clear connection status (Live, Reconnecting, Offline). |
| Good to have | G1: WebSocket hub across 2 instances with Redis pub/sub. G2: AI innings summary with 3 highlights. |
| Bonus | Offline-capable PWA scorecard, voice "Ask the match", wicket push notifications. |

## Tech stack

- **Client:** React (Vite), mobile-first CSS with design tokens, dark and light themes.
- **Server:** Node.js, Express, `ws` (native WebSockets).
- **Database:** MongoDB Atlas (Mongoose).
- **Redis (optional):** pub/sub between instances, the simulator leader lock and shared chat rate limits. Only used in multi-instance mode.
- **AI:** Groq LLM (fast, free tier) with deterministic fallbacks.
- **Hosting:** Render free plan, **one instance** (one web service serves the API, the WebSocket hub and the built client), kept awake by a free uptime monitor.

## Architecture

```
 Browser (React)
   | HTTPS (REST: auth, matches, predictions, chat, ask)
   | WSS   (live balls, commentary, chat, leaderboard)
   v
 Express + ws server  <---- Redis pub/sub ---->  second instance (optional)
   |        |  \
   |        |   `--> LLM (commentary, moderation, question classifier)
   |        `------> Simulator (bowls a ball every ~2.5 s)
   v
 MongoDB Atlas (users, matches, balls, predictions, chat, summaries, push subscriptions)
```

Flow for one ball: the simulator creates it, the server gets the next `seq` atomically and saves it, the hub broadcasts it to every fan, and then commentary is generated in the background and broadcast as a separate message. Commentary never delays the ball.

## How reconnect replay works

1. A client connects to `/ws?matchId=<id>&since=<seq>` with the last `seq` it saw.
2. The server registers the client and starts **buffering** live balls for it.
3. It reads every ball with `seq > since` from the database, sorted by `seq`, and sends them in order (in batches for long gaps).
4. It then flushes the buffered live balls, skipping any `seq` already sent.
5. Result: no ball is missed, duplicated or out of order. The client also reconnects automatically (backoff, on the browser "online" event and when the tab becomes visible), detects silent drops with a server heartbeat every 5 seconds, and shows Live, Reconnecting or Offline.

**Tiered replay (free-tier friendly):**

- **Tier 1 (`missed <= AUTO_REPLAY_MAX_BALLS`, default `600`):** automatic exact replay in chunks of `200` with a short pause between chunks, no popup, followed by buffered live balls.
- **Tier 2 (`missed > AUTO_REPLAY_MAX_BALLS`):** sends one `snapshot` (`scoreboard`, newest `REPLAY_MAX_BALLS` `balls`, `missed`, `shown`, `oldestAvailableSeq`) and continues live. The popup lets the fan click **Load missed balls** (fetches pages of `200` via `GET /api/matches/:id/balls?after=<seq>&limit=200` with progress, Cancel, and gzip compression) or **Skip**. If retention already removed older balls, the app reports how many are unavailable.
- **Why tiered replay exists:** small outages catch up silently and fast, while returning after hours or days never floods the free server, database, or phone browser with thousands of balls at once. On first load (no `since` or `since=0`), the server sends the newest `REPLAY_MAX_BALLS` balls with no popup.

## How the AI is kept honest

- **Commentary:** generated from the stored ball fields only (runs, extras, wicket, batter, bowler), in the background, cached by ball details, with a template line if the model fails or is slow.
- **Ask the match:** the model only **classifies** the question into a supported type (top scorer, total runs, wickets, run rate, last over, best bowler). Our own code runs the database query and builds the sentence, so the model never states a number. Unsupported or unanswerable questions are refused.
- **Innings summary:** the facts and the 3 highlights are computed in code. The model only rephrases them, and every number in its sentence is checked against the facts. Any mismatch falls back to a template.
- **Moderation:** the model screens chat messages, and a banned-words list takes over if the model fails, so chat never breaks.

## Data model and correctness decisions

- `seq` comes from an atomic counter on the match document (`$inc`), never from counting rows, so deleting old balls can never reuse a number. A unique index on `(matchId, seq)` prevents duplicates.
- Overs count **legal balls only**. A wide still adds a run but does not use up one of the six balls.
- A prediction is protected by a **unique compound index** (match, user, cycle, innings, over), so a double prediction is impossible even if two requests arrive together. Each over is scored exactly once using an atomic update.
- The demo match loops, so each loop has a `cycle` number and predictions are separate for each loop.
- Roles are checked in server middleware, never only in the UI.

## Database retention

The simulator creates tens of thousands of balls a day, so the database cleans up after itself:

- A cleanup job runs shortly after the server starts listening and then every 10 minutes (on one instance only; directly in `SINGLE_INSTANCE` mode). It keeps only balls with `createdAt` within `BALL_RETENTION_HOURS` (default `168` = 7 days), deleting older balls in batches of 500 with a short pause between batches. The newest 50 balls of every match are always kept even if they are older than the window.
- **Compact storage:** commentary is stored in a deduplicated `Commentary` collection keyed by a short hash of the ball details (`commentaryKey` on `Ball`, cached in memory; legacy inline `commentary` is still readable). `Ball` stores short `extraType` codes (`n`/`w`/`nb`/`b`, decoded to API strings) and keeps only two indexes: `(matchId, seq)` unique and `createdAt`.
- It never deletes users, leaderboard totals, or match counters (`lastSeq` is atomic on the match document, so deleting balls never reuses a `seq` number).
- Chat messages expire automatically via TTL index (`CHAT_RETENTION_HOURS`, default `24`). Sent wicket notification dedupe records (`WicketPushLog`) expire automatically via TTL index (`NOTIFICATION_RETENTION_HOURS`, default `48`). Password-reset tokens expire automatically via TTL index on `expiresAt`.
- Scored predictions older than the window are deleted only after points are already saved in the user's leaderboard total. Innings summaries older than the window are deleted while always keeping the latest summary per match.
- Push subscriptions are kept so alerts work even when the tab is closed; a subscription is deleted only on HTTP `404`/`410` or after more than 7 days of inactivity.
- The feed in the browser keeps at most the newest 200 balls rendered at once and offers a "Load older" button for balls still in the database. History paging (`GET /api/matches/:id/balls`) uses gzip/deflate compression, a max page limit of `200`, and a per-user rate limit of `30` requests/minute (`HTTP 429`).
- Admins can check ball count, average ball document size, projected size at the current retention, oldest ball `createdAt`, storage and data size, free-limit percentage, and the last cleanup result with `GET /api/admin/stats`. One warning is logged above `70%` of `DB_SIZE_LIMIT_MB` (default `512`); at `85%`, retention automatically reduces down to a minimum of `24` hours and logs once.

## Run modes: one instance or two

The app has two modes, chosen with the `SINGLE_INSTANCE` environment variable. The startup log prints which one is active.

| Mode | Setting | What it uses | Where I use it |
|---|---|---|---|
| **Single instance** | `SINGLE_INSTANCE=true` | In-process messaging, no Redis, this instance always runs the simulator | The live link on Render (free plan) |
| **Multi instance (G1)** | `SINGLE_INSTANCE=false` and `REDIS_URL` set | Redis pub/sub, a Redis leader lock for the simulator, shared chat rate limits | Local demo with `npm run start:two` |

If `SINGLE_INSTANCE=false` but `REDIS_URL` is missing, the app falls back to single-instance behaviour and logs a warning.

**Why the live link runs one instance:** the hackathon lists two instances as optional (G1). The free hosting plan gives one small server (0.1 CPU, 512 MB), so one stable instance is the safest choice for the realtime test. The two-instance mode is implemented and tested, and I demo it locally.

## Scaling

**G1, two instances:** each instance publishes new balls, chat messages and leaderboard updates to Redis, and every instance sends them to its own connected fans. Only one instance runs the simulator (a Redis lock with expiry that is renewed regularly), and chat rate limits are shared through Redis. Replay still works across instances because it reads from MongoDB, and `seq` is assigned atomically in MongoDB, so two instances can never create the same number.

Run two instances locally (set `SINGLE_INSTANCE=false` and `REDIS_URL` in `.env`):

```
npm run start:two
```

This starts ports 3001 and 3002. Open one browser tab on each, and both receive every ball in the same order.

**Small-server tuning (free plan):** bounded per-client send queues (a slow client is disconnected and replays on reconnect), a cheap `/api/health`, at most one commentary request at a time with a small queue, and a drift-corrected ball timer that never bowls a burst of catch-up balls after a pause.

**What breaks first at 100,000 fans:**

1. **WebSocket connections on one server** (memory, sockets, CPU for fan-out). Fix: many instances behind a load balancer with Redis pub/sub, and send one batched message per tick.
2. **Database writes and reads** during reconnect storms. Fix: cache the latest balls in Redis, serve replay from the cache, use read replicas.
3. **LLM rate limits.** Fix: queue, cache commentary, and use templates when the limit is reached.
4. **Chat volume.** Fix: sharded rooms and a stream such as Redis Streams or Kafka.

## Load test and results

```
npm run load-test:1000 -- <URL> <number-of-clients>
```

It opens many WebSocket clients, waits for 20 balls, and reports connections, balls per client, missing or out-of-order `seq`, and latency (median and 95th percentile).

| Target | Clients | Missing balls | Median latency | 95th percentile |
|---|---|---|---|---|
| Live link | 50 | `<fill in>` | `<fill in>` | `<fill in>` |
| Live link | 1000 | `<fill in>` | `<fill in>` | `<fill in>` |

Replace the placeholders with the numbers you measured. Results are written to `docs/load-test.md`. Free hosting and a home connection limit the test, so these numbers are a floor and not the app's limit.

## Getting started

**Requirements:** Node.js 20 or newer, a MongoDB Atlas database, a Groq API key. Redis is optional.

```
git clone <your-repo-url>
cd <your-repo-folder>
npm install
copy .env.example .env      # Windows (use cp on Mac or Linux), then fill in real values
npm run build
npm start
```

Open `http://localhost:5000`.

To make an admin account, sign up with the email set in `ADMIN_EMAIL`.

### Environment variables

Never commit your real `.env`. Copy `.env.example` and fill in your own values.

| Variable | Purpose |
|---|---|
| `MONGODB_URI` | MongoDB Atlas connection string |
| `JWT_SECRET` | Long random secret for login tokens (must stay fixed) |
| `JWT_EXPIRES_IN` | Token lifetime, default `24h` |
| `ADMIN_EMAIL` | The account with this email becomes admin on signup |
| `GROQ_API_KEY` | LLM for commentary, questions and moderation |
| `SINGLE_INSTANCE` | `true` runs one instance with no Redis (used on Render). `false` enables multi-instance mode and needs `REDIS_URL`. Default is `false`. |
| `REDIS_URL` | Redis connection, only used when `SINGLE_INSTANCE=false` |
| `RENDER_EXTERNAL_URL` | Set automatically by Render, used by the built-in keep-alive ping |
| `GOOGLE_CLIENT_ID` | Google sign-in |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | Email for password reset |
| `APP_URL` | Public address used in reset links |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Web Push for wicket alerts |
| `BALL_RETENTION_HOURS`, `AUTO_REPLAY_MAX_BALLS`, `REPLAY_MAX_BALLS`, `NOTIFICATION_RETENTION_HOURS`, `CHAT_RETENTION_HOURS`, `DB_SIZE_LIMIT_MB` | Retention window (default `168`h / 7 days), auto-replay tier (`600`), snapshot size (`50`), TTLs, and storage limit (`512` MB) |

## API (required contract)

| Method and path | Purpose |
|---|---|
| `GET /api/health` | Returns `{ "status": "ok" }` |
| `POST /api/auth/signup` | `{email, password, name}` |
| `POST /api/auth/login` | `{email, password}` returns `{ "token": "...", "user": {...} }` (Bearer token auth) |
| `GET /api/matches` | List of matches |
| `GET /api/matches/:id/balls?since=<seq>` | `{ "balls": [...] }`, every ball after `seq`, in order |
| `WS /ws?matchId=<id>&since=<seq>` | Live messages with `"type": "ball"` and an increasing `"seq"` |
| `POST /api/matches/:id/predictions` | `{innings, over, bucket}` |
| `GET /api/matches/:id/leaderboard` | Ranked fans |
| `POST /api/matches/:id/chat` | `{text}` |
| `POST /api/matches/:id/ask` | `{question}` returns `{ "answer": "..." }` |
| `POST /api/matches/:id/simulate` | Admin only |

Extra endpoints (additive, they do not change the contract): `POST /api/auth/google`, `POST /api/auth/forgot-password`, `POST /api/auth/reset-password`, `GET /api/auth/me`, `GET /api/matches/:id/summary`, push subscribe and unsubscribe routes, and `GET /api/admin/stats`.

## Testing

```
npm test
```

Tests cover auth and roles, the scorecard maths (wide, no-ball, wicket, over boundary), `seq` uniqueness, replay order, prediction locking, scoring and double predictions, chat rate limit and moderation, AI grounding, retention, and the API contract. Tests use an in-memory MongoDB, so they never touch the real database.

## Deployment (Render, free plan, one instance)

1. Create a **Web Service** from the GitHub repo. Leave **Root Directory** blank and choose the **Free** instance type.
2. Build command: `npm install && npm run build:all`. Start command: `npm start`.
3. Add the environment variables above under **Environment**. Set `NODE_VERSION=20`, `SINGLE_INSTANCE=true`, and do **not** set `REDIS_URL`. After the first deploy, set `APP_URL` to the Render link.
4. In MongoDB Atlas, make sure **Network Access** allows Render (`0.0.0.0/0`).
5. Add the Render link under **Authorized JavaScript origins** in Google Cloud, for Google sign-in.
6. **Keep it awake:** the free plan sleeps after about 15 minutes without traffic, which would pause the simulator. A built-in keep-alive pings `/api/health`, and a free UptimeRobot monitor also calls `https://<your-app>.onrender.com/api/health` every 5 minutes.
7. Check the live link: `/api/health` returns `{"status":"ok"}`, balls arrive on their own, and the app works on a phone using mobile data.

**Live-link caveats:** the free plan has 0.1 CPU and 512 MB RAM, so the app can restart now and then. Reconnect replay and automatic reconnection cover this, so fans do not miss a ball. I ran the large load test locally and only a small one against the live link, to avoid crashing the free service.

## Bonus features

- **Offline PWA:** installable, with the app shell cached and the last scorecard available offline. WebSockets, logins and writes are never cached, so replay still works when the network returns.
- **Voice "Ask the match":** microphone button using the browser speech API, with spoken answers and a mute toggle. It falls back to the text box when speech is not supported.
- **Wicket push notifications:** the bell button subscribes the browser using Web Push. A notification arrives within about a second of a wicket. There is also a "Send test alert" button to check it without waiting. Works in Chrome and Edge when notification permission is allowed.

## Assumptions

- "3 for the next one" in prediction scoring means the bucket adjacent to the correct one.
- The first admin is the email in `ADMIN_EMAIL`.
- The demo match is simulated, so the players, scores and wickets are not real.

## Where AI helped

AI coding tools wrote much of the first version of the code, and I reviewed, tested and fixed it by hand. In the walkthrough I can explain each part.

- **What I checked myself:** reconnect replay (turning the network off and on), `seq` ordering, prediction locking, rate limits and the AI guardrails.
- **What broke and how I fixed it:** `<WRITE 3 REAL EXAMPLES HERE, such as the MongoDB connection blocked by Wi-Fi, a push key copied one character short, and the simulator leader lock expiring>`.
- **Where I did not trust the AI:** every number in AI output is checked against stored data in code.

## Known limitations

- The demo is a simulation with random outcomes.
- The live link runs on a free plan (0.1 CPU, 512 MB) with one instance, so it is not sized for very large crowds. Scaling beyond that needs more instances behind a load balancer, which the Redis mode is built for.
- The free plan can restart or sleep, so a monitor keeps it awake. Short pauses are possible.
- Wicket push depends on the browser allowing notifications.
- Old balls are deleted after the retention window, so very old history is not kept.

## Project structure

```
/client      React app (Vite)
/server      Express API, WebSocket hub, simulator, AI services, jobs
/scripts     Load tests and utilities
/docs        Replay notes, AI grounding, load test results
PROBLEM.md   The hackathon requirements
AGENTS.md    Rules used while building with AI tools
```
