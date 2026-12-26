import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getChatMessagesApi,
  getInningsSummaryApi,
  getLeaderboardApi,
  getMatchBallsAfterApi,
  getMatchesApi,
  getMyPredictionsApi,
  getOlderMatchBallsApi,
  meApi,
  simulateBallApi,
} from '../auth/api.js';
import { getToken } from '../auth/storage.js';
import { createWsConnectionController } from '../utils/connectionManager.js';
import { applyBallToMatchScorecards, computeLiveScorecards } from '../utils/scorecard.js';
import { loadScorecardSnapshot, saveScorecardSnapshot } from '../utils/offlineSnapshot.js';
import { formatSavedTime } from '../utils/swStrategy.js';
import MatchInfoCard from '../components/MatchInfoCard.jsx';
import PredictionCard from '../components/PredictionCard.jsx';
import LeaderboardCard from '../components/LeaderboardCard.jsx';
import ChatPanel from '../components/ChatPanel.jsx';
import AskMatchCard from '../components/AskMatchCard.jsx';
import InningsSummaryCard from '../components/InningsSummaryCard.jsx';
import WicketAlertsButton from '../components/WicketAlertsButton.jsx';
import CricketGroundView from '../components/CricketGroundView.jsx';
import ConnectionBadge from '../components/ConnectionBadge.jsx';
import LostBallsModal from '../components/LostBallsModal.jsx';
import { FeedSkeleton, ScoreboardSkeleton } from '../components/Skeletons.jsx';
import {
  IconAsk,
  IconBoard,
  IconChat,
  IconChevronDown,
  IconClose,
  IconLive,
  IconLogout,
  IconMenu,
  IconPredict,
  IconUser,
} from '../components/Icons.jsx';

const FEED_MAX_BALLS = 50;
const FEED_MAX_RENDERED_BALLS = 200;
const MISSED_PAGE_LIMIT = 200;

const MOBILE_TABS = [
  { id: 'live', label: 'Live', Icon: IconLive },
  { id: 'predict', label: 'Predict', Icon: IconPredict },
  { id: 'chat', label: 'Chat', Icon: IconChat },
  { id: 'ask', label: 'Ask', Icon: IconAsk },
  { id: 'board', label: 'Board', Icon: IconBoard },
];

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

function formatTimeWithSeconds(value) {
  if (!value) return '--:--:--';
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '--:--:--';
    return date.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '--:--:--';
  }
}

