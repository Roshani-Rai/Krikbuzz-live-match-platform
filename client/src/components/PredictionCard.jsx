import { useState } from 'react';
import { submitPredictionApi } from '../auth/api.js';

const BUCKETS = [
  { value: '0-5', label: '0-5', hint: 'Quiet' },
  { value: '6-10', label: '6-10', hint: 'Steady' },
  { value: '11+', label: '11+', hint: 'Big over' },
];

export default function PredictionCard({
  matchId,
  cycle,
  targetInnings,
  targetOver,
  ballsToLock = null,
  isLockedByMatch,
  existingPrediction,
  lastScoredPrediction,
  user,
  isOffline = false,
  onPredictionSaved,
  onOpenLogin,
}) {
  const [submitting, setSubmitting] = useState('');
  const [error, setError] = useState('');

  const hasSubmitted = Boolean(existingPrediction);
  const locked = !user || isOffline || isLockedByMatch || hasSubmitted;

  async function handlePick(bucket) {
    if (locked || submitting) return;
    setError('');
    setSubmitting(bucket);
    try {
      const data = await submitPredictionApi(matchId, {
        innings: targetInnings,
        over: targetOver,
        bucket,
      });
      if (data.prediction) {
        onPredictionSaved(data.prediction);
      }
    } catch (err) {
      setError(err.message || 'Could not save prediction.');
    } finally {
      setSubmitting('');
    }
  }

  let badgeText = 'OPEN';
  let badgeClass = 'pred-badge-open';
  if (isOffline) {
    badgeText = 'OFFLINE';
    badgeClass = 'pred-badge-locked';
  } else if (hasSubmitted) {
    badgeText = 'LOCKED IN';
    badgeClass = 'pred-badge-saved';
  } else if (isLockedByMatch) {
    badgeText = 'LOCKED';
    badgeClass = 'pred-badge-locked';
  } else if (!user) {
    badgeText = 'LOG IN';
    badgeClass = 'pred-badge-locked';
  }

  // Pure UI countdown derived from legal balls remaining in the current over.
  const showCountdown = !isLockedByMatch && ballsToLock !== null && ballsToLock > 0;
  const approxSeconds = showCountdown ? Math.round(ballsToLock * 2.5) : 0;
  const progressPct = showCountdown
    ? Math.max(8, Math.min(100, ((6 - ballsToLock) / 6) * 100))
    : 100;

  return (
    <section className="panel-card prediction-card" aria-labelledby="prediction-heading">
      <div className="panel-header">
        <div>
          <h2 id="prediction-heading" className="panel-title">
            Predict Next Over
          </h2>
          <p className="pred-subtitle">
            {isLockedByMatch
              ? `Cycle ${cycle} · Waiting for next cycle`
              : `Innings ${targetInnings} · Over ${targetOver + 1}`}
          </p>
        </div>
        <span className={`pred-badge ${badgeClass}`}>{badgeText}</span>
      </div>

      {showCountdown && (
        <div className="countdown-wrap" aria-live="polite">
          <div className="countdown-meta">
            <span>{hasSubmitted ? 'Over starts in' : 'Locks in'}</span>
            <strong>
              {ballsToLock} {ballsToLock === 1 ? 'ball' : 'balls'} (~{approxSeconds}s)
            </strong>
          </div>
          <div className="countdown-track" aria-hidden="true">
            <div className="countdown-fill" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
      )}

      {lastScoredPrediction && (
        <div
          className={`inline-alert ${
            lastScoredPrediction.pointsAwarded === 10
              ? 'alert-success'
              : lastScoredPrediction.pointsAwarded === 3
              ? 'alert-warning'
              : 'alert-info'
          }`}
          role="status"
        >
          Last over: picked <strong>{lastScoredPrediction.bucket}</strong>, actual{' '}
          <strong>
            {lastScoredPrediction.actualRuns} ({lastScoredPrediction.actualBucket})
          </strong>{' '}
          → <strong>+{lastScoredPrediction.pointsAwarded} pts</strong>
        </div>
      )}

      {error && (
        <div className="inline-alert alert-error" role="alert">
          {error}
        </div>
      )}

      <div className="bucket-grid" role="group" aria-label="Runs bucket prediction">
        {BUCKETS.map((b) => {
          const isSelected = existingPrediction?.bucket === b.value;
          const isBusy = submitting === b.value;
          return (
            <button
              key={b.value}
              type="button"
              className={`bucket-btn ${isSelected ? 'bucket-btn-selected' : ''}`}
              disabled={locked || Boolean(submitting)}
              aria-pressed={isSelected}
              onClick={() => handlePick(b.value)}
            >
              <span className="bucket-label">{isBusy ? '…' : b.label}</span>
              <span className="bucket-hint">{b.hint}</span>
            </button>
          );
        })}
      </div>

      <p className="pred-footnote">
        {isOffline
          ? 'Predictions are paused while you are offline. Reconnect to play.'
          : hasSubmitted
          ? `Pick (${existingPrediction.bucket}) locked in. Exact = 10 pts · Adjacent = 3 pts.`
          : isLockedByMatch
          ? 'All overs in this cycle started. Reopens next cycle.'
          : !user
          ? 'Log in to predict and earn leaderboard points.'
          : 'Exact bucket = 10 pts · Adjacent = 3 pts.'}
      </p>

      {!user && (
        <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenLogin}>
          Log in to predict
        </button>
      )}
    </section>
  );
}
