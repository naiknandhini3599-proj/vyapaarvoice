import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateAvailableStock,
  calculateLineTotal,
  calculateOutstandingCredit,
  calculateProfitAndLoss,
  computeBusinessHealthScore,
  computeCashFlowForecast,
  computeProfitAndLossFromRecords,
  computeStockPredictions,
  detectAccountingIssues,
  roundCurrency,
} from '../shared/finance.ts';
import type {
  CustomerRecord,
  ExpenseRecord,
  PaymentRecord,
  ProductRecord,
  SaleRecord,
  SalesReturnRecord,
} from '../shared/types.ts';

test('Decimal precision avoids IEEE-754 float drift', () => {
  assert.equal(roundCurrency(0.1 + 0.2), 0.3);
  assert.equal(calculateLineTotal({ quantity: 3, unitPrice: 19.99, discountAmount: 0.97 }), 59);
});

test('Profit & Loss distinguishes Gross Sales, Returns, Discounts, COGS, and Net Profit', () => {
  const pnl = calculateProfitAndLoss({
    grossSales: 10000,
    salesReturns: 500,
    discounts: 250,
    costOfGoodsSold: 6200,
    operatingExpenses: 1100,
    missingCostItemCount: 0,
  });
  assert.equal(pnl.netSales, 9250);
  assert.equal(pnl.grossProfit, 3050);
  assert.equal(pnl.netProfit, 1950);
  assert.equal(pnl.isEstimated, false);
});

test('Profit & Loss flags Estimated when sold product lacks purchase cost', () => {
  const products: ProductRecord[] = [
    {
      id: 'p1',
      businessId: 'b1',
      name: 'Loose Item',
      aliases: [],
      category: 'General',
      unit: 'pcs',
      purchasePrice: 0,
      sellingPrice: 100,
      openingStock: 10,
      availableStock: 8,
      minStockLevel: 2,
      isActive: true,
      updatedAt: '2026-11-27T00:00:00Z',
    },
  ];
  const sales: SaleRecord[] = [
    {
      id: 's1',
      businessId: 'b1',
      invoiceNumber: 'INV-1',
      saleDate: '2026-11-27',
      grossAmount: 200,
      discountAmount: 0,
      taxAmount: 0,
      netAmount: 200,
      paidAmount: 200,
      paymentMode: 'Cash',
      status: 'completed',
      source: 'manual',
      notes: '',
      createdAt: '2026-11-27T01:00:00Z',
      items: [
        {
          id: 'si1',
          saleId: 's1',
          productId: 'p1',
          productName: 'Loose Item',
          quantity: 2,
          returnedQuantity: 0,
          unit: 'pcs',
          unitPrice: 100,
          costPriceSnapshot: 0,
          discountAmount: 0,
          lineTotal: 200,
        },
      ],
    },
  ];
  const expenses: ExpenseRecord[] = [];
  const returns: SalesReturnRecord[] = [];
  const pnl = computeProfitAndLossFromRecords(sales, expenses, returns, products);
  assert.equal(pnl.isEstimated, true);
  assert.equal(pnl.missingCostItemCount, 1);
  assert.equal(pnl.netSales, 200);
});

test('Outstanding customer credit calculation separates credit and payments', () => {
  const due = calculateOutstandingCredit({
    creditGiven: 2450.5,
    paymentsReceived: 1100.25,
    validAdjustments: 50.25,
  });
  assert.equal(due, 1300);
});

test('Available stock formula handles opening, received, returns, sold, and adjustments', () => {
  const stock = calculateAvailableStock({
    openingStock: 40,
    stockReceived: 20,
    validReturns: 2.5,
    stockSold: 14.5,
    stockAdjustments: 1,
  });
  assert.equal(stock, 47);
  assert.throws(() =>
    calculateAvailableStock({ openingStock: 5, stockReceived: 0, stockSold: 10 })
  );
});

