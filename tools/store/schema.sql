-- The store's D1 database (tools/store/worker.js). Set up with:
--   npx wrangler d1 execute cosmic-shore-store --remote --file schema.sql
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY,                    -- CS-XXXXXXXXXX, the number a buyer sees
  session_id TEXT NOT NULL UNIQUE,        -- Stripe's checkout session
  payment_intent TEXT NOT NULL,           -- Stripe's payment, to find and refund it in the dashboard
  tier TEXT NOT NULL,                     -- one | twelve | lifetime
  cents INTEGER NOT NULL,                 -- the price before tax
  total_cents INTEGER NOT NULL,           -- what the buyer paid, tax included
  currency TEXT NOT NULL,
  country TEXT NOT NULL,
  email TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,              -- FROG-XXXX-XXXX-XXXX-XXXX, typed into the game to open it
  terms TEXT NOT NULL,                    -- which version of the store terms the buyer agreed to
  livemode INTEGER NOT NULL,              -- 0 for a Stripe test payment
  status TEXT NOT NULL,                   -- paid | disputed | refunded
  refunded_cents INTEGER NOT NULL DEFAULT 0,
  created_ms INTEGER NOT NULL,
  emailed_ms INTEGER,
  downloaded_ms INTEGER,                  -- the first PC download
  withdrawn_ms INTEGER
);
CREATE INDEX IF NOT EXISTS orders_payment ON orders(payment_intent);
CREATE INDEX IF NOT EXISTS orders_email ON orders(email);
CREATE TABLE IF NOT EXISTS codes(         -- codes the team gave out (sold ones are in orders)
  code TEXT PRIMARY KEY, kind TEXT NOT NULL,        -- guest: a few players | team: the team's password, no limit
  note TEXT NOT NULL, created_ms INTEGER NOT NULL, off_ms INTEGER
);
CREATE TABLE IF NOT EXISTS players(       -- which game accounts opened the game with a code (team codes are not tracked)
  code TEXT NOT NULL, player TEXT NOT NULL, first_ms INTEGER NOT NULL, PRIMARY KEY(code, player)
);
CREATE TABLE IF NOT EXISTS withdrawals(   -- every withdrawal received, matched to an order or not
  order_id TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, matched INTEGER NOT NULL, created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS visits(        -- the visit behind an unfinished checkout; deleted when it is paid, or after 14 days
  session_id TEXT PRIMARY KEY, visit TEXT NOT NULL, created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox(        -- sales events waiting to reach Froglet Analytics
  id TEXT PRIMARY KEY, body TEXT NOT NULL, tries INTEGER NOT NULL
);
