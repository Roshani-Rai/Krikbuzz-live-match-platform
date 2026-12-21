import { useEffect, useState } from 'react';
import { meApi } from './auth/api.js';
import { clearToken, getToken, setToken } from './auth/storage.js';
import LoginPage from './pages/LoginPage.jsx';
import SignupPage from './pages/SignupPage.jsx';
import HomePage from './pages/HomePage.jsx';

function readRoute() {
  const path = window.location.pathname;
  if (path === '/signup') return 'signup';
  if (path === '/login') return 'login';
  return 'home';
}

export default function App() {
  const [route, setRoute] = useState(readRoute);
  const [user, setUser] = useState(null);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState('');

  function navigate(nextRoute) {
    const path = nextRoute === 'home' ? '/' : `/${nextRoute}`;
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
          if (readRoute() === 'home') {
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
          if (readRoute() !== 'home') {
            navigate('home');
          }
        }
      } catch (err) {
        if (!cancelled) {
          if (err.status === 401) {
            clearToken();
            setUser(null);
            navigate('login');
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
    navigate('home');
  }

  function handleLogout() {
    clearToken();
    setUser(null);
    navigate('login');
  }

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="brand">
          <span className="brand-dot" aria-hidden="true" />
          <span className="brand-name">Krikbuzz Live</span>
        </div>
        <span className="brand-tag">Match Centre</span>
      </header>

      <main className="main-content">
        {bootError && (
          <div className="alert alert-error" role="alert">
            {bootError}
          </div>
        )}

        {booting ? (
          <section className="card" aria-busy="true" aria-live="polite">
            <p className="loading-text">Loading your account…</p>
          </section>
        ) : user ? (
          <HomePage user={user} onLogout={handleLogout} />
        ) : route === 'signup' ? (
          <SignupPage
            onSuccess={handleAuthSuccess}
            onSwitchToLogin={() => navigate('login')}
          />
        ) : (
          <LoginPage
            onSuccess={handleAuthSuccess}
            onSwitchToSignup={() => navigate('signup')}
          />
        )}
      </main>
    </div>
  );
}
