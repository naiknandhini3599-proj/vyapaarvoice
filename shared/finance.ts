import type {
  AccountingIssue,
  BusinessHealthBreakdown,
  CashFlowForecastResult,
  CustomerRecord,
  ExpenseRecord,
  PaymentRecord,
  ProductRecord,
  ProfitLossSummary,
  SaleRecord,
  SalesReturnRecord,
  StockDemandEstimate,
  StockMovementRecord,
} from './types.ts';

export function toPaise(rupees: number): number {
  if (!Number.isFinite(rupees)) {
    throw new Error(`Invalid currency value: ${rupees}`);
  }
  return Math.round(rupees * 100);
}

export function fromPaise(paise: number): number {
  return Math.round(paise) / 100;
}

export function roundCurrency(rupees: number): number {
  return fromPaise(toPaise(rupees));
}

export function roundQty(qty: number): number {
  if (!Number.isFinite(qty)) {
    throw new Error(`Invalid quantity value: ${qty}`);
  }
  return Math.round(qty * 1000) / 1000;
}

export function calculateLineTotal(line: {
  quantity: number;
  unitPrice: number;
  discountAmount?: number;
}): number {
  if (line.quantity <= 0) throw new Error('Quantity must be greater than zero.');
  if (line.unitPrice < 0) throw new Error('Unit price cannot be negative.');
  const discount = line.discountAmount ?? 0;
  if (discount < 0) throw new Error('Discount cannot be negative.');
  const grossPaise = Math.round(line.quantity * toPaise(line.unitPrice));
  const discountPaise = toPaise(discount);
  if (discountPaise > grossPaise) {
    throw new Error('Discount cannot exceed line subtotal.');
  }
  return fromPaise(grossPaise - discountPaise);
}

export function calculateProfitAndLoss(input: {
  grossSales: number;
  salesReturns: number;
  discounts: number;
  costOfGoodsSold: number;
  operatingExpenses: number;
  missingCostItemCount?: number;
}): ProfitLossSummary {
  const grossSalesP = toPaise(input.grossSales);
  const returnsP = toPaise(input.salesReturns);
  const discountsP = toPaise(input.discounts);
  const cogsP = toPaise(input.costOfGoodsSold);
  const opexP = toPaise(input.operatingExpenses);

  const netSalesP = grossSalesP - returnsP - discountsP;
  const grossProfitP = netSalesP - cogsP;
  const netProfitP = grossProfitP - opexP;

  const grossMarginPct = netSalesP > 0 ? Math.round((grossProfitP / netSalesP) * 1000) / 10 : 0;
  const netMarginPct = netSalesP > 0 ? Math.round((netProfitP / netSalesP) * 1000) / 10 : 0;

  const missingCount = input.missingCostItemCount ?? 0;

  return {
    grossSales: fromPaise(grossSalesP),
    salesReturns: fromPaise(returnsP),
    discounts: fromPaise(discountsP),
    netSales: fromPaise(netSalesP),
    costOfGoodsSold: fromPaise(cogsP),
    grossProfit: fromPaise(grossProfitP),
    operatingExpenses: fromPaise(opexP),
    netProfit: fromPaise(netProfitP),
    grossMarginPct,
    netMarginPct,
    isEstimated: missingCount > 0,
    missingCostItemCount: missingCount,
  };
}

