-- VyapaarVoice Complete PostgreSQL & Supabase Schema
-- Migration: 001_initial_schema.sql
-- Covers all 17 core & differentiating tables with strict business-level RLS isolation.
-- Idempotent: safe to run on a fresh database or re-run after updates.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Utility function for automatic updated_at timestamps
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

-- 1. PROFILES
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL DEFAULT '',
  email TEXT,
  mobile_number TEXT,
  preferred_language TEXT NOT NULL DEFAULT 'en'
    CHECK (preferred_language IN ('en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish')),
  avatar_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.profiles DROP CONSTRAINT IF EXISTS profiles_preferred_language_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_preferred_language_check
  CHECK (preferred_language IN ('en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish'));

-- 2. BUSINESSES
CREATE TABLE IF NOT EXISTS public.businesses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  owner_name TEXT NOT NULL DEFAULT '',
  business_type TEXT NOT NULL DEFAULT 'Kirana & General Store',
  location TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  logo_url TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'INR',
  preferred_language TEXT NOT NULL DEFAULT 'en'
    CHECK (preferred_language IN ('en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish')),
  gst_registered BOOLEAN NOT NULL DEFAULT FALSE,
  gstin TEXT,
  slug TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS owner_name TEXT NOT NULL DEFAULT '';
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS address TEXT NOT NULL DEFAULT '';
ALTER TABLE public.businesses ADD COLUMN IF NOT EXISTS logo_url TEXT NOT NULL DEFAULT '';
ALTER TABLE public.businesses DROP CONSTRAINT IF EXISTS businesses_preferred_language_check;
ALTER TABLE public.businesses ADD CONSTRAINT businesses_preferred_language_check
  CHECK (preferred_language IN ('en', 'hi', 'mr', 'gu', 'kn', 'te', 'ta', 'hinglish'));

-- 3. BUSINESS_MEMBERS (Supports multi-member ownership & staff access control)
CREATE TABLE IF NOT EXISTS public.business_members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'manager', 'staff')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, user_id)
);

-- Helper function for RLS ownership verification
CREATE OR REPLACE FUNCTION public.is_business_member(target_business_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.business_members bm
    WHERE bm.business_id = target_business_id
      AND bm.user_id = auth.uid()
  );
$$;

-- 4. CUSTOMERS
CREATE TABLE IF NOT EXISTS public.customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  address TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  total_credit NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total_credit >= 0),
  total_paid NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total_paid >= 0),
  total_adjustments NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (total_adjustments >= 0),
  outstanding_balance NUMERIC(12,2) GENERATED ALWAYS AS (
    GREATEST(0, total_credit - total_paid - total_adjustments)
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. PRODUCTS
CREATE TABLE IF NOT EXISTS public.products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  aliases TEXT[] NOT NULL DEFAULT '{}',
  category TEXT NOT NULL DEFAULT 'General Groceries',
  unit TEXT NOT NULL DEFAULT 'pcs',
  purchase_price NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (purchase_price >= 0),
  selling_price NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (selling_price >= 0),
  opening_stock NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (opening_stock >= 0),
  available_stock NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (available_stock >= 0),
  min_stock_level NUMERIC(12,3) NOT NULL DEFAULT 5 CHECK (min_stock_level >= 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  description TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  show_in_storefront BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS image_url TEXT NOT NULL DEFAULT '';
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS show_in_storefront BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS brand TEXT NOT NULL DEFAULT '';
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS sku TEXT NOT NULL DEFAULT '';
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS barcode TEXT NOT NULL DEFAULT '';

-- 6. SALES
CREATE TABLE IF NOT EXISTS public.sales (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  invoice_number TEXT NOT NULL,
  sale_date DATE NOT NULL DEFAULT CURRENT_DATE,
  gross_amount NUMERIC(12,2) NOT NULL CHECK (gross_amount >= 0),
  discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  tax_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  net_amount NUMERIC(12,2) NOT NULL CHECK (net_amount >= 0),
  paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('Cash', 'UPI', 'Udhaar', 'Mixed')),
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'cancelled', 'returned')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('voice', 'manual')),
  voice_transcript TEXT,
  notes TEXT DEFAULT '',
  idempotency_key TEXT,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, invoice_number),
  UNIQUE (business_id, idempotency_key)
);

