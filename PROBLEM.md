# Krikbuzz Live — Problem Statement & Requirements

> **Event:** India AI Open — Round 2
> **Submission Deadline:** Sun 27 Dec, 11:59 PM IST (links lock once submitted; GitHub repository link required)

---

## Overview

India watches cricket on its phone. When a match is on, millions of fans open the same screen at the same second: the score must update in under a second for everyone, a fan who loses network must catch up without missing a ball, and the app should feel alive with commentary, predictions and chat.

Build **Krikbuzz Live**: a real-time match centre that any fan would keep open through a match.

---

## Architecture Expected

- **Web client (mobile-first)** with a live scoreboard, ball-by-ball feed, predictions, leaderboard, fan chat and "Ask the match".
- **API** (auth, matches, predictions, chat, ask) and a **WebSocket hub** that fans out every ball to every connected fan.
- **Ball simulator** (you build it) that drives an **always-live demo match** with id `demo`, at least one ball every 3 seconds, looping forever.
- **Persistent storage** for users, balls, predictions and chat.
- **LLM** for commentary, Q&A and moderation (Gemini, Groq, OpenRouter, Bedrock...).

### Suggested Tech Stack (from problem statement)

Any stack is allowed. Suggested: Next.js or React, Node (Express or NestJS) or Python (FastAPI) or Java (Spring Boot), Postgres or MongoDB, `ws` / Socket.IO / native WebSockets, Redis for pub/sub if you scale out.

*(Our chosen stack is documented in [AGENTS.md](./AGENTS.md): Node + Express + `ws` + MongoDB/Mongoose in `/server`, React + Vite in `/client`, Groq LLM.)*

---

## Required API Contract (used by automated evaluation tests)

Authentication uses **Bearer token auth** (`Authorization: Bearer <token>`).

| Endpoint / Channel | Request | Response / Behaviour |
| --- | --- | --- |
| `GET /api/health` | — | `{ "status": "ok" }` |
| `POST /api/auth/signup` | `{ email, password, name }` | `{ "token": "...", "user": { ... } }` |
| `POST /api/auth/login` | `{ email, password }` | `{ "token": "...", "user": { ... } }` |
| `GET /api/matches` | — | List of matches |
| `GET /api/matches/:id/balls?since=<seq>` | Query param `since=<seq>` | `{ "balls": [...] }` — every ball after `seq` |
| `WS /ws?matchId=<id>&since=<seq>` | WebSocket connection | Every ball is a JSON message with `"type": "ball"` and an increasing integer `"seq"`. On reconnect with `since=<seq>`, sends every missed ball in order before live ones. |
| `POST /api/matches/:id/predictions` | `{ innings, over, bucket }` where `bucket` is `0-5`, `6-10`, or `11+` | Creates a prediction (locked once the over starts, one prediction per fan per over) |
| `GET /api/matches/:id/leaderboard` | — | Live prediction leaderboard for the match |
| `POST /api/matches/:id/chat` | `{ text }` | Posts a chat message (rate limit: 5 messages per 10 seconds; AI moderation blocks abuse with **HTTP 422**) |
| `POST /api/matches/:id/ask` | `{ question }` | `{ "answer": "..." }` — grounded only in stored match data |
| `POST /api/matches/:id/simulate` | Admin only | Triggers simulation (requires `admin` role enforced on server) |

---

## Core Requirements

### Mandatory

- **M1 Auth and roles:** Sign up and log in; roles `fan` and `admin` enforced on the server.
- **M2 Live feed:** Every delivery stored with a sequence number; scoreboard with runs, wickets, overs (legal balls only) and run rate, correct to the ball.
- **M3 Realtime:** WebSocket fan-out to every fan of a match within 1 second; a reconnecting client sends its last `seq` and gets every missed ball, in order, before live ones.
- **M4 Predictions:** Before each over, fans predict the runs bucket for the next over (`0-5`, `6-10`, or `11+`). Locked when the over starts, one prediction per fan per over, scored after the over (**10** points for the right bucket, **3** points for the next/adjacent bucket), live leaderboard.
- **M5 Fan chat:** Realtime chat per match, a rate limit (**5 messages per 10 seconds**), and AI moderation that blocks abuse (**HTTP 422**).
- **M6 AI:**
  - **(a)** One line of AI commentary for every ball, generated from the ball data only and never blocking the live feed.
  - **(b)** "Ask the match" answers questions like `"who is the top scorer?"` from your stored data, never inventing a number, and refusing what the data can't answer.
- **M7 Product quality:** Responsive mobile UI, loading, empty and error states, keyboard and screen-reader basics.

### Good to Have

- **G1:** Scale the WebSocket hub across 2 instances with Redis pub/sub.
- **G2:** An AI innings summary with 3 highlights when an innings ends.

### Bonus

- Push notifications for wickets.
- A PWA that works offline for the scorecard.
- Voice "Ask the match".

---

## Evaluation Checklist (Scoring Table)

| Area | What we look for | Points |
| --- | --- | ---: |
| Auth and roles | Secure auth, roles on the server | 10 |
| Live feed and data model | Sequenced balls, replay, correct scorecard | 12 |
| Realtime | Our test: 50 clients on your live link, every ball to every client within 1 s; reconnect replay | 20 |
| Predictions and leaderboard | Locking, scoring, no double predictions | 15 |
| Fan chat | Realtime, rate limit, AI moderation | 10 |
| AI features | Grounded commentary and answers, guardrails | 18 |
| Engineering | Contract tests, unit tests, docs, commits, UX | 15 |
| **Core Total** | | **100** |
| Bonus | Any bonus feature, working live | +30 |

---

## Walkthrough Questions

The walkthrough will ask about:

1. **How a reconnecting fan gets missed balls**
2. **How you stop the AI from inventing stats**
3. **What breaks first at 100,000 fans**