export function computeProfitAndLossFromRecords(
  sales: SaleRecord[],
  expenses: ExpenseRecord[],
  salesReturns: SalesReturnRecord[],
  products: ProductRecord[]
): ProfitLossSummary {
  const activeSales = sales.filter((s) => s.status !== 'cancelled');
  const activeExpenses = expenses.filter((e) => e.status === 'active');

  let grossSalesP = 0;
  let discountsP = 0;
  let cogsP = 0;
  let missingCostItemCount = 0;

  const productCostMap = new Map<string, number>();
  for (const p of products) {
    productCostMap.set(p.id, p.purchasePrice);
  }

  for (const sale of activeSales) {
    grossSalesP += toPaise(sale.grossAmount);
    discountsP += toPaise(sale.discountAmount);
    if (sale.items && sale.items.length > 0) {
      for (const item of sale.items) {
        const netSoldQty = Math.max(0, item.quantity - item.returnedQuantity);
        const unitCost =
          item.costPriceSnapshot > 0
            ? item.costPriceSnapshot
            : item.productId
              ? productCostMap.get(item.productId) || 0
              : 0;
        if (unitCost <= 0 && netSoldQty > 0) {
          missingCostItemCount += 1;
        }
        cogsP += Math.round(netSoldQty * toPaise(unitCost));
      }
    } else {
      missingCostItemCount += 1;
    }
  }

  let returnsP = 0;
  for (const ret of salesReturns) {
    returnsP += toPaise(ret.returnAmount);
  }

  let opexP = 0;
  for (const exp of activeExpenses) {
    opexP += toPaise(exp.amount);
  }

  return calculateProfitAndLoss({
    grossSales: fromPaise(grossSalesP),
    salesReturns: fromPaise(returnsP),
    discounts: fromPaise(discountsP),
    costOfGoodsSold: fromPaise(cogsP),
    operatingExpenses: fromPaise(opexP),
    missingCostItemCount,
  });
}

export function calculateOutstandingCredit(params: {
  creditGiven: number;
  paymentsReceived: number;
  validAdjustments?: number;
}): number {
  const creditP = toPaise(params.creditGiven);
  const paidP = toPaise(params.paymentsReceived);
  const adjP = toPaise(params.validAdjustments ?? 0);
  if (creditP < 0 || paidP < 0 || adjP < 0) {
    throw new Error('Credit, payment, and adjustment amounts must be non-negative.');
  }
  return fromPaise(Math.max(0, creditP - paidP - adjP));
}

export function calculateAvailableStock(params: {
  openingStock: number;
  stockReceived: number;
  validReturns?: number;
  stockSold: number;
  stockAdjustments?: number;
}): number {
  const total =
    params.openingStock +
    params.stockReceived +
    (params.validReturns ?? 0) -
    params.stockSold -
    (params.stockAdjustments ?? 0);
  if (total < 0) {
    throw new Error('Resulting available stock cannot be negative.');
  }
  return roundQty(total);
}

