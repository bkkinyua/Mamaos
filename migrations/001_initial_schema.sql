-- MamaOS Database Schema
-- Run on PostgreSQL 14+ (Supabase compatible)
-- ============================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pg_trgm"; -- for fuzzy ingredient matching

-- ============================================================
-- STAFF
-- ============================================================
CREATE TABLE staff (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name VARCHAR(100) NOT NULL,
  role VARCHAR(50) NOT NULL DEFAULT 'staff', -- owner | chef | waiter | cashier
  pin_hash VARCHAR(255) NOT NULL,            -- bcrypt hash of 4-digit PIN
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE staff_sessions (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  staff_id UUID NOT NULL REFERENCES staff(id),
  device_id VARCHAR(100),
  started_at TIMESTAMPTZ DEFAULT NOW(),
  last_active_at TIMESTAMPTZ DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  is_active BOOLEAN DEFAULT true
);

CREATE INDEX idx_sessions_staff ON staff_sessions(staff_id);
CREATE INDEX idx_sessions_active ON staff_sessions(is_active) WHERE is_active = true;

-- ============================================================
-- MENU & RECIPES
-- ============================================================
CREATE TABLE menu_categories (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name VARCHAR(100) NOT NULL,
  sort_order INT DEFAULT 0
);

CREATE TABLE menu_items (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  category_id UUID REFERENCES menu_categories(id),
  name VARCHAR(200) NOT NULL,
  description TEXT,
  price_kes DECIMAL(10,2) NOT NULL,
  is_available BOOLEAN DEFAULT true,
  image_url TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_menu_available ON menu_items(is_available);

-- ============================================================
-- INGREDIENTS & STOCK
-- ============================================================
CREATE TABLE units (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name VARCHAR(50) NOT NULL,         -- kg, g, L, ml, crate, sack, bunch, piece
  base_unit VARCHAR(20) NOT NULL,    -- g or ml or piece
  conversion_factor DECIMAL(12,6) NOT NULL  -- 1 unit = X base units
);

-- Seed standard units
INSERT INTO units (name, base_unit, conversion_factor) VALUES
  ('g',      'g',     1),
  ('kg',     'g',     1000),
  ('mg',     'g',     0.001),
  ('ml',     'ml',    1),
  ('L',      'ml',    1000),
  ('piece',  'piece', 1),
  ('crate',  'piece', 30),    -- 30 eggs per crate (configurable)
  ('sack',   'g',     90000), -- 90kg sack
  ('bunch',  'piece', 1),
  ('debe',   'ml',    20000); -- 20L debe

CREATE TABLE ingredients (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  name VARCHAR(200) NOT NULL,
  unit_id UUID NOT NULL REFERENCES units(id),
  stock_qty DECIMAL(12,4) DEFAULT 0,        -- always stored in base unit
  reorder_at DECIMAL(12,4) NOT NULL,        -- alert threshold in base unit
  cost_per_base_unit DECIMAL(10,6),         -- KES per base unit (g/ml/piece)
  weighted_avg_cost DECIMAL(10,6),          -- updated on each purchase
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_ingredients_name ON ingredients USING gin(name gin_trgm_ops);
CREATE INDEX idx_ingredients_low ON ingredients(stock_qty, reorder_at);

-- Recipe: which ingredients does each menu item use
CREATE TABLE recipe_ingredients (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  menu_item_id UUID NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  ingredient_id UUID NOT NULL REFERENCES ingredients(id),
  qty DECIMAL(12,4) NOT NULL,     -- quantity in base unit per 1 serving
  unit_id UUID REFERENCES units(id),
  notes TEXT
);

-- ============================================================
-- ORDERS & SALES
-- ============================================================
CREATE TABLE orders (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  staff_session_id UUID REFERENCES staff_sessions(id),
  staff_id UUID REFERENCES staff(id),
  table_number INT,
  order_source VARCHAR(20) DEFAULT 'pos', -- pos | qr
  subtotal_kes DECIMAL(10,2) NOT NULL DEFAULT 0,
  total_kes DECIMAL(10,2) NOT NULL DEFAULT 0,
  payment_method VARCHAR(20),             -- mpesa | cash | card
  payment_status VARCHAR(20) DEFAULT 'pending', -- pending | paid | failed | cancelled
  mpesa_checkout_request_id VARCHAR(100),
  mpesa_receipt_number VARCHAR(50),
  mpesa_phone VARCHAR(20),
  paid_at TIMESTAMPTZ,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE order_items (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id UUID NOT NULL REFERENCES menu_items(id),
  menu_item_name VARCHAR(200) NOT NULL,   -- snapshot at time of order
  quantity INT NOT NULL DEFAULT 1,
  unit_price_kes DECIMAL(10,2) NOT NULL,
  total_price_kes DECIMAL(10,2) NOT NULL
);

CREATE INDEX idx_orders_staff ON orders(staff_id);
CREATE INDEX idx_orders_status ON orders(payment_status);
CREATE INDEX idx_orders_created ON orders(created_at DESC);
CREATE INDEX idx_orders_mpesa ON orders(mpesa_checkout_request_id);

-- ============================================================
-- STOCK MOVEMENTS (audit log for all stock changes)
-- ============================================================
CREATE TABLE stock_movements (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  ingredient_id UUID NOT NULL REFERENCES ingredients(id),
  movement_type VARCHAR(30) NOT NULL, -- sale | purchase | waste | stocktake_adjustment | manual
  qty_change DECIMAL(12,4) NOT NULL,  -- negative = deduction, positive = addition
  qty_before DECIMAL(12,4) NOT NULL,
  qty_after DECIMAL(12,4) NOT NULL,
  unit_cost DECIMAL(10,6),            -- cost per base unit at time of movement
  ref_id UUID,                        -- order_id or purchase_id
  staff_id UUID REFERENCES staff(id),
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_movements_ingredient ON stock_movements(ingredient_id);
CREATE INDEX idx_movements_type ON stock_movements(movement_type);
CREATE INDEX idx_movements_created ON stock_movements(created_at DESC);

-- ============================================================
-- PURCHASES
-- ============================================================
CREATE TABLE purchases (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  staff_id UUID REFERENCES staff(id),
  input_method VARCHAR(20) DEFAULT 'chat', -- chat | receipt_scan | manual
  raw_input TEXT,           -- original chat text or OCR output
  total_kes DECIMAL(10,2),
  receipt_image_url TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE purchase_items (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  purchase_id UUID NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  ingredient_id UUID REFERENCES ingredients(id),  -- null if unmatched
  raw_description VARCHAR(300),
  quantity DECIMAL(12,4) NOT NULL,
  unit_id UUID REFERENCES units(id),
  quantity_base DECIMAL(12,4),                    -- converted to base unit
  unit_cost_kes DECIMAL(10,4) NOT NULL,
  total_cost_kes DECIMAL(10,4) NOT NULL,
  is_confirmed BOOLEAN DEFAULT false
);

-- ============================================================
-- STOCKTAKES
-- ============================================================
CREATE TABLE stocktakes (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  conducted_by UUID REFERENCES staff(id),
  status VARCHAR(20) DEFAULT 'in_progress', -- in_progress | submitted | reviewed
  period_start TIMESTAMPTZ,
  period_end TIMESTAMPTZ,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  submitted_at TIMESTAMPTZ
);

CREATE TABLE stocktake_items (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  stocktake_id UUID NOT NULL REFERENCES stocktakes(id) ON DELETE CASCADE,
  ingredient_id UUID NOT NULL REFERENCES ingredients(id),
  expected_qty DECIMAL(12,4) NOT NULL,   -- what system thought
  actual_qty DECIMAL(12,4),              -- what staff counted
  variance DECIMAL(12,4),                -- actual - expected
  variance_pct DECIMAL(8,4),
  variance_cost_kes DECIMAL(10,2),       -- financial impact
  is_flagged BOOLEAN DEFAULT false,
  notes TEXT
);

-- ============================================================
-- SETTINGS
-- ============================================================
CREATE TABLE settings (
  key VARCHAR(100) PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO settings (key, value) VALUES
  ('restaurant_name', 'Mama''s Kitchen'),
  ('restaurant_location', 'Nairobi'),
  ('mpesa_paybill', '174379'),
  ('mpesa_env', 'sandbox'),
  ('currency', 'KES'),
  ('stocktake_day', 'monday'),
  ('stocktake_time', '07:00'),
  ('auto_logout_minutes', '10'),
  ('low_stock_alert_whatsapp', ''),
  ('tax_rate_pct', '0');

-- ============================================================
-- VIEWS for dashboard queries
-- ============================================================
CREATE VIEW v_sales_today AS
SELECT
  COUNT(*) AS order_count,
  SUM(total_kes) AS total_sales,
  SUM(total_kes * 0.33) AS estimated_cogs,  -- rough until recipes computed
  AVG(total_kes) AS avg_order_value
FROM orders
WHERE payment_status = 'paid'
  AND created_at >= CURRENT_DATE;

CREATE VIEW v_staff_performance_today AS
SELECT
  s.id,
  s.name,
  COUNT(o.id) AS order_count,
  COALESCE(SUM(o.total_kes), 0) AS total_sales,
  COALESCE(AVG(o.total_kes), 0) AS avg_order_value,
  RANK() OVER (ORDER BY COALESCE(SUM(o.total_kes),0) DESC) AS rank_today
FROM staff s
LEFT JOIN orders o ON o.staff_id = s.id
  AND o.payment_status = 'paid'
  AND o.created_at >= CURRENT_DATE
WHERE s.is_active = true AND s.role != 'owner'
GROUP BY s.id, s.name;

CREATE VIEW v_low_stock AS
SELECT
  i.id,
  i.name,
  i.stock_qty,
  i.reorder_at,
  u.name AS unit,
  i.weighted_avg_cost,
  (i.reorder_at - i.stock_qty) AS deficit
FROM ingredients i
JOIN units u ON u.id = i.unit_id
WHERE i.stock_qty <= i.reorder_at AND i.is_active = true
ORDER BY (i.stock_qty / NULLIF(i.reorder_at,0)) ASC;
