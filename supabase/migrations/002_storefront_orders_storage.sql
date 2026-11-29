-- VyapaarVoice Migration 002: Digital Business Card, Mini Storefront, Storage Buckets, and Atomic Online Ordering
-- Safe & idempotent: can be applied multiple times cleanly on PostgreSQL / Supabase.

-- 1. Extend existing tables with Digital Card, Product catalog & Order tracking columns
ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS whatsapp_number TEXT DEFAULT '';

ALTER TABLE public.business_cards
  ADD COLUMN IF NOT EXISTS shopkeeper_name TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS whatsapp_number TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS logo_url TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_temporarily_unavailable BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS allow_pickup BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS allow_delivery BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS original_price NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS additional_images JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS available_for_ordering BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE public.storefront_orders
  ADD COLUMN IF NOT EXISTS customer_email TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS landmark TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS subtotal_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid',
  ADD COLUMN IF NOT EXISTS tracking_token TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS status_history JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.storefront_order_items
  ADD COLUMN IF NOT EXISTS image_url TEXT DEFAULT '';

-- Update status CHECK constraint on storefront_orders to include 'out_for_delivery'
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
  CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'completed', 'rejected', 'cancelled'));

DO $$
DECLARE
  p_name TEXT;
BEGIN
  FOR p_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.storefront_orders'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%payment_status%'
  LOOP
    EXECUTE format('ALTER TABLE public.storefront_orders DROP CONSTRAINT IF EXISTS %I', p_name);
  END LOOP;
END $$;

ALTER TABLE public.storefront_orders
  ADD CONSTRAINT storefront_orders_payment_status_check
  CHECK (payment_status IN ('unpaid', 'pending', 'paid', 'refunded'));

-- 2. Normalized Order Status History Table (for auditable customer timeline & shopkeeper transitions)
CREATE TABLE IF NOT EXISTS public.order_status_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.storefront_orders(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'completed', 'rejected', 'cancelled')),
  note TEXT DEFAULT '',
  actor TEXT DEFAULT 'shopkeeper',
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_status_history_order ON public.order_status_history(order_id, changed_at ASC);
CREATE INDEX IF NOT EXISTS idx_storefront_orders_code ON public.storefront_orders(order_code);
CREATE INDEX IF NOT EXISTS idx_storefront_orders_tracking ON public.storefront_orders(tracking_token) WHERE tracking_token <> '';

ALTER TABLE public.order_status_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "order_status_history_isolation" ON public.order_status_history;
CREATE POLICY "order_status_history_isolation"
  ON public.order_status_history
  FOR ALL
  USING (public.is_business_member(business_id))
  WITH CHECK (public.is_business_member(business_id));

