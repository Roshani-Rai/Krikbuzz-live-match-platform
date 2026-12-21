# AGENTS.md — Standing Rules for Krikbuzz Live

Follow these rules on every task in this repository.

## 1. Tech Stack & Architecture
- **Backend (`/server`):** Node.js + Express + `ws` + MongoDB (Mongoose).
- **Frontend (`/client`):** React + Vite, **mobile-first UI**.
- **Single deploy:** The Express server also serves the built React client from `/client/dist`, so one deploy runs everything.
- **Always-live demo match:** Driven by our ball simulator with match id `demo`.

## 2. API Contract
- Use the **exact API paths and JSON shapes** from [PROBLEM.md](./PROBLEM.md). Do not rename endpoints, query parameters, request fields, or response keys.

## 3. Feature-by-Feature Workflow & Testing
- Build **one feature at a time**, each with tests.
- All database tests **must use `mongodb-memory-server`**, so tests never touch the real MongoDB database.
- Keep commits small and focused on one feature.

## 4. Secrets & Environment Variables
- Secrets live **only** in `.env` (never hardcode secrets or commit `.env`).
- Keep `.env` in `.gitignore`.
- Keep `.env.example` up to date with placeholder values (no real secrets).
- Required environment variables:
  - `MONGODB_URI`
  - `JWT_SECRET`
  - `ADMIN_EMAIL`
  - `GROQ_API_KEY`

## 5. Database Indexes
- Define **all indexes in the Mongoose schemas** (`index: true` or `schema.index(...)`), so they are created automatically when the server starts.

## 6. Definition of Done (for EVERY feature)
Every feature is complete only when all four steps are done:
1. **(a) Verify:** Run the tests (`npm test`) and the build (`npm run build`), and fix any failures until both pass.
2. **(b) Secrets check:** Make sure `.env` is not staged or committed.
3. **(c) Commit & push:** Run `git add -A`, commit with the exact commit message given by the user, and run `git push origin main`.
4. **(d) Report in 3 lines:** Tell the user in 3 lines:
   - What was built
   - How to try it by hand
   - Whether tests and build passed

### Strict Honesty Rules
- **Never** claim tests or builds pass without actually running them.
- **Never** edit a test just to make it pass (fix the code instead, unless the test itself genuinely violates a requirement).
