import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BATTER_CREASE,
  BATTER_STUMPS,
  BOUNDARY_RX,
  BOUNDARY_RY,
  BOWLER_START,
  BOWLER_STUMPS,
  CIRCLE_RX,
  CIRCLE_RY,
  FIELDER_POSITIONS,
  GROUND_CENTER,
  KEEPER_POS,
  NON_STRIKER_CREASE,
  PAVILION_POS,
  SCENE_DURATION_MS,
  buildBallScene,
  sampleBallScene,
} from '../utils/groundAnimation.js';

const REPLAY_BURST_MS = 100;

function prefersReducedMotion() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function CricketGroundView({
  lastBall,
  liveBallSeq,
  totalRuns,
  totalWickets,
  overs,
  connectionState = 'live',
}) {
  // Remember toggle choice in memory only (no localStorage).
  const [showGround, setShowGround] = useState(true);
  const [overlay, setOverlay] = useState({
    label: '',
    tone: 'dot',
    extraLabel: null,
    showOutcome: false,
    showBurst: false,
    burstX: GROUND_CENTER.x,
    burstY: GROUND_CENTER.y,
    ropeFlash: null,
    isFreeHit: false,
  });

  // Direct SVG element refs for smooth 60fps transform/opacity updates without React re-renders.
  const bowlerRef = useRef(null);
  const batterRef = useRef(null);
  const batterCircleRef = useRef(null);
  const batRef = useRef(null);
  const newBatterRef = useRef(null);
  const nonStrikerRef = useRef(null);
  const keeperRef = useRef(null);
  const ballRef = useRef(null);
  const shadowRef = useRef(null);
  const stumpsRef = useRef(null);
  const bailLeftRef = useRef(null);
  const bailRightRef = useRef(null);
  const fielderRefs = useRef([]);

  const rafRef = useRef(null);
  const burstTimerRef = useRef(null);
  const latestBallRef = useRef(lastBall);
  const lastSeqTriggeredRef = useRef(null);
  const freeHitActiveRef = useRef(false);
  latestBallRef.current = lastBall;

  const scene = useMemo(() => buildBallScene(lastBall), [lastBall]);

  function applyFrameToDom(frame) {
    if (bowlerRef.current) {
      bowlerRef.current.setAttribute('transform', `translate(${frame.bowlerX}, ${frame.bowlerY})`);
    }
    if (batterRef.current) {
      batterRef.current.setAttribute('transform', `translate(${frame.batterX}, ${frame.batterY})`);
      batterRef.current.setAttribute('opacity', String(frame.batterOpacity));
    }
    if (batterCircleRef.current) {
      batterCircleRef.current.setAttribute(
        'class',
        frame.batterIsOut ? 'dot-batter dot-batter-out' : 'dot-batter'
      );
    }
    if (batRef.current) {
      batRef.current.setAttribute('transform', `rotate(${frame.batAngle})`);
    }
    if (newBatterRef.current) {
      newBatterRef.current.setAttribute('transform', `translate(${frame.newBatterX}, ${frame.newBatterY})`);
      newBatterRef.current.setAttribute('opacity', String(frame.newBatterOpacity));
    }
    if (nonStrikerRef.current) {
      nonStrikerRef.current.setAttribute('transform', `translate(${frame.nonStrikerX}, ${frame.nonStrikerY})`);
    }
    if (keeperRef.current) {
      keeperRef.current.setAttribute('transform', `translate(${frame.keeperX}, ${frame.keeperY})`);
    }
    if (ballRef.current) {
      ballRef.current.setAttribute(
        'transform',
        `translate(${frame.ballX}, ${frame.ballY}) scale(${frame.ballScale.toFixed(3)})`
      );
      ballRef.current.setAttribute('opacity', frame.ballVisible ? '1' : '0');
    }
    if (shadowRef.current) {
      shadowRef.current.setAttribute(
        'transform',
        `translate(${frame.shadowX}, ${frame.shadowY + 12}) scale(${frame.shadowScale.toFixed(3)})`
      );
      shadowRef.current.setAttribute('opacity', frame.shadowOpacity.toFixed(2));
    }
    if (stumpsRef.current) {
      stumpsRef.current.setAttribute('transform', `translate(${frame.stumpsOffsetX}, 0)`);
      stumpsRef.current.setAttribute(
        'class',
        frame.stumpsHot ? 'ground-stumps ground-stumps-hit' : 'ground-stumps'
      );
    }
    if (bailLeftRef.current) {
      bailLeftRef.current.setAttribute(
        'transform',
        `translate(${frame.bailLeft.x}, ${frame.bailLeft.y}) rotate(${frame.bailLeft.rot})`
      );
      bailLeftRef.current.setAttribute('opacity', String(frame.bailLeft.opacity));
    }
    if (bailRightRef.current) {
      bailRightRef.current.setAttribute(
        'transform',
        `translate(${frame.bailRight.x}, ${frame.bailRight.y}) rotate(${frame.bailRight.rot})`
      );
      bailRightRef.current.setAttribute('opacity', String(frame.bailRight.opacity));
    }
    for (let i = 0; i < FIELDER_POSITIONS.length; i += 1) {
      const node = fielderRefs.current[i];
      if (!node) continue;
      const base = FIELDER_POSITIONS[i];
      const off = frame.fielderOffsets[i] || { x: 0, y: 0 };
      node.setAttribute('transform', `translate(${base.x + off.x}, ${base.y + off.y})`);
    }
  }

  function stopScene() {
    if (burstTimerRef.current !== null) {
      clearTimeout(burstTimerRef.current);
      burstTimerRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }

  // Pause/reset cleanly if the tab becomes hidden or component unmounts.
  useEffect(() => {
    function handleVisibilityChange() {
      if (document.hidden) {
        stopScene();
        const current = buildBallScene(latestBallRef.current);
        applyFrameToDom(sampleBallScene(current, 1));
        setOverlay((prev) => ({
          ...prev,
          label: current.label,
          tone: current.tone,
          extraLabel: current.extraLabel,
          showOutcome: Boolean(current.label),
          showBurst: false,
          ropeFlash: null,
        }));
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopScene();
    };
  }, []);

  // Reset SVG actors to starting spots whenever the ground is shown again.
  useEffect(() => {
    if (showGround) {
      applyFrameToDom(sampleBallScene(buildBallScene(null), 0));
    }
  }, [showGround]);

  // Pause animation immediately when offline.
  useEffect(() => {
    if (connectionState === 'offline') {
      stopScene();
      const current = buildBallScene(latestBallRef.current);
      applyFrameToDom(sampleBallScene(current, 1));
    }
  }, [connectionState]);

  // Run the 2.4s delivery scene on each new live WebSocket ball.
  // Burst arrivals (replay after reconnect) collapse so only the newest ball animates.
  useEffect(() => {
    if (connectionState === 'offline') {
      return undefined;
    }
    if (!lastBall || liveBallSeq === null || lastBall.seq !== liveBallSeq) {
      return undefined;
    }
    if (lastSeqTriggeredRef.current === lastBall.seq) {
      return undefined;
    }

    stopScene();
    const idleFrame = sampleBallScene(buildBallScene(null), 0);
    applyFrameToDom(idleFrame);

    burstTimerRef.current = setTimeout(() => {
      burstTimerRef.current = null;
      const ball = latestBallRef.current;
      if (!ball || ball.seq !== liveBallSeq) return;
      lastSeqTriggeredRef.current = ball.seq;

      const ballScene = buildBallScene(ball);
      const showFreeHitThisBall = freeHitActiveRef.current;
      // Track FREE HIT for the next ball after a no-ball.
      freeHitActiveRef.current = Boolean(ballScene.isFreeHitNext);

      const reduceMotion = prefersReducedMotion();
      const tabHidden = typeof document !== 'undefined' && document.hidden;

      if (!showGround || reduceMotion || tabHidden || ballScene.durationMs === 0) {
        applyFrameToDom(sampleBallScene(ballScene, 1));
        setOverlay({
          label: ballScene.label,
          tone: ballScene.tone,
          extraLabel: ballScene.extraLabel,
          showOutcome: Boolean(ballScene.label),
          showBurst: false,
          burstX: ballScene.ballGroundPathEnd.x,
          burstY: ballScene.ballGroundPathEnd.y,
          ropeFlash: null,
          isFreeHit: showFreeHitThisBall || ballScene.isFreeHitNext,
        });
        return;
      }

      const startTime = performance.now();
      const duration = Math.min(ballScene.durationMs, SCENE_DURATION_MS);
      let lastOutcome = false;
      let lastBurst = false;
      let lastRope = null;

      setOverlay({
        label: ballScene.label,
        tone: ballScene.tone,
        extraLabel: ballScene.extraLabel,
        showOutcome: false,
        showBurst: false,
        burstX: ballScene.ballGroundPathEnd.x,
        burstY: ballScene.ballGroundPathEnd.y,
        ropeFlash: null,
        isFreeHit: showFreeHitThisBall || ballScene.isFreeHitNext,
      });

      function tick(now) {
        const p = Math.min(1, (now - startTime) / duration);
        const frame = sampleBallScene(ballScene, p);
        applyFrameToDom(frame);

        if (
          frame.showOutcome !== lastOutcome ||
          frame.showBurst !== lastBurst ||
          frame.ropeFlash !== lastRope
        ) {
          lastOutcome = frame.showOutcome;
          lastBurst = frame.showBurst;
          lastRope = frame.ropeFlash;
          setOverlay({
            label: ballScene.label,
            tone: ballScene.tone,
            extraLabel: ballScene.extraLabel,
            showOutcome: frame.showOutcome,
            showBurst: frame.showBurst,
            burstX: ballScene.ballGroundPathEnd.x,
            burstY: ballScene.ballGroundPathEnd.y,
            ropeFlash: frame.ropeFlash,
            isFreeHit: showFreeHitThisBall || ballScene.isFreeHitNext,
          });
        }

        if (p < 1) {
          rafRef.current = requestAnimationFrame(tick);
        } else {
          rafRef.current = null;
          setOverlay({
            label: ballScene.label,
            tone: ballScene.tone,
            extraLabel: ballScene.extraLabel,
            showOutcome: Boolean(ballScene.label),
            showBurst: false,
            burstX: ballScene.ballGroundPathEnd.x,
            burstY: ballScene.ballGroundPathEnd.y,
            ropeFlash: null,
            isFreeHit: ballScene.isFreeHitNext,
          });
        }
      }

      rafRef.current = requestAnimationFrame(tick);
    }, REPLAY_BURST_MS);

    return () => {
      if (burstTimerRef.current !== null) {
        clearTimeout(burstTimerRef.current);
        burstTimerRef.current = null;
      }
    };
  }, [lastBall, liveBallSeq, showGround, connectionState]);

  const runsText =
    typeof totalRuns === 'number'
      ? `Latest total: ${totalRuns}/${totalWickets ?? 0}${overs ? ` (${overs} ov)` : ''}`
      : 'Waiting for score…';

  return (
    <section className="panel-card ground-card" aria-label="Cricket ground view">
      <div className="panel-header ground-header">
        <div className="ground-title-group">
          <h2 className="panel-title">Live Ground View</h2>
          {overlay.isFreeHit && (
            <span className="free-hit-badge" role="status">
              FREE HIT
            </span>
          )}
        </div>
        <button
          type="button"
          className="ground-toggle-btn"
          aria-pressed={showGround}
          onClick={() => setShowGround((prev) => !prev)}
        >
          {showGround ? 'Hide ground' : 'Show ground'}
        </button>
      </div>

      {/* Visually hidden description of the last ball for screen readers */}
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {scene.description}
      </p>

      {showGround && (
        <div className="ground-stage">
          <svg
            className="ground-svg"
            viewBox="0 0 600 360"
            role="img"
            aria-label={`Top-down cricket ground: ${scene.description}`}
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

            {/* Pavilion marker (walk-off / walk-in point for wickets) */}
            <g transform={`translate(${PAVILION_POS.x}, ${PAVILION_POS.y})`}>
              <rect x="-24" y="-12" width="48" height="20" rx="4" className="ground-pavilion" />
              <text y="1" textAnchor="middle" className="ground-pavilion-label">
                Pavilion
              </text>
            </g>

            {/* Boundary rope (flashes blue on FOUR, green on SIX) */}
            <ellipse
              cx={GROUND_CENTER.x}
              cy={GROUND_CENTER.y}
              rx={BOUNDARY_RX}
              ry={BOUNDARY_RY}
              className={`ground-boundary-rope ${
                overlay.ropeFlash ? `rope-flash-${overlay.ropeFlash}` : ''
              }`}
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
              <circle cx={BOWLER_STUMPS.x - 5} cy={BOWLER_STUMPS.y} r="1.9" />
              <circle cx={BOWLER_STUMPS.x} cy={BOWLER_STUMPS.y} r="1.9" />
              <circle cx={BOWLER_STUMPS.x + 5} cy={BOWLER_STUMPS.y} r="1.9" />
            </g>

            {/* Batter end stumps + flying bails */}
            <g ref={stumpsRef} className="ground-stumps">
              <circle cx={BATTER_STUMPS.x - 5} cy={BATTER_STUMPS.y} r="2.2" />
              <circle cx={BATTER_STUMPS.x} cy={BATTER_STUMPS.y} r="2.2" />
              <circle cx={BATTER_STUMPS.x + 5} cy={BATTER_STUMPS.y} r="2.2" />
              <g ref={bailLeftRef}>
                <line
                  x1={BATTER_STUMPS.x - 5}
                  y1={BATTER_STUMPS.y - 3}
                  x2={BATTER_STUMPS.x - 0.5}
                  y2={BATTER_STUMPS.y - 3}
                  className="ground-bail"
                />
              </g>
              <g ref={bailRightRef}>
                <line
                  x1={BATTER_STUMPS.x + 0.5}
                  y1={BATTER_STUMPS.y - 3}
                  x2={BATTER_STUMPS.x + 5}
                  y2={BATTER_STUMPS.y - 3}
                  className="ground-bail"
                />
              </g>
            </g>

            {/* 9 Fielders (fielding team colour) */}
            {FIELDER_POSITIONS.map((fielder, idx) => (
              <g
                key={fielder.id}
                ref={(el) => {
                  fielderRefs.current[idx] = el;
                }}
                transform={`translate(${fielder.x}, ${fielder.y})`}
                className="ground-player"
              >
                <circle r="6" className="dot-fielder" />
                <text y="16" textAnchor="middle" className="ground-label">
                  {fielder.label}
                </text>
              </g>
            ))}

            {/* Bowler (fielding team colour with accent ring) */}
            <g
              ref={bowlerRef}
              transform={`translate(${BOWLER_START.x}, ${BOWLER_START.y})`}
              className="ground-player"
            >
              <circle r="6.8" className="dot-fielder dot-role-ring" />
              <text y="-10" textAnchor="middle" className="ground-label">
                Bowler
              </text>
            </g>

            {/* Wicketkeeper (fielding team colour) */}
            <g
              ref={keeperRef}
              transform={`translate(${KEEPER_POS.x}, ${KEEPER_POS.y})`}
              className="ground-player"
            >
              <circle r="6.2" className="dot-fielder" />
              <text y="16" textAnchor="middle" className="ground-label">
                WK
              </text>
            </g>

            {/* Non-striker (batting team colour) */}
            <g
              ref={nonStrikerRef}
              transform={`translate(${NON_STRIKER_CREASE.x}, ${NON_STRIKER_CREASE.y})`}
              className="ground-player"
            >
              <circle r="6" className="dot-batter" />
              <text x="-11" y="3" textAnchor="end" className="ground-label">
                Non-str.
              </text>
            </g>

            {/* Incoming new batter (shown during wicket walk-in) */}
            <g
              ref={newBatterRef}
              transform={`translate(${PAVILION_POS.x}, ${PAVILION_POS.y})`}
              opacity="0"
              className="ground-player"
            >
              <circle r="6.4" className="dot-batter" />
              <text x="10" y="3" textAnchor="start" className="ground-label">
                New
              </text>
            </g>

            {/* Striker + rotating bat (batting team colour) */}
            <g
              ref={batterRef}
              transform={`translate(${BATTER_CREASE.x}, ${BATTER_CREASE.y})`}
              className="ground-player"
            >
              <g ref={batRef} transform="rotate(-18)">
                <rect x="4" y="-2" width="13" height="3.6" rx="1.6" className="ground-bat" />
              </g>
              <circle ref={batterCircleRef} r="6.5" className="dot-batter" />
              <text x="-11" y="3" textAnchor="end" className="ground-label ground-label-strong">
                Striker
              </text>
            </g>

            {/* Boundary burst ring for FOUR and SIX */}
            {overlay.showBurst && (overlay.tone === 'four' || overlay.tone === 'six') && (
              <g transform={`translate(${overlay.burstX}, ${overlay.burstY})`}>
                <circle r="24" className={`ground-burst burst-${overlay.tone}`} />
              </g>
            )}

            {/* Ball ground shadow (high arc for SIX) */}
            <ellipse
              ref={shadowRef}
              rx="5"
              ry="3"
              opacity="0"
              transform={`translate(${BOWLER_START.x}, ${BOWLER_START.y + 12})`}
              fill="rgba(0,0,0,0.45)"
            />

            {/* Moving ball */}
            <circle
              ref={ballRef}
              r="4.2"
              opacity="0"
              transform={`translate(${BOWLER_START.x}, ${BOWLER_START.y})`}
              className="ground-ball"
            />
          </svg>

          {/* Team legend */}
          <div className="ground-legend" aria-hidden="true">
            <span className="legend-item">
              <span className="legend-dot dot-legend-bat" />
              Batting
            </span>
            <span className="legend-item">
              <span className="legend-dot dot-legend-field" />
              Fielding
            </span>
          </div>

          {/* Outcome badge */}
          {overlay.showOutcome && overlay.label && (
            <div className={`ground-outcome outcome-${overlay.tone}`} aria-hidden="true">
              {overlay.extraLabel && overlay.tone === 'wicket' && (
                <span className="ground-extra-chip">{overlay.extraLabel}</span>
              )}
              <span>{overlay.label}</span>
            </div>
          )}
        </div>
      )}

      <div className="ground-footer">
        <span className="ground-runs-text">{runsText}</span>
        {lastBall && (
          <span className={`ground-last-chip tone-${scene.tone}`}>
            #{lastBall.seq} · {scene.label}
          </span>
        )}
      </div>
    </section>
  );
}
