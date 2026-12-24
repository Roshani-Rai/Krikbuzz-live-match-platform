import { useMemo, useState } from 'react';
import { resetPasswordApi } from '../auth/api.js';

export default function ResetPasswordPage({ onGoToLogin, onRequestNewLink }) {
  const token = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return (params.get('token') || '').trim();
  }, []);

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');

    if (!token) {
      setError('This reset link is missing a token. Please request a new one.');
      return;
    }
    if (password.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match. Please enter the same password twice.');
      return;
    }

    setLoading(true);
    try {
      const data = await resetPasswordApi({ token, password });
      setSuccessMessage(
        data?.message || 'Your password has been reset. You can now log in.'
      );
      setPassword('');
      setConfirmPassword('');
    } catch (err) {
      setError(err.message || 'This reset link is invalid or has expired.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="card" aria-labelledby="reset-heading">
      <h1 id="reset-heading" className="card-title">
        Set a new password
      </h1>
      <p className="card-subtitle">
        Choose a strong password of at least 8 characters for your account.
      </p>

      {successMessage ? (
        <>
          <div className="alert alert-success" role="status" aria-live="polite">
            {successMessage}
          </div>
          <div className="button-stack">
            <button type="button" className="btn btn-primary" onClick={onGoToLogin}>
              Log in
            </button>
          </div>
        </>
      ) : !token ? (
        <>
          <div className="alert alert-error" role="alert">
            This reset link is invalid or incomplete. Please request a new password reset link.
          </div>
          <div className="button-stack">
            <button type="button" className="btn btn-primary" onClick={onRequestNewLink}>
              Request a new link
            </button>
            <button type="button" className="btn btn-secondary" onClick={onGoToLogin}>
              Back to log in
            </button>
          </div>
        </>
      ) : (
        <>
          {error && (
            <div className="alert alert-error" role="alert">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} noValidate aria-busy={loading}>
            <div className="field">
              <label htmlFor="reset-password">New password</label>
              <input
                id="reset-password"
                type="password"
                name="password"
                autoComplete="new-password"
                placeholder="At least 8 characters"
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={loading}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="reset-confirm-password">Confirm new password</label>
              <input
                id="reset-confirm-password"
                type="password"
                name="confirmPassword"
                autoComplete="new-password"
                placeholder="Re-enter your new password"
                minLength={8}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                disabled={loading}
                required
              />
            </div>

            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? 'Updating password…' : 'Update password'}
            </button>
          </form>

          <p className="switch-text">
            Link expired?{' '}
            <a
              href="/forgot-password"
              className="text-link"
              onClick={(e) => {
                e.preventDefault();
                onRequestNewLink();
              }}
            >
              Request a new one
            </a>
          </p>
        </>
      )}
    </section>
  );
}
