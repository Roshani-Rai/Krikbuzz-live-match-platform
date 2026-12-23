export default function LeaderboardCard({ leaderboard = [], loading, currentUserId }) {
  return (
    <section className="card leaderboard-card" aria-labelledby="leaderboard-heading">
      <div className="feed-header">
        <h2 id="leaderboard-heading" className="section-title">
          Live Leaderboard
        </h2>
        <span className="poll-note">Updated live</span>
      </div>

      {loading ? (
        <p className="loading-text">Loading leaderboard…</p>
      ) : leaderboard.length === 0 ? (
        <div className="empty-state">
          <p>No scores yet. Predict the next over to get on the board!</p>
        </div>
      ) : (
        <ol className="leaderboard-list">
          {leaderboard.map((entry) => {
            const isMe = currentUserId && entry.userId === currentUserId;
            const rankLabel =
              entry.rank === 1
                ? '1st'
                : entry.rank === 2
                ? '2nd'
                : entry.rank === 3
                ? '3rd'
                : `#${entry.rank}`;
            return (
              <li
                key={entry.userId}
                className={`leaderboard-row ${isMe ? 'leaderboard-row-me' : ''}`}
              >
                <span className={`rank-pill rank-${entry.rank <= 3 ? entry.rank : 'other'}`}>
                  {rankLabel}
                </span>
                <div className="lb-user">
                  <span className="lb-name">
                    {entry.name} {isMe ? <span className="you-tag">(You)</span> : null}
                  </span>
                  <span className="lb-meta">
                    {entry.correctCount} exact · {entry.adjacentCount} close
                  </span>
                </div>
                <span className="lb-points">{entry.points} pts</span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
