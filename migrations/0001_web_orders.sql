-- Paid website orders the Worker has seen (from Square's payment webhooks).
-- One row per Square order: it keeps an order alert from being emailed twice when Square
-- sends the same payment more than once, and is the start of the store's own order log.
CREATE TABLE IF NOT EXISTS web_orders (
  order_id      TEXT PRIMARY KEY,          -- Square order id
  mode          TEXT NOT NULL,             -- production or sandbox
  reference     TEXT,                      -- WEB-XXXXXXXX
  total_cents   INTEGER,
  delivery      TEXT,                      -- ship or pickup
  paid_at       TEXT NOT NULL,             -- when the webhook said the payment completed
  alert_sent_at TEXT                       -- when the order alert email went out
);