-- 7. SALE_ITEMS
CREATE TABLE IF NOT EXISTS public.sale_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  sale_id UUID NOT NULL REFERENCES public.sales(id) ON DELETE CASCADE,
  product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  quantity NUMERIC(12,3) NOT NULL CHECK (quantity > 0),
  returned_quantity NUMERIC(12,3) NOT NULL DEFAULT 0 CHECK (returned_quantity >= 0),
  unit TEXT NOT NULL DEFAULT 'pcs',
  unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  cost_price_snapshot NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (cost_price_snapshot >= 0),
  discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  line_total NUMERIC(12,2) NOT NULL CHECK (line_total >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. EXPENSES
CREATE TABLE IF NOT EXISTS public.expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Operating Expense',
  expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('Cash', 'UPI', 'Bank')),
  notes TEXT DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('voice', 'manual')),
  voice_transcript TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  idempotency_key TEXT,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, idempotency_key)
);

-- 9. CREDIT_TRANSACTIONS (Customer Udhaar ledger entries)
CREATE TABLE IF NOT EXISTS public.credit_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  customer_id UUID NOT NULL REFERENCES public.customers(id) ON DELETE CASCADE,
  sale_id UUID REFERENCES public.sales(id) ON DELETE SET NULL,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('credit_given', 'adjustment')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  transaction_date DATE NOT NULL DEFAULT CURRENT_DATE,
  note TEXT DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('voice', 'manual')),
  idempotency_key TEXT,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, idempotency_key)
);

-- 10. PAYMENTS (Separate from credit records per accounting rules)
CREATE TABLE IF NOT EXISTS public.payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  sale_id UUID REFERENCES public.sales(id) ON DELETE SET NULL,
  payment_direction TEXT NOT NULL DEFAULT 'incoming' CHECK (payment_direction IN ('incoming', 'outgoing_refund')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('Cash', 'UPI', 'Bank')),
  payment_date DATE NOT NULL DEFAULT CURRENT_DATE,
  reference_number TEXT DEFAULT '',
  note TEXT DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('voice', 'manual')),
  idempotency_key TEXT,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, idempotency_key)
);

-- 11. SALES_RETURNS
CREATE TABLE IF NOT EXISTS public.sales_returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  sale_id UUID NOT NULL REFERENCES public.sales(id) ON DELETE CASCADE,
  sale_item_id UUID REFERENCES public.sale_items(id) ON DELETE SET NULL,
  product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  returned_quantity NUMERIC(12,3) NOT NULL CHECK (returned_quantity > 0),
  return_amount NUMERIC(12,2) NOT NULL CHECK (return_amount >= 0),
  refund_mode TEXT NOT NULL CHECK (refund_mode IN ('Cash', 'UPI', 'CreditAdjustment')),
  reason TEXT DEFAULT '',
  return_date DATE NOT NULL DEFAULT CURRENT_DATE,
  idempotency_key TEXT,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, idempotency_key)
);

-- 12. STOCK_MOVEMENTS
CREATE TABLE IF NOT EXISTS public.stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('opening', 'purchase', 'sale', 'sales_return', 'adjustment')),
  quantity_delta NUMERIC(12,3) NOT NULL,
  balance_after NUMERIC(12,3) NOT NULL CHECK (balance_after >= 0),
  reference_type TEXT,
  reference_id UUID,
  note TEXT DEFAULT '',
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. BUSINESS_REMINDERS
CREATE TABLE IF NOT EXISTS public.business_reminders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Payment' CHECK (category IN ('Payment', 'Supplier', 'Stock', 'General')),
  due_date DATE NOT NULL,
  due_time TIME,
  customer_id UUID REFERENCES public.customers(id) ON DELETE SET NULL,
  is_completed BOOLEAN NOT NULL DEFAULT FALSE,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('voice', 'manual')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.business_reminders ADD COLUMN IF NOT EXISTS last_notified_at TIMESTAMPTZ;

