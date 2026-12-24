# Krikbuzz Live

A real-time, mobile-first cricket match centre built for the **India AI Open — Round 2**.

Watch an always-live demo match (`demo`) update ball-by-ball in under a second over WebSocket, catch up automatically after network drops without missing a ball, scale across 2+ server instances with Redis pub/sub, predict the next over for leaderboard points, chat with AI moderation, read grounded AI commentary and innings summaries, ask match questions by text or voice, view the scorecard offline as an installable PWA, and receive wicket push notifications.

---

## Quick Setup (5 Commands)

```bash
cp .env.example .env
# Edit .env and fill in the environment variables listed below
npm --prefix server install
npm --prefix client install
npm run build
npm start
```

Open `http://localhost:5000`. The server automatically syncs all Mongoose indexes (10 models), creates the `demo` match if missing, starts bowling one ball every 2.5 seconds, and serves both the API/WebSocket and the built React client.

Useful extra commands:

- `npm test` — Runs unit, database (`mongodb-memory-server`), WebSocket, Redis scaling, AI summary, PWA, voice, push, and full contract tests (**67 tests**).
- `npm run load-test` — Opens 50 WebSocket clients, verifies every ball reaches all 50 in under 1 second, drops 1 client for 5 balls, reconnects, and checks exact replay.
- `npm run start:two` — Launches 2 independent server instances locally on ports `3001` and `3002` (uses Redis pub/sub when `REDIS_URL` is set).

---

## Environment Variables

Secrets live **only** in `.env` (gitignored). See [.env.example](./.env.example) for placeholder values:

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGODB_URI` | Yes | MongoDB connection string |
| `JWT_SECRET` | Yes | Secret used to sign/verify Bearer JWT tokens |
| `ADMIN_EMAIL` | Yes | Email assigned the `admin` role on signup |
| `GROQ_API_KEY` | Optional | Groq LLM key for commentary, Ask the Match intent, chat moderation, and innings summary (safe fallbacks when omitted) |
| `REDIS_URL` | Optional | Redis connection string for multi-instance pub/sub, simulator leader lock, and shared chat rate limits (falls back to single-instance mode when blank) |
| `VAPID_PUBLIC_KEY` | Optional | Web Push VAPID public key for wicket notifications |
| `VAPID_PRIVATE_KEY` | Optional | Web Push VAPID private key for wicket notifications |
| `VAPID_SUBJECT` | Optional | Contact URI for Web Push (e.g. `mailto:you@example.com`) |

---

## Architecture

```text
  Installable PWA — React + Vite Client (/client)
     │  HTTP (REST) + Offline Cache     ▲  WebSocket (/ws?matchId=demo&since=<seq>)
     ▼                                  │  ball · commentary · leaderboard · chat · summary
┌────────────────────────────────────────────────────────────────┐
│  Node.js + Express + ws Server (/server)  [1 or 2+ instances]  │
│  ├─ Auth & roles (bcrypt + JWT, server-enforced)               │
│  ├─ Ball simulator (Redis SET NX PX leader lock)               │
│  ├─ Atomic seq counter (Match.lastSeq + $inc)                  │
│  ├─ Predictions & once-only scoring (OverResult lock)          │
│  ├─ Chat (5 msgs/10s Redis/local limit + Groq moderation)      │
│  ├─ Background 1-line commentary (cached + template)           │
│  ├─ Ask the Match (intent classifier + MongoDB aggs)           │
│  ├─ AI innings summary (3 facts + number check + fallback)     │
│  ├─ Wicket Web Push (once per user per wicket, 404/410 prune)  │
│  └─ Serves built React app + sw.js from /client/dist           │
└──────────────┬───────────────────────────────┬─────────────────┘
               ▼                               ▼
      MongoDB (Mongoose)               Redis (optional)
 User · Match · Ball · Prediction ·    Pub/Sub (krikbuzz:events)
 OverResult · LeaderboardScore ·       Leader lock (SET NX PX)
 ChatMessage · InningsSummary ·        Shared chat rate limit
 PushSubscription · WicketPushLog
