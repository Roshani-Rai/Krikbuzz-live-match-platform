import { useEffect, useState } from 'react';
import { meApi } from './auth/api.js';
import { clearToken, getToken, setToken } from './auth/storage.js';
import LoginPage from './pages/LoginPage.jsx';
import SignupPage from './pages/SignupPage.jsx';
import HomePage from './pages/HomePage.jsx';
import MatchPage from './pages/MatchPage.jsx';

function readRoute() {
  const path = window.location.pathname;
  if (path === '/signup') return 'signup';
  if (path === '/login') return 'login';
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
    if (window.location.pathname !== path) {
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

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <header className="top-bar">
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

        <nav className="top-nav" aria-label="Main navigation">
          {user ? (
            <>
              <button
                type="button"
                className={`nav-btn ${route === 'match' ? 'nav-btn-active' : ''}`}
                onClick={() => navigate('match')}
              >
                Live
              </button>
              <button
                type="button"
                className={`nav-btn ${route === 'account' ? 'nav-btn-active' : ''}`}
                onClick={() => navigate('account')}
              >
                Account
              </button>
            </>
          ) : (
            <button
              type="button"
              className="nav-btn nav-btn-active"
              onClick={() => navigate(route === 'login' ? 'match' : 'login')}
            >
              {route === 'login' ? 'Live' : 'Log in'}
            </button>
          )}
        </nav>
      </header>

      <main id="main-content" className="main-content" tabIndex={-1}>
        {bootError && (
          <div className="alert alert-error" role="alert">
            {bootError}
          </div>
        )}

        {booting ? (
          <section className="card" aria-busy="true" aria-live="polite">
            <p className="loading-text">Loading…</p>
          </section>
        ) : route === 'account' && user ? (
          <HomePage user={user} onLogout={handleLogout} />
        ) : route === 'signup' && !user ? (
          <SignupPage
            onSuccess={handleAuthSuccess}
            onSwitchToLogin={() => navigate('login')}
          />
        ) : route === 'login' && !user ? (
          <LoginPage
            onSuccess={handleAuthSuccess}
            onSwitchToSignup={() => navigate('signup')}
          />
        ) : (
          <MatchPage user={user} onOpenLogin={() => navigate('login')} />
        )}
      </main>
    </div>
  );
}
