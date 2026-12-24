export const BASE_RECONNECT_MS = 1000;
export const MAX_RECONNECT_MS = 10_000;
export const SILENCE_TIMEOUT_MS = 12_000;
export const SESSION_EXPIRED_MESSAGE = 'Session expired, please log in again';

/**
 * Exponential reconnect backoff: 1s, 2s, 4s, 8s, capped at 10s.
 */
export function getReconnectDelayMs(attempt) {
  const safeAttempt = Math.max(1, Math.trunc(attempt || 1));
  return Math.min(BASE_RECONNECT_MS * 2 ** (safeAttempt - 1), MAX_RECONNECT_MS);
}

/**
 * Restores auth state on app startup.
 * ONLY a confirmed HTTP 401 clears the token / logs the user out.
 * Network errors (status 0), timeouts, or 5xx keep the user logged in offline.
 */
export async function restoreSessionState({ token, cachedUser = null, fetchMe }) {
  if (!token) {
    return { status: 'guest', user: null, clearAuth: false };
  }

  try {
    const data = await fetchMe();
    if (data && data.user) {
      return { status: 'authenticated', user: data.user, clearAuth: false };
    }
    return { status: 'offline-authenticated', user: cachedUser, clearAuth: false };
  } catch (err) {
    if (err && err.status === 401) {
      return { status: 'expired', user: null, clearAuth: true };
    }
    return {
      status: 'offline-authenticated',
      user: cachedUser,
      clearAuth: false,
      error: err?.message || 'Unable to reach the server.',
    };
  }
}

/**
 * Framework-free WebSocket connection controller guaranteeing:
 * - At most ONE active socket and ONE pending reconnect timer at any time.
 * - 12-second application silence watchdog (heartbeat resets the timer).
 * - Immediate reconnect + backoff reset on online / visibilitychange.
 * - Safe ignore of {"type":"heartbeat"} frames.
 * - Single auth check on pre-open close so expired tokens log out once without looping.
 */
export function createWsConnectionController({
  createSocket,
  getUrl,
  onStatusChange = () => {},
  onMessage = () => {},
  onReconnectSuccess = () => {},
  verifySession = null,
  onSessionExpired = () => {},
  silenceTimeoutMs = SILENCE_TIMEOUT_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let activeSocket = null;
  let retryTimer = null;
  let silenceTimer = null;
  let retryAttempt = 0;
  let stopped = false;
  let isOffline = false;
  let hadConnectedBefore = false;
  let checkingAuth = false;
  let socketGen = 0;
  let openedSockets = 0;

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
  }

  function clearSilenceTimer() {
    if (silenceTimer !== null) {
      clearTimer(silenceTimer);
      silenceTimer = null;
    }
  }

  function detachAndCloseSocket(socket) {
    if (!socket) return;
    try {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      if (socket.readyState === 0 || socket.readyState === 1) {
        socket.close();
      }
    } catch {
      // Ignore close errors on stale sockets.
    }
  }

  function armSilenceTimer(gen, socket) {
    clearSilenceTimer();
    silenceTimer = setTimer(() => {
      silenceTimer = null;
      if (stopped || isOffline || gen !== socketGen || activeSocket !== socket) return;
      // Silent drop: no message (including heartbeat) arrived within 12s.
      detachAndCloseSocket(socket);
      activeSocket = null;
      scheduleReconnect();
    }, silenceTimeoutMs);
  }

  function scheduleReconnect() {
    if (stopped || isOffline) return;
    clearRetryTimer();
    clearSilenceTimer();

    retryAttempt += 1;
    const delay = getReconnectDelayMs(retryAttempt);
    onStatusChange('reconnecting', retryAttempt);

    retryTimer = setTimer(() => {
      retryTimer = null;
      connect({ resetBackoff: false });
    }, delay);
  }

  async function checkExpiredSessionOnce() {
    if (!verifySession || checkingAuth || stopped || isOffline) return false;
    checkingAuth = true;
    try {
      await verifySession();
      return false;
    } catch (err) {
      if (err && err.status === 401) {
        stopped = true;
        clearRetryTimer();
        clearSilenceTimer();
        onSessionExpired(SESSION_EXPIRED_MESSAGE);
        return true;
      }
      return false;
    } finally {
      checkingAuth = false;
    }
  }

  function connect({ resetBackoff = false } = {}) {
    if (stopped || isOffline) return null;
    clearRetryTimer();
    clearSilenceTimer();

    if (resetBackoff) {
      retryAttempt = 0;
    }

    // Ensure at most one socket exists at a time.
    if (activeSocket) {
      const stale = activeSocket;
      activeSocket = null;
      detachAndCloseSocket(stale);
    }

    socketGen += 1;
    const gen = socketGen;
    const url = getUrl();
    const socket = createSocket(url);
    activeSocket = socket;
    openedSockets += 1;

    let openedThisSocket = false;
    onStatusChange(retryAttempt > 0 ? 'reconnecting' : 'connecting', retryAttempt);

    socket.onopen = () => {
      if (stopped || gen !== socketGen || activeSocket !== socket) {
        detachAndCloseSocket(socket);
        return;
      }
      openedThisSocket = true;
      const wasReconnect = hadConnectedBefore || retryAttempt > 0;
      hadConnectedBefore = true;
      retryAttempt = 0;
      clearRetryTimer();
      armSilenceTimer(gen, socket);
      onStatusChange('live', 0);
      if (wasReconnect) {
        onReconnectSuccess();
      }
    };

    socket.onmessage = (event) => {
      if (stopped || gen !== socketGen || activeSocket !== socket) return;
      armSilenceTimer(gen, socket);

      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || msg.type === 'heartbeat') {
        return;
      }
      onMessage(msg);
    };

    socket.onerror = () => {
      if (stopped || gen !== socketGen || activeSocket !== socket) return;
      try {
        if (socket.readyState === 0 || socket.readyState === 1) {
          socket.close();
        }
      } catch {
        // Ignore close races.
      }
    };

    socket.onclose = async () => {
      if (stopped || gen !== socketGen || activeSocket !== socket) return;
      activeSocket = null;
      clearSilenceTimer();

      if (isOffline) {
        onStatusChange('offline', retryAttempt);
        return;
      }

      if (!openedThisSocket && verifySession) {
        const expired = await checkExpiredSessionOnce();
        if (expired || stopped) return;
      }

      scheduleReconnect();
    };

    return socket;
  }

  function handleOffline() {
    isOffline = true;
    clearRetryTimer();
    clearSilenceTimer();
    if (activeSocket) {
      const stale = activeSocket;
      activeSocket = null;
      detachAndCloseSocket(stale);
    }
    onStatusChange('offline', retryAttempt);
  }

  function handleOnline() {
    if (stopped) return;
    isOffline = false;
    connect({ resetBackoff: true });
  }

  function handleVisibilityChange(hidden) {
    if (stopped || isOffline || hidden) return;
    if (!activeSocket || activeSocket.readyState !== 1) {
      connect({ resetBackoff: true });
    }
  }

  function stop() {
    stopped = true;
    clearRetryTimer();
    clearSilenceTimer();
    if (activeSocket) {
      const stale = activeSocket;
      activeSocket = null;
      detachAndCloseSocket(stale);
    }
  }

  return {
    connect,
    handleOffline,
    handleOnline,
    handleVisibilityChange,
    stop,
    getState() {
      return {
        hasActiveSocket: Boolean(activeSocket),
        hasRetryTimer: retryTimer !== null,
        hasSilenceTimer: silenceTimer !== null,
        retryAttempt,
        isOffline,
        stopped,
        openedSockets,
      };
    },
  };
}
