import { LeaderboardSkeleton } from './Skeletons.jsx';

export default function LeaderboardCard({ leaderboard = [], loading, currentUserId }) {
  const topTen = leaderboard.slice(0, 10);

  return (
    <section className="panel-card leaderboard-card" aria-labelledby="leaderboard-heading">
      <div className="panel-header">
        <h2 id="leaderboard-heading" className="panel-title">
          Leaderboard
        </h2>
        <span className="meta-chip">Top 10</span>
      </div>

      {loading ? (
        <LeaderboardSkeleton />
      ) : topTen.length === 0 ? (
        <div className="empty-state">
          <p>No scores yet — predict an over to climb the board.</p>
        </div>
      ) : (
        <ol className="leaderboard-list">
          {topTen.map((entry) => {
            const isMe = currentUserId && entry.userId === currentUserId;
            const rankLabel =
              entry.rank === 1
                ? '1'
                : entry.rank === 2
                ? '2'
                : entry.rank === 3
                ? '3'
                : String(entry.rank);
            return (
              <li
                key={entry.userId}
                className={`leaderboard-row ${isMe ? 'leaderboard-row-me' : ''}`}
                aria-current={isMe ? 'true' : undefined}
              >
                <span
                  className={`rank-pill rank-${entry.rank <= 3 ? entry.rank : 'other'}`}
                  aria-label={`Rank ${entry.rank}`}
                >
                  {rankLabel}
                </span>
                <div className="lb-user">
                  <span className="lb-name">
                    {entry.name} {isMe ? <span className="you-tag">You</span> : null}
                  </span>
                  <span className="lb-meta">
                    {entry.correctCount} exact · {entry.adjacentCount} close
                  </span>
                </div>
                <span className="lb-points">{entry.points}</span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
