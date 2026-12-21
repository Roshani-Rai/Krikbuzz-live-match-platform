1. Every ball is saved in MongoDB with a strictly increasing sequence number (`seq`: 1, 2, 3, ...), and the app remembers the last `seq` it received.
2. When a fan's internet drops and reconnects to `/ws?matchId=demo&since=<lastSeq>`, the server first registers their socket and buffers any new live balls arriving during catch-up.
3. Next, the server reads all missed balls with `seq > lastSeq` from MongoDB and sends them in strict `seq` order.
4. Then, the server flushes the buffered live balls in order, skipping any `seq` that was already sent from the database.
5. Finally, the socket switches to live mode—so no ball is ever missed, duplicated, or delivered out of order.
