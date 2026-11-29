-- VyapaarVoice — Migration 002: Digital Business Card, Mini Store, Online Ordering, Storage & Notifications
-- Fully idempotent: safe to run multiple times on an existing Supabase PostgreSQL database.

-- 1. Extend businesses with storefront contact & delivery defaults
ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS whatsapp_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS location_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS delivery_charge numeric NOT NULL DEFAULT 0;

-- 2. Extend products with MRP/original price, gallery images, and storefront ordering toggle
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS original_price numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS additional_images jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS available_for_ordering boolean NOT NULL DEFAULT true;

-- 3. Extend business_cards with logo, WhatsApp, map link, delivery charge, and temporary unavailability toggle
ALTER TABLE public.business_cards
  ADD COLUMN IF NOT EXISTS logo_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS whatsapp_number text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS location_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS delivery_charge numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_temporarily_unavailable boolean NOT NULL DEFAULT false;

-- 4. Extend storefront_orders & storefront_order_items
ALTER TABLE public.storefront_orders
  ADD COLUMN IF NOT EXISTS customer_email text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS landmark text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS tracking_token text,
  ADD COLUMN IF NOT EXISTS subtotal_amount numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS delivery_charge numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'unpaid';

ALTER TABLE public.storefront_order_items
  ADD COLUMN IF NOT EXISTS product_image text NOT NULL DEFAULT '';

-- Expand order status CHECK constraint to include 'out_for_delivery'
ALTER TABLE public.storefront_orders DROP CONSTRAINT IF EXISTS storefront_orders_status_check;
ALTER TABLE public.storefront_orders
  ADD CONSTRAINT storefront_orders_status_check
  CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'completed', 'rejected', 'cancelled'));

ALTER TABLE public.storefront_orders DROP CONSTRAINT IF EXISTS storefront_orders_payment_status_check;
ALTER TABLE public.storefront_orders
  ADD CONSTRAINT storefront_orders_payment_status_check
  CHECK (payment_status IN ('unpaid', 'paid', 'refunded'));

-- Backfill subtotal_amount and tracking_token for legacy rows
UPDATE public.storefront_orders
SET subtotal_amount = GREATEST(0, total_amount - COALESCE(delivery_charge, 0))
WHERE subtotal_amount = 0 AND total_amount > 0;

UPDATE public.storefront_orders
SET tracking_token = encode(gen_random_bytes(16), 'hex')
WHERE tracking_token IS NULL OR tracking_token = '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_storefront_orders_tracking_token
  ON public.storefront_orders (tracking_token)
  WHERE tracking_token IS NOT NULL AND tracking_token <> '';