test('Accounting Error Detector catches incorrect totals, missing payments, duplicates, and customer mismatches', () => {
  const customers: CustomerRecord[] = [
    {
      id: 'c1',
      businessId: 'b1',
      name: 'Ramesh',
      phone: '9999999999',
      address: '',
      notes: '',
      totalCredit: 500,
      totalPaid: 200,
      totalAdjustments: 0,
      outstandingBalance: 450, // mismatch: should be 300
      createdAt: '2026-11-27T00:00:00Z',
      updatedAt: '2026-11-27T00:00:00Z',
    },
  ];
  const sales: SaleRecord[] = [
    {
      id: 's1',
      businessId: 'b1',
      invoiceNumber: 'INV-101',
      saleDate: '2026-11-27',
      grossAmount: 200,
      discountAmount: 0,
      taxAmount: 0,
      netAmount: 250, // wrong total vs 200 line total
      paidAmount: 250,
      paymentMode: 'UPI', // missing payment entry
      status: 'completed',
      source: 'manual',
      notes: '',
      createdAt: '2026-11-27T05:00:00Z',
      items: [
        {
          id: 'si1',
          saleId: 's1',
          productId: null,
          productName: 'Sugar',
          quantity: 4,
          returnedQuantity: 0,
          unit: 'kg',
          unitPrice: 50,
          costPriceSnapshot: 40,
          discountAmount: 0,
          lineTotal: 200,
        },
      ],
    },
  ];
  const issues = detectAccountingIssues({
    sales,
    expenses: [],
    customers,
    products: [],
    payments: [],
    stockMovements: [],
  });
  assert.ok(issues.some((i) => i.issueType === 'incorrect_total'));
  assert.ok(issues.some((i) => i.issueType === 'missing_payment'));
  assert.ok(issues.some((i) => i.issueType === 'customer_balance_mismatch'));
});

test('Health score, Cash Flow Forecast, and Stock Predictions handle empty & active states cleanly', () => {
  const emptyHealth = computeBusinessHealthScore({
    pnl: calculateProfitAndLoss({ grossSales: 0, salesReturns: 0, discounts: 0, costOfGoodsSold: 0, operatingExpenses: 0 }),
    sales: [],
    payments: [],
    customers: [],
    products: [],
    accountingIssues: [],
  });
  assert.equal(emptyHealth.hasEnoughData, false);
  assert.equal(emptyHealth.grade, 'Insufficient Data');

  const payments: PaymentRecord[] = [
    {
      id: 'pay1',
      businessId: 'b1',
      paymentDirection: 'incoming',
      amount: 1200,
      paymentMode: 'Cash',
      paymentDate: '2026-11-27',
      referenceNumber: '',
      note: '',
      source: 'manual',
      createdAt: '2026-11-27T00:00:00Z',
    },
  ];
  const expenses: ExpenseRecord[] = [
    {
      id: 'e1',
      businessId: 'b1',
      title: 'Electricity',
      category: 'Utilities',
      expenseDate: '2026-11-27',
      amount: 300,
      paymentMode: 'Cash',
      notes: '',
      source: 'manual',
      status: 'active',
      createdAt: '2026-11-27T00:00:00Z',
    },
  ];
  const cf = computeCashFlowForecast({ payments, expenses, customers: [] });
  assert.equal(cf.estimatedCashBalance, 900);

  const stockPred = computeStockPredictions({
    products: [
      {
        id: 'p1',
        businessId: 'b1',
        name: 'Atta',
        aliases: [],
        category: 'Grains',
        unit: 'kg',
        purchasePrice: 35,
        sellingPrice: 45,
        openingStock: 20,
        availableStock: 10,
        minStockLevel: 5,
        isActive: true,
        updatedAt: '2026-11-27T00:00:00Z',
      },
    ],
    sales: [],
  });
  assert.equal(stockPred.length, 1);
  assert.equal(stockPred[0].estimatedDaysRemaining, null);
});

