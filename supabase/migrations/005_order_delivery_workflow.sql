-- VyapaarVoice Migration 005: Delivery Completion Status ('delivered'), Audit Columns & Performance Indexes
-- Safe & idempotent: can be applied multiple times cleanly on PostgreSQL / Supabase.

ALTER TABLE public.storefront_orders
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivered_by TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS delivered_by_name TEXT DEFAULT '';

-- Update status CHECK constraint on storefront_orders to include 'delivered'
DO $$
DECLARE
  c_name TEXT;
BEGIN
  FOR c_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.storefront_orders'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.storefront_orders DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;
END $$;

ALTER TABLE public.storefront_orders
  ADD CONSTRAINT storefront_orders_status_check
  CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered', 'completed', 'rejected', 'cancelled'));

-- Update status CHECK constraint on order_status_history to include 'delivered'
DO $$
DECLARE
  h_name TEXT;
BEGIN
  FOR h_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.order_status_history'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.order_status_history DROP CONSTRAINT IF EXISTS %I', h_name);
  END LOOP;
END $$;

ALTER TABLE public.order_status_history
  ADD CONSTRAINT order_status_history_status_check
  CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered', 'completed', 'rejected', 'cancelled'));

CREATE INDEX IF NOT EXISTS idx_storefront_orders_biz_status_created
  ON public.storefront_orders(business_id, status, created_at DESC);

NOTIFY pgrst, 'reload schema';
