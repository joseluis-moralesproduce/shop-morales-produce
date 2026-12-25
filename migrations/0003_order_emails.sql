-- Emails sent to customers about their website orders (src/shop/alerts.js), one row per order and
-- kind, so Square sending the same event twice can't email the customer twice.
--   kind 'shipped': "your order is on its way" with the tracking number
CREATE TABLE IF NOT EXISTS order_emails (
  order_id  TEXT NOT NULL,                 -- Square order id
  kind      TEXT NOT NULL,
  mode      TEXT NOT NULL,                 -- production or sandbox
  sent_at   TEXT NOT NULL,                 -- 'sending ...' while the email is going out
  PRIMARY KEY (order_id, kind)
);