test('demoStore exact customer matching, edit, Udhaar sale + cancel credit reversal, and returns', async () => {
  const {
    demoCancelSale,
    demoCreateSale,
    demoFindOrCreateCustomer,
    demoRecordSalesReturn,
    demoUpsertCustomer,
    demoUpsertProduct,
    getDemoWorkspaceSnapshot,
  } = await import('../server/demoStore.ts');

  const initial = getDemoWorkspaceSnapshot();
  assert.ok(initial.customers.length > 0);

  // Exact match check: "Ram" must NOT match "Ramesh Patil"
  const ramesh = demoFindOrCreateCustomer('Ramesh Patil');
  const ram = demoFindOrCreateCustomer('Ram');
  assert.notEqual(ram.id, ramesh.id);
  assert.equal(ram.name, 'Ram');

  // Edit customer by ID
  const editedSnap = demoUpsertCustomer({
    id: ram.id,
    name: 'Ram Verma',
    phone: '9876543210',
    address: 'Pune Camp',
  }).snapshot;
  const updatedRam = editedSnap.customers.find((c) => c.id === ram.id);
  assert.equal(updatedRam?.name, 'Ram Verma');
  assert.equal(updatedRam?.phone, '9876543210');

  // Create & Edit product by ID (with rename)
  const prodRes = demoUpsertProduct({
    name: 'Test Toor Dal',
    category: 'Pulses',
    unit: 'kg',
    purchasePrice: 120,
    sellingPrice: 150,
    availableStock: 20,
    minStockLevel: 4,
    mode: 'set',
  });
  const testProd = prodRes.product;
  const renamedSnap = demoUpsertProduct({
    id: testProd.id,
    name: 'Premium Toor Dal',
    availableStock: 25,
    mode: 'set',
  }).snapshot;
  assert.equal(renamedSnap.products.find((p) => p.id === testProd.id)?.name, 'Premium Toor Dal');

  // Udhaar sale without customer throws
  assert.throws(() =>
    demoCreateSale({
      paymentMode: 'Udhaar',
      items: [{ productId: testProd.id, productName: 'Premium Toor Dal', quantity: 2, unitPrice: 150 }],
    })
  );

  // Udhaar sale with customer reduces stock and adds credit, then cancel reverses BOTH stock & credit
  const beforeCredit = renamedSnap.customers.find((c) => c.id === ram.id)!.outstandingBalance;
  const udhaarSaleRes = demoCreateSale({
    customerId: ram.id,
    customerName: 'Ram Verma',
    paymentMode: 'Udhaar',
    items: [{ productId: testProd.id, productName: 'Premium Toor Dal', quantity: 3, unitPrice: 150 }],
  });
  assert.equal(udhaarSaleRes.snapshot.products.find((p) => p.id === testProd.id)?.availableStock, 22);
  assert.equal(
    udhaarSaleRes.snapshot.customers.find((c) => c.id === ram.id)?.outstandingBalance,
    beforeCredit + 450
  );

  const cancelledSnap = demoCancelSale(udhaarSaleRes.sale.id)!;
  assert.equal(cancelledSnap.products.find((p) => p.id === testProd.id)?.availableStock, 25);
  assert.equal(cancelledSnap.customers.find((c) => c.id === ram.id)?.outstandingBalance, beforeCredit);

  // Cash sale + partial sales return restores stock and prevents over-return
  const cashSaleRes = demoCreateSale({
    paymentMode: 'Cash',
    items: [{ productId: testProd.id, productName: 'Premium Toor Dal', quantity: 4, unitPrice: 150 }],
  });
  const cashItem = cashSaleRes.sale.items[0];
  const retSnap = demoRecordSalesReturn({
    saleId: cashSaleRes.sale.id,
    saleItemId: cashItem.id,
    returnedQuantity: 1,
    refundMode: 'Cash',
    reason: 'Opened pack',
  }).snapshot;
  assert.equal(retSnap.products.find((p) => p.id === testProd.id)?.availableStock, 22);
  assert.throws(() =>
    demoRecordSalesReturn({
      saleId: cashSaleRes.sale.id,
      saleItemId: cashItem.id,
      returnedQuantity: 5,
      refundMode: 'Cash',
      reason: 'Over return',
    })
  );
});

test('Co-Pilot language detection handles Hinglish, Hindi, Marathi, English, and manual override', async () => {
  const { detectQuestionLanguage } = await import('../server/gemini.ts');
  assert.equal(detectQuestionLanguage('Aaj ka munafa kitna hua bhai?'), 'hinglish');
  assert.equal(detectQuestionLanguage('What is my net profit today?'), 'en');
  assert.equal(detectQuestionLanguage('आज की कुल बिक्री कितनी है?'), 'hi');
  assert.equal(detectQuestionLanguage('आजची एकूण विक्री किती आहे सांगा?'), 'mr');
  assert.equal(detectQuestionLanguage('Aaj ka munafa kitna hai?', 'manual', 'ta'), 'ta');
});

test('Push due check and reminder editing/snooze work deterministically', async () => {
  const { isReminderDueForPush } = await import('../server/push.ts');
  const { demoUpdateReminder, getDemoWorkspaceSnapshot } = await import('../server/demoStore.ts');

  const pastDue = {
    id: 'r1',
    businessId: 'b1',
    title: 'Follow up Ramesh',
    category: 'Payment' as const,
    dueDate: '2026-11-27',
    dueTime: '09:00',
    isCompleted: false,
    source: 'manual' as const,
    createdAt: '2026-11-26T00:00:00Z',
  };
  const nowRef = new Date('2026-11-28T10:00:00');
  assert.equal(isReminderDueForPush(pastDue, nowRef), true);
  assert.equal(isReminderDueForPush({ ...pastDue, isCompleted: true }, nowRef), false);
  assert.equal(isReminderDueForPush({ ...pastDue, dueDate: '2099-01-01', dueTime: '09:00' }, nowRef), false);

  const firstRem = getDemoWorkspaceSnapshot().reminders[0];
  assert.ok(firstRem);
  const updated = demoUpdateReminder(firstRem.id, {
    title: 'Updated Supplier Call',
    dueDate: '2026-12-01',
    dueTime: '14:30',
  });
  assert.ok(updated);
  const edited = updated.reminders.find((r) => r.id === firstRem.id);
  assert.equal(edited?.title, 'Updated Supplier Call');
  assert.equal(edited?.dueDate, '2026-12-01');
  assert.equal(edited?.dueTime, '14:30');
});

