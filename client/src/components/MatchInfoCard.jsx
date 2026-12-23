export default function MatchInfoCard({ match, sc, displayLastSeq }) {
  if (!match || !sc) return null;

  const battingTeam = sc.innings === 1 ? match.teamA : match.teamB;
  const bowlingTeam = sc.innings === 1 ? match.teamB : match.teamA;

  return (
    <section className="panel-card info-card" aria-labelledby="match-info-heading">
      <div className="panel-header">
        <h2 id="match-info-heading" className="panel-title">
          Match Info
        </h2>
        <span className="meta-chip">{match.oversPerInnings} ov</span>
      </div>

      <p className="info-match-title">{match.title}</p>
      <p className="info-match-sub">
        <strong>{battingTeam}</strong> batting vs {bowlingTeam}
      </p>

      <div className="info-meta-grid">
        <div className="mini-kv">
          <span className="mini-kv-label">Cycle</span>
          <span className="mini-kv-val">#{sc.cycle}</span>
        </div>
        <div className="mini-kv">
          <span className="mini-kv-label">Innings</span>
          <span className="mini-kv-val">{sc.innings} of 2</span>
        </div>
        <div className="mini-kv">
          <span className="mini-kv-label">Last Seq</span>
          <span className="mini-kv-val">#{displayLastSeq}</span>
        </div>
        <div className="mini-kv">
          <span className="mini-kv-label">Format</span>
          <span className="mini-kv-val">T{match.oversPerInnings}</span>
        </div>
      </div>

      <div className="mini-scorecard" aria-label="Mini scorecard">
        <div className="mini-sc-header">
          <span className="mini-sc-team">{battingTeam}</span>
          <span className="mini-sc-tag">Innings {sc.innings}</span>
        </div>
        <div className="mini-sc-grid">
          <div>
            <span className="mini-sc-label">Runs</span>
            <span className="mini-sc-val">{sc.current.runs}</span>
          </div>
          <div>
            <span className="mini-sc-label">Wkts</span>
            <span className="mini-sc-val">{sc.current.wickets}</span>
          </div>
          <div>
            <span className="mini-sc-label">Overs</span>
            <span className="mini-sc-val">{sc.current.overs}</span>
          </div>
          <div>
            <span className="mini-sc-label">RR</span>
            <span className="mini-sc-val">{sc.current.runRate.toFixed(2)}</span>
          </div>
        </div>
        {sc.innings === 2 && (
          <p className="mini-sc-note">
            1st inn: {match.teamA} {sc.innings1.runs}/{sc.innings1.wickets} ({sc.innings1.overs}) · Target {sc.target}
          </p>
        )}
      </div>
    </section>
  );
}