-- 14. BUSINESS_CARDS
CREATE TABLE IF NOT EXISTS public.business_cards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL UNIQUE REFERENCES public.businesses(id) ON DELETE CASCADE,
  template_id TEXT NOT NULL DEFAULT 'golden-3d',
  primary_color TEXT NOT NULL DEFAULT '#EA580C',
  accent_color TEXT NOT NULL DEFAULT '#F59E0B',
  tagline TEXT DEFAULT '',
  description TEXT DEFAULT '',
  opening_hours TEXT DEFAULT '9:00 AM - 9:00 PM',
  address TEXT DEFAULT '',
  contact_number TEXT DEFAULT '',
  website_url TEXT DEFAULT '',
  categories TEXT[] NOT NULL DEFAULT '{}',
  is_published BOOLEAN NOT NULL DEFAULT FALSE,
  public_slug TEXT UNIQUE,
  allow_pickup BOOLEAN NOT NULL DEFAULT TRUE,
  allow_delivery BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.business_cards ADD COLUMN IF NOT EXISTS allow_pickup BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.business_cards ADD COLUMN IF NOT EXISTS allow_delivery BOOLEAN NOT NULL DEFAULT TRUE;

-- 15. FEEDBACK_REQUESTS
CREATE TABLE IF NOT EXISTS public.feedback_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Submitted'
    CHECK (status IN ('Submitted', 'Under Review', 'In Progress', 'Resolved')),
  admin_response TEXT,
  reference_code TEXT,
  category TEXT NOT NULL DEFAULT 'Feature',
  priority TEXT NOT NULL DEFAULT 'medium',
  internal_note TEXT,
  business_name TEXT,
  user_email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.feedback_requests ADD COLUMN IF NOT EXISTS reference_code TEXT;
ALTER TABLE public.feedback_requests ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'Feature';
ALTER TABLE public.feedback_requests ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'medium';
ALTER TABLE public.feedback_requests ADD COLUMN IF NOT EXISTS internal_note TEXT;
ALTER TABLE public.feedback_requests ADD COLUMN IF NOT EXISTS business_name TEXT;
ALTER TABLE public.feedback_requests ADD COLUMN IF NOT EXISTS user_email TEXT;

-- 16. ISSUE_REPORTS
CREATE TABLE IF NOT EXISTS public.issue_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high')),
  description TEXT NOT NULL,
  context_details JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'Submitted'
    CHECK (status IN ('Submitted', 'Under Review', 'In Progress', 'Resolved')),
  admin_response TEXT,
  reference_code TEXT,
  internal_note TEXT,
  business_name TEXT,
  user_email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.issue_reports ADD COLUMN IF NOT EXISTS reference_code TEXT;
ALTER TABLE public.issue_reports ADD COLUMN IF NOT EXISTS internal_note TEXT;
ALTER TABLE public.issue_reports ADD COLUMN IF NOT EXISTS business_name TEXT;
ALTER TABLE public.issue_reports ADD COLUMN IF NOT EXISTS user_email TEXT;

-- 17. AUDIT_LOGS
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID,
  action TEXT NOT NULL,
  before_data JSONB,
  after_data JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- INDEXES
