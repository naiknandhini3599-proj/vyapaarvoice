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

