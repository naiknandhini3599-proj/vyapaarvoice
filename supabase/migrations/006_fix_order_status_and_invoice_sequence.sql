-- VyapaarVoice Migration 006: Safe Order Delivery Status Constraint, Authorized Atomic RPCs & Per-Business Invoice Sequences
-- Fixes:
--   1. "new row for relation \"storefront_orders\" violates check constraint \"storefront_orders_status_check\""
--   2. "duplicate key value violates unique constraint \"sales_business_id_invoice_number_key\""
-- Safe, transactional, idempotent, and preserves all existing customers, orders, payments, sales, and unique constraints.

BEGIN;

-- 1. Ensure sale_id & delivery/tracking columns exist on public.storefront_orders without altering existing rows
ALTER TABLE public.storefront_orders
  ADD COLUMN IF NOT EXISTS sale_id UUID REFERENCES public.sales(id) ON DELETE SET NULL,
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

-- 1b. Preserve & reconcile legacy sales_id (plural) <-> sale_id (singular) without dropping or overwriting links
DO $$
DECLARE
  v_has_sales_id BOOLEAN := FALSE;
  v_conflict_count BIGINT := 0;
  v_orphan_count BIGINT := 0;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'storefront_orders'
      AND column_name = 'sales_id'
  ) INTO v_has_sales_id;

  IF v_has_sales_id THEN
    EXECUTE $sql$
      SELECT COUNT(*)
      FROM public.storefront_orders
      WHERE sales_id IS NOT NULL
        AND sale_id IS NOT NULL
        AND sales_id <> sale_id
    $sql$ INTO v_conflict_count;

    IF v_conflict_count > 0 THEN
      RAISE EXCEPTION 'Cannot safely migrate storefront_orders: % row(s) have conflicting sales_id and sale_id values.', v_conflict_count;
    END IF;

    EXECUTE $sql$
      SELECT COUNT(*)
      FROM public.storefront_orders o
      WHERE o.sales_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM public.sales s
          WHERE s.id = o.sales_id
            AND s.business_id = o.business_id
        )
    $sql$ INTO v_orphan_count;

    IF v_orphan_count > 0 THEN
      RAISE EXCEPTION 'Cannot safely migrate storefront_orders: % row(s) reference a missing or cross-business sales_id.', v_orphan_count;
    END IF;

    EXECUTE $sql$
      UPDATE public.storefront_orders
      SET sale_id = sales_id
      WHERE sale_id IS NULL
        AND sales_id IS NOT NULL
    $sql$;

    EXECUTE $sql$
      UPDATE public.storefront_orders
      SET sales_id = sale_id
      WHERE sales_id IS NULL
        AND sale_id IS NOT NULL
    $sql$;
  END IF;
END $$;

-- 1c. Preserve historical subtotal_amount and derive payment_status = 'paid' ONLY from linked verified sales/payments.
--     Never interpret payment_method (cash_on_delivery / pay_at_store / cash_on_pickup) as payment_status.
UPDATE public.storefront_orders
SET subtotal_amount = total_amount
WHERE subtotal_amount = 0
  AND delivery_fee = 0
  AND total_amount > 0;

UPDATE public.storefront_orders o
SET payment_status = 'paid'
FROM public.sales s
WHERE o.sale_id = s.id
  AND o.business_id = s.business_id
  AND o.payment_status = 'unpaid'
  AND s.status <> 'cancelled'
  AND (
    s.paid_amount >= s.net_amount
    OR EXISTS (
      SELECT 1
      FROM public.payments p
      WHERE p.sale_id = s.id
        AND p.business_id = o.business_id
        AND p.payment_direction = 'incoming'
        AND p.amount >= s.net_amount
    )
  );

-- 2. Pre-validate existing order statuses and narrowly replace ONLY status CHECK constraints on public.storefront_orders
--    Uses pg_constraint.conkey against pg_attribute(attname = 'status') so payment_status
--    and all unrelated CHECK constraints (fulfillment_type, payment_method, total_amount) are untouched.
DO $$
DECLARE
  v_invalid_statuses TEXT;
BEGIN
  SELECT string_agg(DISTINCT COALESCE(status, '<NULL>'), ', ' ORDER BY COALESCE(status, '<NULL>'))
  INTO v_invalid_statuses
  FROM public.storefront_orders
  WHERE status IS NULL
     OR status NOT IN (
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
     );

  IF v_invalid_statuses IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot update storefront_orders_status_check: unexpected existing status value(s): %', v_invalid_statuses;
  END IF;
