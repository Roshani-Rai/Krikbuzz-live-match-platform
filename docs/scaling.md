# Two-Instance Scaling with Redis (G1)

Krikbuzz Live can run on multiple Node.js instances behind a load balancer while keeping every connected fan in sync.

## How Pub/Sub Works
1. Each instance connects a `pub` client and a `sub` client to `REDIS_URL` (via `ioredis`).
2. Whenever a **ball**, **commentary line**, **chat message**, **leaderboard update**, or **innings summary** is created on any instance, that instance publishes it to the Redis channel `krikbuzz:events`.
3. Every running instance subscribes to `krikbuzz:events` and broadcasts the message to its own locally connected WebSocket clients.
4. Reconnect replay works across instances too: a fan who drops from instance `3001` after `seq=5` can reconnect to instance `3002` with `since=5` and catch up directly from MongoDB + Redis buffer without missing a ball.

## Simulator Leader Lock
- Running two simulators at once would bowl twice as fast.
- On startup, each instance competes for the Redis key `krikbuzz:simulator:leader` using `SET key instanceId PX 8000 NX` (atomic lock with an 8-second expiry).
- The winning instance starts the demo simulator and periodically renews its lock using a Lua script that checks ownership (`GET == instanceId`) before extending `PEXPIRE`.
- If the leader crashes or shuts down, its lock expires or is released atomically, and a standby instance automatically acquires the lock and takes over simulation.

## Shared Chat Rate Limit
- Per-user chat limits (`5 messages / 10 seconds`) are stored in a Redis sorted set (`ZSET`) sliding window keyed by `krikbuzz:rl:chat:<userId>`, executed atomically with a Lua script so a user cannot bypass the limit by hitting two different instances.

## Single-Instance Fallback
- If `REDIS_URL` is blank or unset, `createRedisBus()` automatically switches to local in-memory mode so development and single-service deploys keep working with zero extra setup.

## Running Two Instances Locally
1. Ensure Redis is running and set `REDIS_URL=redis://127.0.0.1:6379` in `.env`.
2. Run:
   ```bash
   npm run start:two
   ```
3. This starts `instance-3001` on `http://localhost:3001` and `instance-3002` on `http://localhost:3002`.
4. Open both URLs in separate browser tabs: only one instance logs `Simulator LEADER acquired`, while balls, commentary, chat, leaderboard updates, and summaries appear live on both ports.