```

---

## Two-Instance Scaling with Redis (G1)

See [docs/scaling.md](./docs/scaling.md) for the full walkthrough:

- **How pub/sub works:** Whenever a ball, commentary line, chat message, leaderboard update, or innings summary is created, that server publishes it to the Redis channel `krikbuzz:events`. Every running instance subscribes and forwards the event to its own connected WebSocket fans.
- **Simulator leader lock:** Only **one** instance bowls the `demo` match. Instances compete for the Redis key `krikbuzz:simulator:leader` using `SET NX PX` (atomic acquire with TTL expiry) and renew it with a Lua script. If the leader crashes, its lock expires and a standby instance automatically takes over.
- **Shared chat rate limit:** Chat rate-limit counters live in a Redis sorted set (`ZSET`) sliding window so the `5 messages / 10 seconds` cap holds across all instances.
- **Graceful fallback:** If `REDIS_URL` is blank, the app automatically falls back to single-instance local mode.
- **How to run locally:**
  1. Set `REDIS_URL=redis://127.0.0.1:6379` in `.env` (with Redis running).
  2. Run `npm run start:two`.
  3. Open `http://localhost:3001` and `http://localhost:3002` in two browser tabs — logs show one instance as `LEADER` and the other as `STANDBY`, while live events sync across both ports.

---

## How Reconnect Replay Works

See [docs/replay.md](./docs/replay.md) for the 5-line summary:

1. Every ball is stored with a strictly increasing `seq` using an atomic `findOneAndUpdate` + `$inc` counter on `Match` and a unique compound index `(matchId, seq)` on `Ball`.
2. When a fan reconnects to `/ws?matchId=demo&since=<lastSeq>`, the server **first registers the socket and buffers incoming live balls**.
3. Next, it reads all balls with `seq > lastSeq` from MongoDB and sends them in order.
4. Then it flushes the buffered live balls, skipping any `seq` already sent, and switches to live mode.
5. No ball is missed, duplicated, or out of order — even when reconnecting to a **different** instance.

---

## How AI Is Grounded & AI Innings Summary (G2)

See [docs/ai-grounding.md](./docs/ai-grounding.md) for full details:

- **Ask the Match (`POST /api/matches/:id/ask`):** Groq is **only** used to classify the question into a fixed label (`top_scorer`, `total_runs`, `wickets`, `run_rate`, `last_over`, `best_bowler`, or `unsupported`). It never writes numbers or prose. Our server runs real MongoDB aggregations on stored balls and builds the answer itself — refusing unsupported or unanswerable questions.
- **Ball-by-Ball Commentary:** Runs strictly in the background after the ball is saved and broadcast. Groq receives only that single ball's JSON facts, results are cached across demo loops, and rate limits or errors fall back to a template line.
- **AI Innings Summary (`GET /api/matches/:id/summary?innings=N`):** When an innings ends (all overs bowled, all out, or target chased), our server computes the final score, top scorer, best bowler, highest-scoring over, and fours/sixes **in code** from stored balls and picks the top 3 facts. Groq is used **only** to phrase those 3 facts into short, exciting sentences (3s timeout). Our code then checks **every number** in each returned sentence against the numbers in the facts — any sentence with an invented number (or any LLM error/timeout) is replaced with a deterministic template sentence. An atomic unique index on `(matchId, cycle, innings)` guarantees each summary is generated, saved, and broadcast (`{"type":"summary","innings":N,"highlights":[...]}`) exactly once across all instances.
- **Chat Moderation (`POST /api/matches/:id/chat`):** Checks text with Groq (2-second timeout) before saving or broadcasting. Abusive messages return `HTTP 422`; LLM errors or timeouts fall back to a banned-words list.

---

## Bonus Features (How to Try Each)

### 1. Offline-Capable PWA Scorecard
- Includes `manifest.webmanifest` (`name: "Krikbuzz Live"`, `display: "standalone"`), 192px & 512px icons, and a versioned service worker (`sw.js`) built with the exact hashed HTML/JS/CSS asset list. Old caches are deleted on activate.
- Uses **network-first with cache fallback** for `GET /api/matches` and `GET /api/matches/:id/balls` only. Never caches or intercepts WebSocket, auth, or `POST` requests.
- **How to try:** Run `npm run build && npm start` (service worker registers in production builds only). Open `http://localhost:5000` in Chrome/Edge, check **DevTools → Application → Manifest** (click the **Install** icon in the address bar), then toggle **Network → Offline** and reload — you'll see the last saved scorecard with the banner `"You are offline. Showing the last saved scorecard (updated HH:MM)."` and Prediction/Chat/Ask disabled. Turn network back on to reconnect and replay missed balls automatically.

### 2. Voice "Ask the Match"
- Uses the browser Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`) and `speechSynthesis` (frontend-only, calls the existing `POST /api/matches/:id/ask`).
- **How to try:** Open the app in Chrome or Edge, click the microphone button next to **Ask the Match**, allow microphone access, and say *"Who is the top scorer?"*. It shows a pulsing `"Listening…"` state, fills the input, sends the question, and reads the answer aloud (use the speaker icon to mute/unmute). On unsupported browsers the mic button is hidden automatically; denying permission shows a friendly error message.

### 3. Wicket Push Notifications (Web Push)
- Powered by `web-push` with VAPID keys, unique subscriptions per `(userId, endpoint)`, and `WicketPushLog` unique on `(matchId, seq, userId)` so each user receives at most **one** notification per wicket even with 2 instances running. Expired subscriptions returning `404` or `410` are removed automatically.
- **How to try:** Generate keys with `npx --prefix server web-push generate-vapid-keys`, add `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT=mailto:you@example.com` to `.env`, run `npm run build && npm start`, log in on `http://localhost:5000` (or HTTPS), click **Wicket alerts**, allow notifications, and wait for a wicket (`"WICKET! <batter> out, <score>"`). Clicking the notification focuses or opens the app.

