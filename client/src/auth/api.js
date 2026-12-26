import { getToken } from './storage.js';

async function request(path, { method = 'GET', body, auth = false, timeoutMs = 0, signal } = {}) {
  const headers = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (auth) {
    const token = getToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  }

  let controller = null;
  let timer = null;
  let activeSignal = signal;
  if (timeoutMs > 0 && !signal && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    activeSignal = controller.signal;
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: activeSignal,
    });
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    const error = new Error(
      isAbort
        ? 'Request timed out. Please check your connection and try again.'
        : 'Could not reach the server. Please check your connection and try again.'
    );
    error.status = 0;
    error.isTimeout = Boolean(isAbort);
    throw error;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }

  return data;
}

export function signupApi({ name, email, password }) {
  return request('/api/auth/signup', {
    method: 'POST',
    body: { name, email, password },
  });
}

export function loginApi({ email, password }) {
  return request('/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
}

export function getPublicConfigApi() {
  return request('/api/config');
}

export function googleLoginApi(credential) {
  return request('/api/auth/google', {
    method: 'POST',
    body: { credential },
  });
}

export function forgotPasswordApi(email) {
  return request('/api/auth/forgot-password', {
    method: 'POST',
    body: { email },
  });
}

export function resetPasswordApi({ token, password }) {
  return request('/api/auth/reset-password', {
    method: 'POST',
    body: { token, password },
  });
}

export function meApi({ timeoutMs = 8000 } = {}) {
  return request('/api/auth/me', { auth: true, timeoutMs });
}

export function adminCheckApi() {
  return request('/api/admin/check', { auth: true });
}

export function getMatchesApi() {
  return request('/api/matches');
}

export function getMatchBallsApi(matchId, since = 0) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/balls?since=${since}`);
}

export function getMatchBallsAfterApi(matchId, afterSeq, limit = 200, { signal } = {}) {
  return request(
    `/api/matches/${encodeURIComponent(matchId)}/balls?after=${encodeURIComponent(
      afterSeq
    )}&limit=${encodeURIComponent(limit)}`,
    { auth: true, signal }
  );
}

export function getOlderMatchBallsApi(matchId, beforeSeq, limit = 50) {
  return request(
    `/api/matches/${encodeURIComponent(matchId)}/balls?before=${encodeURIComponent(
      beforeSeq
    )}&limit=${encodeURIComponent(limit)}`,
    { auth: true }
  );
}

export function simulateBallApi(matchId) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/simulate`, {
    method: 'POST',
    auth: true,
  });
}

export function submitPredictionApi(matchId, { innings, over, bucket }) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/predictions`, {
    method: 'POST',
    auth: true,
    body: { innings, over, bucket },
  });
}

export function getMyPredictionsApi(matchId) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/predictions/me`, {
    auth: true,
  });
}

export function getLeaderboardApi(matchId) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/leaderboard`);
}

export function getChatMessagesApi(matchId) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/chat`);
}

export function postChatMessageApi(matchId, text) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/chat`, {
    method: 'POST',
    auth: true,
    body: { text },
  });
}

export function askMatchApi(matchId, question) {
  return request(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
    method: 'POST',
    body: { question },
  });
}

export function getInningsSummaryApi(matchId, innings) {
  const query = innings === 1 || innings === 2 ? `?innings=${innings}` : '';
  return request(`/api/matches/${encodeURIComponent(matchId)}/summary${query}`);
}

export function getVapidPublicKeyApi() {
  return request('/api/push/public-key');
}

export function sendTestPushApi() {
  return request('/api/push/test', {
    method: 'POST',
    auth: true,
  });
}

export function subscribePushApi(matchId, subscription) {
  return request('/api/push/subscribe', {
    method: 'POST',
    auth: true,
    body: { matchId, subscription },
  });
}

export function unsubscribePushApi(endpoint) {
  return request('/api/push/unsubscribe', {
    method: 'POST',
    auth: true,
    body: { endpoint },
  });
}
