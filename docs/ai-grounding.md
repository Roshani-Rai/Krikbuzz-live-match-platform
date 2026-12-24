# How Krikbuzz Live Stops the AI From Inventing Stats

LLMs are great at language, but they can easily guess or hallucinate cricket numbers. We prevent invented stats with three strict guardrails:

## 1. "Ask the Match" — The LLM Never Writes Numbers
- When a fan asks a question (like *"who is the top scorer?"*), the Groq LLM is **only** allowed to classify the question into one fixed label: `top_scorer`, `total_runs`, `wickets`, `run_rate`, `last_over`, `best_bowler`, or `unsupported`.
- The LLM never sees the ball database and never writes a stat or sentence.
- Our server runs **real MongoDB queries and aggregations** on the stored balls and builds the final answer sentence itself from those exact numbers.
- If a question is unsupported (like *"what is the weather?"* or *"who will win next year?"*) or the database has no data yet to answer it, the server politely refuses instead of guessing.

## 2. Ball-by-Ball Commentary — Grounded, Non-Blocking, Cached
- Every ball is saved and broadcast over WebSocket **first**, so the live feed is never slowed down or broken by an AI outage.
- In the background, the LLM receives **only that single ball's JSON facts** (over, batter, bowler, runs, extra type, wicket) and is instructed to write one short line without inventing totals, history, or extra stats.
- Identical ball details (common when the demo match loops) are **cached**, and a free-tier rate limit + timeout fall back cleanly to a deterministic template line built strictly from the ball fields.
- That single commentary line is saved on the `Ball` document and pushed live as `{"type":"commentary","seq":N,"text":"..."}`.

## 3. AI Innings Summary — Code Computes Facts, Regex Verifies Every Number
- When an innings ends (all overs bowled, all out, or target chased), our server computes all facts **in code** from the stored balls: final score & overs, top scorer & runs, best bowler (wickets and runs conceded excluding byes), highest-scoring over (including extras), and total fours & sixes.
- We pick the **3 most interesting facts** and send only those 3 JSON fact objects to Groq (3-second timeout) purely to rephrase them into short, exciting sentences.
- Before saving or broadcasting, our server extracts **every number** (`/\d+(?:\.\d+)?/g`) from each returned sentence and checks it against the numbers in the 3 facts.
- If **any** sentence contains a number that is not in the facts — or if the LLM fails, times out, or returns the wrong count — that sentence is immediately replaced with its deterministic template sentence built directly from the verified facts.
- A unique compound index on `(matchId, cycle, innings)` ensures each innings summary is created, saved, and broadcast (`{"type":"summary","innings":N,"highlights":[...]}`) exactly once across all instances, strictly in the background.