-- 3. Supabase Storage Buckets & Tenant-Isolated Storage Policies
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('product-images', 'product-images', TRUE, 2097152, ARRAY['image/jpeg', 'image/png', 'image/webp']),
  ('business-logos', 'business-logos', TRUE, 2097152, ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO UPDATE
SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "vv_public_read_store_assets" ON storage.objects;
CREATE POLICY "vv_public_read_store_assets"
  ON storage.objects
  FOR SELECT
  USING (bucket_id IN ('product-images', 'business-logos'));

DROP POLICY IF EXISTS "vv_member_upload_store_assets" ON storage.objects;
CREATE POLICY "vv_member_upload_store_assets"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id IN ('product-images', 'business-logos')
    AND split_part(name, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND public.is_business_member(split_part(name, '/', 1)::uuid)
  );

DROP POLICY IF EXISTS "vv_member_delete_store_assets" ON storage.objects;
CREATE POLICY "vv_member_delete_store_assets"
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id IN ('product-images', 'business-logos')
    AND split_part(name, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND public.is_business_member(split_part(name, '/', 1)::uuid)
  );

-- 4. Atomic Transactional Storefront Order RPC (Concurrency-safe FOR UPDATE stock reservation)
CREATE OR REPLACE FUNCTION public.create_storefront_order_atomic(
  p_slug TEXT,
  p_customer_name TEXT,
  p_customer_phone TEXT,
  p_customer_email TEXT DEFAULT '',
  p_customer_address TEXT DEFAULT '',
  p_landmark TEXT DEFAULT '',
  p_fulfillment_type TEXT DEFAULT 'pickup',
  p_payment_method TEXT DEFAULT 'cash_on_pickup',
  p_notes TEXT DEFAULT '',
  p_idempotency_key TEXT DEFAULT NULL,
  p_tracking_token TEXT DEFAULT '',
  p_items JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_card RECORD;
  v_existing RECORD;
  v_existing_items JSONB;
  v_order_id UUID;
  v_order_code TEXT;
  v_now TIMESTAMPTZ := NOW();
  v_subtotal NUMERIC(12,2) := 0;
  v_delivery_fee NUMERIC(12,2) := 0;
  v_total NUMERIC(12,2) := 0;
  v_item JSONB;
  v_prod RECORD;
  v_qty NUMERIC(12,3);
  v_unit_price NUMERIC(12,2);
  v_line_total NUMERIC(12,2);
  v_next_stock NUMERIC(12,3);
  v_prepared JSONB := '[]'::jsonb;
  v_status_history JSONB;
  v_out_items JSONB := '[]'::jsonb;
  v_order_row RECORD;
BEGIN
  SELECT * INTO v_card
  FROM public.business_cards
  WHERE public_slug = p_slug
  LIMIT 1;

  IF NOT FOUND OR v_card.is_published IS DISTINCT FROM TRUE OR COALESCE(v_card.is_temporarily_unavailable, FALSE) THEN
    RAISE EXCEPTION 'STORE_UNAVAILABLE: Published storefront is unavailable or not found.';
  END IF;

  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) > 0 THEN
    SELECT * INTO v_existing
    FROM public.storefront_orders
    WHERE business_id = v_card.business_id AND idempotency_key = trim(p_idempotency_key)
    LIMIT 1;

    IF FOUND THEN
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', oi.id,
        'orderId', oi.order_id,
        'productId', oi.product_id,
        'productName', oi.product_name,
        'imageUrl', COALESCE(oi.image_url, ''),
        'quantity', oi.quantity,
        'unit', oi.unit,
        'unitPrice', oi.unit_price,
        'lineTotal', oi.line_total
      ) ORDER BY oi.created_at ASC), '[]'::jsonb)
      INTO v_existing_items
      FROM public.storefront_order_items oi
      WHERE oi.order_id = v_existing.id;

      RETURN jsonb_build_object(
        'id', v_existing.id,
        'businessId', v_existing.business_id,
        'orderCode', v_existing.order_code,
        'customerName', v_existing.customer_name,
        'customerPhone', v_existing.customer_phone,
        'customerEmail', COALESCE(v_existing.customer_email, ''),
        'customerAddress', COALESCE(v_existing.customer_address, ''),
        'landmark', COALESCE(v_existing.landmark, ''),
        'fulfillmentType', v_existing.fulfillment_type,
        'paymentMethod', v_existing.payment_method,
        'paymentStatus', COALESCE(v_existing.payment_status, 'unpaid'),
        'notes', COALESCE(v_existing.notes, ''),
        'status', v_existing.status,
        'subtotalAmount', COALESCE(v_existing.subtotal_amount, v_existing.total_amount),
        'deliveryFee', COALESCE(v_existing.delivery_fee, 0),
        'totalAmount', v_existing.total_amount,
        'saleId', v_existing.sale_id,
        'trackingToken', COALESCE(v_existing.tracking_token, ''),
        'statusHistory', COALESCE(v_existing.status_history, '[]'::jsonb),
        'items', v_existing_items,
        'createdAt', v_existing.created_at,
        'updatedAt', v_existing.updated_at
      );
    END IF;
  END IF;

  IF p_fulfillment_type = 'pickup' AND COALESCE(v_card.allow_pickup, TRUE) = FALSE THEN
    RAISE EXCEPTION 'Store pickup is disabled for this shop.';
  END IF;
  IF p_fulfillment_type = 'delivery' AND COALESCE(v_card.allow_delivery, TRUE) = FALSE THEN
    RAISE EXCEPTION 'Home delivery is disabled for this shop.';
  END IF;
  IF p_fulfillment_type = 'delivery' AND length(trim(COALESCE(p_customer_address, ''))) = 0 THEN
    RAISE EXCEPTION 'Delivery address is required for home delivery.';
  END IF;
  IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Cart cannot be empty.';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_qty := round((v_item->>'quantity')::numeric, 3);
    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'All cart quantities must be positive.';
    END IF;

    SELECT * INTO v_prod
    FROM public.products
    WHERE id = (v_item->>'productId')::uuid
      AND business_id = v_card.business_id
    FOR UPDATE;

    IF NOT FOUND OR v_prod.is_active IS DISTINCT FROM TRUE OR COALESCE(v_prod.show_in_storefront, TRUE) = FALSE THEN
      RAISE EXCEPTION 'One or more products are unavailable in this storefront.';
    END IF;
    IF COALESCE(v_prod.available_for_ordering, TRUE) = FALSE THEN
      RAISE EXCEPTION '% is currently not available for online ordering.', v_prod.name;
    END IF;
    IF v_prod.available_stock < v_qty THEN
      RAISE EXCEPTION 'Insufficient stock for %. Only % % available.', v_prod.name, v_prod.available_stock, v_prod.unit;
    END IF;

    v_unit_price := round(v_prod.selling_price, 2);
    v_line_total := round(v_unit_price * v_qty, 2);
    v_subtotal := round(v_subtotal + v_line_total, 2);
    v_next_stock := GREATEST(0, round(v_prod.available_stock - v_qty, 3));

    UPDATE public.products
    SET available_stock = v_next_stock
    WHERE id = v_prod.id;

    v_prepared := v_prepared || jsonb_build_array(jsonb_build_object(
      'productId', v_prod.id,
      'productName', v_prod.name,
      'imageUrl', COALESCE(v_prod.image_url, ''),
      'quantity', v_qty,
      'unit', COALESCE(v_prod.unit, 'pcs'),
      'unitPrice', v_unit_price,
      'lineTotal', v_line_total,
      'nextStock', v_next_stock
    ));
  END LOOP;

  IF p_fulfillment_type = 'delivery' THEN
    v_delivery_fee := GREATEST(0, round(COALESCE(v_card.delivery_fee, 0), 2));
  ELSE
    v_delivery_fee := 0;
  END IF;
  v_total := round(v_subtotal + v_delivery_fee, 2);
  v_order_code := 'ORD-' || floor(100000 + random() * 900000)::int::text;
  v_status_history := jsonb_build_array(jsonb_build_object(
    'status', 'pending',
    'note', 'Order placed via Mini Store',
    'changedAt', v_now,
    'actor', 'customer'
  ));

  INSERT INTO public.storefront_orders (
    business_id,
    order_code,
    customer_name,
    customer_phone,
    customer_email,
    customer_address,
    landmark,
    fulfillment_type,
    payment_method,
    payment_status,
    notes,
    status,
    subtotal_amount,
    delivery_fee,
    total_amount,
    idempotency_key,
    tracking_token,
    status_history
  ) VALUES (
    v_card.business_id,
    v_order_code,
    trim(p_customer_name),
    trim(p_customer_phone),
    COALESCE(trim(p_customer_email), ''),
    COALESCE(trim(p_customer_address), ''),
    COALESCE(trim(p_landmark), ''),
    p_fulfillment_type,
    p_payment_method,
    'unpaid',
    COALESCE(trim(p_notes), ''),
    'pending',
    v_subtotal,
    v_delivery_fee,
    v_total,
    NULLIF(trim(COALESCE(p_idempotency_key, '')), ''),
    COALESCE(NULLIF(trim(COALESCE(p_tracking_token, '')), ''), encode(gen_random_bytes(16), 'hex')),
    v_status_history
  )
  RETURNING * INTO v_order_row;

  v_order_id := v_order_row.id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(v_prepared)
  LOOP
    INSERT INTO public.storefront_order_items (
      order_id,
      business_id,
      product_id,
      product_name,
      image_url,
      quantity,
      unit,
      unit_price,
      line_total
    ) VALUES (
      v_order_id,
      v_card.business_id,
      (v_item->>'productId')::uuid,
      v_item->>'productName',
      COALESCE(v_item->>'imageUrl', ''),
      (v_item->>'quantity')::numeric,
      v_item->>'unit',
      (v_item->>'unitPrice')::numeric,
      (v_item->>'lineTotal')::numeric
    );

    INSERT INTO public.stock_movements (
      business_id,
      product_id,
      movement_type,
      quantity_delta,
      balance_after,
      reference_type,
      reference_id,
      note
    ) VALUES (
      v_card.business_id,
      (v_item->>'productId')::uuid,
      'sale',
      -((v_item->>'quantity')::numeric),
      (v_item->>'nextStock')::numeric,
      'storefront_order',
      v_order_id,
      format('Online Order %s (%s)', v_order_code, trim(p_customer_name))
    );
  END LOOP;

  INSERT INTO public.order_status_history (order_id, business_id, status, note, actor, changed_at)
  VALUES (v_order_id, v_card.business_id, 'pending', 'Order placed via Mini Store', 'customer', v_now);

  INSERT INTO public.business_reminders (
    business_id,
    title,
    category,
    due_date,
    due_time,
    source
  ) VALUES (
    v_card.business_id,
    format('New online order %s (₹%s) from %s', v_order_code, to_char(v_total, 'FM999,999,990.00'), trim(p_customer_name)),
    'General',
    to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
    to_char(v_now AT TIME ZONE 'UTC', 'HH24:MI'),
    'manual'
  );

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', oi.id,
    'orderId', oi.order_id,
    'productId', oi.product_id,
    'productName', oi.product_name,
    'imageUrl', COALESCE(oi.image_url, ''),
    'quantity', oi.quantity,
    'unit', oi.unit,
    'unitPrice', oi.unit_price,
    'lineTotal', oi.line_total
  ) ORDER BY oi.created_at ASC), '[]'::jsonb)
  INTO v_out_items
  FROM public.storefront_order_items oi
  WHERE oi.order_id = v_order_id;

  RETURN jsonb_build_object(
    'id', v_order_row.id,
    'businessId', v_order_row.business_id,
    'orderCode', v_order_row.order_code,
    'customerName', v_order_row.customer_name,
    'customerPhone', v_order_row.customer_phone,
    'customerEmail', COALESCE(v_order_row.customer_email, ''),
    'customerAddress', COALESCE(v_order_row.customer_address, ''),
    'landmark', COALESCE(v_order_row.landmark, ''),
    'fulfillmentType', v_order_row.fulfillment_type,
    'paymentMethod', v_order_row.payment_method,
    'paymentStatus', COALESCE(v_order_row.payment_status, 'unpaid'),
    'notes', COALESCE(v_order_row.notes, ''),
    'status', v_order_row.status,
    'subtotalAmount', COALESCE(v_order_row.subtotal_amount, v_order_row.total_amount),
    'deliveryFee', COALESCE(v_order_row.delivery_fee, 0),
    'totalAmount', v_order_row.total_amount,
    'saleId', v_order_row.sale_id,
    'trackingToken', COALESCE(v_order_row.tracking_token, ''),
    'statusHistory', COALESCE(v_order_row.status_history, '[]'::jsonb),
    'items', v_out_items,
    'createdAt', v_order_row.created_at,
    'updatedAt', v_order_row.updated_at
  );
END;
$$;

GRANT ALL ON TABLE public.order_status_history TO service_role;
GRANT EXECUTE ON FUNCTION public.create_storefront_order_atomic(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) TO service_role;
NOTIFY pgrst, 'reload schema';