END $$;

DO $$
DECLARE
  v_status_attnum SMALLINT;
  c_name TEXT;
BEGIN
  SELECT attnum INTO v_status_attnum
  FROM pg_attribute
  WHERE attrelid = 'public.storefront_orders'::regclass
    AND attname = 'status'
    AND NOT attisdropped;

  FOR c_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.storefront_orders'::regclass
      AND contype = 'c'
      AND (
        conname IN ('storefront_orders_status_check', 'storefront_order_status_check')
        OR (v_status_attnum IS NOT NULL AND conkey = ARRAY[v_status_attnum])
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

-- Preserve any existing payment_status CHECK constraint; only add if missing
DO $$
DECLARE
  v_pay_attnum SMALLINT;
  v_has_pay_check BOOLEAN := FALSE;
BEGIN
  SELECT attnum INTO v_pay_attnum
  FROM pg_attribute
  WHERE attrelid = 'public.storefront_orders'::regclass
    AND attname = 'payment_status'
    AND NOT attisdropped;

  IF v_pay_attnum IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = 'public.storefront_orders'::regclass
        AND contype = 'c'
        AND (
          conname = 'storefront_orders_payment_status_check'
          OR conkey = ARRAY[v_pay_attnum]
        )
    ) INTO v_has_pay_check;

    IF NOT v_has_pay_check THEN
      ALTER TABLE public.storefront_orders
        ADD CONSTRAINT storefront_orders_payment_status_check
        CHECK (payment_status IN ('unpaid', 'pending', 'paid', 'refunded'));
    END IF;
  END IF;
END $$;

-- 3. Ensure public.order_status_history exists with RLS/grants and narrowly update ONLY its status CHECK constraint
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
  v_hist_status_attnum SMALLINT;
  h_name TEXT;
BEGIN
  SELECT attnum INTO v_hist_status_attnum
  FROM pg_attribute
  WHERE attrelid = 'public.order_status_history'::regclass
    AND attname = 'status'
    AND NOT attisdropped;

  FOR h_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.order_status_history'::regclass
      AND contype = 'c'
      AND (
        conname = 'order_status_history_status_check'
        OR (v_hist_status_attnum IS NOT NULL AND conkey = ARRAY[v_hist_status_attnum])
      )
  LOOP
    EXECUTE format('ALTER TABLE public.order_status_history DROP CONSTRAINT IF EXISTS %I', h_name);
  END LOOP;
END $$;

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

ALTER TABLE public.order_status_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "order_status_history_isolation" ON public.order_status_history;
CREATE POLICY "order_status_history_isolation"
  ON public.order_status_history
  FOR ALL
  USING (public.is_business_member(business_id))
  WITH CHECK (public.is_business_member(business_id));

GRANT ALL ON TABLE public.order_status_history TO service_role;

CREATE INDEX IF NOT EXISTS idx_order_status_history_order ON public.order_status_history(order_id, changed_at ASC);
CREATE INDEX IF NOT EXISTS idx_storefront_orders_biz_status_created ON public.storefront_orders(business_id, status, created_at DESC);

-- 4. Atomic per-business, per-prefix, per-year invoice sequence table (preserves UNIQUE (business_id, invoice_number) on public.sales)
CREATE TABLE IF NOT EXISTS public.business_invoice_counters (
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  prefix TEXT NOT NULL DEFAULT 'VV',
  fiscal_year INTEGER NOT NULL,
  last_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (business_id, prefix, fiscal_year)
);

-- Upgrade safely if an earlier draft created business_invoice_counters without prefix in PK
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'business_invoice_counters'
      AND column_name = 'prefix'
  ) THEN
    ALTER TABLE public.business_invoice_counters
      ADD COLUMN prefix TEXT NOT NULL DEFAULT 'VV';

    ALTER TABLE public.business_invoice_counters
      DROP CONSTRAINT IF EXISTS business_invoice_counters_pkey;

    ALTER TABLE public.business_invoice_counters
      ADD PRIMARY KEY (business_id, prefix, fiscal_year);
  END IF;
END $$;

