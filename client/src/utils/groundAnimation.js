export const GROUND_CENTER = { x: 300, y: 180 };
export const BOUNDARY_RX = 266;
export const BOUNDARY_RY = 152;
export const CIRCLE_RX = 118;
export const CIRCLE_RY = 74;

export const BOWLER_START = { x: 300, y: 84 };
export const BOWLER_RELEASE = { x: 300, y: 132 };
export const BOWLER_STUMPS = { x: 300, y: 136 };
export const NON_STRIKER_CREASE = { x: 290, y: 142 };
export const BATTER_CREASE = { x: 300, y: 218 };
export const BATTER_STUMPS = { x: 300, y: 224 };
export const KEEPER_POS = { x: 300, y: 254 };
export const PAVILION_POS = { x: 74, y: 60 };

// 9 fixed fielding positions around the ground.
export const FIELDER_POSITIONS = [
  { id: 'slip', label: 'Slip', x: 256, y: 250 },
  { id: 'gully', label: 'Gully', x: 202, y: 226 },
  { id: 'point', label: 'Point', x: 156, y: 178 },
  { id: 'cover', label: 'Cover', x: 180, y: 122 },
  { id: 'mid-off', label: 'Mid-off', x: 238, y: 94 },
  { id: 'mid-on', label: 'Mid-on', x: 362, y: 94 },
  { id: 'mid-wkt', label: 'Mid-wkt', x: 420, y: 128 },
  { id: 'sq-leg', label: 'Sq leg', x: 438, y: 186 },
  { id: 'fine-leg', label: 'Fine leg', x: 392, y: 256 },
];

