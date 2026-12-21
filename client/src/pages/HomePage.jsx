import { useState } from 'react';
import { adminCheckApi } from '../auth/api.js';

export default function HomePage({ user, onLogout }) {
  const [adminStatus, setAdminStatus] = useState(null);
  const [checking, setChecking] = useState(false);

  async function handleAdminCheck() {
    setChecking(true);
    setAdminStatus(null);
    try {
      const data = await adminCheckApi();
      setAdminStatus({
        ok: true,
        message: `Admin access granted (${data.user.role}).`,
      });
    } catch (err) {
      setAdminStatus({
        ok: false,
        message: err.status === 403 ? 'Access denied (HTTP 403): Admin role required.' : err.message,
      });
    } finally {
      setChecking(false);
    }
  }

  return (
    <section className="card" aria-labelledby="account-heading">
      <div className="account-header">
        <div>
          <h1 id="account-heading" className="card-title">
            {user.name}
          </h1>
          <p className="card-subtitle">{user.email}</p>
        </div>
        <span className={`role-badge role-${user.role}`}>{user.role}</span>
      </div>

      <p className="helper-text">
        You are signed in with a verified Bearer token. Role checks are enforced on the server.
      </p>

      {adminStatus && (
        <div
          className={`alert ${adminStatus.ok ? 'alert-success' : 'alert-error'}`}
          role={adminStatus.ok ? 'status' : 'alert'}
        >
          {adminStatus.message}
        </div>
      )}

      <div className="button-stack">
        <button
          type="button"
          className="btn btn-secondary"
          onClick={handleAdminCheck}
          disabled={checking}
        >
          {checking ? 'Checking server…' : 'Test admin access'}
        </button>
        <button type="button" className="btn btn-danger" onClick={onLogout}>
          Log out
        </button>
      </div>
    </section>
  );
}
