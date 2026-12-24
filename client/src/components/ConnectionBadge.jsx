export default function ConnectionBadge({ state = 'offline', compact = false }) {
  if (state === 'live') {
    return (
      <span className={`live-badge status-badge-live ${compact ? 'status-badge-compact' : ''}`}>
        <span className="live-pulse-dot" aria-hidden="true" />
        LIVE
      </span>
    );
  }

  if (state === 'reconnecting') {
    return (
      <span className={`live-badge status-badge-reconnecting ${compact ? 'status-badge-compact' : ''}`}>
        <span className="status-spinner" aria-hidden="true" />
        {compact ? 'RETRYING...' : 'RECONNECTING...'}
      </span>
    );
  }

  return (
    <span className={`live-badge status-badge-offline ${compact ? 'status-badge-compact' : ''}`}>
      <span className="status-dot-grey" aria-hidden="true" />
      OFFLINE
    </span>
  );
}
