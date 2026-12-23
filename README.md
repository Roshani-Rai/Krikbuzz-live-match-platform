# Krikbuzz Live

A real-time, mobile-first cricket match centre built for the **India AI Open — Round 2**.

Watch an always-live demo match (`demo`) update ball-by-ball in under a second over WebSocket, catch up automatically after network drops without missing a ball, predict the next over for leaderboard points, chat with AI moderation, and ask grounded match questions without hallucinated stats.

---

## Quick Setup (5 Commands)

```bash
cp .env.example .env
# Edit .env and set MONGODB_URI, JWT_SECRET, ADMIN_EMAIL, and GROQ_API_KEY
npm --prefix server install
npm --prefix client install
npm run build
npm start
```

Open `http://localhost:5000`. The server automatically syncs all Mongoose indexes, creates the `demo` match if missing, starts bowling one ball every 2.5 seconds, and serves both the API/WebSocket and the built React client.

Useful extra commands:

- `npm test` — Runs unit, database (`mongodb-memory-server`), WebSocket, AI, and full contract tests.
- `npm run load-test` — Opens 50 WebSocket clients, verifies every ball reaches all 50 in under 1 second, drops 1 client for 5 balls, reconnects, and checks exact replay.

---

## Architecture

```text
  Mobile-first React + Vite Client (/client)
     │  HTTP (REST)                ▲  WebSocket (/ws?matchId=demo&since=<seq>)
     ▼                             │  ball · commentary · leaderboard · chat
┌──────────────────────────────────────────────────────────┐
│  Node.js + Express + ws Server (/server)                 │
│  ├─ Auth & roles (bcrypt + JWT, server-enforced)         │
│  ├─ Ball simulator (always-live "demo", looping cycles)  │
│  ├─ Atomic seq counter (Match.lastSeq + $inc)            │
│  ├─ Predictions & once-only scoring (OverResult lock)    │
│  ├─ Chat (5 msgs/10s rate limit + Groq moderation)       │
│  ├─ Background 1-line commentary (cached + template)     │
│  ├─ Ask the Match (intent classifier + MongoDB aggs)     │
│  └─ Serves built React app from /client/dist             │
└───────────────────────────┬──────────────────────────────┘
                            ▼
                   MongoDB (Mongoose)
   User · Match · Ball · Prediction · OverResult ·
           LeaderboardScore · ChatMessage
```

---

## How Reconnect Replay Works

See [docs/replay.md](./docs/replay.md) for the 5-line summary:

1. Every ball is stored with a strictly increasing `seq` using an atomic `findOneAndUpdate` + `$inc` counter on `Match` and a unique compound index `(matchId, seq)` on `Ball`.
2. When a fan reconnects to `/ws?matchId=demo&since=<lastSeq>`, the server **first registers the socket and buffers incoming live balls**.
3. Next, it reads all balls with `seq > lastSeq` from MongoDB and sends them in order.
4. Then it flushes the buffered live balls, skipping any `seq` already sent, and switches to live mode.
5. No ball is missed, duplicated, or out of order.

---

## How AI Is Grounded

See [docs/ai-grounding.md](./docs/ai-grounding.md) for full details:

- **Ask the Match (`POST /api/matches/:id/ask`):** Groq is **only** used to classify the question into a fixed label (`top_scorer`, `total_runs`, `wickets`, `run_rate`, `last_over`, `best_bowler`, or `unsupported`). It never writes numbers or prose. Our server runs real MongoDB aggregations on the stored balls and formats the answer itself — refusing unsupported or unanswerable questions instead of guessing.
- **Ball-by-Ball Commentary:** Runs strictly in the background after the ball is already saved and broadcast. Groq receives only that single ball's JSON facts (no history/totals to hallucinate), results are cached by ball details across demo loops, and rate limits or errors fall back immediately to a deterministic template line.
- **Chat Moderation (`POST /api/matches/:id/chat`):** Checks text with Groq (2-second timeout) before saving or broadcasting. Abusive messages return `HTTP 422`; LLM errors or timeouts fall back to a banned-words list so chat never crashes.

