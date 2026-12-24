const SNAPSHOT_KEY = 'krikbuzz_offline_snapshot';

export function saveScorecardSnapshot({ match, balls }) {
  try {
    const payload = {
      match,
      balls: Array.isArray(balls) ? balls.slice(-100) : [],
      updatedAt: Date.now(),
    };
    window.localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(payload));
    return payload.updatedAt;
  } catch {
    return Date.now();
  }
}

export function loadScorecardSnapshot() {
  try {
    const raw = window.localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.match) return null;
    return parsed;
  } catch {
    return null;
  }
}
