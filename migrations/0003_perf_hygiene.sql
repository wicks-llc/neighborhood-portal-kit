-- Performance & database hygiene indexes (additive, zero data mutation)
CREATE INDEX IF NOT EXISTS idx_auth_tokens_expires ON auth_tokens(expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_consumed ON auth_tokens(consumed_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);
CREATE INDEX IF NOT EXISTS idx_households_dir_sort ON households(show_in_directory, street_name, address_line);
CREATE INDEX IF NOT EXISTS idx_updates_audio_pub ON updates(published_at DESC) WHERE audio_url IS NOT NULL AND audio_url != '';
