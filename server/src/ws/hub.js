import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import { getAutoReplayMaxBalls, getJwtSecret, getReplayMaxBalls } from '../config.js';
import { User, toPublicUser } from '../models/User.js';
import { Match } from '../models/Match.js';
import { Ball } from '../models/Ball.js';
import { computeMatchScorecards } from '../scorecard.js';
import { ballEvents } from '../services/ballService.js';
import { predictionEvents } from '../services/predictionService.js';
import { chatEvents } from '../services/chatService.js';
import { commentaryEvents, toPublicBallsWithCommentary } from '../services/commentaryService.js';
import { summaryEvents } from '../services/summaryService.js';
import { createRedisBus } from '../services/redisBus.js';

export const REPLAY_CHUNK_SIZE = 200;
export const REPLAY_CHUNK_PAUSE_MS = 10;

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatBallMessage(ball) {
  return {
    type: 'ball',
    ...ball,
  };
}

function rejectUpgrade(socket, statusCode, message) {
  socket.write(
    `HTTP/1.1 ${statusCode} ${message}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}`
  );
  socket.destroy();
}

function extractToken(req, url) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const headerToken = authHeader.slice('Bearer '.length).trim();
    if (headerToken) return headerToken;
  }
  const queryToken = url.searchParams.get('token');
  return queryToken ? queryToken.trim() : '';
}

async function authenticateSocket(req, url) {
  const token = extractToken(req, url);
  if (!token) return null;

  let payload;
  try {
    payload = jwt.verify(token, getJwtSecret());
  } catch {
    return null;
  }

  if (!payload || typeof payload.sub !== 'string') {
    return null;
  }

  try {
    const user = await User.findById(payload.sub);
    return user ? toPublicUser(user) : null;
  } catch {
    return null;
  }
}

