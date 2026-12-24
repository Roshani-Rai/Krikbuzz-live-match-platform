import { useState } from 'react';
import { loginApi } from '../auth/api.js';
import GoogleSignInButton from '../components/GoogleSignInButton.jsx';

export default function LoginPage({ onSuccess, onSwitchToSignup, onForgotPassword }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');

    const cleanEmail = email.trim();
    if (!cleanEmail || !password) {
      setError('Please enter both your email and password.');
      return;
    }

    setLoading(true);
    try {
      const data = await loginApi({ email: cleanEmail, password });
      onSuccess(data);
    } catch (err) {
      setError(err.message || 'Login failed. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="card" aria-labelledby="login-heading">
      <h1 id="login-heading" className="card-title">
        Welcome back
      </h1>
      <p className="card-subtitle">Log in to join Krikbuzz Live.</p>

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate aria-busy={loading}>
        <div className="field">
          <label htmlFor="login-email">Email</label>
          <input
            id="login-email"
            type="email"
            name="email"
            autoComplete="email"
            inputMode="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={loading}
            required
          />
        </div>

        <div className="field">
          <div className="field-label-row">
            <label htmlFor="login-password">Password</label>
            <a
              href="/forgot-password"
              className="text-link field-inline-link"
              onClick={(e) => {
                e.preventDefault();
                onForgotPassword?.();
              }}
            >
              Forgot password?
            </a>
          </div>
          <input
            id="login-password"
            type="password"
            name="password"
            autoComplete="current-password"
            placeholder="Enter your password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={loading}
            required
          />
        </div>

        <button type="submit" className="btn btn-primary" disabled={loading}>
          {loading ? 'Logging in…' : 'Log in'}
        </button>
      </form>

      <GoogleSignInButton
        onSuccess={onSuccess}
        onError={(msg) => setError(msg)}
        disabled={loading}
      />

      <p className="switch-text">
        New here?{' '}
        <a
          href="/signup"
          className="text-link"
          onClick={(e) => {
            e.preventDefault();
            onSwitchToSignup();
          }}
        >
          Create an account
        </a>
      </p>
    </section>
  );
}
