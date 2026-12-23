import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getChatMessagesApi,
  getLeaderboardApi,
  getMatchesApi,
  getMyPredictionsApi,
  simulateBallApi,
} from '../auth/api.js';
import { getToken } from '../auth/storage.js';
import { computeLiveScorecards } from '../utils/scorecard.js';
import PredictionCard from '../components/PredictionCard.jsx';
import LeaderboardCard from '../components/LeaderboardCard.jsx';
import ChatPanel from '../components/ChatPanel.jsx';
import AskMatchCard from '../components/AskMatchCard.jsx';

const BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10000;

function formatBallBadge(ball) {
  if (ball.wicket) return { label: 'W', tone: 'wicket' };
  if (ball.extraType === 'wide') return { label: ball.runs > 1 ? `${ball.runs}WD` : 'WD', tone: 'extra' };
  if (ball.extraType === 'no-ball') return { label: ball.runs > 1 ? `${ball.runs}NB` : 'NB', tone: 'extra' };
  if (ball.extraType === 'bye') return { label: `${ball.runs}B`, tone: 'bye' };
  if (ball.runs === 6) return { label: '6', tone: 'six' };
  if (ball.runs === 4) return { label: '4', tone: 'four' };
  return { label: String(ball.runs), tone: ball.runs === 0 ? 'dot' : 'run' };
}

function describeBall(ball) {
  if (ball.wicket) return 'WICKET! Batter dismissed';
  if (ball.extraType === 'wide') return `Wide ball (+${ball.runs} ${ball.runs === 1 ? 'run' : 'runs'}, re-bowl)`;
  if (ball.extraType === 'no-ball') return `No-ball (+${ball.runs} ${ball.runs === 1 ? 'run' : 'runs'}, re-bowl)`;
  if (ball.extraType === 'bye') return `Bye (+${ball.runs} ${ball.runs === 1 ? 'run' : 'runs'})`;
  if (ball.runs === 6) return 'SIX! Over the boundary';
  if (ball.runs === 4) return 'FOUR! Races to the rope';
  if (ball.runs === 0) return 'Dot ball';
  return `${ball.runs} ${ball.runs === 1 ? 'run' : 'runs'}`;
}