ALTER TABLE public.business_invoice_counters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "invoice_counters_isolation" ON public.business_invoice_counters;
CREATE POLICY "invoice_counters_isolation"
  ON public.business_invoice_counters
  FOR ALL
  USING (public.is_business_member(business_id))
  WITH CHECK (public.is_business_member(business_id));

GRANT ALL ON TABLE public.business_invoice_counters TO service_role;

-- Drop any legacy 3-argument signature so only the authorized 4-argument function exists
DROP FUNCTION IF EXISTS public.allocate_business_invoice_number(UUID, TEXT, INTEGER);

-- 5. Authorized, collision-free atomic invoice allocator per (business_id, prefix, year)
CREATE OR REPLACE FUNCTION public.allocate_business_invoice_number(
  p_business_id UUID,
  p_prefix TEXT DEFAULT 'VV',
  p_year INTEGER DEFAULT EXTRACT(YEAR FROM CURRENT_DATE)::INTEGER,
  p_actor_user_id UUID DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_auth_uid UUID := auth.uid();
  v_jwt_role TEXT := COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    NULLIF(auth.role(), ''),
    ''
  );
  v_effective_actor_id UUID;
  v_is_authorized BOOLEAN := FALSE;
  v_year INTEGER := COALESCE(p_year, EXTRACT(YEAR FROM CURRENT_DATE)::INTEGER);
  v_prefix TEXT := upper(COALESCE(NULLIF(trim(p_prefix), ''), 'VV'));
  v_prefix_regex TEXT;
  v_existing_max BIGINT := 0;
  v_seq BIGINT;
  v_candidate TEXT;
BEGIN
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'business_id is required to allocate an invoice number.' USING ERRCODE = '22023';
  END IF;

  IF v_prefix NOT IN ('VV', 'VV-ORD') THEN
    RAISE EXCEPTION 'Invalid invoice prefix "%".', v_prefix USING ERRCODE = '22023';
  END IF;

  IF v_year < 2000 OR v_year > 2100 THEN
    RAISE EXCEPTION 'Invalid fiscal year %.', v_year USING ERRCODE = '22023';
  END IF;

  -- Authorize caller against existing business_members / businesses.owner_id architecture
  IF v_auth_uid IS NOT NULL THEN
    IF p_actor_user_id IS NOT NULL AND p_actor_user_id <> v_auth_uid THEN
      RAISE EXCEPTION 'Forbidden: caller identity mismatch.' USING ERRCODE = '42501';
    END IF;
    v_effective_actor_id := v_auth_uid;
  ELSIF v_jwt_role = 'service_role' THEN
    IF p_actor_user_id IS NULL THEN
      RAISE EXCEPTION 'Forbidden: actor user id is required.' USING ERRCODE = '42501';
    END IF;
    v_effective_actor_id := p_actor_user_id;
  ELSE
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id) THEN
    RAISE EXCEPTION 'Business not found.' USING ERRCODE = 'P0002';
  END IF;

  v_is_authorized := (
    (v_auth_uid IS NOT NULL AND public.is_business_member(p_business_id))
    OR EXISTS (
      SELECT 1
      FROM public.business_members bm
      WHERE bm.business_id = p_business_id
        AND bm.user_id = v_effective_actor_id
        AND bm.role IN ('owner', 'manager', 'staff')
    )
    OR EXISTS (
      SELECT 1
      FROM public.businesses b
      WHERE b.id = p_business_id
        AND b.owner_id = v_effective_actor_id
    )
  );

  IF NOT v_is_authorized THEN
    RAISE EXCEPTION 'Forbidden: caller is not authorized for this business.' USING ERRCODE = '42501';
  END IF;

  -- Serialize allocation per (business_id, prefix, fiscal_year) for the full transaction
  PERFORM pg_advisory_xact_lock(
    hashtextextended('vv_inv:' || p_business_id::text || ':' || v_prefix || ':' || v_year::text, 0)
  );

  v_prefix_regex := regexp_replace(v_prefix, '([.^$*+?()[\]{}|\\])', '\\\1', 'g');

  -- Seed counter safely above existing count and max matching numeric invoice suffix
  SELECT GREATEST(
    COUNT(*),
    COALESCE(
      MAX(
        CASE
          WHEN substring(s.invoice_number FROM ('^' || v_prefix_regex || '-' || v_year::text || '-([0-9]+)$')) ~ '^[0-9]{1,12}$'
            THEN substring(s.invoice_number FROM ('^' || v_prefix_regex || '-' || v_year::text || '-([0-9]+)$'))::bigint
          ELSE 0
        END
      ),
      0
    )
  )
  INTO v_existing_max
  FROM public.sales s
  WHERE s.business_id = p_business_id;

  INSERT INTO public.business_invoice_counters (business_id, prefix, fiscal_year, last_seq, updated_at)
  VALUES (p_business_id, v_prefix, v_year, v_existing_max, NOW())
  ON CONFLICT (business_id, prefix, fiscal_year) DO UPDATE
  SET last_seq = GREATEST(public.business_invoice_counters.last_seq, EXCLUDED.last_seq),
      updated_at = NOW();

  LOOP
    UPDATE public.business_invoice_counters
    SET last_seq = last_seq + 1,
        updated_at = NOW()
    WHERE business_id = p_business_id
      AND prefix = v_prefix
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

