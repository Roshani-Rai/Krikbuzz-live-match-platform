/**
 * Pure cricket scorecard helpers.
 * No database calls, no mutations, no side effects.
 */

export function isLegalDelivery(ball) {
  if (typeof ball.isLegal === 'boolean') {
    return ball.isLegal;
  }
  return (
    ball.extraType !== 'wide' &&
    ball.extraType !== 'no-ball' &&
    ball.extraType !== 'w' &&
    ball.extraType !== 'nb'
  );
}

export function formatOvers(legalBalls) {
  const safeBalls = Math.max(0, Math.floor(Number(legalBalls) || 0));
  const completedOvers = Math.floor(safeBalls / 6);
  const ballsInCurrentOver = safeBalls % 6;
  return `${completedOvers}.${ballsInCurrentOver}`;
}

export function computeScorecard(balls = []) {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;

  for (const ball of balls) {
    const ballRuns = Number(ball.runs) || 0;
    runs += ballRuns;

    if (ball.wicket) {
      wickets += 1;
    }

    if (isLegalDelivery(ball)) {
      legalBalls += 1;
    }
  }

  const overs = formatOvers(legalBalls);
  const runRate = legalBalls === 0 ? 0 : Number(((runs * 6) / legalBalls).toFixed(2));

  return {
    runs,
    wickets,
    legalBalls,
    overs,
    runRate,
    totalBalls: balls.length,
  };
}

export function computeMatchScorecards(balls = [], cycle = 1, innings = 1) {
  const cycleBalls = balls.filter((b) => b.cycle === cycle);
  const innings1Balls = cycleBalls.filter((b) => b.innings === 1);
  const innings2Balls = cycleBalls.filter((b) => b.innings === 2);

  const innings1 = computeScorecard(innings1Balls);
  const innings2 = computeScorecard(innings2Balls);
  const active = innings === 2 ? innings2 : innings1;

  return {
    cycle,
    innings,
    current: active,
    target: innings === 2 ? innings1.runs + 1 : null,
    innings1,
    innings2,
  };
}
