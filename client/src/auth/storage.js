// Token storage helper.
// The API contract requires Authorization: Bearer <token> (so HttpOnly cookies
// cannot be used here). We store only the raw JWT string in sessionStorage so
// it clears when the tab closes, never store passwords, never log tokens, and
// clear the token immediately on logout or any 401 response.
const TOKEN_KEY = 'krikbuzz_token';

export function getToken() {
  try {
    return window.sessionStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setToken(token) {
  try {
    if (token) {
      window.sessionStorage.setItem(TOKEN_KEY, token);
    }
  } catch {
    // Ignore storage errors (e.g., restricted private browsing).
  }
}

export function clearToken() {
  try {
    window.sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // Ignore storage errors.
  }
}