---

## API Contract

Full contract is in [PROBLEM.md](./PROBLEM.md):

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{ email, password, name }` → `{ token, user }`
- `POST /api/auth/login` `{ email, password }` → `{ token, user }`
- `GET /api/matches` → `{ matches: [...] }`
- `GET /api/matches/:id/balls?since=<seq>` → `{ balls: [...] }`
- `GET /api/matches/:id/summary?innings=N` → `{ matchId, cycle, innings, highlights, facts, source }` (`404` if none yet)
- `WS /ws?matchId=<id>&since=<seq>` → `ball`, `commentary`, `leaderboard`, `chat`, and `summary` JSON frames
- `POST /api/matches/:id/predictions` `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`)
- `GET /api/matches/:id/leaderboard` → `{ matchId, leaderboard: [...] }`
- `GET /api/matches/:id/chat` / `POST /api/matches/:id/chat` `{ text }` (`422` abusive, `429` rate limit)
- `POST /api/matches/:id/ask` `{ question }` → `{ answer: "..." }`
- `POST /api/matches/:id/simulate` (admin only: `401` guest, `403` fan)
- `GET /api/push/vapid-public-key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe` (subscribe/unsubscribe require login)

---

## Assumptions

- "3 points for the next bucket" means the **adjacent** bucket (`0-5` ↔ `6-10` ↔ `11+`). `0-5` vs `11+` scores `0`.
- Because the `demo` match loops forever, every loop increments `cycle`, predictions and innings summaries are scoped per cycle, and `seq` keeps increasing across cycles.
- The first admin is any account signing up with the email set in `ADMIN_EMAIL`.
- The demo match uses `2` overs per innings so both innings transitions, summaries, and cycle restarts are easy to watch live.
- Overs are 0-indexed internally (`over: 0` is balls `0.1–0.6`) and displayed as `Over 1` in the UI.
- WebSocket authentication accepts either `Authorization: Bearer <token>` (for scripts/clients) or `?token=<token>` (for browsers).

---

## What Breaks First at 100,000 Fans (and How to Fix It)

| Bottleneck | What breaks first | How to fix it |
| --- | --- | --- |
| **Single WebSocket server** | One Node.js process hits memory/file-descriptor/CPU limits holding 100,000 open TCP sockets and running `JSON.stringify`/send loops. | Run multiple WebSocket server instances behind a load balancer and connect them with **Redis Pub/Sub** (implemented in G1 — one instance publishes each event; every instance fans it out to its local sockets). |
| **Database writes & hot reads** | High fan chat volume, simultaneous prediction submissions before an over locks, and 100,000 reconnecting clients querying `Ball` at once overwhelm a single MongoDB primary. | Use **read replicas** and **Redis caching** for match metadata, leaderboards, and recent balls (replay catch-up from cache before DB). Buffer bursty writes (analytics, non-critical chat/audit logs) through a **message queue** (e.g., BullMQ / Kafka / SQS) and keep unique indexes for strict invariants. |
| **LLM rate limits & latency** | Free/standard Groq API quotas saturate immediately under live chat moderation, Q&A, commentary, and summary spikes. | Deduplicate & **cache** commentary by ball details (already implemented) and Q&A intents for the current `seq`. Push moderation, commentary, and summary jobs through a **rate-limited background queue** with fast timeouts and template/banned-word fallbacks so spikes never slow the live match feed. |

---

## Deploying on Render (Single Web Service)

This repo includes [render.yaml](./render.yaml) so you can deploy everything as **one** Node web service:

- **Build Command:** `npm --prefix server install --omit=dev && npm --prefix client install --include=dev && npm run build`
- **Start Command:** `npm start`
- **Health Check Path:** `/api/health`
- **Environment Variables:** `MONGODB_URI`, `JWT_SECRET`, `ADMIN_EMAIL`, `GROQ_API_KEY`, plus optional `REDIS_URL`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (set in Render's dashboard — never commit `.env`).
- **Automatic Migrations:** Every server startup runs `syncIndexes()` across all Mongoose models and runs `ensureDemoMatch()` automatically before listening.
