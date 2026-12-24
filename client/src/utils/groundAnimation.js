export const GROUND_CENTER = { x: 300, y: 180 };
export const BOUNDARY_RX = 266;
export const BOUNDARY_RY = 152;
export const CIRCLE_RX = 118;
export const CIRCLE_RY = 74;

export const BOWLER_START = { x: 300, y: 102 };
export const BOWLER_RELEASE = { x: 300, y: 132 };
export const BOWLER_STUMPS = { x: 300, y: 136 };
export const BATTER_CREASE = { x: 300, y: 218 };
export const BATTER_STUMPS = { x: 300, y: 224 };
export const KEEPER_POS = { x: 300, y: 254 };

// 9 fielding positions arranged realistically around the 30-yard circle.
export const FIELDER_POSITIONS = [
  { id: 'slip', label: 'Slip', x: 258, y: 250 },
  { id: 'gully', label: 'Gully', x: 204, y: 228 },
  { id: 'point', label: 'Point', x: 158, y: 180 },
  { id: 'cover', label: 'Cover', x: 180, y: 124 },
  { id: 'mid-off', label: 'Mid-off', x: 238, y: 96 },
  { id: 'mid-on', label: 'Mid-on', x: 362, y: 96 },
  { id: 'mid-wkt', label: 'Mid-wkt', x: 420, y: 128 },
  { id: 'sq-leg', label: 'Sq leg', x: 438, y: 184 },
  { id: 'fine-leg', label: 'Fine leg', x: 392, y: 254 },
];

export const MAX_ANIMATION_DURATION_MS = 1400;

/**
 * Pure mapping from a WebSocket "ball" payload to an animation descriptor.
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
  const angles = [-2.45, -2.0, -1.05, -0.55, 0.25, 0.72, 2.35, 2.85];
  const idx = Math.abs(Math.trunc(seed)) % angles.length;
  const angle = angles[idx];
  const scale = isSix ? 1.07 : 0.99;
  return {
    x: GROUND_CENTER.x + Math.cos(angle) * BOUNDARY_RX * scale,
    y: GROUND_CENTER.y + Math.sin(angle) * BOUNDARY_RY * scale,
  };
}
