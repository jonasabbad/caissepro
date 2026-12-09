export default {
  "profitLoss": {
    "title": "Profit & Loss",
    "subtitle": "What the business really earned or lost in this period",
    "periods": {
      "today": "Today",
      "thisWeek": "This week",
      "thisMonth": "This month",
      "lastMonth": "Last month",
      "thisYear": "This year",
      "custom": "Custom"
    },
    "from": "From",
    "to": "To",
    "result": {
      "profit": "Net profit",
      "loss": "Net loss",
      "ofRevenue": "{pct}% of revenue",
      "noActivity": "No activity recorded in this period"
    },
    "cards": {
      "revenue": "Total revenue",
      "revenueHint": "After {refunds} in refunds",
      "cogs": "Cost of goods sold",
      "cogsHint": "Cost of what was sold (incl. repair costs)",
      "grossProfit": "Gross profit",
      "grossHint": "{pct}% gross margin",
      "expenses": "Operating expenses",
      "expensesHint": "{n} expense(s)",
      "netProfit": "Net profit / loss",
      "netHint": "{pct}% net margin",
      "purchases": "Supplier purchases",
      "purchasesHint": "Added to stock, not counted as a cost"
    },
    "breakdown": {
      "title": "Breakdown",
      "income": "Income",
      "costs": "Cost of sales",
      "expenses": "Operating expenses",
      "total": "Total",
      "share": "Share",
      "none": "Nothing in this period"
    },
    "income": {
      "products": "Product sales",
      "devices": "Phone & device sales",
      "repairs": "Repair services",
      "other": "Other income",
      "adjustment": "Discounts, tax and adjustments"
    },
    "costs": {
      "products": "Products sold (purchase cost)",
      "devices": "Phones & devices sold (purchase cost)",
      "repairParts": "Repair parts",
      "repairLabor": "Repair technicians & other repair costs",
      "adjustment": "Tax and adjustments"
    },
    "purchases": {
      "title": "Supplier purchases (inventory)",
      "text": "Bought from suppliers in the period: {total} in {n} purchase(s). This goes into stock and only becomes a cost when the goods are sold, so it is not deducted here. Supplier payments are not expenses either.",
      "devices": "Phones & devices",
      "products": "Other products",
      "adjustment": "Discounts, tax and charges",
      "returns": "Supplier returns"
    },
    "charts": {
      "revenueVsExpenses": "Revenue vs costs and expenses",
      "profits": "Gross profit vs net profit",
      "monthly": "Month by month",
      "expensesByCategory": "Expenses by category",
      "revenue": "Revenue",
      "costOfSales": "Cost of sales",
      "expenses": "Expenses",
      "grossProfit": "Gross profit",
      "netProfit": "Net profit",
      "noExpenses": "No expenses in this period"
    },
    "entries": {
      "title": "Detailed records",
      "search": "Search for a reference, description or category…",
      "allTypes": "All types",
      "date": "Date",
      "type": "Type",
      "description": "Description",
      "category": "Category",
      "income": "Income",
      "expense": "Expense",
      "impact": "Profit impact",
      "totals": "Total ({n})",
      "stock": "Stock {amount}",
      "stockOut": "Out of stock {amount}",
      "none": "No records",
      "pageOf": "Page {page} of {total}"
    },
    "types": {
      "sale": "Sale",
      "return": "Return / refund",
      "repair": "Repair",
      "expense": "Expense",
      "purchase": "Purchase (stock)",
      "supplier_return": "Supplier return (stock)"
    },
    "cats": {
      "products": "Products",
      "devices": "Phones & devices",
      "mixed": "Products + devices",
      "repairs": "Repairs",
      "order": "Supplier order",
      "invoice": "Supplier invoice",
      "supplier_return": "Supplier return"
    },
    "method": {
      "title": "How it is calculated",
      "lines": [
        "Revenue = completed sales − refunds + repairs completed and fully paid. Cancelled sales and unpaid repairs are excluded.",
        "Cost of goods sold = purchase cost of the items actually sold (net of returns) + direct repair costs. Unsold stock stays in inventory.",
        "Gross profit = revenue − cost of goods sold. Net profit = gross profit − operating expenses (Expenses page, counted once).",
        "Supplier purchases and payments, and cash moved in or out of the drawer, are not income or expenses."
      ]
    },
    "error": "Profit & Loss could not be loaded"
  }
};
