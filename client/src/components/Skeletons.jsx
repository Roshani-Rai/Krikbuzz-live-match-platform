export function ScoreboardSkeleton() {
  return (
    <div className="panel-card scoreboard-card" aria-busy="true" aria-label="Loading scoreboard">
      <div className="skel skel-line skel-short" />
      <div className="skel skel-title" />
      <div className="skel skel-score" />
      <div className="skel-grid">
        <div className="skel skel-box" />
        <div className="skel skel-box" />
        <div className="skel skel-box" />
      </div>
    </div>
  );
}

export function FeedSkeleton() {
  return (
    <div className="panel-card feed-card" aria-busy="true" aria-label="Loading ball-by-ball feed">
      <div className="skel skel-line skel-short" />
      <div className="skel-stack">
        <div className="skel skel-row" />
        <div className="skel skel-row" />
        <div className="skel skel-row" />
        <div className="skel skel-row" />
      </div>
    </div>
  );
}

export function LeaderboardSkeleton() {
  return (
    <div className="skel-stack" aria-busy="true" aria-label="Loading leaderboard">
      <div className="skel skel-row-sm" />
      <div className="skel skel-row-sm" />
      <div className="skel skel-row-sm" />
      <div className="skel skel-row-sm" />
    </div>
  );
}

export function ChatSkeleton() {
  return (
    <div className="skel-stack" aria-busy="true" aria-label="Loading chat">
      <div className="skel skel-bubble" />
      <div className="skel skel-bubble skel-bubble-alt" />
      <div className="skel skel-bubble" />
    </div>
  );
}
