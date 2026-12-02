-- Keep this compatible with old Render database exports.
ALTER TABLE mlp_player_profiles
  ADD COLUMN IF NOT EXISTS tester_gift_key TEXT NOT NULL DEFAULT '';

ALTER TABLE mlp_player_profiles
  ADD COLUMN IF NOT EXISTS selected_title TEXT NOT NULL DEFAULT '';

ALTER TABLE mlp_player_profiles
  ADD COLUMN IF NOT EXISTS tester_gift_version INTEGER NOT NULL DEFAULT 0;
