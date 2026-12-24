import { useState } from 'react';
import { forgotPasswordApi } from '../auth/api.js';

export default function ForgotPasswordPage({ onBackToLogin }) {
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  async function handleSubmit(event) {
    event.preventDefault();
    setError('');

    const cleanEmail = email.trim();
    if (!cleanEmail) {
      setError('Please enter your email address.');
      return;
    }

    setLoading(true);
    try {
      const data = await forgotPasswordApi(cleanEmail);
      setSuccessMessage(
        data?.message || 'If that email exists, we sent a reset link'
      );
    } catch (err) {
      setError(err.message || 'Could not process your request. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="card" aria-labelledby="forgot-heading">
      <h1 id="forgot-heading" className="card-title">
        Reset your password
      </h1>
      <p className="card-subtitle">
        Enter the email address for your account and we&apos;ll send a reset link.
      </p>

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {successMessage ? (
        <>
          <div className="alert alert-success" role="status" aria-live="polite">
            {successMessage}
          </div>
          <p className="helper-text">
            Reset links expire after 15 minutes. Be sure to check your spam folder.
          </p>
          <div className="button-stack">
            <button type="button" className="btn btn-primary" onClick={onBackToLogin}>
              Back to log in
            </button>
          </div>
        </>
      ) : (
        <form onSubmit={handleSubmit} noValidate aria-busy={loading}>
          <div className="field">
            <label htmlFor="forgot-email">Email</label>
            <input
              id="forgot-email"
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

          <button type="submit" className="btn btn-primary" disabled={loading}>
            {loading ? 'Sending link…' : 'Send reset link'}
          </button>
        </form>
      )}

      <p className="switch-text">
        Remembered it?{' '}
        <a
          href="/login"
          className="text-link"
          onClick={(e) => {
            e.preventDefault();
            onBackToLogin();
          }}
        >
          Back to log in
        </a>
      </p>
    </section>
  );
}