-- 5. Order Status History Table
CREATE TABLE IF NOT EXISTS public.order_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES public.storefront_orders(id) ON DELETE CASCADE,
  status text NOT NULL,
  note text NOT NULL DEFAULT '',
  changed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_order_status_history_order
  ON public.order_status_history (order_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_order_status_history_biz
  ON public.order_status_history (business_id, created_at DESC);

ALTER TABLE public.order_status_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "order_status_history_member_select" ON public.order_status_history;
CREATE POLICY "order_status_history_member_select"
  ON public.order_status_history FOR SELECT
  USING (public.is_business_member(business_id));

DROP POLICY IF EXISTS "order_status_history_member_insert" ON public.order_status_history;
CREATE POLICY "order_status_history_member_insert"
  ON public.order_status_history FOR INSERT
  WITH CHECK (public.is_business_member(business_id));

-- 6. Persistent Storefront Notifications Table (distinct from business_reminders)
CREATE TABLE IF NOT EXISTS public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  order_id uuid REFERENCES public.storefront_orders(id) ON DELETE CASCADE,
  type text NOT NULL DEFAULT 'new_order',
  title text NOT NULL,
  message text NOT NULL DEFAULT '',
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_notifications_biz_unread
  ON public.notifications (business_id, is_read, created_at DESC);

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "notifications_member_select" ON public.notifications;
CREATE POLICY "notifications_member_select"
  ON public.notifications FOR SELECT
  USING (public.is_business_member(business_id));

DROP POLICY IF EXISTS "notifications_member_insert" ON public.notifications;
CREATE POLICY "notifications_member_insert"
  ON public.notifications FOR INSERT
  WITH CHECK (public.is_business_member(business_id));

DROP POLICY IF EXISTS "notifications_member_update" ON public.notifications;
CREATE POLICY "notifications_member_update"
  ON public.notifications FOR UPDATE
  USING (public.is_business_member(business_id));

-- 7. Atomic Product Stock Reservation & Restoration RPCs (Row-level FOR UPDATE lock)
CREATE OR REPLACE FUNCTION public.reserve_product_stock(
  p_business_id uuid,
  p_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item jsonb;
  v_prod record;
  v_qty numeric;
  v_next_stock numeric;
  v_result jsonb := '[]'::jsonb;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ORDER_ITEMS';
  END IF;

  FOR v_item IN
    SELECT value
    FROM jsonb_array_elements(p_items) AS t(value)
    ORDER BY (value->>'productId') ASC
  LOOP
    v_qty := COALESCE((v_item->>'quantity')::numeric, 0);
    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY';
    END IF;

    SELECT id, name, unit, selling_price, available_stock, is_active, show_in_storefront, available_for_ordering, image_url
    INTO v_prod
    FROM public.products
    WHERE id = (v_item->>'productId')::uuid
      AND business_id = p_business_id
    FOR UPDATE;

    IF NOT FOUND OR v_prod.is_active IS FALSE OR v_prod.show_in_storefront IS FALSE THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND:%', COALESCE(v_item->>'productId', '');
    END IF;

    IF COALESCE(v_prod.available_for_ordering, true) IS FALSE THEN
      RAISE EXCEPTION 'PRODUCT_UNAVAILABLE:%', v_prod.name;
    END IF;

    IF COALESCE(v_prod.available_stock, 0) < v_qty THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK:%:%', v_prod.name, COALESCE(v_prod.available_stock, 0);
    END IF;

    v_next_stock := ROUND((COALESCE(v_prod.available_stock, 0) - v_qty)::numeric, 3);
    UPDATE public.products
    SET available_stock = v_next_stock,
        updated_at = now()
    WHERE id = v_prod.id;

    v_result := v_result || jsonb_build_object(
      'productId', v_prod.id,
      'productName', v_prod.name,
      'unit', v_prod.unit,
      'unitPrice', ROUND(COALESCE(v_prod.selling_price, 0)::numeric, 2),
      'quantity', ROUND(v_qty::numeric, 3),
      'lineTotal', ROUND((COALESCE(v_prod.selling_price, 0) * v_qty)::numeric, 2),
      'productImage', COALESCE(v_prod.image_url, ''),
      'balanceAfter', v_next_stock
    );
  END LOOP;

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.restore_product_stock(
  p_business_id uuid,
  p_items jsonb,
  p_order_id uuid,
  p_note text DEFAULT 'Storefront order stock restored',
  p_actor uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item jsonb;
  v_prod record;
  v_qty numeric;
  v_next_stock numeric;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RETURN;
  END IF;

  FOR v_item IN
    SELECT value
    FROM jsonb_array_elements(p_items) AS t(value)
    ORDER BY (value->>'productId') ASC
  LOOP
    IF COALESCE(v_item->>'productId', '') = '' THEN
      CONTINUE;
    END IF;
    v_qty := COALESCE((v_item->>'quantity')::numeric, 0);
    IF v_qty <= 0 THEN
      CONTINUE;
    END IF;

    SELECT id, available_stock
    INTO v_prod
    FROM public.products
    WHERE id = (v_item->>'productId')::uuid
      AND business_id = p_business_id
    FOR UPDATE;

    IF FOUND THEN
      v_next_stock := ROUND((COALESCE(v_prod.available_stock, 0) + v_qty)::numeric, 3);
      UPDATE public.products
      SET available_stock = v_next_stock,
          updated_at = now()
      WHERE id = v_prod.id;

      INSERT INTO public.stock_movements (
        business_id, product_id, movement_type, quantity_delta, balance_after,
        reference_type, reference_id, note, created_by
      ) VALUES (
        p_business_id, v_prod.id, 'adjustment', v_qty, v_next_stock,
        'storefront_order_restored', p_order_id, p_note, p_actor
      );
    END IF;
  END LOOP;
END;
$$;

-- 8. Supabase Storage Bucket & Policies for Product Photos & Shop Logos
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'vyapaar-assets',
  'vyapaar-assets',
  true,
  5242880,
  ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
SET public = true,
    file_size_limit = 5242880,
    allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp'];

DROP POLICY IF EXISTS "vyapaar_assets_public_read" ON storage.objects;
CREATE POLICY "vyapaar_assets_public_read"
  ON storage.objects FOR SELECT
  USING (bucket_id = 'vyapaar-assets');

DROP POLICY IF EXISTS "vyapaar_assets_member_insert" ON storage.objects;
CREATE POLICY "vyapaar_assets_member_insert"
  ON storage.objects FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'vyapaar-assets'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND public.is_business_member(((storage.foldername(name))[1])::uuid)
  );

DROP POLICY IF EXISTS "vyapaar_assets_member_update" ON storage.objects;
CREATE POLICY "vyapaar_assets_member_update"
  ON storage.objects FOR UPDATE
  TO authenticated
  USING (
    bucket_id = 'vyapaar-assets'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND public.is_business_member(((storage.foldername(name))[1])::uuid)
  );

DROP POLICY IF EXISTS "vyapaar_assets_member_delete" ON storage.objects;
CREATE POLICY "vyapaar_assets_member_delete"
  ON storage.objects FOR DELETE
  TO authenticated
  USING (
    bucket_id = 'vyapaar-assets'
    AND (storage.foldername(name))[1] ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND public.is_business_member(((storage.foldername(name))[1])::uuid)
  );

-- Refresh PostgREST schema cache automatically
NOTIFY pgrst, 'reload schema';
