import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BATTER_CREASE,
  BATTER_STUMPS,
  BOUNDARY_RX,
  BOUNDARY_RY,
  BOWLER_RELEASE,
  BOWLER_START,
  FIELDER_POSITIONS,
  GROUND_CENTER,
  KEEPER_POS,
  NON_STRIKER_CREASE,
  SCENE_DURATION_MS,
  buildBallScene,
  sampleBallScene,
} from '../../client/src/utils/groundAnimation.js';

describe('Full 2.4s cricket delivery scene builder', () => {
  it('uses a 2.4s duration so every scene finishes before the next 3s delivery', () => {
    assert.equal(SCENE_DURATION_MS, 2400);
    assert.ok(SCENE_DURATION_MS < 3000);
  });

  it('builds a dot ball scene ending at the keeper with 0 runs between wickets', () => {
    const scene = buildBallScene({ seq: 1, runs: 0, extraType: 'none', wicket: false });
    assert.equal(scene.type, 'dot');
    assert.equal(scene.label, 'DOT');
    assert.equal(scene.runsBetweenWickets, 0);
    assert.equal(scene.batSwings, true);
    assert.equal(scene.ballEndPoint.x, KEEPER_POS.x);
    assert.ok(scene.ballEndPoint.y <= KEEPER_POS.y);
  });

  it('builds 1, 2, and 3 run scenes with outfield targets, fielder throw, and exact batter crossings', () => {
    for (const runs of [1, 2, 3]) {
      const scene = buildBallScene({ seq: 10 + runs, runs, extraType: 'none', wicket: false });
      assert.equal(scene.type, 'run');
      assert.equal(scene.runsBetweenWickets, runs);
      assert.equal(scene.fielderRole, 'throw');
      assert.ok(scene.fielderIdx >= 0 && scene.fielderIdx < FIELDER_POSITIONS.length);
      assert.equal(scene.batSwings, true);
      assert.ok(Number.isFinite(scene.ballEndPoint.x) && Number.isFinite(scene.ballEndPoint.y));
    }
  });

  it('builds FOUR and FIVE (overthrows) scenes flashing the boundary rope blue', () => {
    const four = buildBallScene({ seq: 4, runs: 4, extraType: 'none', wicket: false });
    assert.equal(four.type, 'four');
    assert.equal(four.label, 'FOUR!');
    assert.equal(four.runsBetweenWickets, 0.5);
    assert.equal(four.fielderRole, 'chase');
    assert.equal(four.ropeFlashTone, 'four');

    const distRatio = Math.hypot(
      (four.ballEndPoint.x - GROUND_CENTER.x) / BOUNDARY_RX,
      (four.ballEndPoint.y - GROUND_CENTER.y) / BOUNDARY_RY
    );
    assert.ok(distRatio >= 0.95 && distRatio <= 1.05, `Expected boundary point, got ratio ${distRatio}`);

    const five = buildBallScene({ seq: 5, runs: 5, extraType: 'none', wicket: false });
    assert.equal(five.type, 'five');
    assert.equal(five.label, '5 RUNS');
    assert.equal(five.runsBetweenWickets, 1);
    assert.equal(five.ropeFlashTone, 'four');
    assert.equal(five.fielderRole, 'chase');
  });

  it('builds a SIX scene soaring past the boundary rope with a separate ground shadow path', () => {
    const six = buildBallScene({ seq: 6, runs: 6, extraType: 'none', wicket: false });
    assert.equal(six.type, 'six');
    assert.equal(six.label, 'SIX!');
    assert.equal(six.runsBetweenWickets, 0);
    assert.equal(six.ropeFlashTone, 'six');

    const airDist = Math.hypot(
      (six.ballEndPoint.x - GROUND_CENTER.x) / BOUNDARY_RX,
      (six.ballEndPoint.y - GROUND_CENTER.y) / BOUNDARY_RY
    );
    const groundDist = Math.hypot(
      (six.ballGroundPathEnd.x - GROUND_CENTER.x) / BOUNDARY_RX,
      (six.ballGroundPathEnd.y - GROUND_CENTER.y) / BOUNDARY_RY
    );
    assert.ok(airDist > 1.05, 'SIX ball should clear the rope');
    assert.ok(airDist > groundDist, 'Air path should extend beyond ground shadow path');
  });

  it('builds a WICKET scene hitting the stumps with flying bails and batter walk-off', () => {
    const wicket = buildBallScene({ seq: 7, runs: 0, extraType: 'none', wicket: true });
    assert.equal(wicket.type, 'wicket');
    assert.equal(wicket.label, 'WICKET!');
    assert.equal(wicket.stumpsBreak, true);
    assert.equal(wicket.batterWalksOff, true);
    assert.deepEqual(wicket.ballEndPoint, { x: BATTER_STUMPS.x, y: BATTER_STUMPS.y });

    const mid = sampleBallScene(wicket, 0.72);
    assert.equal(mid.stumpsHot, true);
    assert.equal(mid.batterIsOut, true);
    assert.ok(mid.bailLeft.x < 0 && mid.bailRight.x > 0, 'Bails should fly apart');
    assert.ok(mid.newBatterOpacity > 0, 'New batter should walk in from the pavilion');
  });

  it('builds WIDE and NO BALL scenes with diving keeper and FREE HIT flag for no-ball', () => {
    const wide = buildBallScene({ seq: 8, runs: 1, extraType: 'wide', wicket: false });
    assert.equal(wide.type, 'wide');
    assert.equal(wide.label, 'WIDE');
    assert.equal(wide.extraLabel, 'WD');
    assert.equal(wide.isFreeHitNext, false);
    assert.ok(wide.keeperDivesSide === 1 || wide.keeperDivesSide === -1);

    const noBall = buildBallScene({ seq: 9, runs: 1, extraType: 'no-ball', wicket: false });
    assert.equal(noBall.type, 'no-ball');
    assert.equal(noBall.label, 'NO BALL');
    assert.equal(noBall.extraLabel, 'NB');
    assert.equal(noBall.isFreeHitNext, true);
    assert.ok(noBall.keeperDivesSide === 1 || noBall.keeperDivesSide === -1);
  });

  it('animates bowler run-up, batter/non-striker end swaps, and smooth reset back to start', () => {
    const oneRun = buildBallScene({ seq: 11, runs: 1, extraType: 'none', wicket: false });
    const start = sampleBallScene(oneRun, 0);
    const release = sampleBallScene(oneRun, 0.33);
    const midRun = sampleBallScene(oneRun, 0.72);
    const end = sampleBallScene(oneRun, 1);

    assert.equal(start.bowlerY, BOWLER_START.y);
    assert.ok(release.bowlerY > BOWLER_START.y && release.bowlerY <= BOWLER_RELEASE.y + 0.1);
    assert.ok(midRun.batterY < BATTER_CREASE.y, 'Striker should run toward bowler end');
    assert.ok(midRun.nonStrikerY > NON_STRIKER_CREASE.y, 'Non-striker should run toward striker end');
    assert.ok(Math.abs(end.bowlerY - BOWLER_START.y) < 0.5);
    assert.ok(Math.abs(end.batterY - BATTER_CREASE.y) < 0.5);
    assert.ok(Math.abs(end.nonStrikerY - NON_STRIKER_CREASE.y) < 0.5);
  });

  it('keeps buildBallScene deterministic for the same ball payload', () => {
    const ball = { seq: 42, over: 1, ballInOver: 3, runs: 4, extraType: 'none', wicket: false };
    assert.deepEqual(buildBallScene(ball), buildBallScene(ball));
  });
});