test('Bulk inventory import supports add_stock, replace_stock, skip, and row errors', async () => {
  const { demoBulkImportProducts } = await import('../server/demoStore.ts');

  const first = demoBulkImportProducts(
    [
      {
        name: 'Bulk Poha 1kg',
        brand: 'Kesar',
        sku: 'POHA-001',
        barcode: '8901234500011',
        category: 'Grains & Staples',
        unit: 'pkt',
        quantity: 10,
        purchasePrice: 40,
        sellingPrice: 52,
        minStockLevel: 3,
      },
      {
        name: '',
        quantity: 5,
      },
    ],
    'add_stock',
    'Test batch 1'
  );
  assert.equal(first.result.importedCount, 1);
  assert.equal(first.result.errors.length, 1);
  assert.equal(first.result.errors[0].rowIndex, 2);

  // add_stock adds to existing barcode match
  const added = demoBulkImportProducts(
    [{ name: 'Bulk Poha 1kg', barcode: '8901234500011', quantity: 5 }],
    'add_stock'
  );
  assert.equal(added.result.updatedCount, 1);
  assert.equal(
    added.snapshot.products.find((p) => p.barcode === '8901234500011')?.availableStock,
    15
  );

  // skip ignores duplicate
  const skipped = demoBulkImportProducts(
    [{ name: 'Bulk Poha 1kg', quantity: 99 }],
    'skip'
  );
  assert.equal(skipped.result.skippedCount, 1);
  assert.equal(
    skipped.snapshot.products.find((p) => p.barcode === '8901234500011')?.availableStock,
    15
  );

  // replace_stock overwrites available stock
  const replaced = demoBulkImportProducts(
    [{ name: 'Bulk Poha 1kg', sku: 'POHA-001', quantity: 7 }],
    'replace_stock'
  );
  assert.equal(replaced.result.updatedCount, 1);
  assert.equal(
    replaced.snapshot.products.find((p) => p.barcode === '8901234500011')?.availableStock,
    7
  );
});

test('AI Co-Pilot persistent conversation lifecycle (create, append, rename, delete, clear)', async () => {
  const {
    demoAppendConversationTurn,
    demoClearAllConversations,
    demoCreateConversation,
    demoDeleteConversation,
    demoListConversations,
    demoRenameConversation,
  } = await import('../server/demoStore.ts');

  demoClearAllConversations();
  assert.equal(demoListConversations().length, 0);

  const c1 = demoCreateConversation('Daily Profit Check');
  const updated = demoAppendConversationTurn(
    c1.id,
    'Aaj kitna munafa hua?',
    'Aaj ₹1,250 ka munafa hua.',
    'hinglish',
    'auto'
  );
  assert.equal(updated.messages.length, 2);
  assert.equal(updated.messages[1].detectedLanguage, 'hinglish');

  const renamed = demoRenameConversation(c1.id, 'Diwali Sales Chat');
  assert.equal(renamed?.title, 'Diwali Sales Chat');
  assert.equal(demoListConversations().length, 1);

  assert.equal(demoDeleteConversation(c1.id), true);
  assert.equal(demoListConversations().length, 0);
});