---

## API Contract

Full contract is in [PROBLEM.md](./PROBLEM.md):

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{ email, password, name }` → `{ token, user }`
- `POST /api/auth/login` `{ email, password }` → `{ token, user }`
- `GET /api/matches` → `{ matches: [...] }`
- `GET /api/matches/:id/balls?since=<seq>` → `{ balls: [...] }`
- `WS /ws?matchId=<id>&since=<seq>` → `ball`, `commentary`, `leaderboard`, and `chat` JSON frames
- `POST /api/matches/:id/predictions` `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`)
- `GET /api/matches/:id/leaderboard` → `{ matchId, leaderboard: [...] }`
- `GET /api/matches/:id/chat` / `POST /api/matches/:id/chat` `{ text }` (`422` abusive, `429` rate limit)
- `POST /api/matches/:id/ask` `{ question }` → `{ answer: "..." }`
- `POST /api/matches/:id/simulate` (admin only: `401` guest, `403` fan)

---

## Assumptions

- "3 points for the next bucket" means the **adjacent** bucket (`0-5` ↔ `6-10` ↔ `11+`). `0-5` vs `11+` scores `0`.
- Because the `demo` match loops forever, every loop increments `cycle`, predictions are scoped per `(matchId, userId, cycle, innings, over)`, and `seq` keeps increasing across cycles.
- The first admin is any account signing up with the email set in `ADMIN_EMAIL`.
- The demo match uses `2` overs per innings so both innings transitions and cycle restarts are easy to watch live.
- Overs are 0-indexed internally (`over: 0` is balls `0.1–0.6`) and displayed as `Over 1` in the UI.
- WebSocket authentication accepts either `Authorization: Bearer <token>` (for scripts/clients) or `?token=<token>` (for browsers).

---

## What Breaks First at 100,000 Fans (and How to Fix It)

| Bottleneck | What breaks first | How to fix it |
| --- | --- | --- |
| **Single WebSocket server** | One Node.js process hits memory/file-descriptor/CPU limits holding 100,000 open TCP sockets and running `JSON.stringify`/send loops. | Run multiple WebSocket server instances behind a load balancer and connect them with **Redis Pub/Sub** (one instance publishes each ball/chat/leaderboard event; every instance fans it out to its local sockets). |
| **Database writes & hot reads** | High fan chat volume, simultaneous prediction submissions before an over locks, and 100,000 reconnecting clients querying `Ball` at once overwhelm a single MongoDB primary. | Use **read replicas** and **Redis caching** for match metadata, leaderboards, and recent balls (replay catch-up from cache before DB). Buffer bursty writes (analytics, non-critical chat/audit logs) through a **message queue** (e.g., BullMQ / Kafka / SQS) and keep unique indexes for strict invariants. |
| **LLM rate limits & latency** | Free/standard Groq API quotas saturate immediately under live chat moderation, Q&A, and ball commentary spikes. | Deduplicate & **cache** commentary by ball details (already implemented) and Q&A intents for the current `seq`. Push moderation and commentary jobs through a **rate-limited background queue** with fast timeouts and template/banned-word fallbacks so spikes never slow the live match feed. |

---

## Deploying on Render (Single Web Service)

This repo includes [render.yaml](./render.yaml) so you can deploy everything as **one** Node web service:

- **Build Command:** `npm --prefix server install --omit=dev && npm --prefix client install --include=dev && npm run build`
- **Start Command:** `npm start`
- **Health Check Path:** `/api/health`
- **Environment Variables:** `MONGODB_URI`, `JWT_SECRET`, `ADMIN_EMAIL`, `GROQ_API_KEY` (set these in Render's dashboard — never commit `.env`).
- **Automatic Migrations:** Every server startup runs `syncIndexes()` across all 7 Mongoose models and runs `ensureDemoMatch()` automatically before listening.
