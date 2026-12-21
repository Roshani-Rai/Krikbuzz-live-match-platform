import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeScorecard, formatOvers } from '../src/scorecard.js';

describe('scorecard pure function', () => {
  it('returns zeroed scorecard for empty balls array', () => {
    const sc = computeScorecard([]);
    assert.deepEqual(sc, {
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      overs: '0.0',
      runRate: 0,
      totalBalls: 0,
    });
  });

  it('formats overs like 4.3 using legal balls only', () => {
    assert.equal(formatOvers(0), '0.0');
    assert.equal(formatOvers(5), '0.5');
    assert.equal(formatOvers(6), '1.0');
    assert.equal(formatOvers(7), '1.1');
    assert.equal(formatOvers(27), '4.3');
  });

  it('handles wide, no-ball, bye, wicket, and an over boundary accurately', () => {
    const balls = [
      // Legal ball 1: 4 runs
      { runs: 4, extraType: 'none', isLegal: true, wicket: false },
      // Wide: adds 1 run, does NOT count as a legal ball
      { runs: 1, extraType: 'wide', isLegal: false, wicket: false },
      // Legal ball 2: dot
      { runs: 0, extraType: 'none', isLegal: true, wicket: false },
      // No-ball: adds 1 run, does NOT count as a legal ball
      { runs: 1, extraType: 'no-ball', isLegal: false, wicket: false },
      // Legal ball 3: wicket
      { runs: 0, extraType: 'none', isLegal: true, wicket: true },
      // Legal ball 4: bye (adds 1 run and IS legal)
      { runs: 1, extraType: 'bye', isLegal: true, wicket: false },
      // Legal ball 5: 2 runs
      { runs: 2, extraType: 'none', isLegal: true, wicket: false },
    ];

    const beforeOverEnd = computeScorecard(balls);
    assert.equal(beforeOverEnd.runs, 9);
    assert.equal(beforeOverEnd.wickets, 1);
    assert.equal(beforeOverEnd.legalBalls, 5);
    assert.equal(beforeOverEnd.overs, '0.5');
    assert.equal(beforeOverEnd.runRate, 10.8);
    assert.equal(beforeOverEnd.totalBalls, 7);

    // Legal ball 6 completes the over boundary -> 1.0
    const atOverEnd = computeScorecard([
      ...balls,
      { runs: 3, extraType: 'none', isLegal: true, wicket: false },
    ]);
    assert.equal(atOverEnd.runs, 12);
    assert.equal(atOverEnd.legalBalls, 6);
    assert.equal(atOverEnd.overs, '1.0');
    assert.equal(atOverEnd.runRate, 12);

    // Legal ball 7 begins next over -> 1.1
    const nextOver = computeScorecard([
      ...balls,
      { runs: 3, extraType: 'none', isLegal: true, wicket: false },
      { runs: 6, extraType: 'none', isLegal: true, wicket: false },
    ]);
    assert.equal(nextOver.runs, 18);
    assert.equal(nextOver.legalBalls, 7);
    assert.equal(nextOver.overs, '1.1');
    assert.equal(nextOver.runRate, 15.43);
  });
});