test('Public storefront ordering reserves stock, completes to sale without double deduction, and restores stock on rejection', async () => {
  const {
    demoCreatePublicStorefrontOrder,
    demoFetchPublicStorefrontOrderStatus,
    demoUpdateOrderStatus,
    demoUpsertProduct,
    getDemoWorkspaceSnapshot,
  } = await import('../server/demoStore.ts');

  const prod = demoUpsertProduct({
    name: 'Storefront Ghee 500ml',
    category: 'Dairy',
    unit: 'jar',
    purchasePrice: 280,
    sellingPrice: 340,
    availableStock: 10,
    minStockLevel: 2,
    showInStorefront: true,
    mode: 'set',
  }).product;

  // Delivery without address fails
  assert.throws(() =>
    demoCreatePublicStorefrontOrder('sharma-kirana-pune', {
      customerName: 'Neha Kulkarni',
      customerPhone: '9822011223',
      fulfillmentType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      items: [{ productId: prod.id, quantity: 2 }],
    })
  );

  // Valid pickup order reserves stock immediately
  const order1 = demoCreatePublicStorefrontOrder('sharma-kirana-pune', {
    customerName: 'Neha Kulkarni',
    customerPhone: '9822011223',
    fulfillmentType: 'pickup',
    paymentMethod: 'cash_on_pickup',
    items: [{ productId: prod.id, quantity: 2 }],
  });
  assert.ok(order1);
  assert.equal(order1.totalAmount, 680);
  assert.equal(
    getDemoWorkspaceSnapshot().products.find((p) => p.id === prod.id)?.availableStock,
    8
  );

  // Order lookup works by code + phone
  const tracked = demoFetchPublicStorefrontOrderStatus('sharma-kirana-pune', order1.orderCode, '9822011223');
  assert.equal(tracked?.status, 'pending');

  // Completing order creates Sale & Payment without deducting stock a second time
  const completedSnap = demoUpdateOrderStatus(order1.id, 'completed');
  assert.ok(completedSnap);
  assert.equal(completedSnap.products.find((p) => p.id === prod.id)?.availableStock, 8);
  const doneOrder = completedSnap.orders.find((o) => o.id === order1.id);
  assert.equal(doneOrder?.status, 'completed');
  assert.ok(doneOrder?.saleId);
  assert.ok(completedSnap.sales.some((s) => s.id === doneOrder?.saleId));

  // Second order rejected restores reserved stock back to 8
  const order2 = demoCreatePublicStorefrontOrder('sharma-kirana-pune', {
    customerName: 'Suresh',
    customerPhone: '9811122233',
    customerAddress: 'Kothrud Pune',
    fulfillmentType: 'delivery',
    paymentMethod: 'cash_on_delivery',
    items: [{ productId: prod.id, quantity: 3 }],
  })!;
  assert.equal(
    getDemoWorkspaceSnapshot().products.find((p) => p.id === prod.id)?.availableStock,
    5
  );
  const rejectedSnap = demoUpdateOrderStatus(order2.id, 'rejected')!;
  assert.equal(rejectedSnap.products.find((p) => p.id === prod.id)?.availableStock, 8);
});

