-- VyapaarVoice Migration 007: Transactional, Authorized & Idempotent Sale Creation RPC
-- Wraps sales, sale_items, product stock updates, stock_movements, payments,
-- credit_transactions, customer total_credit updates, and audit_logs in a single
-- atomic PostgreSQL transaction so partial failures roll back cleanly.

BEGIN;

CREATE OR REPLACE FUNCTION public.create_sale_atomic(
  p_business_id UUID,
  p_actor_user_id UUID DEFAULT NULL,
  p_customer_id UUID DEFAULT NULL,
  p_customer_name TEXT DEFAULT NULL,
  p_sale_date DATE DEFAULT CURRENT_DATE,
  p_gross_amount NUMERIC DEFAULT 0,
  p_discount_amount NUMERIC DEFAULT 0,
  p_tax_amount NUMERIC DEFAULT 0,
  p_net_amount NUMERIC DEFAULT 0,
  p_paid_amount NUMERIC DEFAULT 0,
  p_payment_mode TEXT DEFAULT 'Cash',
  p_source TEXT DEFAULT 'manual',
  p_voice_transcript TEXT DEFAULT NULL,
  p_notes TEXT DEFAULT '',
  p_idempotency_key TEXT DEFAULT NULL,
  p_items JSONB DEFAULT '[]'::jsonb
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
  v_clean_idem TEXT := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
  v_sale_date DATE := COALESCE(p_sale_date, CURRENT_DATE);
  v_payment_mode TEXT := COALESCE(NULLIF(trim(p_payment_mode), ''), 'Cash');
  v_source TEXT := CASE WHEN lower(trim(COALESCE(p_source, 'manual'))) = 'voice' THEN 'voice' ELSE 'manual' END;
  v_gross_amount NUMERIC(12,2) := round(GREATEST(0, COALESCE(p_gross_amount, 0))::numeric, 2);
  v_discount_amount NUMERIC(12,2) := round(GREATEST(0, COALESCE(p_discount_amount, 0))::numeric, 2);
  v_tax_amount NUMERIC(12,2) := round(GREATEST(0, COALESCE(p_tax_amount, 0))::numeric, 2);
  v_net_amount NUMERIC(12,2) := round(GREATEST(0, COALESCE(p_net_amount, 0))::numeric, 2);
  v_paid_amount NUMERIC(12,2) := round(GREATEST(0, COALESCE(p_paid_amount, 0))::numeric, 2);
  v_credit_due NUMERIC(12,2);
  v_customer_id UUID;
  v_clean_customer_name TEXT := NULLIF(trim(COALESCE(p_customer_name, '')), '');
  v_invoice_number TEXT;
  v_sale_id UUID;
  v_item JSONB;
  v_prod_id UUID;
  v_prod_name TEXT;
  v_qty NUMERIC(12,3);
  v_unit TEXT;
  v_unit_price NUMERIC(12,2);
  v_cost_snapshot NUMERIC(12,2);
  v_item_discount NUMERIC(12,2);
  v_line_total NUMERIC(12,2);
  v_curr_stock NUMERIC(12,3);
  v_next_stock NUMERIC(12,3);
  v_stock_delta NUMERIC(12,3);
BEGIN
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'business_id is required to create a sale.' USING ERRCODE = '22023';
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

  IF v_payment_mode NOT IN ('Cash', 'UPI', 'Udhaar', 'Mixed') THEN
    RAISE EXCEPTION 'Invalid payment mode "%".', v_payment_mode USING ERRCODE = '22023';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one item line is required to create a sale.' USING ERRCODE = '22023';
  END IF;

  v_credit_due := round(GREATEST(0, v_net_amount - v_paid_amount)::numeric, 2);

  -- Serialize concurrent retries with the same idempotency_key for this business
  IF v_clean_idem IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('vv_sale_idem:' || p_business_id::text || ':' || v_clean_idem, 0)
    );

    SELECT s.id, s.invoice_number
    INTO v_sale_id, v_invoice_number
    FROM public.sales s
    WHERE s.business_id = p_business_id
      AND s.idempotency_key = v_clean_idem
    LIMIT 1;

    IF v_sale_id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'saleId', v_sale_id,
        'invoiceNumber', v_invoice_number,
        'idempotent', TRUE
      );
    END IF;
  END IF;

  -- Resolve customer scoped to p_business_id
  IF p_customer_id IS NOT NULL THEN
    SELECT c.id INTO v_customer_id
    FROM public.customers c
    WHERE c.id = p_customer_id
      AND c.business_id = p_business_id
    FOR UPDATE;

    IF v_customer_id IS NULL THEN
      RAISE EXCEPTION 'Customer record does not belong to this business.' USING ERRCODE = '42501';
    END IF;
  ELSIF v_clean_customer_name IS NOT NULL THEN
    SELECT c.id INTO v_customer_id
    FROM public.customers c
    WHERE c.business_id = p_business_id
      AND lower(trim(c.name)) = lower(v_clean_customer_name)
    LIMIT 1
    FOR UPDATE;

    IF v_customer_id IS NULL THEN
      INSERT INTO public.customers (business_id, name, phone)
      VALUES (p_business_id, v_clean_customer_name, '')
      RETURNING id INTO v_customer_id;
    END IF;
  END IF;

  IF (v_payment_mode = 'Udhaar' OR v_credit_due > 0) AND v_customer_id IS NULL THEN
    RAISE EXCEPTION 'Customer selection or customer name is required for Udhaar / credit sales.' USING ERRCODE = '22023';
  END IF;

  v_invoice_number := public.allocate_business_invoice_number(
    p_business_id,
    'VV',
    EXTRACT(YEAR FROM CURRENT_DATE)::INTEGER,
    v_effective_actor_id
  );

  INSERT INTO public.sales (
    business_id, customer_id, invoice_number, sale_date,
    gross_amount, discount_amount, tax_amount, net_amount, paid_amount,
    payment_mode, status, source, voice_transcript, notes, idempotency_key, created_by
  ) VALUES (
    p_business_id, v_customer_id, v_invoice_number, v_sale_date,
    v_gross_amount, v_discount_amount, v_tax_amount, v_net_amount, v_paid_amount,
    v_payment_mode, 'completed', v_source, NULLIF(COALESCE(p_voice_transcript, ''), ''),
    COALESCE(p_notes, ''), v_clean_idem, v_effective_actor_id
  )
  ON CONFLICT (business_id, idempotency_key) DO NOTHING
  RETURNING id INTO v_sale_id;

  IF v_sale_id IS NULL AND v_clean_idem IS NOT NULL THEN
    SELECT s.id, s.invoice_number
    INTO v_sale_id, v_invoice_number
    FROM public.sales s
    WHERE s.business_id = p_business_id
      AND s.idempotency_key = v_clean_idem
    LIMIT 1;

    RETURN jsonb_build_object(
      'saleId', v_sale_id,
      'invoiceNumber', v_invoice_number,
      'idempotent', TRUE
    );
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items)
  LOOP
    v_prod_id := NULLIF(trim(COALESCE(v_item->>'productId', '')), '')::uuid;
    v_prod_name := COALESCE(NULLIF(trim(COALESCE(v_item->>'productName', '')), ''), 'Counter Sale');
    v_qty := round(COALESCE((v_item->>'quantity')::numeric, 0), 3);
    v_unit := COALESCE(NULLIF(trim(COALESCE(v_item->>'unit', '')), ''), 'pcs');
    v_unit_price := round(GREATEST(0, COALESCE((v_item->>'unitPrice')::numeric, 0)), 2);
    v_cost_snapshot := round(GREATEST(0, COALESCE((v_item->>'costPriceSnapshot')::numeric, 0)), 2);
    v_item_discount := round(GREATEST(0, COALESCE((v_item->>'discountAmount')::numeric, 0)), 2);
    v_line_total := round(GREATEST(0, COALESCE((v_item->>'lineTotal')::numeric, 0)), 2);

    INSERT INTO public.sale_items (
      business_id, sale_id, product_id, product_name,
      quantity, returned_quantity, unit, unit_price,
      cost_price_snapshot, discount_amount, line_total
    ) VALUES (
      p_business_id, v_sale_id, v_prod_id, v_prod_name,
      v_qty, 0, v_unit, v_unit_price,
      v_cost_snapshot, v_item_discount, v_line_total
    );

    IF v_prod_id IS NOT NULL THEN
      SELECT available_stock INTO v_curr_stock
      FROM public.products
      WHERE id = v_prod_id
        AND business_id = p_business_id
      FOR UPDATE;

      IF FOUND THEN
        v_next_stock := round(GREATEST(0, v_curr_stock - v_qty)::numeric, 3);
        v_stock_delta := round((v_next_stock - v_curr_stock)::numeric, 3);

        UPDATE public.products
        SET available_stock = v_next_stock,
            updated_at = NOW()
        WHERE id = v_prod_id
          AND business_id = p_business_id;

        INSERT INTO public.stock_movements (
          business_id, product_id, movement_type, quantity_delta, balance_after,
          reference_type, reference_id, note, created_by
        ) VALUES (
          p_business_id, v_prod_id, 'sale', v_stock_delta, v_next_stock,
          'sale', v_sale_id, 'Invoice ' || v_invoice_number, v_effective_actor_id
        );
      END IF;
    END IF;
  END LOOP;

  IF v_paid_amount > 0 AND v_payment_mode <> 'Udhaar' THEN
    INSERT INTO public.payments (
      business_id, customer_id, sale_id, payment_direction,
      amount, payment_mode, payment_date, note, source, idempotency_key, created_by
    ) VALUES (
      p_business_id, v_customer_id, v_sale_id, 'incoming',
      v_paid_amount,
      CASE WHEN v_payment_mode = 'UPI' THEN 'UPI' ELSE 'Cash' END,
      v_sale_date,
      'Payment for ' || v_invoice_number,
      v_source,
      CASE WHEN v_clean_idem IS NOT NULL THEN 'sale-pay:' || v_clean_idem ELSE NULL END,
      v_effective_actor_id
    )
    ON CONFLICT (business_id, idempotency_key) DO NOTHING;
  END IF;

  IF v_credit_due > 0 AND v_customer_id IS NOT NULL THEN
    INSERT INTO public.credit_transactions (
      business_id, customer_id, sale_id, entry_type,
      amount, transaction_date, note, source, idempotency_key, created_by
    ) VALUES (
      p_business_id, v_customer_id, v_sale_id, 'credit_given',
      v_credit_due,
      v_sale_date,
      'Invoice ' || v_invoice_number || ' (' || v_payment_mode || ')',
      v_source,
      CASE WHEN v_clean_idem IS NOT NULL THEN 'sale-credit:' || v_clean_idem ELSE NULL END,
      v_effective_actor_id
    )
    ON CONFLICT (business_id, idempotency_key) DO NOTHING;

    UPDATE public.customers
    SET total_credit = round((total_credit + v_credit_due)::numeric, 2),
        updated_at = NOW()
    WHERE id = v_customer_id
      AND business_id = p_business_id;
  END IF;

  INSERT INTO public.audit_logs (
    business_id, actor_user_id, entity_type, entity_id, action, after_data
  ) VALUES (
    p_business_id, v_effective_actor_id, 'sale', v_sale_id, 'sale.created',
    jsonb_build_object(
      'invoiceNumber', v_invoice_number,
      'netAmount', v_net_amount,
      'paymentMode', v_payment_mode
    )
  );

  RETURN jsonb_build_object(
    'saleId', v_sale_id,
    'invoiceNumber', v_invoice_number,
    'idempotent', FALSE
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_sale_atomic(UUID, UUID, UUID, TEXT, DATE, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_sale_atomic(UUID, UUID, UUID, TEXT, DATE, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
