-- Sign-in code emails sent per address (src/shop/oauth.js), so nobody can flood an inbox or keep
-- guessing codes: at most a few codes per address per hour. Rows older than a day are deleted.
CREATE TABLE IF NOT EXISTS oauth_sends (
  email  TEXT NOT NULL,
  at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_sends_email_at ON oauth_sends (email, at);
