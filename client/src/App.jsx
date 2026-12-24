import { useEffect, useState } from 'react';
import { meApi } from './auth/api.js';
import {
  clearToken,
  getCachedUser,
  getToken,
  setCachedUser,
  setToken,
} from './auth/storage.js';
import {
  SESSION_EXPIRED_MESSAGE,
  restoreSessionState,
} from './utils/connectionManager.js';
import LoginPage from './pages/LoginPage.jsx';
import SignupPage from './pages/SignupPage.jsx';
import ForgotPasswordPage from './pages/ForgotPasswordPage.jsx';
import ResetPasswordPage from './pages/ResetPasswordPage.jsx';
import HomePage from './pages/HomePage.jsx';
import MatchPage from './pages/MatchPage.jsx';

function readRoute() {
  const path = window.location.pathname;
  if (path === '/signup') return 'signup';
  if (path === '/login') return 'login';
  if (path === '/forgot-password') return 'forgot-password';
  if (path === '/reset-password') return 'reset-password';
  if (path === '/account') return 'account';
  return 'match';
}

export default function App() {
  const [route, setRoute] = useState(readRoute);
  const [user, setUser] = useState(null);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState('');
  const [sessionExpiredShown, setSessionExpiredShown] = useState(false);

  function navigate(nextRoute) {
    const path = nextRoute === 'match' ? '/' : `/${nextRoute}`;
    if (window.location.pathname !== path || window.location.search) {
      window.history.pushState({}, '', path);
    }
    setRoute(nextRoute);
  }

  useEffect(() => {
    function onPopState() {
      setRoute(readRoute());
    }
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function restoreSession() {
      const token = getToken();
      const cachedUser = getCachedUser();
      const result = await restoreSessionState({
        token,
        cachedUser,
        fetchMe: () => meApi({ timeoutMs: 8000 }),
      });

      if (cancelled) return;

      if (result.status === 'guest') {
        setUser(null);
        setBooting(false);
        if (readRoute() === 'account') {
          navigate('login');
        }
        return;
      }

      if (result.status === 'authenticated') {
        setCachedUser(result.user);
        setUser(result.user);
        setBootError('');
        setSessionExpiredShown(false);
        if (readRoute() === 'login' || readRoute() === 'signup') {
          navigate('match');
        }
        setBooting(false);
        return;
      }

      if (result.status === 'expired') {
        clearToken();
        setUser(null);
        setBootError(SESSION_EXPIRED_MESSAGE);
        setSessionExpiredShown(true);
        setBooting(false);
        if (readRoute() === 'account') {
          navigate('login');
        }
        return;
      }

      // Network error, timeout, or 5xx: keep the token & cached user logged in offline.
      if (result.user) {
        setUser(result.user);
      }
      setBootError('');
      setBooting(false);
    }

    restoreSession();
    return () => {
      cancelled = true;
    };
  }, []);

  function handleAuthSuccess({ token, user: authUser }) {
    setToken(token);
    setCachedUser(authUser);
    setUser(authUser);
    setBootError('');
    setSessionExpiredShown(false);
    navigate('match');
  }

  function handleLogout() {
    clearToken();
    setUser(null);
    setBootError('');
    setSessionExpiredShown(false);
    navigate('match');
  }

  function handleSessionExpired(message = SESSION_EXPIRED_MESSAGE) {
    if (sessionExpiredShown) return;
    clearToken();
    setUser(null);
    setSessionExpiredShown(true);
    setBootError(message);
    navigate('login');
  }

  if (booting) {
    return (
      <div className="auth-shell">
        <div className="auth-brand">
          <span className="brand-dot" aria-hidden="true" />
          <span className="brand-name">Krikbuzz Live</span>
        </div>
        <main className="auth-main" aria-busy="true" aria-live="polite">
          <section className="card">
            <div className="skel skel-title" />
            <div className="skel skel-line" />
            <div className="skel skel-box" style={{ marginTop: 16 }} />
          </section>
        </main>
      </div>
    );
  }

  const isAuthScreen =
    (route === 'login' && !user) ||
    (route === 'signup' && !user) ||
    route === 'forgot-password' ||
    route === 'reset-password' ||
    (route === 'account' && user);

  if (isAuthScreen) {
    return (
      <div className="auth-shell">
        <a href="#auth-main" className="skip-link">
          Skip to main content
        </a>
        <header className="auth-topbar">
          <a
            href="/"
            className="brand"
            onClick={(e) => {
              e.preventDefault();
              navigate('match');
            }}
          >
            <span className="brand-dot" aria-hidden="true" />
            <span className="brand-name">Krikbuzz Live</span>
          </a>
          <button
            type="button"
            className="nav-btn"
            onClick={() => navigate('match')}
          >
            Back to Live
          </button>
        </header>

        <main id="auth-main" className="auth-main" tabIndex={-1}>
          {bootError && (
            <div className="inline-alert alert-error" role="alert">
              {bootError}
            </div>
          )}
          {route === 'account' && user ? (
            <HomePage user={user} onLogout={handleLogout} />
          ) : route === 'reset-password' ? (
            <ResetPasswordPage
              onGoToLogin={() => navigate('login')}
              onRequestNewLink={() => navigate('forgot-password')}
            />
          ) : route === 'forgot-password' ? (
            <ForgotPasswordPage onBackToLogin={() => navigate('login')} />
          ) : route === 'signup' ? (
            <SignupPage
              onSuccess={handleAuthSuccess}
              onSwitchToLogin={() => navigate('login')}
            />
          ) : (
            <LoginPage
              onSuccess={handleAuthSuccess}
              onSwitchToSignup={() => navigate('signup')}
              onForgotPassword={() => navigate('forgot-password')}
            />
          )}
        </main>
      </div>
    );
  }

  return (
    <MatchPage
      user={user}
      bootError={bootError}
      onOpenLogin={() => navigate('login')}
      onOpenAccount={() => navigate('account')}
      onLogout={handleLogout}
      onSessionExpired={handleSessionExpired}
    />
  );
}