export function attachWebSocketHub(
  httpServer,
  {
    pingIntervalMs = 15000,
    heartbeatIntervalMs = 5000,
    replayMaxBalls,
    autoReplayMaxBalls,
    replayChunkSize = REPLAY_CHUNK_SIZE,
    replayChunkPauseMs = REPLAY_CHUNK_PAUSE_MS,
    bus = createRedisBus({ redisUrl: '' }),
    eventSources = { ballEvents, predictionEvents, chatEvents, commentaryEvents, summaryEvents },
    loadMatch = (matchId) =>
      Match.findById(matchId).select('_id lastSeq cycle innings').lean(),
    loadOldestBall = (matchId) =>
      Ball.findOne({ matchId }).sort({ seq: 1 }).select('seq').lean(),
    loadMissedBalls = (matchId, since) =>
      Ball.find({ matchId, seq: { $gt: since } })
        .sort({ seq: 1 })
        .lean(),
    loadLatestBalls = async (matchId, limit) => {
      const desc = await Ball.find({ matchId })
        .sort({ seq: -1 })
        .limit(limit)
        .lean();
      return desc.reverse();
    },
    loadSnapshotData = async (matchId, limit, matchDoc) => {
      const resolvedMatch =
        matchDoc || (await Match.findById(matchId).select('_id lastSeq cycle innings').lean());
      const [latestDesc, cycleBalls, oldestBall] = await Promise.all([
        Ball.find({ matchId }).sort({ seq: -1 }).limit(limit).lean(),
        resolvedMatch?.cycle
          ? Ball.find({ matchId, cycle: resolvedMatch.cycle }).sort({ seq: 1 }).lean()
          : Promise.resolve([]),
        loadOldestBall(matchId),
      ]);
      const balls = await toPublicBallsWithCommentary(latestDesc.reverse());
      const cycle = resolvedMatch?.cycle || (balls.at(-1)?.cycle ?? 1);
      const innings = resolvedMatch?.innings || (balls.at(-1)?.innings ?? 1);
      const scoreboardSource =
        cycleBalls.length > 0 ? cycleBalls : balls.filter((b) => b.cycle === cycle);
      const scoreboard = computeMatchScorecards(scoreboardSource, cycle, innings);
      const oldestAvailableSeq =
        oldestBall && typeof oldestBall.seq === 'number'
          ? oldestBall.seq
          : balls.length > 0
          ? balls[0].seq
          : Number(resolvedMatch?.lastSeq) || 0;
      return { scoreboard, balls, oldestAvailableSeq };
    },
  } = {}
) {
  const wss = new WebSocketServer({ noServer: true });
  const rooms = new Map(); // matchId -> Set<client>

  function addClient(client) {
    let room = rooms.get(client.matchId);
    if (!room) {
      room = new Set();
      rooms.set(client.matchId, room);
    }
    room.add(client);
  }

  function removeClient(client) {
    const room = rooms.get(client.matchId);
    if (!room) return;
    room.delete(client);
    if (room.size === 0) {
      rooms.delete(client.matchId);
    }
  }

  function sendJson(ws, payloadStr) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(payloadStr);
    }
  }

  function broadcastBall(ball) {
    const room = rooms.get(ball.matchId);
    if (!room || room.size === 0) return;

    const message = formatBallMessage(ball);
    const serialized = JSON.stringify(message);

    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;

      if (client.state === 'replaying') {
        // Step (1): Buffer live balls while DB replay is still running.
        client.buffer.push(message);
      } else if (message.seq > client.lastSentSeq) {
        client.lastSentSeq = message.seq;
        sendJson(client.ws, serialized);
      }
    }
  }

  async function handleConnection(ws, { matchId, since, user }) {
    // Step (1): Synchronously register client in the room and start buffering live balls.
    const client = {
      ws,
      matchId,
      user,
      isAlive: true,
      state: 'replaying',
      buffer: [],
      lastSentSeq: since,
    };

    addClient(client);

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('close', () => {
      removeClient(client);
    });

    ws.on('error', () => {
      removeClient(client);
    });

    try {
      const sentSeqs = new Set();
      const maxSnapshotBalls =
        typeof replayMaxBalls === 'number' && replayMaxBalls > 0
          ? replayMaxBalls
          : getReplayMaxBalls();
      const maxAutoReplayBalls =
        typeof autoReplayMaxBalls === 'number' && autoReplayMaxBalls > 0
          ? autoReplayMaxBalls
          : getAutoReplayMaxBalls();

      // Read latestSeq directly from the match counter (no count query).
      const matchDoc = await loadMatch(matchId);
      if (ws.readyState !== WebSocket.OPEN) {
        removeClient(client);
        return;
      }

      const latestSeq = Number(matchDoc?.lastSeq) || 0;
      const isFirstLoad = !since || since <= 0;
      const isClientAheadReset = !isFirstLoad && since > latestSeq;
      const missed = Math.max(0, latestSeq - since);

      if (isClientAheadReset) {
        // Database was reset (client's `since` > match's latestSeq): send reset snapshot
        // and reset client's lastSentSeq down to latestSeq so new live balls flow immediately.
        const { scoreboard, balls, oldestAvailableSeq } = await loadSnapshotData(
          matchId,
          maxSnapshotBalls,
          matchDoc
        );
        if (ws.readyState !== WebSocket.OPEN) {
          removeClient(client);
          return;
        }

        let resetCursor = latestSeq;
        for (const ball of balls) {
          sentSeqs.add(ball.seq);
          if (ball.seq > resetCursor) {
            resetCursor = ball.seq;
          }
        }
        client.lastSentSeq = resetCursor;

        sendJson(
          ws,
          JSON.stringify({
            type: 'snapshot',
            reset: true,
            scoreboard,
            balls,
            missed: 0,
            shown: balls.length,
            oldestAvailableSeq,
          })
        );
      } else if (isFirstLoad) {
        // First load (no since or since=0): send the newest REPLAY_MAX_BALLS balls in ascending order. No popup.
        const latestDocs = await loadLatestBalls(matchId, maxSnapshotBalls);
        if (ws.readyState !== WebSocket.OPEN) {
          removeClient(client);
          return;
        }

        const publicBalls = await toPublicBallsWithCommentary(latestDocs);
        if (ws.readyState !== WebSocket.OPEN) {
          removeClient(client);
          return;
        }

        for (const publicBall of publicBalls) {
          if (publicBall.seq > client.lastSentSeq && !sentSeqs.has(publicBall.seq)) {
            sentSeqs.add(publicBall.seq);
            client.lastSentSeq = publicBall.seq;
            sendJson(ws, JSON.stringify(formatBallMessage(publicBall)));
          }
        }
        if (latestSeq > client.lastSentSeq) {
          client.lastSentSeq = latestSeq;
        }
      } else if (missed > maxAutoReplayBalls) {
        // Tier 2 (missed > AUTO_REPLAY_MAX_BALLS): send ONE snapshot with server scoreboard,
        // newest REPLAY_MAX_BALLS balls, and oldestAvailableSeq, then continue with live balls.
        const { scoreboard, balls, oldestAvailableSeq } = await loadSnapshotData(
          matchId,
          maxSnapshotBalls,
          matchDoc
        );
        if (ws.readyState !== WebSocket.OPEN) {
          removeClient(client);
          return;
        }

        for (const ball of balls) {
          sentSeqs.add(ball.seq);
          if (ball.seq > client.lastSentSeq) {
            client.lastSentSeq = ball.seq;
          }
        }
        if (latestSeq > client.lastSentSeq) {
          client.lastSentSeq = latestSeq;
        }

        sendJson(
          ws,
          JSON.stringify({
            type: 'snapshot',
            scoreboard,
            balls,
            missed,
            shown: balls.length,
            oldestAvailableSeq,
          })
        );
      } else {
        // Tier 1 (missed <= AUTO_REPLAY_MAX_BALLS): exact in-order replay in chunks of 200
        // with a short pause between chunks so CPU stays low, then flush buffered live balls.
        const missedDocs = await loadMissedBalls(matchId, since);
        if (ws.readyState !== WebSocket.OPEN) {
          removeClient(client);
          return;
        }

        const chunkSize = Math.max(1, replayChunkSize);
        for (let i = 0; i < missedDocs.length; i += chunkSize) {
          if (ws.readyState !== WebSocket.OPEN) {
            removeClient(client);
            return;
          }
          const slice = missedDocs.slice(i, i + chunkSize);
          const publicSlice = await toPublicBallsWithCommentary(slice);
          if (ws.readyState !== WebSocket.OPEN) {
            removeClient(client);
            return;
          }
          for (const publicBall of publicSlice) {
            if (publicBall.seq > client.lastSentSeq && !sentSeqs.has(publicBall.seq)) {
              sentSeqs.add(publicBall.seq);
              client.lastSentSeq = publicBall.seq;
              sendJson(ws, JSON.stringify(formatBallMessage(publicBall)));
            }
          }
          if (i + chunkSize < missedDocs.length) {
            await sleep(replayChunkPauseMs);
          }
        }
      }

      // Step (3): Flush buffered live balls in seq order, skipping any seq already sent.
      client.buffer.sort((a, b) => a.seq - b.seq);
      for (const bufferedMessage of client.buffer) {
        if (bufferedMessage.seq > client.lastSentSeq && !sentSeqs.has(bufferedMessage.seq)) {
          sentSeqs.add(bufferedMessage.seq);
          client.lastSentSeq = bufferedMessage.seq;
          sendJson(ws, JSON.stringify(bufferedMessage));
        }
      }

      client.buffer = [];
      client.state = 'live';
    } catch (err) {
      console.error('WebSocket replay failed:', err?.message || err);
      removeClient(client);
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1011, 'Replay failed');
      }
    }
  }

  async function onUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (url.pathname !== '/ws') {
      return;
    }

    const user = await authenticateSocket(req, url);
    if (!user) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    const matchId = (url.searchParams.get('matchId') || '').trim();
    if (!matchId) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    const rawSince = url.searchParams.get('since');
    let since = 0;
    if (rawSince !== null && rawSince !== '') {
      if (!/^\d+$/.test(rawSince)) {
        rejectUpgrade(socket, 400, 'Bad Request');
        return;
      }
      since = Number.parseInt(rawSince, 10);
    }

    let match;
    try {
      match = await Match.findById(matchId).lean();
    } catch {
      rejectUpgrade(socket, 500, 'Internal Server Error');
      return;
    }
    if (!match) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      handleConnection(ws, { matchId, since, user });
    });
  }

  function broadcastMatchEvent(matchId, payload) {
    const room = rooms.get(matchId);
    if (!room || room.size === 0) return;

    const serialized = JSON.stringify(payload);
    for (const client of room) {
      if (client.ws.readyState === WebSocket.OPEN) {
        sendJson(client.ws, serialized);
      }
    }
  }

  function broadcastLeaderboard(payload) {
    broadcastMatchEvent(payload.matchId, {
      type: 'leaderboard',
      ...payload,
    });
  }

  function broadcastChat(chatMessage) {
    broadcastMatchEvent(chatMessage.matchId, {
      type: 'chat',
      ...chatMessage,
    });
  }

  function broadcastCommentary({ matchId, seq, text }) {
    broadcastMatchEvent(matchId, {
      type: 'commentary',
      seq,
      text,
    });
  }

  function broadcastSummary({ matchId, innings, highlights }) {
    broadcastMatchEvent(matchId, {
      type: 'summary',
      innings,
      highlights,
    });
  }

  function publishEvent(type, matchId, payload) {
    Promise.resolve(bus.publish({ type, matchId, payload })).catch((err) => {
      console.error(`[${bus.instanceId}] Failed to publish ${type}:`, err?.message || err);
    });
  }

  function handleBusEvent(event) {
    if (!event || !event.type || !event.matchId) return;
    if (event.type === 'ball') {
      broadcastBall(event.payload);
    } else if (event.type === 'leaderboard') {
      broadcastLeaderboard(event.payload);
    } else if (event.type === 'chat') {
      broadcastChat(event.payload);
    } else if (event.type === 'commentary') {
      broadcastCommentary(event.payload);
    } else if (event.type === 'summary') {
      broadcastSummary(event.payload);
    }
  }

  const unsubscribePromise = bus.subscribe(handleBusEvent);

  const onBallEvent = (ball) => publishEvent('ball', ball.matchId, ball);
  const onLeaderboardEvent = (payload) => publishEvent('leaderboard', payload.matchId, payload);
  const onChatEvent = (chatMessage) => publishEvent('chat', chatMessage.matchId, chatMessage);
  const onCommentaryEvent = (payload) => publishEvent('commentary', payload.matchId, payload);
  const onSummaryEvent = (payload) => publishEvent('summary', payload.matchId, payload);

  if (eventSources?.ballEvents) eventSources.ballEvents.on('ball', onBallEvent);
  if (eventSources?.predictionEvents) eventSources.predictionEvents.on('leaderboard', onLeaderboardEvent);
  if (eventSources?.chatEvents) eventSources.chatEvents.on('message', onChatEvent);
  if (eventSources?.commentaryEvents) eventSources.commentaryEvents.on('commentary', onCommentaryEvent);
  if (eventSources?.summaryEvents) eventSources.summaryEvents.on('summary', onSummaryEvent);
  httpServer.on('upgrade', onUpgrade);

  const pingTimer = setInterval(() => {
    for (const room of rooms.values()) {
      for (const client of room) {
        if (!client.isAlive) {
          removeClient(client);
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        client.ws.ping();
      }
    }
  }, pingIntervalMs);

  if (typeof pingTimer.unref === 'function') {
    pingTimer.unref();
  }

  // Application-level heartbeat so clients can detect silent network drops.
  const heartbeatPayload = JSON.stringify({ type: 'heartbeat' });
  const heartbeatTimer = setInterval(() => {
    for (const room of rooms.values()) {
      for (const client of room) {
        sendJson(client.ws, heartbeatPayload);
      }
    }
  }, heartbeatIntervalMs);

  if (typeof heartbeatTimer.unref === 'function') {
    heartbeatTimer.unref();
  }

  return {
    wss,
    rooms,
    bus,
    ready: Promise.resolve(unsubscribePromise),
    broadcastBall,
    getConnectionCount(matchId) {
      if (matchId) return rooms.get(matchId)?.size || 0;
      let total = 0;
      for (const room of rooms.values()) {
        total += room.size;
      }
      return total;
    },
    async close() {
      clearInterval(pingTimer);
      clearInterval(heartbeatTimer);
      if (eventSources?.ballEvents) eventSources.ballEvents.off('ball', onBallEvent);
      if (eventSources?.predictionEvents) eventSources.predictionEvents.off('leaderboard', onLeaderboardEvent);
      if (eventSources?.chatEvents) eventSources.chatEvents.off('message', onChatEvent);
      if (eventSources?.commentaryEvents) eventSources.commentaryEvents.off('commentary', onCommentaryEvent);
      if (eventSources?.summaryEvents) eventSources.summaryEvents.off('summary', onSummaryEvent);
      httpServer.off('upgrade', onUpgrade);
      try {
        const unsubscribe = await unsubscribePromise;
        if (typeof unsubscribe === 'function') unsubscribe();
      } catch {
        // Ignore unsubscribe error during shutdown.
      }
      for (const room of rooms.values()) {
        for (const client of room) {
          client.ws.terminate();
        }
      }
      rooms.clear();
      return new Promise((resolve) => {
        wss.close(() => resolve());
      });
    },
  };
}