CREATE INDEX IF NOT EXISTS idx_business_members_user ON public.business_members(user_id);
CREATE INDEX IF NOT EXISTS idx_customers_business ON public.customers(business_id);
CREATE INDEX IF NOT EXISTS idx_products_business ON public.products(business_id);
CREATE INDEX IF NOT EXISTS idx_sales_business_date ON public.sales(business_id, sale_date DESC);
CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON public.sale_items(sale_id);
CREATE INDEX IF NOT EXISTS idx_expenses_business_date ON public.expenses(business_id, expense_date DESC);
CREATE INDEX IF NOT EXISTS idx_credit_tx_customer ON public.credit_transactions(customer_id);
CREATE INDEX IF NOT EXISTS idx_payments_customer ON public.payments(customer_id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_product ON public.stock_movements(product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_business ON public.audit_logs(business_id, created_at DESC);

-- UPDATED_AT TRIGGERS (Idempotent)
DROP TRIGGER IF EXISTS trg_profiles_updated ON public.profiles;
CREATE TRIGGER trg_profiles_updated BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_businesses_updated ON public.businesses;
CREATE TRIGGER trg_businesses_updated BEFORE UPDATE ON public.businesses FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_customers_updated ON public.customers;
CREATE TRIGGER trg_customers_updated BEFORE UPDATE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_products_updated ON public.products;
CREATE TRIGGER trg_products_updated BEFORE UPDATE ON public.products FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_sales_updated ON public.sales;
CREATE TRIGGER trg_sales_updated BEFORE UPDATE ON public.sales FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_expenses_updated ON public.expenses;
CREATE TRIGGER trg_expenses_updated BEFORE UPDATE ON public.expenses FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_reminders_updated ON public.business_reminders;
CREATE TRIGGER trg_reminders_updated BEFORE UPDATE ON public.business_reminders FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_cards_updated ON public.business_cards;
CREATE TRIGGER trg_cards_updated BEFORE UPDATE ON public.business_cards FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_feedback_updated ON public.feedback_requests;
CREATE TRIGGER trg_feedback_updated BEFORE UPDATE ON public.feedback_requests FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_issues_updated ON public.issue_reports;
CREATE TRIGGER trg_issues_updated BEFORE UPDATE ON public.issue_reports FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ROW LEVEL SECURITY (RLS)
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sale_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feedback_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.issue_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

-- Policies (Drop if exists first for idempotency)
DROP POLICY IF EXISTS "profiles_select_own" ON public.profiles;
CREATE POLICY "profiles_select_own" ON public.profiles FOR SELECT USING (auth.uid() = id);
DROP POLICY IF EXISTS "profiles_insert_own" ON public.profiles;
CREATE POLICY "profiles_insert_own" ON public.profiles FOR INSERT WITH CHECK (auth.uid() = id);
DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;
CREATE POLICY "profiles_update_own" ON public.profiles FOR UPDATE USING (auth.uid() = id);

DROP POLICY IF EXISTS "businesses_member_read" ON public.businesses;
CREATE POLICY "businesses_member_read" ON public.businesses FOR SELECT USING (owner_id = auth.uid() OR public.is_business_member(id));
DROP POLICY IF EXISTS "businesses_owner_insert" ON public.businesses;
CREATE POLICY "businesses_owner_insert" ON public.businesses FOR INSERT WITH CHECK (owner_id = auth.uid());
DROP POLICY IF EXISTS "businesses_member_update" ON public.businesses;
CREATE POLICY "businesses_member_update" ON public.businesses FOR UPDATE USING (public.is_business_member(id));

DROP POLICY IF EXISTS "members_read" ON public.business_members;
CREATE POLICY "members_read" ON public.business_members FOR SELECT USING (user_id = auth.uid() OR public.is_business_member(business_id));
DROP POLICY IF EXISTS "members_owner_insert" ON public.business_members;
CREATE POLICY "members_owner_insert" ON public.business_members FOR INSERT WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS "customers_isolation" ON public.customers;
CREATE POLICY "customers_isolation" ON public.customers FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "products_isolation" ON public.products;
CREATE POLICY "products_isolation" ON public.products FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "sales_isolation" ON public.sales;
CREATE POLICY "sales_isolation" ON public.sales FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "sale_items_isolation" ON public.sale_items;
CREATE POLICY "sale_items_isolation" ON public.sale_items FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "expenses_isolation" ON public.expenses;
CREATE POLICY "expenses_isolation" ON public.expenses FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "credit_tx_isolation" ON public.credit_transactions;
CREATE POLICY "credit_tx_isolation" ON public.credit_transactions FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "payments_isolation" ON public.payments;
CREATE POLICY "payments_isolation" ON public.payments FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "sales_returns_isolation" ON public.sales_returns;
CREATE POLICY "sales_returns_isolation" ON public.sales_returns FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "stock_movements_isolation" ON public.stock_movements;
CREATE POLICY "stock_movements_isolation" ON public.stock_movements FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "reminders_isolation" ON public.business_reminders;
CREATE POLICY "reminders_isolation" ON public.business_reminders FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "audit_logs_read_insert" ON public.audit_logs;
CREATE POLICY "audit_logs_read_insert" ON public.audit_logs FOR SELECT USING (public.is_business_member(business_id));
DROP POLICY IF EXISTS "audit_logs_insert" ON public.audit_logs;
CREATE POLICY "audit_logs_insert" ON public.audit_logs FOR INSERT WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "cards_member_all" ON public.business_cards;
CREATE POLICY "cards_member_all" ON public.business_cards FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));
DROP POLICY IF EXISTS "cards_public_published" ON public.business_cards;
CREATE POLICY "cards_public_published" ON public.business_cards FOR SELECT USING (is_published = TRUE);

