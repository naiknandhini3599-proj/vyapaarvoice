-- VyapaarVoice Migration 006: Safe Order Delivery Status Constraint & Atomic Per-Business Invoice Sequences
-- Fixes:
--   1. "new row for relation \"storefront_orders\" violates check constraint \"storefront_orders_status_check\""
--   2. "duplicate key value violates unique constraint \"sales_business_id_invoice_number_key\""
-- Safe, idempotent, and preserves all existing orders, customers, sales, and unique constraints.

-- 1. Ensure all delivery & tracking columns exist on storefront_orders without touching existing rows
ALTER TABLE public.storefront_orders
  ADD COLUMN IF NOT EXISTS customer_email TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS landmark TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS subtotal_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid',
  ADD COLUMN IF NOT EXISTS tracking_token TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS status_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivered_by TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS delivered_by_name TEXT DEFAULT '';

-- 2. Safely update ONLY the status CHECK constraint on storefront_orders (preserving payment_status constraint)
DO $$
DECLARE
  c_name TEXT;
BEGIN
  FOR c_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.storefront_orders'::regclass
      AND contype = 'c'
      AND (
        conname = 'storefront_orders_status_check'
        OR (
          pg_get_constraintdef(oid) ~* '\ystatus\y'
          AND pg_get_constraintdef(oid) !~* 'payment_status'
        )
      )
  LOOP
    EXECUTE format('ALTER TABLE public.storefront_orders DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;
END $$;

ALTER TABLE public.storefront_orders
  ADD CONSTRAINT storefront_orders_status_check
  CHECK (
    status IN (
      'pending',
      'accepted',
      'confirmed',
      'preparing',
      'ready',
      'out_for_delivery',
      'delivered',
      'completed',
      'rejected',
      'cancelled'
    )
  );

-- Ensure payment_status constraint remains intact cleanly
DO $$
DECLARE
  p_name TEXT;
BEGIN
  FOR p_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.storefront_orders'::regclass
      AND contype = 'c'
      AND (
        conname = 'storefront_orders_payment_status_check'
        OR pg_get_constraintdef(oid) ~* '\ypayment_status\y'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.storefront_orders DROP CONSTRAINT IF EXISTS %I', p_name);
  END LOOP;
END $$;

ALTER TABLE public.storefront_orders
  ADD CONSTRAINT storefront_orders_payment_status_check
  CHECK (payment_status IN ('unpaid', 'pending', 'paid', 'refunded'));

-- 3. Ensure order_status_history table & status constraint exist safely
CREATE TABLE IF NOT EXISTS public.order_status_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.storefront_orders(id) ON DELETE CASCADE,
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  note TEXT DEFAULT '',
  actor TEXT DEFAULT 'shopkeeper',
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
  h_name TEXT;
BEGIN
  IF to_regclass('public.order_status_history') IS NOT NULL THEN
    FOR h_name IN
      SELECT conname
      FROM pg_constraint
      WHERE conrelid = 'public.order_status_history'::regclass
        AND contype = 'c'
        AND (
          conname = 'order_status_history_status_check'
          OR pg_get_constraintdef(oid) ~* '\ystatus\y'
        )
    LOOP
      EXECUTE format('ALTER TABLE public.order_status_history DROP CONSTRAINT IF EXISTS %I', h_name);
    END LOOP;

    ALTER TABLE public.order_status_history
      ADD CONSTRAINT order_status_history_status_check
      CHECK (
        status IN (
          'pending',
          'accepted',
          'confirmed',
          'preparing',
          'ready',
          'out_for_delivery',
          'delivered',
          'completed',
          'rejected',
          'cancelled'
        )
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_order_status_history_order ON public.order_status_history(order_id, changed_at ASC);
CREATE INDEX IF NOT EXISTS idx_storefront_orders_biz_status_created ON public.storefront_orders(business_id, status, created_at DESC);

-- 4. Atomic per-business invoice sequence table (preserves UNIQUE (business_id, invoice_number) on public.sales)
CREATE TABLE IF NOT EXISTS public.business_invoice_counters (
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  fiscal_year INTEGER NOT NULL,
  last_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, fiscal_year)
);

ALTER TABLE public.business_invoice_counters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "invoice_counters_isolation" ON public.business_invoice_counters;
CREATE POLICY "invoice_counters_isolation"
  ON public.business_invoice_counters
  FOR ALL
  USING (public.is_business_member(business_id))
  WITH CHECK (public.is_business_member(business_id));

-- Atomic collision-free invoice allocator per (business_id, year)
CREATE OR REPLACE FUNCTION public.allocate_business_invoice_number(
  p_business_id UUID,
  p_prefix TEXT DEFAULT 'VV',
  p_year INTEGER DEFAULT EXTRACT(YEAR FROM CURRENT_DATE)::INTEGER
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_year INTEGER := COALESCE(p_year, EXTRACT(YEAR FROM CURRENT_DATE)::INTEGER);
  v_prefix TEXT := COALESCE(NULLIF(trim(p_prefix), ''), 'VV');
  v_existing_count BIGINT := 0;
  v_seq BIGINT;
  v_candidate TEXT;
BEGIN
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'business_id is required to allocate an invoice number.';
  END IF;

  -- Serialize allocation per business + year inside current transaction
  PERFORM pg_advisory_xact_lock(hashtext(p_business_id::text || ':' || v_year::text));

  -- Seed counter safely above current sales count on first use
  SELECT COUNT(*) INTO v_existing_count
  FROM public.sales
  WHERE business_id = p_business_id;

  INSERT INTO public.business_invoice_counters (business_id, fiscal_year, last_seq, updated_at)
  VALUES (p_business_id, v_year, v_existing_count, NOW())
  ON CONFLICT (business_id, fiscal_year) DO NOTHING;

  LOOP
    UPDATE public.business_invoice_counters
    SET last_seq = last_seq + 1,
        updated_at = NOW()
    WHERE business_id = p_business_id
      AND fiscal_year = v_year
    RETURNING last_seq INTO v_seq;

    v_candidate := v_prefix || '-' || v_year::text || '-' || lpad(v_seq::text, 4, '0');

    EXIT WHEN NOT EXISTS (
      SELECT 1
      FROM public.sales s
      WHERE s.business_id = p_business_id
        AND s.invoice_number = v_candidate
    );
  END LOOP;

  RETURN v_candidate;
END;
$$;

-- 5. Transactional Storefront Order Status Transition & Idempotent Sale Creation RPC
CREATE OR REPLACE FUNCTION public.update_storefront_order_status_atomic(
  p_business_id UUID,
  p_order_id UUID,
  p_next_status TEXT,
  p_actor_user_id UUID DEFAULT NULL,
  p_actor_name TEXT DEFAULT 'Shopkeeper',
  p_note TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.storefront_orders%ROWTYPE;
  v_next_status TEXT := lower(trim(COALESCE(p_next_status, '')));
  v_fulfillment TEXT;
  v_now TIMESTAMPTZ := NOW();
  v_now_iso TEXT := to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_actor_name TEXT := COALESCE(NULLIF(trim(p_actor_name), ''), 'Shopkeeper');
  v_clean_note TEXT := NULLIF(trim(COALESCE(p_note, '')), '');
  v_sale_id UUID;
  v_idem_key TEXT;
  v_customer_id UUID;
  v_phone_digits TEXT;
  v_invoice_number TEXT;
  v_payment_status TEXT;
  v_history JSONB;
  v_history_entry JSONB;
  v_item RECORD;
  v_next_stock NUMERIC(12,3);
  v_cost_snapshot NUMERIC(12,2);
BEGIN
  IF v_next_status = 'confirmed' THEN
    v_next_status := 'accepted';
  END IF;

  IF v_next_status NOT IN ('pending', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered', 'completed', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'Valid order status is required.';
  END IF;

  -- Lock order row to serialize concurrent status/completion requests
  SELECT * INTO v_order
  FROM public.storefront_orders
  WHERE id = p_order_id
    AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('notFound', TRUE);
  END IF;

  IF v_order.status = 'confirmed' THEN
    v_order.status := 'accepted';
  END IF;

  IF v_order.status IN ('delivered', 'completed', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'Order % is already finalized (%).', v_order.order_code, v_order.status;
  END IF;

  -- Idempotent no-op if already at requested non-terminal status
  IF v_order.status = v_next_status THEN
    RETURN jsonb_build_object(
      'notFound', FALSE,
      'noOp', TRUE,
      'orderId', v_order.id,
      'saleId', v_order.sale_id,
      'status', v_order.status
    );
  END IF;

  v_fulfillment := CASE WHEN v_order.fulfillment_type = 'delivery' THEN 'delivery' ELSE 'pickup' END;

  IF v_next_status = 'out_for_delivery' AND v_fulfillment = 'pickup' THEN
    RAISE EXCEPTION 'Order % is a pickup order and cannot be marked out for delivery.', v_order.order_code;
  END IF;
  IF v_next_status = 'delivered' AND v_fulfillment = 'pickup' THEN
    RAISE EXCEPTION 'Order % is a store pickup order and should be marked completed when picked up.', v_order.order_code;
  END IF;
  IF v_next_status = 'completed' AND v_fulfillment = 'delivery' THEN
    RAISE EXCEPTION 'Cannot transition order % from % to %.', v_order.order_code, v_order.status, v_next_status;
  END IF;

  -- Validate allowed state transition matrix
  IF NOT (
    (v_order.status = 'pending' AND v_next_status IN ('accepted', 'preparing', 'ready', 'out_for_delivery', 'completed', 'rejected', 'cancelled')) OR
    (v_order.status = 'accepted' AND v_next_status IN ('preparing', 'ready', 'out_for_delivery', 'completed', 'rejected', 'cancelled')) OR
    (v_order.status = 'preparing' AND v_next_status IN ('ready', 'out_for_delivery', 'completed', 'cancelled')) OR
    (v_order.status = 'ready' AND v_next_status IN ('out_for_delivery', 'delivered', 'completed', 'cancelled')) OR
    (v_order.status = 'out_for_delivery' AND v_next_status IN ('delivered', 'cancelled'))
  ) THEN
    RAISE EXCEPTION 'Cannot transition order % from % to %.', v_order.order_code, v_order.status, v_next_status;
  END IF;

  v_sale_id := v_order.sale_id;
  v_payment_status := COALESCE(NULLIF(v_order.payment_status, ''), 'unpaid');

  IF v_next_status IN ('rejected', 'cancelled') THEN
    FOR v_item IN
      SELECT * FROM public.storefront_order_items WHERE order_id = v_order.id
    LOOP
      IF v_item.product_id IS NOT NULL THEN
        UPDATE public.products
        SET available_stock = round((available_stock + v_item.quantity)::numeric, 3),
            updated_at = v_now
        WHERE id = v_item.product_id
          AND business_id = p_business_id
        RETURNING available_stock INTO v_next_stock;

        IF FOUND THEN
          INSERT INTO public.stock_movements (
            business_id, product_id, movement_type, quantity_delta, balance_after,
            reference_type, reference_id, note, created_by
          ) VALUES (
            p_business_id, v_item.product_id, 'adjustment', v_item.quantity, v_next_stock,
            'storefront_order_restored', v_order.id,
            'Restored stock from ' || v_next_status || ' order ' || v_order.order_code,
            p_actor_user_id
          );
        END IF;
      END IF;
    END LOOP;
  ELSIF v_next_status IN ('completed', 'delivered') THEN
    v_payment_status := 'paid';
    v_idem_key := 'storefront-order:' || v_order.id::text;

    -- Re-check by sale_id, idempotency_key, or legacy order_code note so retries/re-processing never duplicate a sale
    IF v_sale_id IS NULL THEN
      SELECT id INTO v_sale_id
      FROM public.sales
      WHERE business_id = p_business_id
        AND (
          idempotency_key = v_idem_key
          OR notes = ('Online Storefront Order ' || v_order.order_code)
        )
      ORDER BY created_at DESC
      LIMIT 1;

      IF v_sale_id IS NOT NULL THEN
        UPDATE public.sales
        SET idempotency_key = COALESCE(idempotency_key, v_idem_key)
        WHERE id = v_sale_id AND business_id = p_business_id;
      END IF;
    END IF;

    IF v_sale_id IS NULL THEN
      -- Find or create customer scoped to this business
      v_phone_digits := regexp_replace(COALESCE(v_order.customer_phone, ''), '\D', '', 'g');
      SELECT id INTO v_customer_id
      FROM public.customers
      WHERE business_id = p_business_id
        AND (
          (length(v_phone_digits) >= 6 AND regexp_replace(COALESCE(phone, ''), '\D', '', 'g') = v_phone_digits)
          OR lower(trim(name)) = lower(trim(v_order.customer_name))
        )
      LIMIT 1;

      IF v_customer_id IS NULL THEN
        INSERT INTO public.customers (business_id, name, phone)
        VALUES (p_business_id, trim(v_order.customer_name), trim(COALESCE(v_order.customer_phone, '')))
        RETURNING id INTO v_customer_id;
      END IF;

      v_invoice_number := public.allocate_business_invoice_number(p_business_id, 'VV-ORD');

      INSERT INTO public.sales (
        business_id, customer_id, invoice_number, sale_date,
        gross_amount, discount_amount, tax_amount, net_amount, paid_amount,
        payment_mode, status, source, notes, idempotency_key, created_by
      ) VALUES (
        p_business_id, v_customer_id, v_invoice_number, CURRENT_DATE,
        v_order.total_amount, 0, 0, v_order.total_amount, v_order.total_amount,
        'Cash', 'completed', 'manual',
        'Online Storefront Order ' || v_order.order_code,
        v_idem_key, p_actor_user_id
      )
      RETURNING id INTO v_sale_id;

      FOR v_item IN
        SELECT * FROM public.storefront_order_items WHERE order_id = v_order.id
      LOOP
        v_cost_snapshot := 0;
        IF v_item.product_id IS NOT NULL THEN
          SELECT COALESCE(purchase_price, 0) INTO v_cost_snapshot
          FROM public.products
          WHERE id = v_item.product_id AND business_id = p_business_id;
          v_cost_snapshot := COALESCE(v_cost_snapshot, 0);
        END IF;

        INSERT INTO public.sale_items (
          business_id, sale_id, product_id, product_name,
          quantity, returned_quantity, unit, unit_price,
          cost_price_snapshot, discount_amount, line_total
        ) VALUES (
          p_business_id, v_sale_id, v_item.product_id, v_item.product_name,
          v_item.quantity, 0, COALESCE(NULLIF(v_item.unit, ''), 'pcs'), v_item.unit_price,
          v_cost_snapshot, 0, v_item.line_total
        );
      END LOOP;

      INSERT INTO public.payments (
        business_id, customer_id, sale_id, payment_direction,
        amount, payment_mode, payment_date, reference_number, note, source, created_by
      ) VALUES (
        p_business_id, v_customer_id, v_sale_id, 'incoming',
        v_order.total_amount, 'Cash', CURRENT_DATE, v_order.order_code,
        'Settlement for Online Order ' || v_order.order_code, 'manual', p_actor_user_id
      );
    END IF;
  END IF;

  v_history_entry := jsonb_strip_nulls(jsonb_build_object(
    'status', v_next_status,
    'note', v_clean_note,
    'changedAt', v_now_iso,
    'actor', 'shopkeeper',
    'actorName', v_actor_name
  ));
  v_history := COALESCE(v_order.status_history, '[]'::jsonb) || jsonb_build_array(v_history_entry);

  UPDATE public.storefront_orders
  SET status = v_next_status,
      sale_id = v_sale_id,
      payment_status = v_payment_status,
      status_history = v_history,
      delivered_at = CASE WHEN v_next_status = 'delivered' THEN v_now ELSE delivered_at END,
      delivered_by = CASE WHEN v_next_status = 'delivered' THEN COALESCE(p_actor_user_id::text, '') ELSE delivered_by END,
      delivered_by_name = CASE WHEN v_next_status = 'delivered' THEN v_actor_name ELSE delivered_by_name END,
      updated_at = v_now
  WHERE id = v_order.id
    AND business_id = p_business_id;

  INSERT INTO public.order_status_history (
    order_id, business_id, status, note, actor, changed_at
  ) VALUES (
    v_order.id, p_business_id, v_next_status, COALESCE(v_clean_note, ''), 'shopkeeper', v_now
  );

  INSERT INTO public.audit_logs (
    business_id, actor_user_id, entity_type, entity_id, action, after_data
  ) VALUES (
    p_business_id, p_actor_user_id, 'storefront_order', v_order.id, 'order.' || v_next_status,
    jsonb_strip_nulls(jsonb_build_object(
      'orderCode', v_order.order_code,
      'status', v_next_status,
      'note', v_clean_note,
      'saleId', v_sale_id,
      'deliveredAt', CASE WHEN v_next_status = 'delivered' THEN v_now_iso ELSE NULL END,
      'deliveredBy', CASE WHEN v_next_status = 'delivered' THEN p_actor_user_id::text ELSE NULL END
    ))
  );

  RETURN jsonb_build_object(
    'notFound', FALSE,
    'noOp', FALSE,
    'orderId', v_order.id,
    'saleId', v_sale_id,
    'status', v_next_status
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
