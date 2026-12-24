import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BATTER_CREASE,
  BATTER_STUMPS,
  BOUNDARY_RX,
  BOUNDARY_RY,
  BOWLER_RELEASE,
  BOWLER_START,
  BOWLER_STUMPS,
  CIRCLE_RX,
  CIRCLE_RY,
  FIELDER_POSITIONS,
  GROUND_CENTER,
  KEEPER_POS,
  getBoundaryTarget,
  mapBallToAnimation,
  pickFielderIndex,
} from '../utils/groundAnimation.js';

const REPLAY_COALESCE_MS = 90;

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

function getInitialMotionState() {
  return {
    bowlerX: BOWLER_START.x,
    bowlerY: BOWLER_START.y,
    batterY: BATTER_CREASE.y,
    ballX: BOWLER_START.x,
    ballY: BOWLER_START.y + 4,
    ballScale: 1,
    ballVisible: false,
    ballShadowOpacity: 0,
    stumpsOffsetX: 0,
    stumpsHot: false,
    showBurst: false,
    showOutcomeLabel: false,
    targetFielderIdx: -1,
    activeAnim: mapBallToAnimation(null),
  };
}

function prefersReducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function CricketGroundView({ lastBall, liveBallSeq, totalRuns, totalWickets, overs }) {
  // Remember toggle choice in memory only (no localStorage).
  const [showGround, setShowGround] = useState(true);
  const [motion, setMotion] = useState(() => getInitialMotionState());

  const rafRef = useRef(null);
  const coalesceRef = useRef(null);
  const lastHandledSeqRef = useRef(null);
  const latestBallRef = useRef(lastBall);
  latestBallRef.current = lastBall;

  const lastBallSummary = useMemo(() => mapBallToAnimation(lastBall), [lastBall]);

  function stopAnimations() {
    if (coalesceRef.current !== null) {
      clearTimeout(coalesceRef.current);
      coalesceRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }

  // Cancel active animation if user switches tabs or unmounts.
  useEffect(() => {
    function handleVisibilityChange() {
      if (document.hidden) {
        stopAnimations();
        const current = mapBallToAnimation(latestBallRef.current);
        setMotion({
          ...getInitialMotionState(),
          activeAnim: current,
          showOutcomeLabel: Boolean(current.label),
          showBurst: current.type === 'four' || current.type === 'six',
          stumpsHot: current.type === 'wicket',
        });
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopAnimations();
    };
  }, []);

  // Trigger animation ONLY for the newest live WebSocket ball, skipping replay bursts.
  useEffect(() => {
    if (!lastBall || liveBallSeq === null || lastBall.seq !== liveBallSeq) {
      return undefined;
    }
    if (lastHandledSeqRef.current === lastBall.seq) {
      return undefined;
    }

    // Cancel any older pending burst timer or in-flight animation (never queue).
    stopAnimations();

    // Wait briefly so rapid replay bursts collapse to ONLY the newest ball.
    coalesceRef.current = setTimeout(() => {
      coalesceRef.current = null;
      const ball = latestBallRef.current;
      if (!ball || ball.seq !== liveBallSeq) return;
      lastHandledSeqRef.current = ball.seq;

      const anim = mapBallToAnimation(ball);
      const reduceMotion = prefersReducedMotion();
      const tabHidden = typeof document !== 'undefined' && document.hidden;

      if (!showGround || reduceMotion || tabHidden || anim.durationMs === 0) {
        setMotion({
          ...getInitialMotionState(),
          activeAnim: anim,
          showOutcomeLabel: Boolean(anim.label),
          showBurst: anim.type === 'four' || anim.type === 'six',
          stumpsHot: anim.type === 'wicket',
        });
        return;
      }

      const fielderIdx = anim.targetKind === 'fielder' ? pickFielderIndex() : -1;
      const fielder = fielderIdx >= 0 ? FIELDER_POSITIONS[fielderIdx] : null;
      const boundaryTarget =
        anim.targetKind === 'boundary' || anim.targetKind === 'boundary-arc'
          ? getBoundaryTarget(ball.seq || 0, anim.targetKind === 'boundary-arc')
          : null;
      const wideTarget =
        anim.extraLabel === 'WD'
          ? { x: 334, y: 248 }
          : { x: 274, y: 246 };

      const duration = Math.min(anim.durationMs, 1400);
      const startTime = performance.now();

      function frame(now) {
        const elapsed = now - startTime;
        const p = clamp01(elapsed / duration);

        // Phase 1 (0 → 0.24): bowler runs in toward the crease.
        const runInT = easeInOutQuad(clamp01(p / 0.24));
        const bowlerY = lerp(BOWLER_START.y, BOWLER_RELEASE.y, runInT);

        // Phase 2 (0.22 → 0.46): ball travels down the pitch toward batter/stumps.
        const pitchT = clamp01((p - 0.22) / 0.24);
        // Phase 3 (0.46 → 0.90): post-contact travel depending on outcome.
        const hitT = clamp01((p - 0.46) / 0.44);

        let ballX = BOWLER_RELEASE.x;
        let ballY = BOWLER_RELEASE.y;
        let ballScale = 1;
        let ballShadowOpacity = 0;
        let batterY = BATTER_CREASE.y;
        let stumpsOffsetX = 0;
        let stumpsHot = false;
        let showBurst = false;
        let showOutcomeLabel = false;
        const ballVisible = p >= 0.2;

        if (p < 0.22) {
          ballX = BOWLER_RELEASE.x;
          ballY = bowlerY + 4;
        } else if (p < 0.46) {
          const eased = easeInOutQuad(pitchT);
          ballX = lerp(BOWLER_RELEASE.x, anim.targetKind === 'wide-side' ? wideTarget.x - 16 : BATTER_CREASE.x, eased);
          ballY = lerp(BOWLER_RELEASE.y, anim.targetKind === 'wide-side' ? wideTarget.y - 24 : BATTER_CREASE.y, eased);
          ballScale = 1 + Math.sin(pitchT * Math.PI) * 0.2;
        } else {
          if (anim.targetKind === 'keeper') {
            const e = easeOutCubic(hitT);
            ballX = BATTER_CREASE.x;
            ballY = lerp(BATTER_CREASE.y, KEEPER_POS.y - 4, e);
            showOutcomeLabel = p >= 0.62;
          } else if (anim.targetKind === 'wide-side') {
            const e = easeOutCubic(hitT);
            ballX = lerp(wideTarget.x - 16, wideTarget.x, e);
            ballY = lerp(wideTarget.y - 24, wideTarget.y, e);
            showOutcomeLabel = p >= 0.56;
          } else if (anim.targetKind === 'stumps') {
            ballX = BATTER_STUMPS.x + Math.sin(hitT * Math.PI * 2) * 14;
            ballY = lerp(BATTER_CREASE.y, BATTER_STUMPS.y + 18, easeOutCubic(hitT));
            stumpsHot = true;
            stumpsOffsetX = p < 0.88 ? Math.sin(hitT * Math.PI * 8) * (1 - hitT) * 6 : 0;
            showOutcomeLabel = p >= 0.58;
          } else if (anim.targetKind === 'fielder' && fielder) {
            const e = easeOutCubic(hitT);
            ballX = lerp(BATTER_CREASE.x, fielder.x, e);
            ballY = lerp(BATTER_CREASE.y, fielder.y, e);

            // Batter runs between the stumps 1, 2, or 3 times.
            const legs = anim.batterRunsBetweenStumps || 1;
            const legProgress = hitT * legs;
            const legIndex = Math.floor(legProgress);
            const legFrac = legProgress - legIndex;
            const goingUp = legIndex % 2 === 0;
            const runEased = easeInOutQuad(Math.min(1, legFrac));
            if (hitT < 1) {
              batterY = goingUp
                ? lerp(BATTER_CREASE.y, BOWLER_STUMPS.y + 8, runEased)
                : lerp(BOWLER_STUMPS.y + 8, BATTER_CREASE.y, runEased);
            } else {
              batterY = legs % 2 === 1 ? BOWLER_STUMPS.y + 8 : BATTER_CREASE.y;
            }
            showOutcomeLabel = p >= 0.65;
          } else if (anim.targetKind === 'boundary' && boundaryTarget) {
            const e = easeOutCubic(hitT);
            ballX = lerp(BATTER_CREASE.x, boundaryTarget.x, e);
            ballY = lerp(BATTER_CREASE.y, boundaryTarget.y, e);
            showBurst = p >= 0.82;
            showOutcomeLabel = p >= 0.72;
          } else if (anim.targetKind === 'boundary-arc' && boundaryTarget) {
            const e = easeOutCubic(hitT);
            ballX = lerp(BATTER_CREASE.x, boundaryTarget.x, e);
            ballY = lerp(BATTER_CREASE.y, boundaryTarget.y, e);
            const arcHeight = Math.sin(hitT * Math.PI);
            ballScale = 1 + arcHeight * 1.45;
            ballShadowOpacity = arcHeight * 0.45;
            showBurst = p >= 0.82;
            showOutcomeLabel = p >= 0.72;
          }
        }

        setMotion({
          bowlerX: BOWLER_START.x,
          bowlerY,
          batterY,
          ballX,
          ballY,
          ballScale,
          ballVisible,
          ballShadowOpacity,
          stumpsOffsetX,
          stumpsHot,
          showBurst,
          showOutcomeLabel,
          targetFielderIdx: fielderIdx,
          activeAnim: anim,
        });

        if (p < 1) {
          rafRef.current = requestAnimationFrame(frame);
        } else {
          rafRef.current = null;
        }
      }

      rafRef.current = requestAnimationFrame(frame);
    }, REPLAY_COALESCE_MS);

    return () => {
      if (coalesceRef.current !== null) {
        clearTimeout(coalesceRef.current);
        coalesceRef.current = null;
      }
    };
  }, [lastBall, liveBallSeq, showGround]);

  const activeAnim = motion.activeAnim.type !== 'idle' ? motion.activeAnim : lastBallSummary;
  const labelText = activeAnim.label;
  const showLabel = motion.showOutcomeLabel || (Boolean(labelText) && !rafRef.current);
  const runsText =
    typeof totalRuns === 'number'
      ? `Latest total: ${totalRuns}/${totalWickets ?? 0}${overs ? ` (${overs} ov)` : ''}`
      : 'Waiting for score…';

  return (
    <section className="panel-card ground-card" aria-label="Cricket ground view">
      <div className="panel-header ground-header">
        <h2 className="panel-title">Live Ground View</h2>
        <button
          type="button"
          className="ground-toggle-btn"
          aria-pressed={showGround}
          onClick={() => setShowGround((prev) => !prev)}
        >
          {showGround ? 'Hide ground' : 'Show ground'}
        </button>
      </div>

      {/* Visually hidden live description for screen readers */}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {lastBallSummary.description}
      </p>

      {showGround && (
        <div className="ground-stage">
          <svg
            className="ground-svg"
            viewBox="0 0 600 360"
            role="img"
            aria-label={`Top-down cricket ground showing ${lastBallSummary.description}`}
          >
            <defs>
              <clipPath id="ground-oval-clip">
                <ellipse cx={GROUND_CENTER.x} cy={GROUND_CENTER.y} rx={BOUNDARY_RX} ry={BOUNDARY_RY} />
              </clipPath>
              <radialGradient id="ground-vignette" cx="50%" cy="50%" r="55%">
                <stop offset="0%" stopColor="rgba(255,255,255,0.06)" />
                <stop offset="100%" stopColor="rgba(0,0,0,0.22)" />
              </radialGradient>
            </defs>

            {/* Outfield skirt */}
            <rect x="0" y="0" width="600" height="360" rx="16" className="ground-outer" />

            {/* Green oval field with mowing stripes */}
            <g clipPath="url(#ground-oval-clip)">
              <rect x="0" y="0" width="600" height="360" className="ground-turf-a" />
              {Array.from({ length: 12 }).map((_, idx) => (
                <rect
                  key={idx}
                  x={28 + idx * 46}
                  y="20"
                  width="23"
                  height="320"
                  className={idx % 2 === 0 ? 'ground-turf-a' : 'ground-turf-b'}
                />
              ))}
              <ellipse
                cx={GROUND_CENTER.x}
                cy={GROUND_CENTER.y}
                rx={BOUNDARY_RX}
                ry={BOUNDARY_RY}
                fill="url(#ground-vignette)"
              />
            </g>

            {/* Boundary rope */}
            <ellipse
              cx={GROUND_CENTER.x}
              cy={GROUND_CENTER.y}
              rx={BOUNDARY_RX}
              ry={BOUNDARY_RY}
              className="ground-boundary-rope"
            />

            {/* 30-yard circle */}
            <ellipse
              cx={GROUND_CENTER.x}
              cy={GROUND_CENTER.y}
              rx={CIRCLE_RX}
              ry={CIRCLE_RY}
              className="ground-inner-circle"
            />

            {/* Pitch rectangle & creases */}
            <rect x="285" y="128" width="30" height="104" rx="3" className="ground-pitch" />
            <line x1="283" y1="142" x2="317" y2="142" className="ground-crease" />
            <line x1="283" y1="218" x2="317" y2="218" className="ground-crease" />

            {/* Bowler end stumps */}
            <g className="ground-stumps">
              <circle cx={BOWLER_STUMPS.x - 5} cy={BOWLER_STUMPS.y} r="1.8" />
              <circle cx={BOWLER_STUMPS.x} cy={BOWLER_STUMPS.y} r="1.8" />
              <circle cx={BOWLER_STUMPS.x + 5} cy={BOWLER_STUMPS.y} r="1.8" />
            </g>

            {/* Batter end stumps (flash red & shake on wicket) */}
            <g
              className={`ground-stumps ${motion.stumpsHot ? 'ground-stumps-hit' : ''}`}
              transform={`translate(${motion.stumpsOffsetX}, 0)`}
            >
              <circle cx={BATTER_STUMPS.x - 5} cy={BATTER_STUMPS.y} r="2.1" />
              <circle cx={BATTER_STUMPS.x} cy={BATTER_STUMPS.y} r="2.1" />
              <circle cx={BATTER_STUMPS.x + 5} cy={BATTER_STUMPS.y} r="2.1" />
            </g>

            {/* 9 Fielders */}
            {FIELDER_POSITIONS.map((fielder, idx) => {
              const isHighlighted = idx === motion.targetFielderIdx && activeAnim.type === 'run';
              return (
                <g
                  key={fielder.id}
                  transform={`translate(${fielder.x}, ${fielder.y})`}
                  className={`ground-player ${isHighlighted ? 'ground-player-active' : ''}`}
                >
                  <circle r="6" className="dot-fielder" />
                  <text y="16" textAnchor="middle" className="ground-label">
                    {fielder.label}
                  </text>
                </g>
              );
            })}

            {/* Bowler */}
            <g transform={`translate(${motion.bowlerX}, ${motion.bowlerY})`} className="ground-player">
              <circle r="6.5" className="dot-bowler" />
              <text y="-10" textAnchor="middle" className="ground-label">
                Bowler
              </text>
            </g>

            {/* Batter */}
            <g transform={`translate(${BATTER_CREASE.x}, ${motion.batterY})`} className="ground-player">
              <circle r="6.5" className="dot-batter" />
              <text x="-11" y="3" textAnchor="end" className="ground-label ground-label-strong">
                Batter
              </text>
            </g>

            {/* Wicketkeeper */}
            <g transform={`translate(${KEEPER_POS.x}, ${KEEPER_POS.y})`} className="ground-player">
              <circle r="6" className="dot-keeper" />
              <text y="16" textAnchor="middle" className="ground-label">
                WK
              </text>
            </g>

            {/* Boundary burst ring for 4 and 6 */}
            {motion.showBurst && (activeAnim.type === 'four' || activeAnim.type === 'six') && (
              <g transform={`translate(${motion.ballX || GROUND_CENTER.x}, ${motion.ballY || GROUND_CENTER.y})`}>
                <circle
                  r="24"
                  className={`ground-burst burst-${activeAnim.type}`}
                />
              </g>
            )}

            {/* Ball shadow (visible during high arc for SIX) */}
            {motion.ballVisible && motion.ballShadowOpacity > 0.02 && (
              <ellipse
                cx={motion.ballX}
                cy={motion.ballY + 12}
                rx={5 * motion.ballScale}
                ry={3 * motion.ballScale}
                fill={`rgba(0,0,0,${motion.ballShadowOpacity.toFixed(2)})`}
              />
            )}

            {/* Moving ball */}
            {motion.ballVisible && (
              <circle
                cx={motion.ballX}
                cy={motion.ballY}
                r={4.2 * motion.ballScale}
                className="ground-ball"
              />
            )}
          </svg>

          {/* Outcome label overlay (FOUR, SIX, WICKET, DOT, WD, NB, 1-3 RUNS) */}
          {showLabel && labelText && (
            <div className={`ground-outcome outcome-${activeAnim.tone}`} aria-hidden="true">
              {activeAnim.extraLabel && activeAnim.type === 'wicket' && (
                <span className="ground-extra-chip">{activeAnim.extraLabel}</span>
              )}
              <span>{labelText}</span>
            </div>
          )}
        </div>
      )}

      <div className="ground-footer">
        <span className="ground-runs-text">{runsText}</span>
        {lastBall && (
          <span className={`ground-last-chip tone-${lastBallSummary.tone}`}>
            #{lastBall.seq} · {lastBallSummary.label}
          </span>
        )}
      </div>
    </section>
  );
}
