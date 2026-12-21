import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getMatchBallsApi, getMatchesApi, simulateBallApi } from '../auth/api.js';

const POLL_INTERVAL_MS = 2000;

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

export default function MatchPage({ user }) {
  const [match, setMatch] = useState(null);
  const [balls, setBalls] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [simulating, setSimulating] = useState(false);
  const [simError, setSimError] = useState('');

  const lastSeqRef = useRef(0);
  const matchIdRef = useRef('demo');

  const mergeBalls = useCallback((incoming) => {
    if (!incoming || incoming.length === 0) return;
    setBalls((prev) => {
      const bySeq = new Map(prev.map((b) => [b.seq, b]));
      for (const ball of incoming) {
        bySeq.set(ball.seq, ball);
        if (ball.seq > lastSeqRef.current) {
          lastSeqRef.current = ball.seq;
        }
      }
      return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
    });
  }, []);

  const syncMatch = useCallback(async () => {
    try {
      const matchesData = await getMatchesApi();
      const list = matchesData.matches || [];
      const activeMatch = list.find((m) => m.id === 'demo') || list[0] || null;

      if (!activeMatch) {
        setMatch(null);
        setError('');
        setLoading(false);
        return;
      }

      if (matchIdRef.current !== activeMatch.id) {
        matchIdRef.current = activeMatch.id;
        lastSeqRef.current = 0;
        setBalls([]);
      }

      setMatch(activeMatch);
      const ballsData = await getMatchBallsApi(activeMatch.id, lastSeqRef.current);
      mergeBalls(ballsData.balls || []);
      setError('');
    } catch (err) {
      setError(err.message || 'Unable to load live match data.');
    } finally {
      setLoading(false);
    }
  }, [mergeBalls]);

  useEffect(() => {
    syncMatch();
    const timer = setInterval(syncMatch, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [syncMatch]);

  async function handleSimulateBall() {
    if (!match) return;
    setSimulating(true);
    setSimError('');
    try {
      const data = await simulateBallApi(match.id);
      if (data.ball) {
        mergeBalls([data.ball]);
      }
      if (data.match) {
        setMatch({ ...data.match, scorecard: data.scorecard });
      }
    } catch (err) {
      setSimError(err.message || 'Could not simulate next ball.');
    } finally {
      setSimulating(false);
    }
  }

  const currentCycleBalls = useMemo(() => {
    if (!match) return [];
    return balls.filter((b) => b.cycle === match.cycle);
  }, [balls, match]);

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
        <button type="button" className="btn btn-primary" onClick={syncMatch}>
          Retry
        </button>
      </section>
    );
  }

  if (!match) {
    return (
      <section className="card">
        <h1 className="card-title">No live matches yet</h1>
        <p className="card-subtitle">Check back soon when the demo match starts.</p>
      </section>
    );
  }

  const sc = match.scorecard || {
    cycle: match.cycle,
    innings: match.innings,
    current: { runs: 0, wickets: 0, overs: '0.0', runRate: 0 },
    target: null,
    innings1: { runs: 0, wickets: 0, overs: '0.0', runRate: 0 },
    innings2: { runs: 0, wickets: 0, overs: '0.0', runRate: 0 },
  };
  const battingTeam = match.innings === 1 ? match.teamA : match.teamB;
  const bowlingTeam = match.innings === 1 ? match.teamB : match.teamA;

  return (
    <div className="match-layout">
      {error && (
        <div className="alert alert-error" role="alert">
          Reconnecting: {error}
        </div>
      )}

      <section className="card scoreboard-card" aria-label="Live scoreboard">
        <div className="scoreboard-top">
          <span className="live-pill">
            <span className="live-dot" aria-hidden="true" />
            LIVE
          </span>
          <span className="cycle-tag">
            Cycle {match.cycle} · Innings {match.innings}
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
            <span className="stat-val">#{match.lastSeq}</span>
          </div>
          <div className="stat-box">
            <span className="stat-label">
              {match.innings === 2 ? 'Target' : 'Format'}
            </span>
            <span className="stat-val">
              {match.innings === 2 && sc.target ? sc.target : `${match.oversPerInnings} ov`}
            </span>
          </div>
        </div>

        {match.innings === 2 && (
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

      <section className="card feed-card" aria-labelledby="feed-heading">
        <div className="feed-header">
          <h2 id="feed-heading" className="section-title">
            Ball-by-ball feed
          </h2>
          <span className="poll-note">Auto-refreshing</span>
        </div>

        {feedBalls.length === 0 ? (
          <div className="empty-state">
            <p>No balls bowled yet. Waiting for the first delivery…</p>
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
                      {ball.cycle !== match.cycle ? ` · Cycle ${ball.cycle}` : ''}
                    </div>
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
