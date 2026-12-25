-- Sign-in for the store's voice tools (the "Fresh For Less Shop" connector, src/shop/mcp.js).
-- OAuth 2.1 with PKCE (src/shop/oauth.js): Claude registers itself, the owner signs in with a code
-- emailed to an allowed address, and Claude gets short-lived access tokens plus a refresh token.
-- Codes and tokens are stored only as SHA-256 hashes.

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id      TEXT PRIMARY KEY,
  client_name    TEXT,
  redirect_uris  TEXT NOT NULL,            -- JSON array
  created_at     TEXT NOT NULL
);

-- A sign-in in progress: the app's request, then the emailed code.
CREATE TABLE IF NOT EXISTS oauth_pending (
  id             TEXT PRIMARY KEY,         -- random, carried in the sign-in page's form
  mode           TEXT NOT NULL,            -- production or sandbox
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  state          TEXT,
  code_challenge TEXT NOT NULL,
  email          TEXT,
  code_hash      TEXT,
  code_expires   TEXT,
  sends          INTEGER NOT NULL DEFAULT 0,
  attempts       INTEGER NOT NULL DEFAULT 0,
  expires_at     TEXT NOT NULL
);

-- Authorization codes (single use, 10 minutes).
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  mode           TEXT NOT NULL,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  email          TEXT NOT NULL,
  expires_at     TEXT NOT NULL
);

-- Access tokens (kind 'access', 1 hour) and refresh tokens (kind 'refresh', 90 days, replaced on use).
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash     TEXT PRIMARY KEY,
  kind           TEXT NOT NULL,
  mode           TEXT NOT NULL,
  client_id      TEXT NOT NULL,
  email          TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_tokens_email ON oauth_tokens (email);

-- Every change made through the voice tools: who, what, when.
CREATE TABLE IF NOT EXISTS tool_log (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  at             TEXT NOT NULL,
  mode           TEXT NOT NULL,
  email          TEXT NOT NULL,
  tool           TEXT NOT NULL,
  args           TEXT,                     -- JSON
  result         TEXT
);
