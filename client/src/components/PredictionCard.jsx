import { useState } from 'react';
import { submitPredictionApi } from '../auth/api.js';

const BUCKETS = [
  { value: '0-5', label: '0–5', hint: 'Quiet over' },
  { value: '6-10', label: '6–10', hint: 'Steady over' },
  { value: '11+', label: '11+', hint: 'Big over' },
];

export default function PredictionCard({
  matchId,
  cycle,
  targetInnings,
  targetOver,
  isLockedByMatch,
  existingPrediction,
  lastScoredPrediction,
  user,
  onPredictionSaved,
  onOpenLogin,
}) {
  const [submitting, setSubmitting] = useState('');
  const [error, setError] = useState('');

  const hasSubmitted = Boolean(existingPrediction);
  const locked = !user || isLockedByMatch || hasSubmitted;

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
  if (hasSubmitted) {
    badgeText = 'LOCKED IN';
    badgeClass = 'pred-badge-saved';
  } else if (isLockedByMatch) {
    badgeText = 'LOCKED';
    badgeClass = 'pred-badge-locked';
  } else if (!user) {
    badgeText = 'LOG IN';
    badgeClass = 'pred-badge-locked';
  }

  return (
    <section className="card prediction-card" aria-labelledby="prediction-heading">
      <div className="pred-header">
        <div>
          <h2 id="prediction-heading" className="section-title">
            Predict Next Over
          </h2>
          <p className="pred-subtitle">
            {isLockedByMatch
              ? `Cycle ${cycle} · Waiting for next cycle to open`
              : `Cycle ${cycle} · Innings ${targetInnings} · Over ${targetOver + 1}`}
          </p>
        </div>
        <span className={`pred-badge ${badgeClass}`}>{badgeText}</span>
      </div>

      {lastScoredPrediction && (
        <div
          className={`alert ${
            lastScoredPrediction.pointsAwarded === 10
              ? 'alert-success'
              : lastScoredPrediction.pointsAwarded === 3
              ? 'alert-warning'
              : 'alert-info'
          }`}
          role="status"
        >
          Last over result: you picked <strong>{lastScoredPrediction.bucket}</strong>, actual{' '}
          <strong>
            {lastScoredPrediction.actualRuns} runs ({lastScoredPrediction.actualBucket})
          </strong>{' '}
          → <strong>+{lastScoredPrediction.pointsAwarded} pts</strong>
        </div>
      )}

      {error && (
        <div className="alert alert-error" role="alert">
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
              <span className="bucket-label">{isBusy ? 'Saving…' : b.label}</span>
              <span className="bucket-hint">{b.hint}</span>
            </button>
          );
        })}
      </div>

      <p className="pred-footnote">
        {hasSubmitted
          ? `Your pick (${existingPrediction.bucket}) is locked in. Exact hit = 10 pts, adjacent = 3 pts.`
          : isLockedByMatch
          ? 'All overs in this cycle have started. Predictions reopen next cycle.'
          : !user
          ? 'Log in to predict and climb the live leaderboard.'
          : 'Pick runs before the first ball of the over. Exact = 10 pts · Adjacent = 3 pts.'}
      </p>

      {!user && (
        <button type="button" className="btn btn-secondary btn-compact-full" onClick={onOpenLogin}>
          Log in to predict
        </button>
      )}
    </section>
  );
}
