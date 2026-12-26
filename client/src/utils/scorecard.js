export function formatOvers(legalBalls) {
  const safeBalls = Math.max(0, Math.floor(Number(legalBalls) || 0));
  return `${Math.floor(safeBalls / 6)}.${safeBalls % 6}`;
}

export function computeScorecard(balls = []) {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;

  for (const ball of balls) {
    runs += Number(ball.runs) || 0;
    if (ball.wicket) wickets += 1;
    const isLegal =
      typeof ball.isLegal === 'boolean'
        ? ball.isLegal
        : ball.extraType !== 'wide' && ball.extraType !== 'no-ball';
    if (isLegal) legalBalls += 1;
  }

  return {
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: legalBalls === 0 ? 0 : Number(((runs * 6) / legalBalls).toFixed(2)),
    totalBalls: balls.length,
  };
}

export function computeLiveScorecards(balls = [], fallbackCycle = 1, fallbackInnings = 1) {
  if (balls.length === 0) {
    const empty = computeScorecard([]);
    return {
      cycle: fallbackCycle,
      innings: fallbackInnings,
      current: empty,
      target: null,
      innings1: empty,
      innings2: empty,
    };
  }

  const latestBall = balls[balls.length - 1];
  const cycle = latestBall.cycle;
  const innings = latestBall.innings;
  const cycleBalls = balls.filter((b) => b.cycle === cycle);
  const innings1 = computeScorecard(cycleBalls.filter((b) => b.innings === 1));
  const innings2 = computeScorecard(cycleBalls.filter((b) => b.innings === 2));

  return {
    cycle,
    innings,
    current: innings === 2 ? innings2 : innings1,
    target: innings === 2 ? innings1.runs + 1 : null,
    innings1,
    innings2,
  };
}

function applyBallToInningsTotal(prev, ball) {
  const runs = (prev?.runs || 0) + (Number(ball.runs) || 0);
  const wickets = (prev?.wickets || 0) + (ball.wicket ? 1 : 0);
  const isLegal =
    typeof ball.isLegal === 'boolean'
      ? ball.isLegal
      : ball.extraType !== 'wide' && ball.extraType !== 'no-ball';
  const legalBalls = (prev?.legalBalls || 0) + (isLegal ? 1 : 0);
  const totalBalls = (prev?.totalBalls || 0) + 1;

  return {
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: legalBalls === 0 ? 0 : Number(((runs * 6) / legalBalls).toFixed(2)),
    totalBalls,
  };
}

/**
 * Incrementally advances server-provided scoreboard totals by one live ball
 * so the scoreboard never depends on the truncated visible feed list.
 */
export function applyBallToMatchScorecards(prev, ball) {
  const empty = computeScorecard([]);
  const baseCycle = prev?.cycle ?? ball.cycle ?? 1;

  let innings1 = prev?.innings1 || empty;
  let innings2 = prev?.innings2 || empty;
  const cycle = ball.cycle || baseCycle;

  if (cycle > baseCycle) {
    innings1 = empty;
    innings2 = empty;
  } else if (cycle < baseCycle) {
    return prev;
  }

  if (ball.innings === 2) {
    innings2 = applyBallToInningsTotal(innings2, ball);
  } else {
    innings1 = applyBallToInningsTotal(innings1, ball);
  }

  const innings = ball.innings === 2 ? 2 : 1;
  return {
    cycle,
    innings,
    current: innings === 2 ? innings2 : innings1,
    target: innings === 2 ? innings1.runs + 1 : null,
    innings1,
    innings2,
  };
}
