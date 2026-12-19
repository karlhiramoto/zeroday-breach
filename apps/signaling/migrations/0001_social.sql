-- ZERO DAY BREACH — Phase 4 Social API (Cloudflare D1 Free Tier)
-- Daily Seeded Cyber-Ops Leaderboard & Custom Fortress Blueprints

CREATE TABLE IF NOT EXISTS daily_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date_iso TEXT NOT NULL,
  callsign TEXT NOT NULL,
  public_key_b64 TEXT NOT NULL,
  won INTEGER NOT NULL CHECK (won IN (0, 1)),
  ticks INTEGER NOT NULL CHECK (ticks >= 0),
  units_lost INTEGER NOT NULL CHECK (units_lost >= 0),
  turrets_hijacked INTEGER NOT NULL CHECK (turrets_hijacked >= 0),
  rank TEXT NOT NULL CHECK (rank IN ('S', 'A', 'B', 'C', 'F')),
  replay_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_daily_scores_leaderboard
  ON daily_scores (date_iso, won DESC, ticks ASC, units_lost ASC);

CREATE TABLE IF NOT EXISTS fortresses (
  code TEXT PRIMARY KEY,
  map_id TEXT NOT NULL,
  name TEXT NOT NULL,
  author_callsign TEXT NOT NULL,
  blueprint_b64 TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  breaches INTEGER NOT NULL DEFAULT 0 CHECK (breaches >= 0),
  created_at INTEGER NOT NULL
);