REVOKE ALL ON FUNCTION public.allocate_business_invoice_number(UUID, TEXT, INTEGER, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.allocate_business_invoice_number(UUID, TEXT, INTEGER, UUID) TO authenticated, service_role;

-- 6. Authorized, Idempotent, Row-Locked Storefront Order Status Transition & Sale Creation RPC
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
SET search_path = public, auth
AS $$
DECLARE
  v_auth_uid UUID := auth.uid();
  v_jwt_role TEXT := COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    NULLIF(auth.role(), ''),
    ''
  );
  v_effective_actor_id UUID;
  v_is_authorized BOOLEAN := FALSE;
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
  v_existing_sale_valid BOOLEAN := FALSE;
  v_has_sales_id_col BOOLEAN := FALSE;
  v_linked_sale_settled BOOLEAN := FALSE;
BEGIN
  IF p_business_id IS NULL OR p_order_id IS NULL THEN
    RAISE EXCEPTION 'business_id and order_id are required.' USING ERRCODE = '22023';
  END IF;

  -- Authorize caller against existing business_members / businesses.owner_id architecture
  IF v_auth_uid IS NOT NULL THEN
    IF p_actor_user_id IS NOT NULL AND p_actor_user_id <> v_auth_uid THEN
      RAISE EXCEPTION 'Forbidden: caller identity mismatch.' USING ERRCODE = '42501';
    END IF;
    v_effective_actor_id := v_auth_uid;
  ELSIF v_jwt_role = 'service_role' THEN
    IF p_actor_user_id IS NULL THEN
      RAISE EXCEPTION 'Forbidden: actor user id is required.' USING ERRCODE = '42501';
    END IF;
    v_effective_actor_id := p_actor_user_id;
  ELSE
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id) THEN
    RAISE EXCEPTION 'Business not found.' USING ERRCODE = 'P0002';
  END IF;

  v_is_authorized := (
    (v_auth_uid IS NOT NULL AND public.is_business_member(p_business_id))
    OR EXISTS (
      SELECT 1
      FROM public.business_members bm
      WHERE bm.business_id = p_business_id
        AND bm.user_id = v_effective_actor_id
        AND bm.role IN ('owner', 'manager', 'staff')
    )
    OR EXISTS (
      SELECT 1
      FROM public.businesses b
      WHERE b.id = p_business_id
        AND b.owner_id = v_effective_actor_id
    )
  );

  IF NOT v_is_authorized THEN
    RAISE EXCEPTION 'Forbidden: caller is not authorized for this business.' USING ERRCODE = '42501';
  END IF;

  IF v_next_status = 'confirmed' THEN
    v_next_status := 'accepted';
  END IF;

  IF v_next_status NOT IN ('pending', 'accepted', 'preparing', 'ready', 'out_for_delivery', 'delivered', 'completed', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'Valid order status is required.' USING ERRCODE = '22023';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'storefront_orders'
      AND column_name = 'sales_id'
  ) INTO v_has_sales_id_col;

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

  v_idem_key := 'storefront-order:' || v_order.id::text;
  v_sale_id := COALESCE(v_order.sale_id, NULLIF(to_jsonb(v_order)->>'sales_id', '')::uuid);

  -- Idempotency check BEFORE rejecting finalized orders:
  -- retrying an already-completed Delivered/Completed (or matching) transition safely returns existing IDs.
  IF v_order.status = v_next_status THEN
    IF v_order.status IN ('delivered', 'completed') AND v_sale_id IS NULL THEN
      SELECT id INTO v_sale_id
      FROM public.sales
      WHERE business_id = p_business_id
        AND (
          idempotency_key = v_idem_key
          OR notes = ('Online Storefront Order ' || v_order.order_code)
          OR notes LIKE ('Online Storefront Order ' || v_order.order_code || ' (%')
        )
      ORDER BY created_at DESC
      LIMIT 1;
    END IF;

    IF v_sale_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.sales s
        WHERE s.id = v_sale_id
          AND s.business_id = p_business_id
          AND s.status <> 'cancelled'
          AND (
            s.paid_amount >= s.net_amount
            OR EXISTS (
              SELECT 1
              FROM public.payments p
              WHERE p.sale_id = s.id
                AND p.business_id = p_business_id
                AND p.payment_direction = 'incoming'
                AND p.amount >= s.net_amount
            )
          )
      ) INTO v_linked_sale_settled;

      IF v_order.sale_id IS DISTINCT FROM v_sale_id OR (v_linked_sale_settled AND v_order.payment_status <> 'paid') THEN
        UPDATE public.storefront_orders
        SET sale_id = v_sale_id,
            payment_status = CASE WHEN v_linked_sale_settled THEN 'paid' ELSE COALESCE(NULLIF(payment_status, ''), 'unpaid') END
        WHERE id = v_order.id
          AND business_id = p_business_id;
      END IF;

      IF v_has_sales_id_col THEN
        EXECUTE 'UPDATE public.storefront_orders SET sales_id = COALESCE(sales_id, $1) WHERE id = $2 AND business_id = $3'
          USING v_sale_id, v_order.id, p_business_id;
      END IF;
    END IF;

    RETURN jsonb_build_object(
      'notFound', FALSE,
      'noOp', TRUE,
      'idempotent', TRUE,
      'orderId', v_order.id,
      'saleId', v_sale_id,
      'status', v_order.status
    );
  END IF;

  IF v_order.status IN ('delivered', 'completed', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'Order % is already finalized (%).', v_order.order_code, v_order.status;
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
            v_effective_actor_id
          );
        END IF;
      END IF;
    END LOOP;
  ELSIF v_next_status IN ('completed', 'delivered') THEN
    IF v_sale_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1 FROM public.sales s WHERE s.id = v_sale_id AND s.business_id = p_business_id
      ) INTO v_existing_sale_valid;
      IF NOT v_existing_sale_valid THEN
        v_sale_id := NULL;
      END IF;
    END IF;

    -- Re-check by idempotency_key or order_code note so retries/re-processing never duplicate a sale
    IF v_sale_id IS NULL THEN
      SELECT id INTO v_sale_id
      FROM public.sales
      WHERE business_id = p_business_id
        AND (
          idempotency_key = v_idem_key
          OR notes = ('Online Storefront Order ' || v_order.order_code)
          OR notes LIKE ('Online Storefront Order ' || v_order.order_code || ' (%')
        )
      ORDER BY created_at DESC
      LIMIT 1;

      IF v_sale_id IS NOT NULL THEN
        UPDATE public.sales
        SET idempotency_key = COALESCE(idempotency_key, v_idem_key)
        WHERE id = v_sale_id AND business_id = p_business_id;
      END IF;
    END IF;

    IF v_sale_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1
        FROM public.sales s
        WHERE s.id = v_sale_id
          AND s.business_id = p_business_id
          AND s.status <> 'cancelled'
          AND (
            s.paid_amount >= s.net_amount
            OR EXISTS (
              SELECT 1
              FROM public.payments p
              WHERE p.sale_id = s.id
                AND p.business_id = p_business_id
                AND p.payment_direction = 'incoming'
                AND p.amount >= s.net_amount
            )
          )
      ) INTO v_linked_sale_settled;

      IF v_linked_sale_settled THEN
        v_payment_status := 'paid';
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

      v_invoice_number := public.allocate_business_invoice_number(
        p_business_id,
        'VV-ORD',
        EXTRACT(YEAR FROM CURRENT_DATE)::INTEGER,
        v_effective_actor_id
      );

      INSERT INTO public.sales (
        business_id, customer_id, invoice_number, sale_date,
        gross_amount, discount_amount, tax_amount, net_amount, paid_amount,
        payment_mode, status, source, notes, idempotency_key, created_by
      ) VALUES (
        p_business_id, v_customer_id, v_invoice_number, CURRENT_DATE,
        v_order.total_amount, 0, 0, v_order.total_amount, v_order.total_amount,
        'Cash', 'completed', 'manual',
        'Online Storefront Order ' || v_order.order_code,
        v_idem_key, v_effective_actor_id
      )
      ON CONFLICT (business_id, idempotency_key) DO NOTHING
      RETURNING id INTO v_sale_id;

      IF v_sale_id IS NULL THEN
        SELECT id INTO v_sale_id
        FROM public.sales
        WHERE business_id = p_business_id
          AND idempotency_key = v_idem_key
        LIMIT 1;
      ELSE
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

        IF COALESCE(v_order.total_amount, 0) > 0 THEN
          INSERT INTO public.payments (
            business_id, customer_id, sale_id, payment_direction,
            amount, payment_mode, payment_date, reference_number, note, source, idempotency_key, created_by
          ) VALUES (
            p_business_id, v_customer_id, v_sale_id, 'incoming',
            v_order.total_amount, 'Cash', CURRENT_DATE, v_order.order_code,
            'Settlement for Online Order ' || v_order.order_code, 'manual', v_idem_key, v_effective_actor_id
          )
          ON CONFLICT (business_id, idempotency_key) DO NOTHING;
        END IF;

        v_payment_status := 'paid';
      END IF;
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
      delivered_by = CASE WHEN v_next_status = 'delivered' THEN v_effective_actor_id::text ELSE delivered_by END,
      delivered_by_name = CASE WHEN v_next_status = 'delivered' THEN v_actor_name ELSE delivered_by_name END,
      updated_at = v_now
  WHERE id = v_order.id
    AND business_id = p_business_id;

  IF v_has_sales_id_col AND v_sale_id IS NOT NULL THEN
    EXECUTE 'UPDATE public.storefront_orders SET sales_id = COALESCE(sales_id, $1) WHERE id = $2 AND business_id = $3'
      USING v_sale_id, v_order.id, p_business_id;
  END IF;

  INSERT INTO public.order_status_history (
    order_id, business_id, status, note, actor, changed_at
  ) VALUES (
    v_order.id, p_business_id, v_next_status, COALESCE(v_clean_note, ''), 'shopkeeper', v_now
  );

  INSERT INTO public.audit_logs (
    business_id, actor_user_id, entity_type, entity_id, action, after_data
  ) VALUES (
    p_business_id, v_effective_actor_id, 'storefront_order', v_order.id, 'order.' || v_next_status,
    jsonb_strip_nulls(jsonb_build_object(
      'orderCode', v_order.order_code,
      'status', v_next_status,
      'note', v_clean_note,
      'saleId', v_sale_id,
      'deliveredAt', CASE WHEN v_next_status = 'delivered' THEN v_now_iso ELSE NULL END,
      'deliveredBy', CASE WHEN v_next_status = 'delivered' THEN v_effective_actor_id::text ELSE NULL END
    ))
  );

  RETURN jsonb_build_object(
    'notFound', FALSE,
    'noOp', FALSE,
    'idempotent', FALSE,
    'orderId', v_order.id,
    'saleId', v_sale_id,
    'status', v_next_status
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_storefront_order_status_atomic(UUID, UUID, TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_storefront_order_status_atomic(UUID, UUID, TEXT, UUID, TEXT, TEXT) TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- SAFE NON-DESTRUCTIVE ROLLBACK STRATEGY (DO NOT RUN AS PART OF MIGRATION)
-- ============================================================================
-- Preserves all customers, storefront_orders, order_status_history, sales,
-- sale_items, payments, and audit_logs without deleting any business data:
--
-- BEGIN;
--   DROP FUNCTION IF EXISTS public.update_storefront_order_status_atomic(UUID, UUID, TEXT, UUID, TEXT, TEXT);
--   DROP FUNCTION IF EXISTS public.allocate_business_invoice_number(UUID, TEXT, INTEGER, UUID);
--   -- Only drop business_invoice_counters if reverting invoice sequence logic cleanly:
--   -- DROP TABLE IF EXISTS public.business_invoice_counters;
--   -- Do NOT narrow storefront_orders_status_check back if any rows already store 'delivered' or 'confirmed';
--   -- inspect existing statuses first with: SELECT status, count(*) FROM public.storefront_orders GROUP BY status;
-- COMMIT;
-- NOTIFY pgrst, 'reload schema';
