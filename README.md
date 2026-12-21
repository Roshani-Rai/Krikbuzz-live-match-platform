# Krikbuzz Live

A real-time, mobile-first cricket match centre built for the **India AI Open — Round 2**.

## Docs
- [PROBLEM.md](./PROBLEM.md) — Full requirements, API contract, evaluation scoring table, and walkthrough questions.
- [AGENTS.md](./AGENTS.md) — Tech stack and standing development rules.

## Project Structure
- `/server` — Node.js + Express + `ws` + MongoDB (Mongoose) API & WebSocket hub *(setup stub; features coming next)*
- `/client` — React + Vite mobile-first web app *(setup stub; features coming next)*

## Setup (coming as features are added)
1. Copy `.env.example` to `.env` and fill in your values.
2. Scripts available at the root:
   - `npm test` — Run tests
   - `npm run build` — Build the client
   - `npm start` — Start the server (serves API, WebSocket, and built client)
