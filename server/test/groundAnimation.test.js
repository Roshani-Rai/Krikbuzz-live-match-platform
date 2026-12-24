import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FIELDER_POSITIONS,
  MAX_ANIMATION_DURATION_MS,
  getBoundaryTarget,
  mapBallToAnimation,
  pickFielderIndex,
} from '../../client/src/utils/groundAnimation.js';

describe('Cricket ground ball-to-animation mapper', () => {
  it('maps 0 runs to a DOT animation stopping near the keeper', () => {
    const anim = mapBallToAnimation({ runs: 0, extraType: 'none', wicket: false });
    assert.equal(anim.type, 'dot');
    assert.equal(anim.label, 'DOT');
    assert.equal(anim.targetKind, 'keeper');
    assert.equal(anim.batterRunsBetweenStumps, 0);
    assert.ok(anim.durationMs > 0 && anim.durationMs < 1500);
  });

  it('maps 1, 2, and 3 runs to fielder shots with matching batter run counts', () => {
    for (const runs of [1, 2, 3]) {
      const anim = mapBallToAnimation({ runs, extraType: 'none', wicket: false });
      assert.equal(anim.type, 'run');
      assert.equal(anim.label, runs === 1 ? '1 RUN' : `${runs} RUNS`);
      assert.equal(anim.targetKind, 'fielder');
      assert.equal(anim.batterRunsBetweenStumps, runs);
      assert.ok(anim.durationMs <= MAX_ANIMATION_DURATION_MS);
    }
  });

  it('maps 4 to a blue FOUR boundary animation and 6 to a green SIX arc animation', () => {
    const four = mapBallToAnimation({ runs: 4, extraType: 'none', wicket: false });
    assert.equal(four.type, 'four');
    assert.equal(four.label, 'FOUR');
    assert.equal(four.tone, 'four');
    assert.equal(four.targetKind, 'boundary');
    assert.ok(four.durationMs < 1500);

    const six = mapBallToAnimation({ runs: 6, extraType: 'none', wicket: false });
    assert.equal(six.type, 'six');
    assert.equal(six.label, 'SIX');
    assert.equal(six.tone, 'six');
    assert.equal(six.targetKind, 'boundary-arc');
    assert.ok(six.durationMs < 1500);
  });

  it('maps wickets to a red WICKET animation even when paired with an extra', () => {
    const wicket = mapBallToAnimation({ runs: 0, extraType: 'none', wicket: true });
    assert.equal(wicket.type, 'wicket');
    assert.equal(wicket.label, 'WICKET');
    assert.equal(wicket.tone, 'wicket');
    assert.equal(wicket.targetKind, 'stumps');
    assert.equal(wicket.extraLabel, null);

    const wicketWide = mapBallToAnimation({ runs: 1, extraType: 'wide', wicket: true });
    assert.equal(wicketWide.type, 'wicket');
    assert.equal(wicketWide.extraLabel, 'WD');
  });

  it('maps wide and no-ball to amber WD and NB labels', () => {
    const wide = mapBallToAnimation({ runs: 1, extraType: 'wide', wicket: false });
    assert.equal(wide.type, 'wide');
    assert.equal(wide.label, 'WD');
    assert.equal(wide.extraLabel, 'WD');
    assert.equal(wide.tone, 'extra');
    assert.ok(wide.durationMs < 1500);

    const noBall = mapBallToAnimation({ runs: 1, extraType: 'no-ball', wicket: false });
    assert.equal(noBall.type, 'no-ball');
    assert.equal(noBall.label, 'NB');
    assert.equal(noBall.extraLabel, 'NB');
    assert.equal(noBall.tone, 'extra');
    assert.ok(noBall.durationMs < 1500);
  });

  it('handles missing/null ball safely and defines exactly 9 fielders', () => {
    const idle = mapBallToAnimation(null);
    assert.equal(idle.type, 'idle');
    assert.equal(idle.durationMs, 0);
    assert.equal(FIELDER_POSITIONS.length, 9);

    assert.equal(pickFielderIndex(() => 0), 0);
    assert.equal(pickFielderIndex(() => 0.9999), 8);

    const fourTarget = getBoundaryTarget(3, false);
    const sixTarget = getBoundaryTarget(3, true);
    assert.ok(Number.isFinite(fourTarget.x) && Number.isFinite(fourTarget.y));
    assert.ok(
      Math.hypot(sixTarget.x - 300, sixTarget.y - 180) >
        Math.hypot(fourTarget.x - 300, fourTarget.y - 180)
    );
  });
});