export default function MatchPage({
  user,
  bootError,
  onOpenLogin,
  onOpenAccount,
  onLogout,
  onSessionExpired,
}) {
  const [match, setMatch] = useState(null);
  const [serverScoreboard, setServerScoreboard] = useState(null);
  const [balls, setBalls] = useState([]);
  const [olderBalls, setOlderBalls] = useState([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState('');
  const [leaderboard, setLeaderboard] = useState([]);
  const [lbLoading, setLbLoading] = useState(true);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatLoading, setChatLoading] = useState(true);
  const [inningsSummary, setInningsSummary] = useState(null);
  const [myPredictions, setMyPredictions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [wsState, setWsState] = useState('offline'); // 'offline' | 'connecting' | 'live' | 'reconnecting'
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [simulating, setSimulating] = useState(false);
  const [simError, setSimError] = useState('');

  // UI-only navigation state
  const [mobileTab, setMobileTab] = useState('live');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [newestBallSeq, setNewestBallSeq] = useState(null);
  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );
  const [lastSavedAt, setLastSavedAt] = useState(() => loadScorecardSnapshot()?.updatedAt || null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(() => Date.now());
  const [lostBallsPopup, setLostBallsPopup] = useState(null);
  const [missedLoadState, setMissedLoadState] = useState(null);
  const [resetToast, setResetToast] = useState('');

  const lastSeqRef = useRef(0);
  const appliedScoreSeqRef = useRef(0);
  const missedAbortRef = useRef(null);
  const resetToastTimerRef = useRef(null);
  const wsControllerRef = useRef(null);
  const userMenuRef = useRef(null);
  const onSessionExpiredRef = useRef(onSessionExpired);
  onSessionExpiredRef.current = onSessionExpired;

  const mergeBalls = useCallback((incoming, { animate = false } = {}) => {
    if (!incoming || incoming.length === 0) return;
    // Compute latestSeq synchronously BEFORE setBalls so React batching never drops it.
    let latestSeq = null;
    const newForScore = [];
    for (const ball of incoming) {
      if (typeof ball.seq !== 'number') continue;
      if (ball.seq > lastSeqRef.current) {
        lastSeqRef.current = ball.seq;
        latestSeq = ball.seq;
      }
      if (ball.seq > appliedScoreSeqRef.current) {
        newForScore.push(ball);
      }
    }
    if (newForScore.length > 0) {
      newForScore.sort((a, b) => a.seq - b.seq);
      appliedScoreSeqRef.current = newForScore[newForScore.length - 1].seq;
      setServerScoreboard((prev) => {
        let next = prev;
        for (const ball of newForScore) {
          next = applyBallToMatchScorecards(next, ball);
        }
        return next;
      });
    }
    setBalls((prev) => {
      const bySeq = new Map(prev.map((b) => [b.seq, b]));
      for (const ball of incoming) {
        if (typeof ball.seq !== 'number') continue;
        bySeq.set(ball.seq, ball);
      }
      const sorted = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
      if (sorted.length > FEED_MAX_BALLS) {
        setHasMoreOlder(true);
        return sorted.slice(-FEED_MAX_BALLS);
      }
      if (sorted.length > 0 && sorted[0].seq > 1) {
        setHasMoreOlder(true);
      }
      return sorted;
    });
    if (latestSeq !== null) {
      setLastUpdatedAt(Date.now());
    }
    if (animate && latestSeq !== null) {
      setNewestBallSeq(latestSeq);
    }
  }, []);

  const mergeChatMessage = useCallback((incoming) => {
    if (!incoming || !incoming.id) return;
    setChatMessages((prev) => {
      if (prev.some((m) => m.id === incoming.id)) return prev;
      return [...prev, incoming].slice(-50);
    });
  }, []);

  const loadMatchMetadata = useCallback(async () => {
    setLoading(true);
    try {
      const matchesData = await getMatchesApi();
      const list = matchesData.matches || [];
      const activeMatch = list.find((m) => m.id === 'demo') || list[0] || null;
      setMatch(activeMatch);
      if (activeMatch?.scorecard) {
        setServerScoreboard(activeMatch.scorecard);
        appliedScoreSeqRef.current = Math.max(
          appliedScoreSeqRef.current,
          Number(activeMatch.lastSeq) || 0
        );
      }
      setError('');
      if (activeMatch) {
        const savedAt = saveScorecardSnapshot({ match: activeMatch, balls: [] });
        setLastSavedAt(savedAt);
        setLastUpdatedAt(savedAt);
      }

      if (activeMatch) {
        const [lbResult, chatResult, summaryResult] = await Promise.allSettled([
          getLeaderboardApi(activeMatch.id),
          getChatMessagesApi(activeMatch.id),
          getInningsSummaryApi(activeMatch.id),
        ]);
        if (lbResult.status === 'fulfilled') {
          setLeaderboard(lbResult.value.leaderboard || []);
        }
        if (chatResult.status === 'fulfilled') {
          setChatMessages(chatResult.value.messages || []);
        }
        if (summaryResult.status === 'fulfilled' && summaryResult.value?.highlights?.length) {
          setInningsSummary(summaryResult.value);
        }
        setLbLoading(false);
        setChatLoading(false);
      } else {
        setLbLoading(false);
        setChatLoading(false);
      }
    } catch (err) {
      const snapshot = loadScorecardSnapshot();
      if (snapshot && snapshot.match) {
        setMatch(snapshot.match);
        if (snapshot.match.scorecard) {
          setServerScoreboard(snapshot.match.scorecard);
          appliedScoreSeqRef.current = Math.max(
            appliedScoreSeqRef.current,
            Number(snapshot.match.lastSeq) || 0
          );
        }
        if (Array.isArray(snapshot.balls) && snapshot.balls.length > 0) {
          mergeBalls(snapshot.balls);
        }
        setLastSavedAt(snapshot.updatedAt || null);
        setError('');
      } else {
        setError(err.message || 'Unable to load live match data.');
      }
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

  // Load match metadata & initial leaderboard/chat once (no polling!).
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

  const refreshLivePanels = useCallback(
    async (matchId) => {
      if (!matchId) return;
      const tasks = [getLeaderboardApi(matchId), getChatMessagesApi(matchId)];
      if (getToken()) {
        tasks.push(getMyPredictionsApi(matchId));
      }
      const results = await Promise.allSettled(tasks);
      if (results[0].status === 'fulfilled') {
        setLeaderboard(results[0].value.leaderboard || []);
        setLbLoading(false);
      }
      if (results[1].status === 'fulfilled') {
        setChatMessages(results[1].value.messages || []);
        setChatLoading(false);
      }
      if (results[2] && results[2].status === 'fulfilled') {
        setMyPredictions(results[2].value.predictions || []);
      }
    },
    []
  );

  // Track browser online/offline transitions immediately.
  useEffect(() => {
    function handleOffline() {
      setIsOffline(true);
      setWsState('offline');
      wsControllerRef.current?.handleOffline();
    }
    function handleOnline() {
      setIsOffline(false);
      wsControllerRef.current?.handleOnline();
    }
    function handleVisibility() {
      wsControllerRef.current?.handleVisibilityChange(document.hidden);
    }
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  // Persist the latest scorecard snapshot whenever match metadata or balls update.
  useEffect(() => {
    if (match && !isOffline) {
      const savedAt = saveScorecardSnapshot({ match, balls });
      setLastSavedAt(savedAt);
    }
  }, [match, balls, isOffline]);

  // Escape key closes drawer & user menu; outside click closes user menu.
  useEffect(() => {
    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        setDrawerOpen(false);
        setUserMenuOpen(false);
      }
    }
    function handlePointerDown(event) {
      if (userMenuRef.current && !userMenuRef.current.contains(event.target)) {
        setUserMenuOpen(false);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('mousedown', handlePointerDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('mousedown', handlePointerDown);
    };
  }, []);

  // Connect to the WebSocket hub with single-socket controller, heartbeat watchdog,
  // automatic exponential backoff (1s, 2s, 4s...10s), and panel refetch on reconnect.
  useEffect(() => {
    const matchId = match?.id;
    const token = user ? getToken() : '';

    if (!matchId || !token) {
      setWsState('offline');
      setReconnectAttempt(0);
      return undefined;
    }

    const controller = createWsConnectionController({
      createSocket: (url) => new WebSocket(url),
      getUrl: () => {
        const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const since = lastSeqRef.current;
        const freshToken = getToken();
        return `${protocol}://${window.location.host}/ws?matchId=${encodeURIComponent(
          matchId
        )}&since=${since}&token=${encodeURIComponent(freshToken)}`;
      },
      onStatusChange: (status, attempt) => {
        setReconnectAttempt(attempt || 0);
        setWsState(status);
      },
      onMessage: (msg) => {
        if (msg.type === 'snapshot') {
          const isReset = Boolean(msg.reset);
          const fromSeq = isReset ? 0 : lastSeqRef.current;
          const snapshotBalls = Array.isArray(msg.balls)
            ? msg.balls.slice(-FEED_MAX_BALLS)
            : [];
          let maxSeq = fromSeq;
          for (const b of snapshotBalls) {
            if (typeof b.seq === 'number' && b.seq > maxSeq) {
              maxSeq = b.seq;
            }
          }
          lastSeqRef.current = maxSeq;
          appliedScoreSeqRef.current = maxSeq;
          setBalls(snapshotBalls);
          setOlderBalls([]);
          setOlderError('');
          setMissedLoadState(null);
          setHasMoreOlder(snapshotBalls.length > 0 && snapshotBalls[0].seq > 1);
          if (msg.scoreboard) {
            setServerScoreboard(msg.scoreboard);
            setMatch((prev) => (prev ? { ...prev, scorecard: msg.scoreboard } : prev));
          }
          setLastUpdatedAt(Date.now());
          if (isReset) {
            setLostBallsPopup(null);
            setResetToast('Match restarted');
            if (resetToastTimerRef.current) clearTimeout(resetToastTimerRef.current);
            resetToastTimerRef.current = setTimeout(() => {
              resetToastTimerRef.current = null;
              setResetToast('');
            }, 4000);
          } else if (
            typeof msg.missed === 'number' &&
            typeof msg.shown === 'number' &&
            msg.missed > msg.shown
          ) {
            setLostBallsPopup({
              missed: msg.missed,
              shown: msg.shown,
              fromSeq,
              targetSeq: maxSeq,
              oldestAvailableSeq:
                typeof msg.oldestAvailableSeq === 'number' ? msg.oldestAvailableSeq : null,
            });
          }
        } else if (msg.type === 'ball') {
          mergeBalls([msg], { animate: true });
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
        } else if (msg.type === 'summary' && Array.isArray(msg.highlights)) {
          setInningsSummary({
            innings: msg.innings,
            highlights: msg.highlights,
          });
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
      },
      onReconnectSuccess: () => {
        refreshLivePanels(matchId);
      },
      verifySession: () => meApi({ timeoutMs: 6000 }),
      onSessionExpired: (message) => {
        onSessionExpiredRef.current?.(message);
      },
    });

    wsControllerRef.current = controller;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      controller.handleOffline();
    } else {
      controller.connect({ resetBackoff: true });
    }

    return () => {
      missedAbortRef.current?.abort();
      if (resetToastTimerRef.current) {
        clearTimeout(resetToastTimerRef.current);
        resetToastTimerRef.current = null;
      }
      controller.stop();
      if (wsControllerRef.current === controller) {
        wsControllerRef.current = null;
      }
    };
  }, [match?.id, user, mergeBalls, mergeChatMessage, refreshMyPredictions, refreshLivePanels]);

  async function handleSimulateBall() {
    if (!match) return;
    setSimulating(true);
    setSimError('');
    try {
      const data = await simulateBallApi(match.id);
      if (data.scorecard) {
        setServerScoreboard(data.scorecard);
        if (typeof data.ball?.seq === 'number') {
          appliedScoreSeqRef.current = Math.max(appliedScoreSeqRef.current, data.ball.seq);
        }
      }
      if (data.ball) {
        mergeBalls([data.ball], { animate: true });
      }
    } catch (err) {
      setSimError(err.message || 'Could not simulate next ball.');
    } finally {
      setSimulating(false);
    }
  }

  function handleCancelMissedLoad() {
    missedAbortRef.current?.abort();
    missedAbortRef.current = null;
    setMissedLoadState((prev) => (prev ? { ...prev, active: false, cancelled: true } : null));
  }

  async function handleLoadMissedBalls() {
    const popup = lostBallsPopup;
    if (!match || !popup) return;
    setLostBallsPopup(null);
    missedAbortRef.current?.abort();

    const controller = new AbortController();
    missedAbortRef.current = controller;

    let cursor = popup.fromSeq;
    const total = popup.missed;
    const targetSeq = popup.targetSeq;
    let loaded = 0;
    let unavailableCount =
      typeof popup.oldestAvailableSeq === 'number' && popup.oldestAvailableSeq > popup.fromSeq + 1
        ? popup.oldestAvailableSeq - (popup.fromSeq + 1)
        : 0;

    setMissedLoadState({
      active: true,
      loaded: 0,
      total,
      unavailableCount,
      error: '',
      cancelled: false,
    });

    try {
      while (!controller.signal.aborted) {
        const data = await getMatchBallsAfterApi(match.id, cursor, MISSED_PAGE_LIMIT, {
          signal: controller.signal,
        });
        const page = Array.isArray(data?.balls) ? data.balls : [];

        if (
          loaded === 0 &&
          typeof data?.oldestAvailableSeq === 'number' &&
          data.oldestAvailableSeq > popup.fromSeq + 1
        ) {
          unavailableCount = data.oldestAvailableSeq - (popup.fromSeq + 1);
        }

        if (page.length === 0) {
          break;
        }

        // Only count balls up through the snapshot target seq so progress matches missed count.
        const pageInWindow = targetSeq
          ? page.filter((b) => typeof b.seq === 'number' && b.seq <= targetSeq)
          : page;
        loaded += pageInWindow.length;

        setOlderBalls((prev) => {
          const bySeq = new Map(prev.map((b) => [b.seq, b]));
          for (const ball of pageInWindow) {
            bySeq.set(ball.seq, ball);
          }
          const sorted = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
          // Keep at most FEED_MAX_RENDERED_BALLS (200) total rendered; trim oldest.
          if (sorted.length > FEED_MAX_RENDERED_BALLS) {
            setHasMoreOlder(true);
            return sorted.slice(-FEED_MAX_RENDERED_BALLS);
          }
          return sorted;
        });

        setMissedLoadState({
          active: true,
          loaded: Math.min(loaded, total),
          total,
          unavailableCount,
          error: '',
          cancelled: false,
        });

        const nextAfter = typeof data.nextAfter === 'number' ? data.nextAfter : page[page.length - 1].seq;
        if (!data.hasMore || nextAfter <= cursor || (targetSeq && nextAfter >= targetSeq)) {
          break;
        }
        cursor = nextAfter;
      }

      if (!controller.signal.aborted) {
        setMissedLoadState({
          active: false,
          loaded: Math.min(loaded, total),
          total,
          unavailableCount,
          error: '',
          cancelled: false,
        });
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      setMissedLoadState({
        active: false,
        loaded: Math.min(loaded, total),
        total,
        unavailableCount,
        error: err.message || 'Could not load missed balls.',
        cancelled: false,
      });
    } finally {
      if (missedAbortRef.current === controller) {
        missedAbortRef.current = null;
      }
    }
  }

  async function handleLoadOlderBalls() {
    if (!match || loadingOlder) return;
    const allLoaded = [...olderBalls, ...balls];
    if (allLoaded.length === 0) return;
    const oldestSeq = allLoaded[0].seq;
    if (typeof oldestSeq !== 'number' || oldestSeq <= 1) {
      setHasMoreOlder(false);
      return;
    }

    setLoadingOlder(true);
    setOlderError('');
    try {
      const data = await getOlderMatchBallsApi(match.id, oldestSeq);
      const fetched = Array.isArray(data?.balls) ? data.balls : [];
      if (fetched.length === 0) {
        setHasMoreOlder(false);
      } else {
        setOlderBalls((prev) => {
          const bySeq = new Map(prev.map((b) => [b.seq, b]));
          const liveSeqs = new Set(balls.map((b) => b.seq));
          for (const ball of fetched) {
            if (typeof ball.seq === 'number' && !liveSeqs.has(ball.seq)) {
              bySeq.set(ball.seq, ball);
            }
          }
          const sorted = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
          const maxOlder = Math.max(0, FEED_MAX_RENDERED_BALLS - balls.slice(-FEED_MAX_BALLS).length);
          return sorted.length > maxOlder ? sorted.slice(-maxOlder) : sorted;
        });
        setHasMoreOlder(Boolean(data?.hasMore) && fetched[0].seq > 1);
      }
    } catch (err) {
      setOlderError(err.message || 'Could not load older balls.');
    } finally {
      setLoadingOlder(false);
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
    return serverScoreboard || match.scorecard || computeLiveScorecards([], match.cycle, match.innings);
  }, [serverScoreboard, match]);

  const currentCycleBalls = useMemo(() => {
    if (!sc) return [];
    return balls.filter((b) => b.cycle === sc.cycle);
  }, [balls, sc]);

  // Determine the next unlocked over and how many legal balls remain before lock.
  const predictionTarget = useMemo(() => {
    if (!match || !sc) {
      return { targetInnings: 1, targetOver: 0, ballsToLock: null, isLockedByMatch: true };
    }
    const maxOvers = match.oversPerInnings || 2;
    const innBalls = currentCycleBalls.filter((b) => b.innings === sc.innings);

    if (innBalls.length === 0) {
      return { targetInnings: sc.innings, targetOver: 0, ballsToLock: null, isLockedByMatch: false };
    }

    const legalBallsInInnings = innBalls.filter((b) => b.isLegal).length;
    const ballsIntoCurrentOver = legalBallsInInnings % 6;
    const ballsToLock = ballsIntoCurrentOver === 0 ? 6 : 6 - ballsIntoCurrentOver;

    const highestStartedOver = Math.max(...innBalls.map((b) => b.over));
    const nextOver = highestStartedOver + 1;

    if (nextOver < maxOvers) {
      return {
        targetInnings: sc.innings,
        targetOver: nextOver,
        ballsToLock,
        isLockedByMatch: false,
      };
    }

    if (sc.innings === 1) {
      return {
        targetInnings: 2,
        targetOver: 0,
        ballsToLock,
        isLockedByMatch: false,
      };
    }

    return { targetInnings: 2, targetOver: maxOvers - 1, ballsToLock: null, isLockedByMatch: true };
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
    return myPredictions.find((p) => p.cycle === sc.cycle && p.scored) || null;
  }, [myPredictions, sc]);

  const recentBalls = useMemo(() => currentCycleBalls.slice(-8), [currentCycleBalls]);
  const feedBalls = useMemo(() => {
    const bySeq = new Map();
    for (const ball of olderBalls) {
      bySeq.set(ball.seq, ball);
    }
    for (const ball of balls.slice(-FEED_MAX_BALLS)) {
      bySeq.set(ball.seq, ball);
    }
    // Render at most the newest 200 balls at once (trim oldest to keep DOM fast on phones).
    return Array.from(bySeq.values())
      .sort((a, b) => b.seq - a.seq)
      .slice(0, FEED_MAX_RENDERED_BALLS);
  }, [olderBalls, balls]);
  const latestBall = balls.length > 0 ? balls[balls.length - 1] : null;

  const battingTeam = match && sc ? (sc.innings === 1 ? match.teamA : match.teamB) : '';
  const bowlingTeam = match && sc ? (sc.innings === 1 ? match.teamB : match.teamA) : '';
  const displayLastSeq = match ? Math.max(match.lastSeq || 0, lastSeqRef.current) : 0;

  const statusTone = isOffline || wsState === 'offline'
    ? 'offline'
    : wsState === 'live'
    ? 'live'
    : 'reconnecting';
  const statusLabel =
    statusTone === 'live'
      ? 'Live'
      : statusTone === 'reconnecting'
      ? 'Reconnecting...'
      : 'Offline';

  return (
    <div className="dashboard-shell">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      {/* Fixed Top Bar */}
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="icon-btn hamburger-btn"
            aria-label="Open match info and leaderboard"
            aria-expanded={drawerOpen}
            aria-controls="sidebar-drawer"
            onClick={() => setDrawerOpen(true)}
          >
            <IconMenu size={20} />
          </button>

          <a href="/" className="brand" onClick={(e) => { e.preventDefault(); setMobileTab('live'); }}>
            <span className="brand-dot" aria-hidden="true" />
            <span className="brand-name">Krikbuzz Live</span>
          </a>

          {match && (
            <div className="topbar-match">
              <span className="topbar-match-name">
                {match.teamA} vs {match.teamB}
              </span>
              <span className="topbar-match-sep" aria-hidden="true">·</span>
              <ConnectionBadge state={statusTone} />
            </div>
          )}
        </div>

        <div className="topbar-right">
          <span
            className={`conn-indicator conn-${statusTone}`}
            role="status"
            aria-live="polite"
            title={`Connection status: ${statusLabel}`}
          >
            {statusTone === 'reconnecting' ? (
              <span className="status-spinner" aria-hidden="true" />
            ) : (
              <span className="conn-dot" aria-hidden="true" />
            )}
            <span className="conn-label">{statusLabel}</span>
          </span>

          {user ? (
            <div className="user-menu-wrap" ref={userMenuRef}>
              <button
                type="button"
                className="user-menu-btn"
                aria-haspopup="menu"
                aria-expanded={userMenuOpen}
                aria-label={`Account menu for ${user.name} (${statusLabel})`}
                onClick={() => setUserMenuOpen((prev) => !prev)}
              >
                <span className="user-avatar-wrap" aria-hidden="true">
                  <span className="user-avatar">
                    {user.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className={`user-status-dot user-dot-${statusTone}`} />
                </span>
                <span className="user-menu-name">{user.name}</span>
                <IconChevronDown size={14} />
              </button>

              {userMenuOpen && (
                <div className="user-dropdown" role="menu">
                  <div className="user-dropdown-meta">
                    <strong>{user.name}</strong>
                    <span>{user.email}</span>
                    <span className={`role-badge role-${user.role}`}>{user.role}</span>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="dropdown-item"
                    onClick={() => {
                      setUserMenuOpen(false);
                      onOpenAccount();
                    }}
                  >
                    <IconUser size={16} />
                    Account &amp; Role
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="dropdown-item dropdown-item-danger"
                    onClick={() => {
                      setUserMenuOpen(false);
                      onLogout();
                    }}
                  >
                    <IconLogout size={16} />
                    Log out
                  </button>
                </div>
              )}
            </div>
          ) : (
            <button type="button" className="btn btn-primary topbar-login-btn" onClick={onOpenLogin}>
              Log in
            </button>
          )}
        </div>
      </header>

      {/* Offline / Reconnecting / Boot error banner */}
      {(isOffline || wsState === 'reconnecting' || bootError) && (
        <div className="global-banner-wrap">
          {isOffline && (
            <div className="global-banner banner-warn" role="status" aria-live="polite">
              You are offline. Showing the last saved scorecard (updated {formatSavedTime(lastSavedAt)}).
            </div>
          )}
          {!isOffline && wsState === 'reconnecting' && (
            <div className="global-banner banner-warn" role="status" aria-live="polite">
              Reconnecting… (attempt {reconnectAttempt}). Missed balls after #{lastSeqRef.current} will catch up automatically.
            </div>
          )}
          {bootError && (
            <div className="global-banner banner-error" role="alert">
              {bootError}
            </div>
          )}
        </div>
      )}

      {resetToast && (
        <div className="reset-toast" role="status" aria-live="polite">
          {resetToast}
        </div>
      )}

      {lostBallsPopup && (
        <LostBallsModal
          missed={lostBallsPopup.missed}
          oldestAvailableSeq={lostBallsPopup.oldestAvailableSeq}
          fromSeq={lostBallsPopup.fromSeq}
          onLoadMissed={handleLoadMissedBalls}
          onSkip={() => setLostBallsPopup(null)}
        />
      )}

      {/* Phone-only sticky mini scoreboard */}
      {match && sc && (
        <div className="mobile-mini-score" aria-label="Live score summary">
          <div className="mms-left">
            <span className="mms-teams">
              <strong>{battingTeam}</strong> vs {bowlingTeam}
            </span>
            <span className="mms-meta">
              Inn {sc.innings} · Cycle {sc.cycle} · RR {sc.current.runRate.toFixed(2)}
            </span>
          </div>
          <div className="mms-right">
            <span className="mms-score">
              {sc.current.runs}/{sc.current.wickets}
            </span>
            <span className="mms-overs">({sc.current.overs})</span>
          </div>
        </div>
      )}

      {/* Visually hidden live ball announcer for screen readers */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {latestBall
          ? `Over ${latestBall.over}.${latestBall.ballInOver}, ${latestBall.bowler} to ${latestBall.batter}: ${describeBall(latestBall)}`
          : ''}
      </div>

      {/* Slide-in Drawer (tablet & phone) */}
      {drawerOpen && (
        <div
          className="drawer-backdrop"
          onClick={() => setDrawerOpen(false)}
          aria-hidden="true"
        />
      )}
      <aside
        id="sidebar-drawer"
        className={`sidebar-drawer ${drawerOpen ? 'sidebar-drawer-open' : ''}`}
        aria-label="Match info and leaderboard drawer"
      >
        <div className="drawer-header">
          <span className="drawer-title">Match Info &amp; Board</span>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close drawer"
            onClick={() => setDrawerOpen(false)}
          >
            <IconClose size={20} />
          </button>
        </div>
        <div className="drawer-body">
          <MatchInfoCard match={match} sc={sc} displayLastSeq={displayLastSeq} />
          <LeaderboardCard
            leaderboard={leaderboard}
            loading={lbLoading}
            currentUserId={user?.id}
          />
        </div>
      </aside>

      {/* Main 3-Column Dashboard Grid */}
      <div className="dashboard-grid" data-tab={mobileTab}>
        {/* Left Column (Desktop >= 1024px) */}
        <aside className="col col-left" aria-label="Match info and leaderboard">
          {loading ? (
            <>
              <ScoreboardSkeleton />
              <div className="panel-card">
                <div className="skel skel-line skel-short" />
              </div>
            </>
          ) : (
            <>
              <MatchInfoCard match={match} sc={sc} displayLastSeq={displayLastSeq} />
              <LeaderboardCard
                leaderboard={leaderboard}
                loading={lbLoading}
                currentUserId={user?.id}
              />
            </>
          )}
        </aside>

        {/* Centre Column (Main focus: Scoreboard + Ball-by-ball feed) */}
        <main
          id="main-content"
          className="col col-center"
          tabIndex={-1}
          data-mobile-active={mobileTab === 'live' ? 'true' : 'false'}
        >
          {loading ? (
            <>
              <ScoreboardSkeleton />
              <FeedSkeleton />
            </>
          ) : error && !match ? (
            <section className="panel-card error-state-card" role="alert">
              <h1 className="panel-title-lg">Unable to load match</h1>
              <p className="pred-subtitle">{error}</p>
              <button type="button" className="btn btn-primary" onClick={loadMatchMetadata}>
                Retry
              </button>
            </section>
          ) : !match || !sc ? (
            <section className="panel-card">
              <h1 className="panel-title-lg">No live matches yet</h1>
              <p className="pred-subtitle">Check back soon when the demo match starts.</p>
            </section>
          ) : (
            <>
              {!user && (
                <div className="inline-alert alert-info guest-banner">
                  <span>Log in for live WebSocket updates, predictions, and chat.</span>
                  <button type="button" className="btn btn-primary btn-xs" onClick={onOpenLogin}>
                    Log in
                  </button>
                </div>
              )}

              {/* Large Scoreboard Card */}
              <section className="panel-card scoreboard-card" aria-label="Live scoreboard">
                <div className="scoreboard-top">
                  <div className="scoreboard-identity">
                    <ConnectionBadge state={statusTone} />
                    <span className="cycle-tag">
                      Cycle {sc.cycle} · Innings {sc.innings}
                    </span>
                  </div>
                  <span className="meta-chip">{match.oversPerInnings} overs</span>
                </div>

                <WicketAlertsButton matchId={match.id} user={user} isOffline={isOffline} />

                <h1 className="match-title">{match.title}</h1>
                <p className="match-teams">
                  <strong>{battingTeam}</strong> batting vs {bowlingTeam}
                </p>

                <div className="score-hero">
                  <div className="score-main">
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
                      <span className="stat-label">
                        {sc.innings === 2 ? 'Target' : 'Seq'}
                      </span>
                      <span className="stat-val">
                        {sc.innings === 2 && sc.target ? sc.target : `#${displayLastSeq}`}
                      </span>
                    </div>
                  </div>
                </div>

                {statusTone !== 'live' && (
                  <p className={`score-stale-note stale-${statusTone}`} role="status" aria-live="polite">
                    {statusLabel} · last updated {formatTimeWithSeconds(lastUpdatedAt)}
                  </p>
                )}

                {sc.innings === 2 && (
                  <p className="innings-note">
                    1st innings: {match.teamA} {sc.innings1.runs}/{sc.innings1.wickets} ({sc.innings1.overs})
                  </p>
                )}

                {recentBalls.length > 0 && (
                  <div className="recent-strip" aria-label="Recent deliveries">
                    <span className="recent-label">Recent</span>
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
                      <div className="inline-alert alert-error" role="alert">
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

              {/* Latest Innings Summary (kept visible until a newer one arrives) */}
              <InningsSummaryCard summary={inningsSummary} />

              {/* Animated top-down cricket ground above the ball-by-ball feed */}
              <CricketGroundView
                lastBall={latestBall}
                liveBallSeq={newestBallSeq}
                totalRuns={sc.current.runs}
                totalWickets={sc.current.wickets}
                overs={sc.current.overs}
                connectionState={statusTone}
              />

              {/* Ball-by-ball Feed Card */}
              <section className="panel-card feed-card" aria-labelledby="feed-heading">
                <div className="panel-header">
                  <h2 id="feed-heading" className="panel-title">
                    Ball-by-ball Feed
                  </h2>
                  <span className="meta-chip">
                    {statusTone === 'live'
                      ? 'WebSocket live'
                      : statusTone === 'reconnecting'
                      ? 'Reconnecting…'
                      : `${feedBalls.length} balls`}
                  </span>
                </div>

                {missedLoadState && (
                  <div className="missed-progress-bar" role="status" aria-live="polite">
                    <div className="missed-progress-text">
                      <span>
                        {missedLoadState.cancelled
                          ? `Cancelled — loaded ${missedLoadState.loaded} of ${missedLoadState.total}`
                          : `Loaded ${missedLoadState.loaded} of ${missedLoadState.total}`}
                      </span>
                      {missedLoadState.unavailableCount > 0 && (
                        <span className="missed-unavailable-note">
                          {missedLoadState.unavailableCount} balls are older than we keep
                        </span>
                      )}
                      {missedLoadState.error && (
                        <span className="missed-unavailable-note">{missedLoadState.error}</span>
                      )}
                    </div>
                    {missedLoadState.active ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={handleCancelMissedLoad}
                      >
                        Cancel
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={() => setMissedLoadState(null)}
                      >
                        Dismiss
                      </button>
                    )}
                  </div>
                )}

                {feedBalls.length === 0 ? (
                  <div className="empty-state">
                    <p>
                      {user
                        ? 'No balls bowled yet — waiting for the first delivery.'
                        : 'Log in to stream every ball in real time.'}
                    </p>
                  </div>
                ) : (
                  <ol className="ball-feed">
                    {feedBalls.map((ball) => {
                      const badge = formatBallBadge(ball);
                      const isNew = ball.seq === newestBallSeq;
                      return (
                        <li
                          key={ball.seq}
                          className={`ball-row ${isNew ? 'ball-row-new' : ''}`}
                        >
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

                {feedBalls.length > 0 && hasMoreOlder && !isOffline && (
                  <div className="feed-load-older">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={handleLoadOlderBalls}
                      disabled={loadingOlder}
                    >
                      {loadingOlder ? 'Loading…' : 'Load older'}
                    </button>
                  </div>
                )}
                {olderError && (
                  <div className="inline-alert alert-error" role="alert" style={{ marginTop: 8 }}>
                    {olderError}
                  </div>
                )}
              </section>
            </>
          )}
        </main>

        {/* Right Column (Predict + Chat + Ask) */}
        <aside className="col col-right" aria-label="Predictions, fan chat, and ask the match">
          {match && sc ? (
            <>
              <div
                className="right-slot right-slot-predict"
                data-mobile-active={mobileTab === 'predict' ? 'true' : 'false'}
              >
                <PredictionCard
                  matchId={match.id}
                  cycle={sc.cycle}
                  targetInnings={predictionTarget.targetInnings}
                  targetOver={predictionTarget.targetOver}
                  ballsToLock={predictionTarget.ballsToLock}
                  isLockedByMatch={predictionTarget.isLockedByMatch}
                  existingPrediction={existingPrediction}
                  lastScoredPrediction={lastScoredPrediction}
                  user={user}
                  isOffline={isOffline}
                  onPredictionSaved={handlePredictionSaved}
                  onOpenLogin={onOpenLogin}
                />
              </div>

              <div
                className="right-slot right-slot-chat"
                data-mobile-active={mobileTab === 'chat' ? 'true' : 'false'}
              >
                <ChatPanel
                  matchId={match.id}
                  messages={chatMessages}
                  loading={chatLoading}
                  user={user}
                  isOffline={isOffline}
                  onMessageSent={mergeChatMessage}
                  onOpenLogin={onOpenLogin}
                />
              </div>

              <div
                className="right-slot right-slot-ask"
                data-mobile-active={mobileTab === 'ask' ? 'true' : 'false'}
              >
                <AskMatchCard matchId={match.id} isOffline={isOffline} />
              </div>

              {/* Phone-only Board tab panel */}
              <div
                className="right-slot mobile-only-board"
                data-mobile-active={mobileTab === 'board' ? 'true' : 'false'}
              >
                <LeaderboardCard
                  leaderboard={leaderboard}
                  loading={lbLoading}
                  currentUserId={user?.id}
                />
              </div>
            </>
          ) : loading ? (
            <FeedSkeleton />
          ) : null}
        </aside>
      </div>

      {/* Phone-only Bottom Tab Bar */}
      <nav className="bottom-tabs" aria-label="Match sections">
        {MOBILE_TABS.map(({ id, label, Icon }) => {
          const active = mobileTab === id;
          return (
            <button
              key={id}
              type="button"
              className={`bottom-tab ${active ? 'bottom-tab-active' : ''}`}
              aria-current={active ? 'page' : undefined}
              onClick={() => setMobileTab(id)}
            >
              <Icon size={20} />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
