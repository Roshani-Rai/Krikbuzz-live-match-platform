import { useEffect, useRef } from 'react';

export default function LostBallsModal({ missed, shown, onClose }) {
  const okButtonRef = useRef(null);

  useEffect(() => {
    okButtonRef.current?.focus();
    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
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
          You were away for a while and missed {missed} balls. We are showing the latest {shown}. The scoreboard is up to date.
        </p>
        <div className="modal-actions">
          <button
            ref={okButtonRef}
            type="button"
            className="btn btn-primary"
            onClick={onClose}
          >
            OK
          </button>
        </div>
      </div>
    </div>
  );
}