export const MAX_ANIMATION_DURATION_MS = 1400;
export const SCENE_DURATION_MS = 2400;

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function clamp01(value) {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function easeOutCubic(t) {
  return 1 - (1 - t) ** 3;
}

function easeInOutQuad(t) {
  return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
}

function seededIndex(ball, length) {
  const seq = typeof ball?.seq === 'number' ? ball.seq : 0;
  const over = typeof ball?.over === 'number' ? ball.over : 0;
  const ballInOver = typeof ball?.ballInOver === 'number' ? ball.ballInOver : 0;
  const hash = Math.abs(seq * 17 + over * 7 + ballInOver * 13 + 3);
  return hash % length;
}

function findNearestFielderIndex(point) {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < FIELDER_POSITIONS.length; i += 1) {
    const f = FIELDER_POSITIONS[i];
    const dist = Math.hypot(f.x - point.x, f.y - point.y);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Picks a fielder index for 1-3 run shots.
 */
export function pickFielderIndex(randomFn = Math.random) {
  const value = Math.max(0, Math.min(0.9999, Number(randomFn())));
  return Math.floor(value * FIELDER_POSITIONS.length);
}

/**
 * Computes a boundary destination point on or slightly beyond the oval rope.
 */
export function getBoundaryTarget(seed = 0, isSix = false) {
  const angles = [-2.55, -2.05, -1.52, -0.95, -0.45, 0.15, 0.72, 1.35, 2.15, 2.75];
  const idx = Math.abs(Math.trunc(seed)) % angles.length;
  const angle = angles[idx];
  const scale = isSix ? 1.12 : 0.99;
  return {
    x: Math.round((GROUND_CENTER.x + Math.cos(angle) * BOUNDARY_RX * scale) * 10) / 10,
    y: Math.round((GROUND_CENTER.y + Math.sin(angle) * BOUNDARY_RY * scale) * 10) / 10,
  };
}

/**
 * Pure mapping from a WebSocket "ball" payload to a compact animation descriptor.
 * Uses only runs, extraType, and wicket fields.
 */
export function mapBallToAnimation(ball) {
  if (!ball || typeof ball !== 'object') {
    return {
      type: 'idle',
      label: '',
      extraLabel: null,
      tone: 'dot',
      batterRunsBetweenStumps: 0,
      targetKind: 'keeper',
      durationMs: 0,
      description: 'Waiting for the next delivery.',
    };
  }

  const runs = typeof ball.runs === 'number' && Number.isFinite(ball.runs) ? Math.max(0, ball.runs) : 0;
  const extraType = typeof ball.extraType === 'string' ? ball.extraType : 'none';
  const wicket = Boolean(ball.wicket);
  const extraLabel = extraType === 'wide' ? 'WD' : extraType === 'no-ball' ? 'NB' : null;

  if (wicket) {
    return {
      type: 'wicket',
      label: 'WICKET',
      extraLabel,
      tone: 'wicket',
      batterRunsBetweenStumps: 0,
      targetKind: 'stumps',
      durationMs: 1300,
      description: extraLabel
        ? `Wicket on a ${extraType === 'wide' ? 'wide' : 'no-ball'}. Stumps disturbed.`
        : 'Wicket! Stumps shattered.',
    };
  }

  if (extraType === 'wide') {
    return {
      type: 'wide',
      label: 'WD',
      extraLabel: 'WD',
      tone: 'extra',
      batterRunsBetweenStumps: 0,
      targetKind: 'wide-side',
      durationMs: 1000,
      description: `Wide ball, ${runs} extra ${runs === 1 ? 'run' : 'runs'}.`,
    };
  }

  if (extraType === 'no-ball') {
    return {
      type: 'no-ball',
      label: 'NB',
      extraLabel: 'NB',
      tone: 'extra',
      batterRunsBetweenStumps: 0,
      targetKind: 'wide-side',
      durationMs: 1050,
      description: `No-ball, ${runs} extra ${runs === 1 ? 'run' : 'runs'}.`,
    };
  }

  if (runs >= 6) {
    return {
      type: 'six',
      label: 'SIX',
      extraLabel: null,
      tone: 'six',
      batterRunsBetweenStumps: 0,
      targetKind: 'boundary-arc',
      durationMs: 1350,
      description: 'SIX! High arc over the boundary rope.',
    };
  }

  if (runs === 4) {
    return {
      type: 'four',
      label: 'FOUR',
      extraLabel: null,
      tone: 'four',
      batterRunsBetweenStumps: 0,
      targetKind: 'boundary',
      durationMs: 1200,
      description: 'FOUR! Ball races along the turf to the boundary rope.',
    };
  }

  if (runs >= 1 && runs <= 3) {
    return {
      type: 'run',
      label: runs === 1 ? '1 RUN' : `${runs} RUNS`,
      extraLabel: null,
      tone: 'run',
      batterRunsBetweenStumps: runs,
      targetKind: 'fielder',
      durationMs: 1060 + (runs - 1) * 140,
      description: `${runs} ${runs === 1 ? 'run' : 'runs'} taken between the wickets.`,
    };
  }

  return {
    type: 'dot',
    label: 'DOT',
    extraLabel: null,
    tone: 'dot',
    batterRunsBetweenStumps: 0,
    targetKind: 'keeper',
    durationMs: 950,
    description: 'Dot ball, collected by the wicketkeeper.',
  };
}

/**
 * Turns a WebSocket "ball" payload into a full 2.4-second choreographed scene.
 * Pure & deterministic (driven strictly by runs, extraType, wicket, and seq).
 */
export function buildBallScene(ball) {
  if (!ball || typeof ball !== 'object') {
    return {
      type: 'idle',
      label: '',
      extraLabel: null,
      isFreeHitNext: false,
      tone: 'dot',
      runsBetweenWickets: 0,
      batSwings: false,
      ballEndPoint: { x: KEEPER_POS.x, y: KEEPER_POS.y },
      ballGroundPathEnd: { x: KEEPER_POS.x, y: KEEPER_POS.y },
      fielderIdx: -1,
      fielderRole: 'none',
      keeperDivesSide: 0,
      stumpsBreak: false,
      batterWalksOff: false,
      ropeFlashTone: null,
      durationMs: 0,
      description: 'Waiting for the next delivery.',
    };
  }

  const runs = typeof ball.runs === 'number' && Number.isFinite(ball.runs) ? Math.max(0, ball.runs) : 0;
  const extraType = typeof ball.extraType === 'string' ? ball.extraType : 'none';
  const wicket = Boolean(ball.wicket);
  const seed = (typeof ball.seq === 'number' ? ball.seq : 0) * 3 + runs;

  if (wicket) {
    return {
      type: 'wicket',
      label: 'WICKET!',
      extraLabel: extraType === 'wide' ? 'WD' : extraType === 'no-ball' ? 'NB' : null,
      isFreeHitNext: extraType === 'no-ball',
      tone: 'wicket',
      runsBetweenWickets: 0,
      batSwings: true,
      ballEndPoint: { x: BATTER_STUMPS.x, y: BATTER_STUMPS.y },
      ballGroundPathEnd: { x: BATTER_STUMPS.x, y: BATTER_STUMPS.y },
      fielderIdx: -1,
      fielderRole: 'none',
      keeperDivesSide: 0,
      stumpsBreak: true,
      batterWalksOff: true,
      ropeFlashTone: null,
      durationMs: SCENE_DURATION_MS,
      description: 'WICKET! The ball hits the stumps, bails fly off, batter walks back to the pavilion, and a new batter arrives.',
    };
  }

  if (extraType === 'wide') {
    const side = seededIndex(ball, 2) === 0 ? 1 : -1;
    const endPoint = { x: KEEPER_POS.x + side * 42, y: KEEPER_POS.y - 4 };
    return {
      type: 'wide',
      label: 'WIDE',
      extraLabel: 'WD',
      isFreeHitNext: false,
      tone: 'extra',
      runsBetweenWickets: 0,
      batSwings: false,
      ballEndPoint: endPoint,
      ballGroundPathEnd: endPoint,
      fielderIdx: -1,
      fielderRole: 'none',
      keeperDivesSide: side,
      stumpsBreak: false,
      batterWalksOff: false,
      ropeFlashTone: null,
      durationMs: SCENE_DURATION_MS,
      description: `Wide ball, ${runs} extra ${runs === 1 ? 'run' : 'runs'}. Wicketkeeper dives sideways to collect.`,
    };
  }

  if (extraType === 'no-ball') {
    const side = seededIndex(ball, 2) === 0 ? -1 : 1;
    const endPoint = { x: KEEPER_POS.x + side * 38, y: KEEPER_POS.y - 2 };
    return {
      type: 'no-ball',
      label: 'NO BALL',
      extraLabel: 'NB',
      isFreeHitNext: true,
      tone: 'extra',
      runsBetweenWickets: 0,
      batSwings: true,
      ballEndPoint: endPoint,
      ballGroundPathEnd: endPoint,
      fielderIdx: -1,
      fielderRole: 'none',
      keeperDivesSide: side,
      stumpsBreak: false,
      batterWalksOff: false,
      ropeFlashTone: null,
      durationMs: SCENE_DURATION_MS,
      description: `No-ball! ${runs} extra ${runs === 1 ? 'run' : 'runs'}. Next delivery is a free hit.`,
    };
  }

  if (runs >= 6) {
    const target = getBoundaryTarget(seed, true);
    const groundTarget = getBoundaryTarget(seed, false);
    const fielderIdx = findNearestFielderIndex(groundTarget);
    return {
      type: 'six',
      label: 'SIX!',
      extraLabel: null,
      isFreeHitNext: false,
      tone: 'six',
      runsBetweenWickets: 0,
      batSwings: true,
      ballEndPoint: target,
      ballGroundPathEnd: groundTarget,
      fielderIdx,
      fielderRole: 'chase',
      keeperDivesSide: 0,
      stumpsBreak: false,
      batterWalksOff: false,
      ropeFlashTone: 'six',
      durationMs: SCENE_DURATION_MS,
      description: 'SIX! High arc flying cleanly over the boundary rope.',
    };
  }

  if (runs === 5) {
    const target = getBoundaryTarget(seed, false);
    const fielderIdx = findNearestFielderIndex(target);
    return {
      type: 'five',
      label: '5 RUNS',
      extraLabel: null,
      isFreeHitNext: false,
      tone: 'four',
      runsBetweenWickets: 1,
      batSwings: true,
      ballEndPoint: target,
      ballGroundPathEnd: target,
      fielderIdx,
      fielderRole: 'chase',
      keeperDivesSide: 0,
      stumpsBreak: false,
      batterWalksOff: false,
      ropeFlashTone: 'four',
      durationMs: SCENE_DURATION_MS,
      description: '5 runs! Boundary overthrows — batters cross once and the ball reaches the rope.',
    };
  }

  if (runs === 4) {
    const target = getBoundaryTarget(seed, false);
    const fielderIdx = findNearestFielderIndex(target);
    return {
      type: 'four',
      label: 'FOUR!',
      extraLabel: null,
      isFreeHitNext: false,
      tone: 'four',
      runsBetweenWickets: 0.5,
      batSwings: true,
      ballEndPoint: target,
      ballGroundPathEnd: target,
      fielderIdx,
      fielderRole: 'chase',
      keeperDivesSide: 0,
      stumpsBreak: false,
      batterWalksOff: false,
      ropeFlashTone: 'four',
      durationMs: SCENE_DURATION_MS,
      description: 'FOUR! Ball races along the ground to the boundary rope.',
    };
  }

  if (runs >= 1 && runs <= 3) {
    const fielderIdx = seededIndex(ball, FIELDER_POSITIONS.length);
    const fielder = FIELDER_POSITIONS[fielderIdx];
    const rollOutX = Math.round(lerp(BATTER_CREASE.x, fielder.x, 1.12) * 10) / 10;
    const rollOutY = Math.round(lerp(BATTER_CREASE.y, fielder.y, 1.12) * 10) / 10;
    return {
      type: 'run',
      label: runs === 1 ? '1 RUN' : `${runs} RUNS`,
      extraLabel: null,
      isFreeHitNext: false,
      tone: 'run',
      runsBetweenWickets: runs,
      batSwings: true,
      ballEndPoint: { x: rollOutX, y: rollOutY },
      ballGroundPathEnd: { x: rollOutX, y: rollOutY },
      fielderIdx,
      fielderRole: 'throw',
      keeperDivesSide: 0,
      stumpsBreak: false,
      batterWalksOff: false,
      ropeFlashTone: null,
      durationMs: SCENE_DURATION_MS,
      description: `${runs} ${runs === 1 ? 'run' : 'runs'} — batters cross between the wickets ${runs} ${runs === 1 ? 'time' : 'times'} as the fielder collects and throws back.`,
    };
  }

  return {
    type: 'dot',
    label: 'DOT',
    extraLabel: null,
    isFreeHitNext: false,
    tone: 'dot',
    runsBetweenWickets: 0,
    batSwings: true,
    ballEndPoint: { x: KEEPER_POS.x, y: KEEPER_POS.y - 6 },
    ballGroundPathEnd: { x: KEEPER_POS.x, y: KEEPER_POS.y - 6 },
    fielderIdx: -1,
    fielderRole: 'none',
    keeperDivesSide: 0,
    stumpsBreak: false,
    batterWalksOff: false,
    ropeFlashTone: null,
    durationMs: SCENE_DURATION_MS,
    description: 'Dot ball — defended cleanly and collected by the keeper.',
  };
}

/**
 * Samples positions/angles/opacities for every SVG actor at normalized time p in [0, 1].
 * 0.00-0.33 (0.0-0.8s): Bowler runs in toward the crease.
 * 0.33-0.50 (0.8-1.2s): Ball travels down the pitch to the batter.
 * 0.50-0.90 (1.2-2.16s): Bat swing, ball travel, player running/diving/chasing/wicket.
 * 0.90-1.00 (2.16-2.4s): Smooth reset back to starting spots.
 */
export function sampleBallScene(scene, rawProgress) {
  const p = clamp01(rawProgress);
  const resetT = p > 0.9 ? easeInOutQuad((p - 0.9) / 0.1) : 0;

  // Bowler run-up (0.0 -> 0.33)
  const runInT = easeInOutQuad(clamp01(p / 0.33));
  let bowlerY = lerp(BOWLER_START.y, BOWLER_RELEASE.y, runInT);
  if (resetT > 0) {
    bowlerY = lerp(BOWLER_RELEASE.y, BOWLER_START.y, resetT);
  }

  // Bat swing at 0.48 -> 0.58
  let batAngle = -18;
  if (scene.batSwings && p >= 0.47 && p <= 0.62) {
    const s = (p - 0.47) / 0.15;
    batAngle = s < 0.45 ? lerp(-18, 62, easeOutCubic(s / 0.45)) : lerp(62, -18, (s - 0.45) / 0.55);
  }

  let batterX = BATTER_CREASE.x;
  let batterY = BATTER_CREASE.y;
  let batterIsOut = false;
  let batterOpacity = 1;
  let newBatterX = PAVILION_POS.x;
  let newBatterY = PAVILION_POS.y;
  let newBatterOpacity = 0;

  let nonStrikerX = NON_STRIKER_CREASE.x;
  let nonStrikerY = NON_STRIKER_CREASE.y;

  let keeperX = KEEPER_POS.x;
  let keeperY = KEEPER_POS.y;

  let ballX = BOWLER_RELEASE.x;
  let ballY = bowlerY + 5;
  let ballScale = 1;
  let ballVisible = p >= 0.3;
  let shadowX = ballX;
  let shadowY = ballY;
  let shadowOpacity = 0;
  let shadowScale = 1;

  let stumpsOffsetX = 0;
  let stumpsHot = false;
  let bailLeft = { x: 0, y: 0, rot: 0, opacity: 1 };
  let bailRight = { x: 0, y: 0, rot: 0, opacity: 1 };

  let showBurst = false;
  let ropeFlash = null;
  let showOutcome = false;

  const fielderOffsets = FIELDER_POSITIONS.map(() => ({ x: 0, y: 0 }));

  if (p < 0.33) {
    ballX = BOWLER_RELEASE.x;
    ballY = bowlerY + 5;
  } else if (p < 0.5) {
    const pitchT = easeInOutQuad((p - 0.33) / 0.17);
    const wideShift = scene.keeperDivesSide * 18;
    const endX = scene.type === 'wide' ? BATTER_CREASE.x + wideShift : BATTER_CREASE.x;
    ballX = lerp(BOWLER_RELEASE.x, endX, pitchT);
    ballY = lerp(BOWLER_RELEASE.y, scene.type === 'wicket' ? BATTER_STUMPS.y : BATTER_CREASE.y, pitchT);
    ballScale = 1 + Math.sin(pitchT * Math.PI) * 0.25;
  } else {
    const outT = clamp01((p - 0.5) / 0.4); // 0..1 across 1.2s..2.16s

    if (scene.type === 'dot') {
      const e = easeOutCubic(clamp01(outT / 0.5));
      ballX = BATTER_CREASE.x;
      ballY = lerp(BATTER_CREASE.y, scene.ballEndPoint.y, e);
      showOutcome = p >= 0.56 && p < 0.96;
    } else if (scene.type === 'wide' || scene.type === 'no-ball') {
      const e = easeOutCubic(clamp01(outT / 0.55));
      ballX = lerp(BATTER_CREASE.x + scene.keeperDivesSide * 12, scene.ballEndPoint.x, e);
      ballY = lerp(BATTER_CREASE.y, scene.ballEndPoint.y, e);
      keeperX = lerp(KEEPER_POS.x, scene.ballEndPoint.x - scene.keeperDivesSide * 6, e);
      keeperY = lerp(KEEPER_POS.y, scene.ballEndPoint.y + 4, e);
      if (resetT > 0) {
        keeperX = lerp(keeperX, KEEPER_POS.x, resetT);
        keeperY = lerp(keeperY, KEEPER_POS.y, resetT);
      }
      showOutcome = p >= 0.56 && p < 0.96;
    } else if (scene.type === 'wicket') {
      stumpsHot = p < 0.93;
      const shakeT = clamp01(outT / 0.35);
      stumpsOffsetX = shakeT < 1 ? Math.sin(shakeT * Math.PI * 8) * (1 - shakeT) * 6 : 0;

      const bailT = easeOutCubic(clamp01(outT / 0.55));
      bailLeft = {
        x: -bailT * 24,
        y: -Math.sin(bailT * Math.PI) * 18 + bailT * 8,
        rot: -bailT * 140,
        opacity: 1 - bailT * 0.85,
      };
      bailRight = {
        x: bailT * 26,
        y: -Math.sin(bailT * Math.PI) * 20 + bailT * 10,
        rot: bailT * 155,
        opacity: 1 - bailT * 0.85,
      };

      ballX = BATTER_STUMPS.x + bailT * 14;
      ballY = BATTER_STUMPS.y + bailT * 16;

      batterIsOut = true;
      const walkOffT = easeInOutQuad(clamp01((outT - 0.1) / 0.72));
      batterX = lerp(BATTER_CREASE.x, PAVILION_POS.x, walkOffT);
      batterY = lerp(BATTER_CREASE.y, PAVILION_POS.y, walkOffT);
      batterOpacity = walkOffT > 0.75 ? lerp(1, 0, (walkOffT - 0.75) / 0.25) : 1;

      const walkInT = easeInOutQuad(clamp01((outT - 0.38) / 0.62));
      newBatterX = lerp(PAVILION_POS.x, BATTER_CREASE.x, walkInT);
      newBatterY = lerp(PAVILION_POS.y, BATTER_CREASE.y, walkInT);
      newBatterOpacity = walkInT > 0 ? Math.min(1, walkInT * 2) : 0;

      if (resetT > 0) {
        batterIsOut = false;
        batterX = BATTER_CREASE.x;
        batterY = BATTER_CREASE.y;
        batterOpacity = 1;
        newBatterOpacity = 0;
        bailLeft = { x: 0, y: 0, rot: 0, opacity: 1 };
        bailRight = { x: 0, y: 0, rot: 0, opacity: 1 };
      }
      showOutcome = p >= 0.55 && p < 0.96;
    } else if (scene.type === 'run') {
      // Ball rolls out (0 -> 0.55), then fielder throws back to keeper (0.62 -> 0.95)
      if (outT < 0.58) {
        const rollT = easeOutCubic(outT / 0.58);
        ballX = lerp(BATTER_CREASE.x, scene.ballEndPoint.x, rollT);
        ballY = lerp(BATTER_CREASE.y, scene.ballEndPoint.y, rollT);
      } else {
        const throwT = easeOutCubic(clamp01((outT - 0.58) / 0.37));
        ballX = lerp(scene.ballEndPoint.x, KEEPER_POS.x, throwT);
        ballY = lerp(scene.ballEndPoint.y, KEEPER_POS.y, throwT);
        ballScale = 1 + Math.sin(throwT * Math.PI) * 0.3;
      }

      // Batters swap ends 1, 2, or 3 times.
      const legs = scene.runsBetweenWickets || 1;
      const scaled = outT * legs;
      const legIdx = Math.min(legs - 1, Math.floor(scaled));
      const legFrac = outT >= 1 ? 1 : scaled - legIdx;
      const legEased = easeInOutQuad(clamp01(legFrac));
      const batterGoingUp = legIdx % 2 === 0;
      batterY = batterGoingUp
        ? lerp(BATTER_CREASE.y, NON_STRIKER_CREASE.y, legEased)
        : lerp(NON_STRIKER_CREASE.y, BATTER_CREASE.y, legEased);
      nonStrikerY = batterGoingUp
        ? lerp(NON_STRIKER_CREASE.y, BATTER_CREASE.y, legEased)
        : lerp(BATTER_CREASE.y, NON_STRIKER_CREASE.y, legEased);
      batterX = BATTER_CREASE.x + 10;
      nonStrikerX = NON_STRIKER_CREASE.x - 2;

      if (resetT > 0) {
        batterX = lerp(batterX, BATTER_CREASE.x, resetT);
        batterY = lerp(batterY, BATTER_CREASE.y, resetT);
        nonStrikerX = lerp(nonStrikerX, NON_STRIKER_CREASE.x, resetT);
        nonStrikerY = lerp(nonStrikerY, NON_STRIKER_CREASE.y, resetT);
      }
      showOutcome = p >= 0.56 && p < 0.96;
    } else if (scene.type === 'four' || scene.type === 'five') {
      const raceT = easeOutCubic(clamp01(outT / 0.72));
      ballX = lerp(BATTER_CREASE.x, scene.ballEndPoint.x, raceT);
      ballY = lerp(BATTER_CREASE.y, scene.ballEndPoint.y, raceT);

      // Batters run half a run for FOUR, or 1 full crossing for FIVE (overthrows).
      const targetCross = scene.runsBetweenWickets;
      const runT = easeInOutQuad(clamp01(outT / 0.65));
      batterY = lerp(BATTER_CREASE.y, NON_STRIKER_CREASE.y, runT * targetCross);
      nonStrikerY = lerp(NON_STRIKER_CREASE.y, BATTER_CREASE.y, runT * targetCross);
      if (resetT > 0) {
        batterY = lerp(batterY, BATTER_CREASE.y, resetT);
        nonStrikerY = lerp(nonStrikerY, NON_STRIKER_CREASE.y, resetT);
      }

      showBurst = p >= 0.74 && p < 0.95;
      ropeFlash = p >= 0.72 && p < 0.95 ? 'four' : null;
      showOutcome = p >= 0.68 && p < 0.97;
    } else if (scene.type === 'six') {
      const flyT = clamp01(outT / 0.78);
      const eased = easeOutCubic(flyT);
      ballX = lerp(BATTER_CREASE.x, scene.ballEndPoint.x, eased);
      ballY = lerp(BATTER_CREASE.y, scene.ballEndPoint.y, eased);
      const arc = Math.sin(flyT * Math.PI);
      ballScale = 1 + arc * 1.65 - (flyT > 0.85 ? (flyT - 0.85) * 2.2 : 0);

      shadowX = lerp(BATTER_CREASE.x, scene.ballGroundPathEnd.x, eased);
      shadowY = lerp(BATTER_CREASE.y, scene.ballGroundPathEnd.y, eased);
      shadowOpacity = arc * 0.5;
      shadowScale = 0.9 + arc * 0.85;

      showBurst = p >= 0.76 && p < 0.96;
      ropeFlash = p >= 0.73 && p < 0.96 ? 'six' : null;
      showOutcome = p >= 0.68 && p < 0.97;
    }

    // Shift all fielders slightly toward the ball; designated fielder chases/collects.
    if (scene.fielderIdx >= 0) {
      const chaseFactor = easeOutCubic(clamp01(outT / 0.7));
      for (let i = 0; i < FIELDER_POSITIONS.length; i += 1) {
        const f = FIELDER_POSITIONS[i];
        const dx = scene.ballGroundPathEnd.x - f.x;
        const dy = scene.ballGroundPathEnd.y - f.y;
        const pull = i === scene.fielderIdx ? (scene.fielderRole === 'throw' ? 0.92 : 0.72) : 0.14;
        const ox = dx * pull * chaseFactor;
        const oy = dy * pull * chaseFactor;
        fielderOffsets[i] = {
          x: resetT > 0 ? lerp(ox, 0, resetT) : ox,
          y: resetT > 0 ? lerp(oy, 0, resetT) : oy,
        };
      }
    }

    if (resetT > 0) {
      ballVisible = p < 0.96;
    }
  }

  return {
    bowlerX: BOWLER_START.x,
    bowlerY,
    batterX,
    batterY,
    batterIsOut,
    batterOpacity,
    batAngle,
    newBatterX,
    newBatterY,
    newBatterOpacity,
    nonStrikerX,
    nonStrikerY,
    keeperX,
    keeperY,
    ballX,
    ballY,
    ballScale,
    ballVisible,
    shadowX,
    shadowY,
    shadowOpacity,
    shadowScale,
    stumpsOffsetX,
    stumpsHot,
    bailLeft,
    bailRight,
    showBurst,
    ropeFlash,
    showOutcome,
    fielderOffsets,
  };
}
