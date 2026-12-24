export default function InningsSummaryCard({ summary }) {
  if (!summary || !Array.isArray(summary.highlights) || summary.highlights.length === 0) {
    return null;
  }

  return (
    <section
      className="panel-card summary-card"
      aria-labelledby="summary-heading"
      aria-live="polite"
    >
      <div className="panel-header">
        <h2 id="summary-heading" className="panel-title">
          Innings summary
        </h2>
        <span className="summary-badge">Innings {summary.innings}</span>
      </div>

      <ol className="summary-list">
        {summary.highlights.slice(0, 3).map((text, idx) => (
          <li key={`${summary.innings}-${idx}`} className="summary-item">
            <span className="summary-num" aria-hidden="true">
              {idx + 1}
            </span>
            <span className="summary-text">{text}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