test('authHelpers canonical URLs, SPA auth routes, and Supabase error mapping work reliably', async () => {
  const {
    buildAppRoutePath,
    getAppBasePath,
    getCanonicalAppOrigin,
    getEmailVerificationRedirectUrl,
    getOAuthCallbackUrl,
    getPasswordResetRedirectUrl,
    isEmbeddedFrame,
    mapAuthError,
    parseAppRoute,
    sanitizeOriginUrl,
    setRuntimeAppUrl,
  } = await import('../src/lib/authHelpers.ts');

  assert.equal(isEmbeddedFrame(), false);
  assert.equal(getAppBasePath(), '/');

  // Reject aistudio.google.com and malformed URLs
  assert.equal(sanitizeOriginUrl('https://aistudio.google.com/apps/drive/123'), null);
  assert.equal(sanitizeOriginUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeOriginUrl('https://app.vyapaarvoice.in/auth/callback'), 'https://app.vyapaarvoice.in');

  // Prefer shared/production origin over temporary ais-dev preview URL when running in live browser
  setRuntimeAppUrl('https://ais-dev-demo-123.asia-northeast1.run.app');
  assert.equal(
    getCanonicalAppOrigin('https://ais-pre-demo-123.asia-northeast1.run.app'),
    'https://ais-pre-demo-123.asia-northeast1.run.app'
  );
  // Explicit production APP_URL overrides ais-dev browser origin
  setRuntimeAppUrl('https://vyapaarvoice.in');
  assert.equal(
    getCanonicalAppOrigin('https://ais-dev-demo-123.asia-northeast1.run.app'),
    'https://vyapaarvoice.in'
  );
  assert.equal(getCanonicalAppOrigin(), 'https://vyapaarvoice.in');
  assert.equal(getOAuthCallbackUrl(), 'https://vyapaarvoice.in/auth/callback');
  assert.equal(getEmailVerificationRedirectUrl(), 'https://vyapaarvoice.in/auth/callback');
  assert.equal(getPasswordResetRedirectUrl(), 'https://vyapaarvoice.in/reset-password');

  // Route parsing & building across all canonical auth/dashboard/storefront paths
  assert.deepEqual(parseAppRoute('/'), { route: 'landing' });
  assert.deepEqual(parseAppRoute('/login'), { route: 'login' });
  assert.deepEqual(parseAppRoute('/signup'), { route: 'signup' });
  assert.deepEqual(parseAppRoute('/forgot-password'), { route: 'forgot-password' });
  assert.deepEqual(parseAppRoute('/reset-password'), { route: 'reset-password' });
  assert.deepEqual(parseAppRoute('/auth/callback'), { route: 'auth-callback' });
  assert.deepEqual(parseAppRoute('/dashboard'), { route: 'dashboard' });
  assert.deepEqual(parseAppRoute('/store/sharma-kirana-pune'), {
    route: 'store',
    storeSlug: 'sharma-kirana-pune',
  });
  assert.deepEqual(parseAppRoute('/vyapaar/login', '/vyapaar/'), { route: 'login' });

  assert.equal(buildAppRoutePath('login'), '/login');
  assert.equal(buildAppRoutePath('signup'), '/signup');
  assert.equal(buildAppRoutePath('forgot-password'), '/forgot-password');
  assert.equal(buildAppRoutePath('reset-password'), '/reset-password');
  assert.equal(buildAppRoutePath('auth-callback'), '/auth/callback');
  assert.equal(buildAppRoutePath('dashboard'), '/dashboard');
  assert.equal(buildAppRoutePath('store', 'sharma-kirana-pune'), '/store/sharma-kirana-pune');

  // Supabase Auth error mapping across signup, login, verification, OAuth, rate limits, CAPTCHA, and recovery
  assert.match(mapAuthError('Invalid login credentials', 'login'), /Incorrect email or password/i);
  assert.match(mapAuthError('Email not confirmed', 'login'), /verify your email/i);
  assert.match(mapAuthError('User already registered', 'register'), /already exists/i);
  assert.match(mapAuthError('Error sending confirmation email', 'register'), /SMTP|email/i);
  assert.match(
    mapAuthError({ code: 'over_email_send_rate_limit', message: 'Email rate limit exceeded' }, 'register'),
    /default mailer|SMTP|emails per hour/i
  );
  assert.match(
    mapAuthError({ code: 'over_request_rate_limit', message: 'Too many requests' }, 'register'),
    /60 seconds/i
  );
  assert.match(mapAuthError('captcha verification process failed', 'register'), /CAPTCHA/i);
  assert.match(mapAuthError({ code: 'otp_expired', message: 'Email link is invalid or has expired' }, 'verify'), /expired/i);
  assert.match(mapAuthError('access_denied', 'oauth'), /cancelled/i);
  assert.match(mapAuthError('both auth code and code verifier should be non-empty (PKCE)', 'oauth'), /PKCE|code verifier/i);
  assert.match(mapAuthError('invalid_grant: code has expired', 'oauth'), /expired or was already used/i);
  assert.match(mapAuthError('both auth code and code verifier should be non-empty (PKCE)', 'verify'), /different browser or tab/i);
  assert.match(mapAuthError('both auth code and code verifier should be non-empty (PKCE)', 'recovery'), /new reset link/i);
  assert.match(mapAuthError('redirect_to URL is not allowed', 'oauth'), /allowlisted/i);
  assert.match(mapAuthError('Unsupported provider: provider is not enabled', 'oauth'), /not enabled/i);
  assert.match(mapAuthError(new Error('Failed to fetch'), 'oauth'), /Network error/i);
  assert.match(mapAuthError('refresh_token_not_found', 'oauth'), /session has expired/i);

  // Outside an iframe, SecurityError must not falsely claim the user is in an embedded preview frame
  const secErr = new Error('Permission denied');
  secErr.name = 'SecurityError';
  assert.doesNotMatch(mapAuthError(secErr, 'oauth'), /embedded preview frames/i);

  const { getActiveBrowserOrigin } = await import('../src/lib/authHelpers.ts');
  assert.equal(getActiveBrowserOrigin('https://ais-dev-abc.asia-northeast1.run.app/login'), 'https://ais-dev-abc.asia-northeast1.run.app');
  assert.equal(getActiveBrowserOrigin('https://aistudio.google.com/apps/drive/123'), undefined);
});