export function detectAccountingIssues(params: {
  sales: SaleRecord[];
  expenses: ExpenseRecord[];
  customers: CustomerRecord[];
  products: ProductRecord[];
  payments: PaymentRecord[];
  stockMovements: StockMovementRecord[];
}): AccountingIssue[] {
  const issues: AccountingIssue[] = [];
  const activeSales = params.sales.filter((s) => s.status !== 'cancelled');

  // 1. Incorrect invoice totals (sum of line items + tax - discount != netAmount)
  for (const sale of activeSales) {
    if (sale.items && sale.items.length > 0) {
      const itemsSumP = sale.items.reduce((acc, item) => acc + toPaise(item.lineTotal), 0);
      const expectedNetP = Math.max(0, itemsSumP - toPaise(sale.discountAmount) + toPaise(sale.taxAmount));
      const actualNetP = toPaise(sale.netAmount);
      if (Math.abs(expectedNetP - actualNetP) > 1) {
        issues.push({
          id: `err_tot_${sale.id}`,
          severity: 'high',
          issueType: 'incorrect_total',
          entityType: 'sale',
          entityId: sale.id,
          referenceLabel: sale.invoiceNumber,
          description: `Invoice ${sale.invoiceNumber} total (₹${sale.netAmount}) does not match item lines + tax - discount (₹${fromPaise(expectedNetP)}).`,
          expectedValue: `₹${fromPaise(expectedNetP)}`,
          actualValue: `₹${sale.netAmount}`,
          suggestedAction: `Recalculate invoice net amount to ₹${fromPaise(expectedNetP)}.`,
          canAutoFix: true,
        });
      }
    }

    // 2. Missing payment entry for Cash/UPI sales
    if (sale.paymentMode === 'Cash' || sale.paymentMode === 'UPI') {
      const linkedPayment = params.payments.find(
        (p) => p.saleId === sale.id && p.paymentDirection === 'incoming'
      );
      if (!linkedPayment && sale.netAmount > 0) {
        issues.push({
          id: `err_pay_${sale.id}`,
          severity: 'medium',
          issueType: 'missing_payment',
          entityType: 'sale',
          entityId: sale.id,
          referenceLabel: sale.invoiceNumber,
          description: `${sale.paymentMode} sale ${sale.invoiceNumber} (₹${sale.netAmount}) has no matching record in the Payments ledger.`,
          expectedValue: `₹${sale.netAmount} ${sale.paymentMode} payment`,
          actualValue: 'Missing payment entry',
          suggestedAction: 'Create matching incoming payment record for audit consistency.',
          canAutoFix: true,
        });
      }
    }
  }

  // 3. Duplicate sales detection (same date + netAmount + customerId/paymentMode within 10 mins)
  for (let i = 0; i < activeSales.length; i++) {
    for (let j = i + 1; j < activeSales.length; j++) {
      const a = activeSales[i];
      const b = activeSales[j];
      const timeDiff = Math.abs(new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      if (
        a.saleDate === b.saleDate &&
        toPaise(a.netAmount) === toPaise(b.netAmount) &&
        a.paymentMode === b.paymentMode &&
        (a.customerId || '') === (b.customerId || '') &&
        timeDiff <= 10 * 60 * 1000
      ) {
        issues.push({
          id: `err_dup_${b.id}`,
          severity: 'medium',
          issueType: 'duplicate_transaction',
          entityType: 'sale',
          entityId: b.id,
          referenceLabel: b.invoiceNumber,
          description: `Possible duplicate sale: ${b.invoiceNumber} matches ${a.invoiceNumber} (₹${b.netAmount} via ${b.paymentMode} within 10 minutes).`,
          suggestedAction: 'Verify with customer receipt; cancel duplicate if entered twice.',
          canAutoFix: false,
        });
      }
    }
  }

  // 4. Customer balance mismatch check
  for (const cust of params.customers) {
    const expectedBal = calculateOutstandingCredit({
      creditGiven: cust.totalCredit,
      paymentsReceived: cust.totalPaid,
      validAdjustments: cust.totalAdjustments,
    });
    if (Math.abs(toPaise(expectedBal) - toPaise(cust.outstandingBalance)) > 1) {
      issues.push({
        id: `err_cust_${cust.id}`,
        severity: 'high',
        issueType: 'customer_balance_mismatch',
        entityType: 'customer',
        entityId: cust.id,
        referenceLabel: cust.name,
        description: `Customer ${cust.name} balance (₹${cust.outstandingBalance}) differs from Credit - Paid - Adjustments (₹${expectedBal}).`,
        expectedValue: `₹${expectedBal}`,
        actualValue: `₹${cust.outstandingBalance}`,
        suggestedAction: `Update ${cust.name}'s outstanding balance to ₹${expectedBal}.`,
        canAutoFix: true,
      });
    }
  }

  // 5. Stock movement reconciliation check
  for (const prod of params.products) {
    const moves = params.stockMovements.filter((m) => m.productId === prod.id);
    if (moves.length > 0) {
      const latest = moves[0];
      if (Math.abs(latest.balanceAfter - prod.availableStock) > 0.001) {
        issues.push({
          id: `err_stk_${prod.id}`,
          severity: 'medium',
          issueType: 'stock_mismatch',
          entityType: 'product',
          entityId: prod.id,
          referenceLabel: prod.name,
          description: `Product ${prod.name} available stock (${prod.availableStock} ${prod.unit}) does not match latest stock movement balance (${latest.balanceAfter} ${prod.unit}).`,
          expectedValue: `${latest.balanceAfter} ${prod.unit}`,
          actualValue: `${prod.availableStock} ${prod.unit}`,
          suggestedAction: 'Reconcile stock quantity with latest movement ledger.',
          canAutoFix: true,
        });
      }
    }
    if (prod.purchasePrice <= 0) {
      issues.push({
        id: `err_cost_${prod.id}`,
        severity: 'low',
        issueType: 'incomplete_cost_data',
        entityType: 'product',
        entityId: prod.id,
        referenceLabel: prod.name,
        description: `Product "${prod.name}" has ₹0 purchase price, causing profit estimates to omit cost of goods sold.`,
        suggestedAction: 'Set accurate purchase price in Inventory Management.',
        canAutoFix: false,
      });
    }
  }

  return issues;
}

export function computeBusinessHealthScore(params: {
  pnl: ProfitLossSummary;
  sales: SaleRecord[];
  payments: PaymentRecord[];
  customers: CustomerRecord[];
  products: ProductRecord[];
  accountingIssues: AccountingIssue[];
}): BusinessHealthBreakdown {
  const hasEnoughData = params.sales.length > 0 || params.products.length > 0;
  if (!hasEnoughData) {
    return {
      overallScore: 0,
      grade: 'Insufficient Data',
      hasEnoughData: false,
      factors: [],
      methodologyNote:
        'Operational indicator (not a certified financial rating). Record sales, expenses, and products to compute your Business Health Score.',
    };
  }

  // Factor 1: Profitability (25 pts)
  const margin = params.pnl.netMarginPct;
  const profitPts =
    params.pnl.netSales <= 0 ? 5 : Math.max(0, Math.min(25, Math.round((margin / 25) * 25)));

  // Factor 2: Cash & UPI Collection Ratio (20 pts)
  const totalSalesVal = params.sales.reduce((s, x) => s + x.netAmount, 0);
  const pendingCredit = params.customers.reduce((s, c) => s + c.outstandingBalance, 0);
  const creditRatio = totalSalesVal > 0 ? Math.min(1, pendingCredit / totalSalesVal) : 0;
  const collectionPts = Math.round((1 - creditRatio * 0.8) * 20);

  // Factor 3: Expense Discipline (15 pts)
  const expRatio = params.pnl.netSales > 0 ? params.pnl.operatingExpenses / params.pnl.netSales : 0.5;
  const expensePts = Math.max(0, Math.min(15, Math.round((1 - Math.min(1, expRatio)) * 15)));

  // Factor 4: Inventory Readiness (15 pts)
  const lowStockCount = params.products.filter((p) => p.availableStock <= p.minStockLevel).length;
  const invPts =
    params.products.length === 0
      ? 5
      : Math.round(((params.products.length - lowStockCount) / params.products.length) * 15);

  // Factor 5: Record & Cost Completeness (15 pts)
  const highErrs = params.accountingIssues.filter((i) => i.severity === 'high').length;
  const medErrs = params.accountingIssues.filter((i) => i.severity === 'medium').length;
  const completenessPts = Math.max(0, 15 - highErrs * 5 - medErrs * 2);

  // Factor 6: Active Ledger Cadence (10 pts)
  const activityPts = Math.min(10, params.sales.length * 2);

  const overallScore = Math.max(
    0,
    Math.min(100, profitPts + collectionPts + expensePts + invPts + completenessPts + activityPts)
  );
  const grade = overallScore >= 75 ? 'Strong' : overallScore >= 50 ? 'Steady' : 'Needs Attention';

  return {
    overallScore,
    grade,
    hasEnoughData: true,
    factors: [
      {
        key: 'profitability',
        label: 'Net Profit Margin',
        weight: 25,
        score: profitPts,
        maxScore: 25,
        explanation: `Current net margin is ${margin}% (target >= 25%).`,
      },
      {
        key: 'collection',
        label: 'Cash & UPI Collection Ratio',
        weight: 20,
        score: collectionPts,
        maxScore: 20,
        explanation: `Pending customer credit is ₹${roundCurrency(pendingCredit)} against ₹${roundCurrency(totalSalesVal)} sales.`,
      },
      {
        key: 'expense_control',
        label: 'Operating Expense Ratio',
        weight: 15,
        score: expensePts,
        maxScore: 15,
        explanation: `Operating expenses are ${Math.round(expRatio * 100)}% of net sales.`,
      },
      {
        key: 'inventory',
        label: 'Stock Readiness',
        weight: 15,
        score: invPts,
        maxScore: 15,
        explanation: `${lowStockCount} of ${params.products.length} products are at or below minimum stock.`,
      },
      {
        key: 'accuracy',
        label: 'Accounting Consistency',
        weight: 15,
        score: completenessPts,
        maxScore: 15,
        explanation: `${highErrs} high-priority and ${medErrs} medium-priority audit checks flagged.`,
      },
      {
        key: 'activity',
        label: 'Transaction Activity',
        weight: 10,
        score: activityPts,
        maxScore: 10,
        explanation: `${params.sales.length} recorded sales transactions tracked.`,
      },
    ],
    methodologyNote:
      'Operational indicator computed directly from recorded sales, expenses, stock alerts, and audit checks (not a certified credit/financial rating).',
  };
}

export function computeCashFlowForecast(params: {
  payments: PaymentRecord[];
  expenses: ExpenseRecord[];
  customers: CustomerRecord[];
}): CashFlowForecastResult {
  const incomingP = params.payments
    .filter((p) => p.paymentDirection === 'incoming')
    .reduce((s, p) => s + toPaise(p.amount), 0);
  const outgoingRefundP = params.payments
    .filter((p) => p.paymentDirection === 'outgoing_refund')
    .reduce((s, p) => s + toPaise(p.amount), 0);
  const expenseOutflowP = params.expenses
    .filter((e) => e.status === 'active')
    .reduce((s, e) => s + toPaise(e.amount), 0);

  const totalOutflowP = outgoingRefundP + expenseOutflowP;
  const estimatedBalanceP = incomingP - totalOutflowP;
  const pendingReceivables = roundCurrency(
    params.customers.reduce((s, c) => s + c.outstandingBalance, 0)
  );

  // Compute observation window in days (min 1, max 30)
  const dates = new Set<string>([
    ...params.payments.map((p) => p.paymentDate),
    ...params.expenses.map((e) => e.expenseDate),
  ]);
  const hasEnoughData = dates.size > 0;
  const windowDays = Math.max(1, Math.min(30, dates.size));

  const avgDailyInflow = fromPaise(Math.round(incomingP / windowDays));
  const avgDailyOutflow = fromPaise(Math.round(totalOutflowP / windowDays));
  const projected30DayNetCash = roundCurrency((avgDailyInflow - avgDailyOutflow) * 30);
  const projected30DayEndBalance = roundCurrency(fromPaise(estimatedBalanceP) + projected30DayNetCash);

  return {
    hasEnoughData,
    currentRecordedCashInflow: fromPaise(incomingP),
    currentRecordedCashOutflow: fromPaise(totalOutflowP),
    estimatedCashBalance: fromPaise(estimatedBalanceP),
    pendingReceivables,
    avgDailyInflow,
    avgDailyOutflow,
    projected30DayNetCash,
    projected30DayEndBalance,
    assumptions: [
      `Based strictly on ${dates.size} active ledger day(s) of recorded Cash/UPI/Bank inflows and outflows.`,
      'Pending customer Udhaar (₹' + pendingReceivables + ') is excluded from cash-on-hand until actually collected.',
      'Projection is an arithmetic estimate assuming historical daily averages continue for 30 days.',
    ],
  };
}

export function computeStockPredictions(params: {
  products: ProductRecord[];
  sales: SaleRecord[];
}): StockDemandEstimate[] {
  const activeSales = params.sales.filter((s) => s.status !== 'cancelled');
  const uniqueDays = Math.max(1, new Set(activeSales.map((s) => s.saleDate)).size);

  return params.products.map((prod) => {
    let unitsSold = 0;
    for (const sale of activeSales) {
      for (const item of sale.items || []) {
        if (item.productId === prod.id || item.productName.toLowerCase() === prod.name.toLowerCase()) {
          unitsSold += Math.max(0, item.quantity - item.returnedQuantity);
        }
      }
    }

    const avgDailyUsage = roundQty(unitsSold / uniqueDays);
    const estimatedDaysRemaining =
      avgDailyUsage > 0 ? Math.max(0, Math.floor(prod.availableStock / avgDailyUsage)) : null;

    let estimatedStockoutDate: string | null = null;
    if (estimatedDaysRemaining !== null) {
      const d = new Date();
      d.setDate(d.getDate() + estimatedDaysRemaining);
      estimatedStockoutDate = d.toISOString().slice(0, 10);
    }

    // Suggest 14 days of stock coverage minus current available stock, at least reaching minStockLevel * 2
    const targetStock = Math.max(prod.minStockLevel * 2, Math.ceil(avgDailyUsage * 14));
    const suggestedReorderQty = Math.max(0, roundQty(targetStock - prod.availableStock));

    return {
      productId: prod.id,
      productName: prod.name,
      unit: prod.unit,
      availableStock: prod.availableStock,
      minStockLevel: prod.minStockLevel,
      unitsSoldInWindow: roundQty(unitsSold),
      avgDailyUsage,
      estimatedDaysRemaining,
      estimatedStockoutDate,
      suggestedReorderQty,
    };
  });
}