DROP POLICY IF EXISTS "feedback_own" ON public.feedback_requests;
CREATE POLICY "feedback_own" ON public.feedback_requests FOR ALL USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS "issues_own" ON public.issue_reports;
CREATE POLICY "issues_own" ON public.issue_reports FOR ALL USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

-- 18. AI_CONVERSATIONS & AI_MESSAGES (Persistent Co-Pilot chat history)
CREATE TABLE IF NOT EXISTS public.ai_conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'New Co-Pilot Chat',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.ai_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES public.ai_conversations(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  detected_language TEXT,
  language_mode TEXT NOT NULL DEFAULT 'auto',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 19. STOREFRONT_ORDERS & STOREFRONT_ORDER_ITEMS (Public QR Storefront Orders)
CREATE TABLE IF NOT EXISTS public.storefront_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  order_code TEXT NOT NULL UNIQUE,
  customer_name TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  customer_address TEXT DEFAULT '',
  fulfillment_type TEXT NOT NULL CHECK (fulfillment_type IN ('pickup', 'delivery')),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash_on_pickup', 'pay_at_store', 'cash_on_delivery')),
  notes TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'completed', 'rejected', 'cancelled')),
  total_amount NUMERIC(12,2) NOT NULL CHECK (total_amount >= 0),
  sale_id UUID REFERENCES public.sales(id) ON DELETE SET NULL,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (business_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.storefront_order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.storefront_orders(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  quantity NUMERIC(12,3) NOT NULL CHECK (quantity > 0),
  unit TEXT NOT NULL DEFAULT 'pcs',
  unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  line_total NUMERIC(12,2) NOT NULL CHECK (line_total >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 20. PUSH_SUBSCRIPTIONS (Browser Web Push notifications)
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_products_barcode ON public.products(business_id, barcode) WHERE barcode <> '';
CREATE INDEX IF NOT EXISTS idx_ai_conversations_biz ON public.ai_conversations(business_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_messages_conv ON public.ai_messages(conversation_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_storefront_orders_biz ON public.storefront_orders(business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_push_subs_biz ON public.push_subscriptions(business_id);

DROP TRIGGER IF EXISTS trg_ai_conversations_updated ON public.ai_conversations;
CREATE TRIGGER trg_ai_conversations_updated BEFORE UPDATE ON public.ai_conversations FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_storefront_orders_updated ON public.storefront_orders;
CREATE TRIGGER trg_storefront_orders_updated BEFORE UPDATE ON public.storefront_orders FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
DROP TRIGGER IF EXISTS trg_push_subs_updated ON public.push_subscriptions;
CREATE TRIGGER trg_push_subs_updated BEFORE UPDATE ON public.push_subscriptions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.ai_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storefront_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storefront_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_conversations_isolation" ON public.ai_conversations;
CREATE POLICY "ai_conversations_isolation" ON public.ai_conversations FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "ai_messages_isolation" ON public.ai_messages;
CREATE POLICY "ai_messages_isolation" ON public.ai_messages FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "storefront_orders_isolation" ON public.storefront_orders;
CREATE POLICY "storefront_orders_isolation" ON public.storefront_orders FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "storefront_order_items_isolation" ON public.storefront_order_items;
CREATE POLICY "storefront_order_items_isolation" ON public.storefront_order_items FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "push_subs_isolation" ON public.push_subscriptions;
CREATE POLICY "push_subs_isolation" ON public.push_subscriptions FOR ALL USING (public.is_business_member(business_id)) WITH CHECK (public.is_business_member(business_id));

-- Ensure roles and PostgREST schema cache are refreshed immediately
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
NOTIFY pgrst, 'reload schema';
