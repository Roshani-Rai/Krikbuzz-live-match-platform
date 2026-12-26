import { useEffect, useRef } from 'react';

export default function LostBallsModal({
  missed,
  oldestAvailableSeq,
  fromSeq,
  onLoadMissed,
  onSkip,
}) {
  const loadBtnRef = useRef(null);

  useEffect(() => {
    loadBtnRef.current?.focus();
    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        onSkip();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onSkip]);

  const unavailableCount =
    typeof oldestAvailableSeq === 'number' &&
    typeof fromSeq === 'number' &&
    oldestAvailableSeq > fromSeq + 1
      ? oldestAvailableSeq - (fromSeq + 1)
      : 0;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onSkip();
        }
      }}
    >
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lost-balls-title"
        aria-describedby="lost-balls-desc"
      >
        <h2 id="lost-balls-title" className="modal-title">
          You caught up to live play
        </h2>
        <p id="lost-balls-desc" className="modal-body">
          You were away and missed {missed} balls. The scoreboard is up to date. You can load the missed balls.
        </p>
        {unavailableCount > 0 && (
          <p className="modal-note" role="status">
            {unavailableCount} balls are older than we keep.
          </p>
        )}
        <div className="modal-actions modal-actions-split">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onSkip}
          >
            Skip
          </button>
          <button
            ref={loadBtnRef}
            type="button"
            className="btn btn-primary"
            onClick={onLoadMissed}
          >
            Load missed balls
          </button>
        </div>
      </div>
    </div>
  );
}