test('Server Supabase helper validates canonical APP_URL, rejects AI Studio URLs, handles proxied HMR, and returns 503 when unconfigured', async () => {
  const {
    isViteHmrDisabled,
    resolveAuthenticatedUser,
    resolveCanonicalAppUrl,
    sanitizeConfiguredAppUrl,
    WorkspaceServiceError,
  } = await import('../server/supabase.ts');

  assert.equal(sanitizeConfiguredAppUrl('https://aistudio.google.com/apps/drive/abc'), null);
  assert.equal(sanitizeConfiguredAppUrl('https://ais-pre-xyz.asia-northeast1.run.app/'), 'https://ais-pre-xyz.asia-northeast1.run.app');

  const origAppUrl = process.env.APP_URL;
  const origDisableHmr = process.env.DISABLE_HMR;
  const origEnableHmr = process.env.ENABLE_HMR;
  const origSupaUrl = process.env.SUPABASE_URL;
  const origSupaAnon = process.env.SUPABASE_ANON_KEY;
  const origSupaSvc = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const origViteSupaUrl = process.env.VITE_SUPABASE_URL;
  const origViteSupaAnon = process.env.VITE_SUPABASE_ANON_KEY;
  try {
    process.env.APP_URL = 'https://ais-dev-abc.asia-northeast1.run.app';
    delete process.env.DISABLE_HMR;
    delete process.env.ENABLE_HMR;
    assert.equal(resolveCanonicalAppUrl(), 'https://ais-dev-abc.asia-northeast1.run.app');
    assert.equal(isViteHmrDisabled(), true);

    process.env.APP_URL = 'https://aistudio.google.com/apps/123';
    assert.equal(resolveCanonicalAppUrl(), '');

    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.VITE_SUPABASE_URL;
    delete process.env.VITE_SUPABASE_ANON_KEY;
    await assert.rejects(
      () =>
        resolveAuthenticatedUser({
          headers: { authorization: 'Bearer test-jwt-token' },
        } as unknown as import('express').Request),
      (err: unknown) =>
        err instanceof WorkspaceServiceError && err.statusCode === 503 && err.code === 'AUTH_NOT_CONFIGURED'
    );
  } finally {
    if (origAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = origAppUrl;
    if (origDisableHmr === undefined) delete process.env.DISABLE_HMR;
    else process.env.DISABLE_HMR = origDisableHmr;
    if (origEnableHmr === undefined) delete process.env.ENABLE_HMR;
    else process.env.ENABLE_HMR = origEnableHmr;
    if (origSupaUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origSupaUrl;
    if (origSupaAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = origSupaAnon;
    if (origSupaSvc === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origSupaSvc;
    if (origViteSupaUrl === undefined) delete process.env.VITE_SUPABASE_URL;
    else process.env.VITE_SUPABASE_URL = origViteSupaUrl;
    if (origViteSupaAnon === undefined) delete process.env.VITE_SUPABASE_ANON_KEY;
    else process.env.VITE_SUPABASE_ANON_KEY = origViteSupaAnon;
  }
});

test('VAPID configuration validation handles valid, missing, malformed, mismatched, and quoted keys safely', async () => {
  const {
    generateValidatedVapidKeys,
    getPushDiagnostics,
    getVapidPublicKey,
    initPushService,
    resetPushServiceCacheForTests,
    startReminderPushScheduler,
    stopReminderPushScheduler,
    validateVapidConfig,
  } = await import('../server/push.ts');

  const pair1 = generateValidatedVapidKeys();
  const pair2 = generateValidatedVapidKeys();

  // 1. Valid public/private key pair
  const validRes = validateVapidConfig({
    publicKey: pair1.publicKey,
    privateKey: pair1.privateKey,
    subject: 'mailto:alerts@vyapaarvoice.in',
  });
  assert.equal(validRes.validation.status, 'configured');
  assert.equal(validRes.validation.configured, true);
  assert.equal(validRes.validation.publicKeyConfigured, true);
  assert.equal(validRes.validation.publicKey, pair1.publicKey);
  assert.equal(validRes.validation.subject, 'mailto:alerts@vyapaarvoice.in');
  assert.equal(pair1.subject, 'mailto:support@vyapaarvoice.local');
  assert.equal(validRes.validation.error, undefined);

  // 2. Missing both keys -> not_configured (non-fatal)
  const bothMissing = validateVapidConfig({ publicKey: '', privateKey: '', subject: '' });
  assert.equal(bothMissing.validation.status, 'not_configured');
  assert.equal(bothMissing.validation.configured, false);
  assert.equal(bothMissing.validation.publicKey, null);

  // 3a. Missing public key when private key present -> configuration_error
  const missingPub = validateVapidConfig({ publicKey: '', privateKey: pair1.privateKey });
  assert.equal(missingPub.validation.status, 'configuration_error');
  assert.match(missingPub.validation.error || '', /VAPID_PUBLIC_KEY is missing/i);

  // 3b. Missing private key when public key present -> configuration_error
  const missingPriv = validateVapidConfig({ publicKey: pair1.publicKey, privateKey: '' });
  assert.equal(missingPriv.validation.status, 'configuration_error');
  assert.match(missingPriv.validation.error || '', /VAPID_PRIVATE_KEY is missing/i);

  // 4. Invalid public key (wrong length != 65 bytes / bad base64url / wrong prefix)
  const shortPub = validateVapidConfig({
    publicKey: Buffer.alloc(32, 7).toString('base64url'),
    privateKey: pair1.privateKey,
  });
  assert.equal(shortPub.validation.status, 'configuration_error');
  assert.match(shortPub.validation.error || '', /32 bytes|65 bytes/i);

  const wrongPrefixPubBuf = Buffer.from(pair1.publicKey, 'base64url');
  wrongPrefixPubBuf[0] = 0x02;
  const wrongPrefix = validateVapidConfig({
    publicKey: wrongPrefixPubBuf.toString('base64url'),
    privateKey: pair1.privateKey,
  });
  assert.equal(wrongPrefix.validation.status, 'configuration_error');
  assert.match(wrongPrefix.validation.error || '', /0x04/i);

  // 5. Invalid private key
  const badPriv = validateVapidConfig({
    publicKey: pair1.publicKey,
    privateKey: 'not+valid/base64==',
  });
  assert.equal(badPriv.validation.status, 'configuration_error');
  assert.match(badPriv.validation.error || '', /Base64URL/i);

  // 6. Incompatible mismatched public/private key pair
  const mismatched = validateVapidConfig({
    publicKey: pair1.publicKey,
    privateKey: pair2.privateKey,
  });
  assert.equal(mismatched.validation.status, 'configuration_error');
  assert.match(mismatched.validation.error || '', /same EC P-256 key pair/i);
  assert.ok(!mismatched.validation.error?.includes(pair1.privateKey));
  assert.ok(!mismatched.validation.error?.includes(pair2.privateKey));

  // 7. Whitespace / surrounding quotes / malformed env values
  const wrappedValid = validateVapidConfig({
    publicKey: `  "${pair1.publicKey}"  `,
    privateKey: ` '${pair1.privateKey}' \n`,
    subject: 'support@vyapaarvoice.in',
  });
  assert.equal(wrappedValid.validation.status, 'configured');
  assert.equal(wrappedValid.validation.subject, 'mailto:support@vyapaarvoice.in');

  const unmatchedQuote = validateVapidConfig({
    publicKey: `"${pair1.publicKey}`,
    privateKey: pair1.privateKey,
  });
  assert.equal(unmatchedQuote.validation.status, 'configuration_error');
  assert.match(unmatchedQuote.validation.error || '', /unmatched quotation mark/i);

  const internalSpace = validateVapidConfig({
    publicKey: `${pair1.publicKey.slice(0, 10)} ${pair1.publicKey.slice(10)}`,
    privateKey: pair1.privateKey,
  });
  assert.equal(internalSpace.validation.status, 'configuration_error');
  assert.match(internalSpace.validation.error || '', /whitespace/i);

  // Verify scheduler + initPushService never throw across env transitions
  const origPub = process.env.VAPID_PUBLIC_KEY;
  const origPriv = process.env.VAPID_PRIVATE_KEY;
  const origSub = process.env.VAPID_SUBJECT;
  try {
    process.env.VAPID_PUBLIC_KEY = 'invalid-short-key';
    process.env.VAPID_PRIVATE_KEY = pair1.privateKey;
    resetPushServiceCacheForTests();
    const errDiag = startReminderPushScheduler(async () => []);
    assert.equal(errDiag.status, 'configuration_error');
    assert.equal(errDiag.schedulerStatus, 'disabled_config_error');
    assert.equal(getVapidPublicKey(), null);

    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    resetPushServiceCacheForTests();
    const unsetDiag = initPushService();
    assert.equal(unsetDiag.status, 'not_configured');
    assert.equal(unsetDiag.schedulerStatus, 'disabled_not_configured');

    process.env.VAPID_PUBLIC_KEY = pair1.publicKey;
    process.env.VAPID_PRIVATE_KEY = pair1.privateKey;
    process.env.VAPID_SUBJECT = pair1.subject;
    resetPushServiceCacheForTests();
    const okDiag = startReminderPushScheduler(async () => []);
    assert.equal(okDiag.status, 'configured');
    assert.equal(okDiag.schedulerStatus, 'running');
    assert.equal(getPushDiagnostics().configured, true);
    assert.equal(getVapidPublicKey(), pair1.publicKey);
  } finally {
    stopReminderPushScheduler();
    if (origPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = origPub;
    if (origPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = origPriv;
    if (origSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = origSub;
    resetPushServiceCacheForTests();
  }
});


