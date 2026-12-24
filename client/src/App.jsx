import { useEffect, useState } from 'react';
import { meApi } from './auth/api.js';
import { clearToken, getToken, setToken } from './auth/storage.js';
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
      if (!token) {
        if (!cancelled) {
          setBooting(false);
          if (readRoute() === 'account') {
            navigate('login');
          }
        }
        return;
      }

      try {
        const data = await meApi();
        if (!cancelled) {
          setUser(data.user);
          setBootError('');
          if (readRoute() === 'login' || readRoute() === 'signup') {
            navigate('match');
          }
        }
      } catch (err) {
        if (!cancelled) {
          if (err.status === 401) {
            clearToken();
            setUser(null);
            if (readRoute() === 'account') {
              navigate('login');
            }
          } else {
            setBootError(err.message || 'Unable to verify your session.');
          }
        }
      } finally {
        if (!cancelled) {
          setBooting(false);
        }
      }
    }

    restoreSession();
    return () => {
      cancelled = true;
    };
  }, []);

  function handleAuthSuccess({ token, user: authUser }) {
    setToken(token);
    setUser(authUser);
    setBootError('');
    navigate('match');
  }

  function handleLogout() {
    clearToken();
    setUser(null);
    navigate('match');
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
    />
  );
}
