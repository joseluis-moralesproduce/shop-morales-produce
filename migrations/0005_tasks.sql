-- The store's to-do list (src/shop/tasks.js): jobs opened by orders, wholesale inquiries, customer
-- email and low stock, or added by voice; closed by voice or when Square says an order is done.
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL,                -- production (freshforlessnm.com) or sandbox (test hosts)
  kind TEXT NOT NULL,                -- order, inquiry, email, restock or other
  ref TEXT,                          -- what it's about: Square order id, variation id, message id; NULL when added by hand
  title TEXT NOT NULL,               -- our words, e.g. "Ship WEB-1A2B3C4D"
  who TEXT,                          -- customer-typed: name, business, phone, email subject
  detail TEXT,                       -- customer-typed: items, message
  assignee TEXT NOT NULL,            -- a name from TASK_PEOPLE
  lang TEXT,                         -- 'es' when the customer used the Spanish site
  status TEXT NOT NULL DEFAULT 'open', -- open or done
  created_at TEXT NOT NULL,
  created_by TEXT,
  due_at TEXT,                       -- overdue after this (reminders); NULL means no reminders
  done_at TEXT,
  done_by TEXT,
  nudges INTEGER NOT NULL DEFAULT 0, -- reminders sent: 1 to the person, 2 also to TASK_ESCALATE
  last_nudge_at TEXT
);
CREATE UNIQUE INDEX tasks_ref ON tasks (mode, kind, ref) WHERE ref IS NOT NULL;
CREATE INDEX tasks_open ON tasks (mode, status, assignee);

CREATE TABLE task_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  by TEXT,
  note TEXT NOT NULL
);
CREATE INDEX task_notes_task ON task_notes (task_id);

-- One morning list per day: the run that claims the day sends it.
CREATE TABLE task_digests (
  day TEXT PRIMARY KEY,              -- YYYY-MM-DD in Bernalillo time
  sent_at TEXT NOT NULL
);
