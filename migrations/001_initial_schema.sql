-- New reconstruction of the current player_profiles.js schema, NOT a Render migration history.
CREATE TABLE IF NOT EXISTS mlp_player_profiles (
  id TEXT PRIMARY KEY,
  item_unlocks JSONB NOT NULL,
  frame_unlocks JSONB NOT NULL,
  selected_item TEXT NOT NULL DEFAULT 'changeling',
  selected_frame TEXT NOT NULL DEFAULT 'sakura',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mlp_cosmetic_wins (
  profile_id TEXT NOT NULL REFERENCES mlp_player_profiles(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL,
  reward JSONB NOT NULL,
  awarded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (profile_id, match_id)
);

CREATE TABLE IF NOT EXISTS mlp_player_accounts (
  id TEXT PRIMARY KEY,
  username_norm TEXT UNIQUE NOT NULL,
  username_display TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  profile_id TEXT UNIQUE NOT NULL REFERENCES mlp_player_profiles(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mlp_player_sessions (
  session_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES mlp_player_accounts(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mlp_password_recovery (
  account_id TEXT PRIMARY KEY REFERENCES mlp_player_accounts(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mlp_player_sessions_expiry
  ON mlp_player_sessions (expires_at);