export default function MatchPage({ user, onOpenLogin }) {
  const [match, setMatch] = useState(null);
  const [balls, setBalls] = useState([]);
  const [leaderboard, setLeaderboard] = useState([]);
  const [lbLoading, setLbLoading] = useState(true);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatLoading, setChatLoading] = useState(true);
  const [myPredictions, setMyPredictions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [wsState, setWsState] = useState('idle'); // 'idle' | 'connecting' | 'connected' | 'reconnecting'
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [simulating, setSimulating] = useState(false);
  const [simError, setSimError] = useState('');

  const lastSeqRef = useRef(0);
  const retryAttemptRef = useRef(0);
  const retryTimerRef = useRef(null);
  const wsRef = useRef(null);

  const mergeBalls = useCallback((incoming) => {
    if (!incoming || incoming.length === 0) return;
    setBalls((prev) => {
      const bySeq = new Map(prev.map((b) => [b.seq, b]));
      for (const ball of incoming) {
        if (typeof ball.seq !== 'number') continue;
        bySeq.set(ball.seq, ball);
        if (ball.seq > lastSeqRef.current) {
          lastSeqRef.current = ball.seq;
        }
      }
      return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
    });
  }, []);

  const mergeChatMessage = useCallback((incoming) => {
    if (!incoming || !incoming.id) return;
    setChatMessages((prev) => {
      if (prev.some((m) => m.id === incoming.id)) return prev;
      return [...prev, incoming].slice(-50);
    });
  }, []);

  const loadMatchMetadata = useCallback(async () => {
    try {
      const matchesData = await getMatchesApi();
      const list = matchesData.matches || [];
      const activeMatch = list.find((m) => m.id === 'demo') || list[0] || null;
      setMatch(activeMatch);
      setError('');

      if (activeMatch) {
        const [lbResult, chatResult] = await Promise.allSettled([
          getLeaderboardApi(activeMatch.id),
          getChatMessagesApi(activeMatch.id),
        ]);
        if (lbResult.status === 'fulfilled') {
          setLeaderboard(lbResult.value.leaderboard || []);
        }
        if (chatResult.status === 'fulfilled') {
          setChatMessages(chatResult.value.messages || []);
        }
        setLbLoading(false);
        setChatLoading(false);
      } else {
        setLbLoading(false);
        setChatLoading(false);
      }
    } catch (err) {
      setError(err.message || 'Unable to load live match data.');
      setLbLoading(false);
      setChatLoading(false);
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshMyPredictions = useCallback(async (matchId) => {
    if (!matchId || !getToken()) return;
    try {
      const data = await getMyPredictionsApi(matchId);
      setMyPredictions(data.predictions || []);
    } catch {
      // Ignore non-fatal fetch error.
    }
  }, []);

  // Load match metadata & initial leaderboard once (no polling!).
  useEffect(() => {
    loadMatchMetadata();
  }, [loadMatchMetadata]);

  // Load current user's predictions once logged in and match is known.
  useEffect(() => {
    if (match?.id && user) {
      refreshMyPredictions(match.id);
    } else {
      setMyPredictions([]);
    }
  }, [match?.id, user, refreshMyPredictions]);

  // Connect to the WebSocket hub with automatic reconnect + exponential backoff.
  useEffect(() => {
    const matchId = match?.id;
    const token = user ? getToken() : '';

    if (!matchId || !token) {
      setWsState('idle');
      setReconnectAttempt(0);
      return undefined;
    }

    let unmounted = false;

    function clearRetryTimer() {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    }

    function connect() {
      if (unmounted) return;
      clearRetryTimer();

      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const since = lastSeqRef.current;
      const wsUrl = `${protocol}://${window.location.host}/ws?matchId=${encodeURIComponent(
        matchId
      )}&since=${since}&token=${encodeURIComponent(token)}`;

      setWsState(retryAttemptRef.current > 0 ? 'reconnecting' : 'connecting');

      const socket = new WebSocket(wsUrl);
      wsRef.current = socket;

      socket.addEventListener('open', () => {
        if (unmounted) {
          socket.close();
          return;
        }
        retryAttemptRef.current = 0;
        setReconnectAttempt(0);
        setWsState('connected');
      });

      socket.addEventListener('message', (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (!msg) return;
          if (msg.type === 'ball') {
            mergeBalls([msg]);
          } else if (msg.type === 'leaderboard' && Array.isArray(msg.leaderboard)) {
            setLeaderboard(msg.leaderboard);
            setLbLoading(false);
            refreshMyPredictions(matchId);
          } else if (msg.type === 'commentary' && typeof msg.seq === 'number' && msg.text) {
            setBalls((prev) =>
              prev.map((ball) =>
                ball.seq === msg.seq ? { ...ball, commentary: msg.text } : ball
              )
            );
          } else if (msg.type === 'chat' && msg.id) {
            mergeChatMessage({
              id: msg.id,
              matchId: msg.matchId,
              userId: msg.userId,
              userName: msg.userName,
              text: msg.text,
              createdAt: msg.createdAt,
            });
          }
        } catch {
          // Ignore malformed frames.
        }
      });

      socket.addEventListener('close', () => {
        if (unmounted) return;
        const attempt = retryAttemptRef.current + 1;
        retryAttemptRef.current = attempt;
        setReconnectAttempt(attempt);
        setWsState('reconnecting');

        const delay = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
        retryTimerRef.current = setTimeout(connect, delay);
      });

      socket.addEventListener('error', () => {
        // Close event handles reconnect cleanly.
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close();
        }
      });
    }

    connect();

    return () => {
      unmounted = true;
      clearRetryTimer();
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [match?.id, user, mergeBalls, mergeChatMessage, refreshMyPredictions]);

  async function handleSimulateBall() {
    if (!match) return;
    setSimulating(true);
    setSimError('');
    try {
      const data = await simulateBallApi(match.id);
      if (data.ball) {
        mergeBalls([data.ball]);
      }
    } catch (err) {
      setSimError(err.message || 'Could not simulate next ball.');
    } finally {
      setSimulating(false);
    }
  }

  function handlePredictionSaved(prediction) {
    setMyPredictions((prev) => {
      const filtered = prev.filter((p) => p.id !== prediction.id);
      return [prediction, ...filtered];
    });
  }

  const sc = useMemo(() => {
    if (!match) return null;
    if (balls.length > 0) {
      return computeLiveScorecards(balls, match.cycle, match.innings);
    }
    return match.scorecard || computeLiveScorecards([], match.cycle, match.innings);
  }, [balls, match]);

  const currentCycleBalls = useMemo(() => {
    if (!sc) return [];
    return balls.filter((b) => b.cycle === sc.cycle);
  }, [balls, sc]);

  // Determine the next unlocked over for prediction in the current cycle.
  const predictionTarget = useMemo(() => {
    if (!match || !sc) {
      return { targetInnings: 1, targetOver: 0, isLockedByMatch: true };
    }
    const maxOvers = match.oversPerInnings || 2;
    const innBalls = currentCycleBalls.filter((b) => b.innings === sc.innings);

    if (innBalls.length === 0) {
      return { targetInnings: sc.innings, targetOver: 0, isLockedByMatch: false };
    }

    const highestStartedOver = Math.max(...innBalls.map((b) => b.over));
    const nextOver = highestStartedOver + 1;

    if (nextOver < maxOvers) {
      return { targetInnings: sc.innings, targetOver: nextOver, isLockedByMatch: false };
    }

    if (sc.innings === 1) {
      return { targetInnings: 2, targetOver: 0, isLockedByMatch: false };
    }

    return { targetInnings: 2, targetOver: maxOvers - 1, isLockedByMatch: true };
  }, [match, sc, currentCycleBalls]);

  const existingPrediction = useMemo(() => {
    if (!sc || predictionTarget.isLockedByMatch) return null;
    return (
      myPredictions.find(
        (p) =>
          p.cycle === sc.cycle &&
          p.innings === predictionTarget.targetInnings &&
          p.over === predictionTarget.targetOver
      ) || null
    );
  }, [myPredictions, sc, predictionTarget]);

  const lastScoredPrediction = useMemo(() => {
    if (!sc) return null;
    return (
      myPredictions.find((p) => p.cycle === sc.cycle && p.scored) || null
    );
  }, [myPredictions, sc]);

  const recentBalls = useMemo(() => currentCycleBalls.slice(-8), [currentCycleBalls]);
  const feedBalls = useMemo(() => [...balls].reverse().slice(0, 40), [balls]);

  if (loading) {
    return (
      <section className="card" aria-busy="true" aria-live="polite">
        <p className="loading-text">Loading live match…</p>
      </section>
    );
  }

  if (error && !match) {
    return (
      <section className="card" role="alert">
        <h1 className="card-title">Unable to load match</h1>
        <p className="card-subtitle">{error}</p>
        <button type="button" className="btn btn-primary" onClick={loadMatchMetadata}>
          Retry
        </button>
      </section>
    );
  }

  if (!match || !sc) {
    return (
      <section className="card">
        <h1 className="card-title">No live matches yet</h1>
        <p className="card-subtitle">Check back soon when the demo match starts.</p>
      </section>
    );
  }

  const battingTeam = sc.innings === 1 ? match.teamA : match.teamB;
  const bowlingTeam = sc.innings === 1 ? match.teamB : match.teamA;
  const displayLastSeq = Math.max(match.lastSeq || 0, lastSeqRef.current);

  return (
    <div className="match-layout">
      {wsState === 'reconnecting' && (
        <div className="alert alert-warning" role="status" aria-live="polite">
          Reconnecting to live stream (attempt {reconnectAttempt})… Missed balls from #
          {lastSeqRef.current} will catch up automatically.
        </div>
      )}

      {!user && (
        <div className="alert alert-info auth-prompt">
          <span>Log in to connect to the live real-time WebSocket stream.</span>
          <button type="button" className="btn btn-primary btn-compact" onClick={onOpenLogin}>
            Log in
          </button>
        </div>
      )}

      <section className="card scoreboard-card" aria-label="Live scoreboard">
        <div className="scoreboard-top">
          <span className={`live-pill ${wsState === 'reconnecting' ? 'live-pill-warn' : ''}`}>
            <span className="live-dot" aria-hidden="true" />
            {wsState === 'connected'
              ? 'LIVE'
              : wsState === 'reconnecting'
              ? 'RECONNECTING'
              : wsState === 'connecting'
              ? 'CONNECTING'
              : 'SNAPSHOT'}
          </span>
          <span className="cycle-tag">
            Cycle {sc.cycle} · Innings {sc.innings}
          </span>
        </div>

        <h1 className="match-title">{match.title}</h1>
        <p className="match-teams">
          <strong>{battingTeam}</strong> batting vs {bowlingTeam}
        </p>

        <div className="score-main" aria-live="polite">
          <span className="score-value">
            {sc.current.runs}/{sc.current.wickets}
          </span>
          <span className="score-overs">({sc.current.overs} ov)</span>
        </div>

        <div className="score-stats">
          <div className="stat-box">
            <span className="stat-label">Run Rate</span>
            <span className="stat-val">{sc.current.runRate.toFixed(2)}</span>
          </div>
          <div className="stat-box">
            <span className="stat-label">Last Seq</span>
            <span className="stat-val">#{displayLastSeq}</span>
          </div>
          <div className="stat-box">
            <span className="stat-label">{sc.innings === 2 ? 'Target' : 'Format'}</span>
            <span className="stat-val">
              {sc.innings === 2 && sc.target ? sc.target : `${match.oversPerInnings} ov`}
            </span>
          </div>
        </div>

        {sc.innings === 2 && (
          <p className="innings-note">
            1st innings: {match.teamA} {sc.innings1.runs}/{sc.innings1.wickets} ({sc.innings1.overs})
          </p>
        )}

        {recentBalls.length > 0 && (
          <div className="recent-strip" aria-label="Recent deliveries">
            {recentBalls.map((ball) => {
              const badge = formatBallBadge(ball);
              return (
                <span
                  key={ball.seq}
                  className={`ball-pill pill-${badge.tone}`}
                  title={`Seq #${ball.seq} — ${describeBall(ball)}`}
                >
                  {badge.label}
                </span>
              );
            })}
          </div>
        )}

        {user?.role === 'admin' && (
          <div className="admin-sim-area">
            {simError && (
              <div className="alert alert-error" role="alert">
                {simError}
              </div>
            )}
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleSimulateBall}
              disabled={simulating}
            >
              {simulating ? 'Bowling…' : 'Bowl next ball (Admin)'}
            </button>
          </div>
        )}
      </section>

      <AskMatchCard matchId={match.id} />

      <PredictionCard
        matchId={match.id}
        cycle={sc.cycle}
        targetInnings={predictionTarget.targetInnings}
        targetOver={predictionTarget.targetOver}
        isLockedByMatch={predictionTarget.isLockedByMatch}
        existingPrediction={existingPrediction}
        lastScoredPrediction={lastScoredPrediction}
        user={user}
        onPredictionSaved={handlePredictionSaved}
        onOpenLogin={onOpenLogin}
      />

      <LeaderboardCard
        leaderboard={leaderboard}
        loading={lbLoading}
        currentUserId={user?.id}
      />

      <ChatPanel
        matchId={match.id}
        messages={chatMessages}
        loading={chatLoading}
        user={user}
        onMessageSent={mergeChatMessage}
        onOpenLogin={onOpenLogin}
      />

      <section className="card feed-card" aria-labelledby="feed-heading">
        <div className="feed-header">
          <h2 id="feed-heading" className="section-title">
            Ball-by-ball feed
          </h2>
          <span className="poll-note">
            {wsState === 'connected'
              ? 'WebSocket live'
              : wsState === 'reconnecting'
              ? 'Reconnecting…'
              : 'Log in for live'}
          </span>
        </div>

        {feedBalls.length === 0 ? (
          <div className="empty-state">
            <p>
              {user
                ? 'No balls bowled yet. Waiting for the first delivery…'
                : 'Log in to stream every ball in real time.'}
            </p>
          </div>
        ) : (
          <ol className="ball-feed">
            {feedBalls.map((ball) => {
              const badge = formatBallBadge(ball);
              return (
                <li key={ball.seq} className="ball-row">
                  <div className="ball-meta">
                    <span className="ball-over">
                      {ball.over}.{ball.ballInOver}
                    </span>
                    <span className="ball-seq">#{ball.seq}</span>
                  </div>

                  <span className={`ball-pill pill-${badge.tone}`}>{badge.label}</span>

                  <div className="ball-detail">
                    <div className="ball-players">
                      <strong>{ball.bowler}</strong> to <strong>{ball.batter}</strong>
                    </div>
                    <div className="ball-desc">
                      {describeBall(ball)}
                      {ball.cycle !== sc.cycle ? ` · Cycle ${ball.cycle}` : ''}
                    </div>
                    {ball.commentary && (
                      <div className="ball-commentary">{ball.commentary}</div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>
    </div>
  );
}
