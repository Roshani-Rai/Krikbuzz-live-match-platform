# PROBLEM.md: Krikbuzz Live (India AI Open, Round 2)

## Overview

India watches cricket on its phone. When a match is on, millions of fans open the same screen at the same second:

- The score must update in under a second for everyone.
- A fan who loses network must catch up without missing a ball.
- The app should feel alive with commentary, predictions and chat.

Build **Krikbuzz Live**: a real-time match centre that any fan would keep open through a match.

## Round 2 rules

- Solo only. No teams.
- Any AI tools are allowed. Be ready to explain where and why in the walkthrough.
- Own work, built in the window. Fresh repo started after the brief unlocked on 21 Dec. Commit history is read.
- Submit: GitHub repo link, live link, and 3 lines on what was built.
- **Deadline: check the timer on the Submit page.** One page said 26 Dec, 11:59 PM; the problem page said 27 Dec, 11:59 PM IST. Treat 26 Dec as the safe deadline. Links lock once submitted.
- Keep the live link up until 31 Jan.
- Walkthrough after submitting: 15-20 minutes, one attempt, camera and mic on.

## Architecture expected

- Web client (mobile-first): live scoreboard, ball-by-ball feed, predictions, leaderboard, fan chat and "Ask the match".
- API (auth, matches, predictions, chat, ask) and a WebSocket hub that fans out every ball to every connected fan.
- A ball simulator (we build it) that drives an always-live demo match with id `demo`: at least one ball every 3 seconds, looping forever.
- Persistent storage for users, balls, predictions and chat.
- An LLM for commentary, Q&A and moderation (Gemini, Groq, OpenRouter, Bedrock, etc.).

## Tech stack

Any. Suggested: Next.js or React, Node (Express or NestJS) or Python (FastAPI) or Java (Spring Boot), Postgres or MongoDB, `ws` / Socket.IO / native WebSockets, Redis for pub/sub if scaling out.

**Our choice:** React (Vite) + Node + Express + `ws` + MongoDB (Mongoose). The server also serves the built client, so one deploy runs everything.

## Required API contract (their tests use it)

- `GET /api/health` returns `{ "status": "ok" }`
- `POST /api/auth/signup` with `{email, password, name}`
- `POST /api/auth/login` with `{email, password}` returns `{ "token": "...", "user": {...} }`
- Bearer token auth.
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` returns `{ "balls": [...] }`: every ball after `seq`.
- WebSocket at `/ws?matchId=<id>&since=<seq>`. Every ball is a JSON message with `"type": "ball"` and an increasing integer `"seq"`.
- `POST /api/matches/:id/predictions` with `{innings, over, bucket}`. Buckets: `0-5`, `6-10`, `11+`.
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` with `{text}`
- `POST /api/matches/:id/ask` with `{question}` returns `{ "answer": "..." }`
- `POST /api/matches/:id/simulate` is admin only.

## Core requirements

### Mandatory

- **M1 Auth and roles:** sign up and log in. Roles `fan` and `admin`, enforced on the server.
- **M2 Live feed:** every delivery stored with a sequence number. Scoreboard with runs, wickets, overs (legal balls only) and run rate, correct to the ball.
- **M3 Realtime:** WebSocket fan-out to every fan of a match within 1 second. A reconnecting client sends its last `seq` and gets every missed ball, in order, before live ones.
- **M4 Predictions:** before each over, fans predict the runs bucket for the next over. Locked when the over starts. One prediction per fan per over. Scored after the over: 10 points for the right bucket, 3 for the next one. Live leaderboard.
- **M5 Fan chat:** realtime chat per match. Rate limit of 5 messages per 10 seconds. AI moderation that blocks abuse (HTTP 422).
- **M6 AI:**
  - (a) One line of AI commentary for every ball, generated from the ball data only, and never blocking the live feed.
  - (b) "Ask the match" answers questions like "who is the top scorer?" from stored data, never inventing a number, and refusing what the data can't answer.
- **M7 Product quality:** responsive mobile UI, loading, empty and error states, keyboard and screen-reader basics.

### Good to have

- **G1** Scale the WebSocket hub across 2 instances with Redis pub/sub.
- **G2** An AI innings summary with 3 highlights when an innings ends.

### Bonus

Push notifications for wickets. A PWA that works offline for the scorecard. Voice "Ask the match".

## Evaluation checklist

| Area | What we look for | Points |
|---|---|---|
| Auth and roles | Secure auth, roles on the server | 10 |
| Live feed and data model | Sequenced balls, replay, correct scorecard | 12 |
| Realtime | Their test: 50 clients on your live link, every ball to every client within 1 s; reconnect replay | 20 |
| Predictions and leaderboard | Locking, scoring, no double predictions | 15 |
| Fan chat | Realtime, rate limit, AI moderation | 10 |
| AI features | Grounded commentary and answers, guardrails | 18 |
| Engineering | Contract tests, unit tests, docs, commits, UX | 15 |
| Bonus | Any bonus feature, working live | +30 |

## Round 2 scoring (overall)

- Problem understanding: did you solve the real problem?
- Build quality: does it work, on their tests and the live link?
- AI judgment: where AI helped, where you checked it, where you didn't use it.
- Explanation: can you walk through your choices?
- Ranked within your level.

## Walkthrough will ask about

- How a reconnecting fan gets missed balls.
- How you stop the AI from inventing stats.
- What breaks first at 100,000 fans.
- How your code is structured, what broke and how you fixed it, and where AI helped.

## Our assumptions (update as we build)

- "3 for the next one" means the bucket adjacent to the correct one.
- The demo match loops, so each loop has a `cycle` number and predictions are separate per cycle.
- The first admin is the email set in `ADMIN_EMAIL`.
-
