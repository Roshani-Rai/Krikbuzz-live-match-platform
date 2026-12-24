// Persistent token storage helper.
// Uses localStorage under a single key ("krikbuzz_token") so login survives
// page refreshes and new tabs. Never stores passwords or logs tokens.
// Only clear the token on explicit logout or a confirmed HTTP 401 from auth.
const TOKEN_KEY = 'krikbuzz_token';
const USER_CACHE_KEY = 'krikbuzz_user';

export function getToken() {
  try {
    return window.localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setToken(token) {
  try {
    if (token) {
      window.localStorage.setItem(TOKEN_KEY, token);
    }
  } catch {
    // Ignore storage errors (e.g., restricted private browsing).
  }
}

export function getCachedUser() {
  try {
    const raw = window.localStorage.getItem(USER_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.id || !parsed.email) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function setCachedUser(user) {
  try {
    if (user && user.id) {
      window.localStorage.setItem(
        USER_CACHE_KEY,
        JSON.stringify({
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          createdAt: user.createdAt,
        })
      );
    }
  } catch {
    // Ignore storage errors.
  }
}

export function clearToken() {
  try {
    window.localStorage.removeItem(TOKEN_KEY);
    window.localStorage.removeItem(USER_CACHE_KEY);
  } catch {
    // Ignore storage errors.
  }
}
