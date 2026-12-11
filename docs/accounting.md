# Accounting rules

How revenue and profit are computed across the POS, repairs, inventory, cash drawer, dashboard and reports.
The code lives in `server/src/lib/profit.ts`; every screen and report uses those functions, so the numbers agree.

## Sales (POS)

| Figure | Definition |
|---|---|
| Sales revenue | Sum of sales, credit sales, trade-ins and fully paid reservations in the period (cancelled sales excluded). |
| Refunds | Sum of returns in the period. |
| Net sales | Sales revenue − refunds. |
| Sales gross profit | Margin of the sales (price − cost) plus the margin effect of returns (the retained part of a refund counts, the margin of what came back is removed). |
| Cost of goods sold | Net sales − sales gross profit. |

A device's cost is its purchase price (plus, for repairs recorded before 2026-10-17 only, the cost of repairs done on it
while in stock — see below).

## Repairs

| Figure | Definition |
|---|---|
| Repair revenue | The price charged to the customer (`fixedPrice`). |
| Parts | Parts bought for the job + parts taken from stock (product cost price × quantity). Taking a part from stock decreases the stock and writes an inventory movement of type `repair`. |
| Technician / external | Labour costs, optionally linked to a technician (repairer). |
| Other direct costs | Anything else spent on the job. |
| **Repair profit** | **Revenue − Parts − Technician/External − Other** |
| Repair gross profit | Revenue − Parts |

**When a repair counts.** A repair becomes realized income only when it is **completed or delivered AND fully paid**.
That moment is stored as `realizedAt` and is the date used by every report. Consequences:

- Unpaid or partly paid repairs are never counted, even when finished. The repairs report lists them as
  *pending revenue* (price) and *collected, not realized* (deposits taken).
- Cancelled repairs are never counted. A repair that has taken money cannot be cancelled or deleted, and
  cancelling returns its stock parts to inventory.
- Lowering the price below what was already collected is refused; raising it reopens the balance, so a repair
  that is no longer fully paid stops counting.

**Repair payments** are recorded on the repair (deposit or balance, cash / card / transfer / cheque; non-cash needs
a reference). They are never POS sales, so repair revenue cannot be counted twice. Cash payments go into the drawer
as `sale` movements ("Paiement réparation - REP-…").

**Repair costs are not business expenses.** The *Repair cost* field of the New Repair form and every cost line of a
repair (purchased part, part from stock, technician, other) belong to that repair: they are deducted from its price to
give its profit (example: price 500 − parts 150 − other 0 = profit 350). They never create an entry on the Expenses
page and are never added to *Direct expenses*, so they cannot be deducted twice.

**Cash.** A repair cost does not touch the cash drawer, unless a bought part or a technician cost is explicitly marked
*paid from the drawer*: it is then taken out once (`cash_out`), and removing that cost puts the money back. A part taken
from stock only decreases the stock (it was paid when the stock was purchased). Unpaid repair revenue is never cash:
only recorded payments move the drawer.

**Repairs linked to a device in stock** keep their costs in the repair's profit as well; the device's cost is not raised,
so selling the device does not count those costs again. Legacy: repairs recorded before 2026-10-17 on a stock device
had their costs added to the device's cost instead (`costsCapitalized`). A one-time data migration flags those repairs
so their history is unchanged: they stay out of repair costs and repair profit, and the device's cost keeps them.

**Repair refunds** (`RepairRefund`, number `RRF-…`). A completed or delivered repair that was paid can be refunded,
in full or in part, from its page (permission: Refunds → create, the same as returns at the till). The refund needs
an amount, a reason, a method and a date between the day the repair was realized and today.

- The repair, its payments and its `realizedAt` are never changed. Its income stays on the day it was realized; the
  refund is a separate line on its own date, which subtracts its amount from repair revenue and repair profit on that
  day. The two days together show revenue 0, and the repair's costs stay a loss. Nothing is counted twice.
- The repair keeps `amountRefunded` and `refundStatus` (`partially_refunded`, `refunded`). The total refunded can
  never exceed what was paid: the repair row is locked (`SELECT … FOR UPDATE`) while the refund is checked and saved,
  and each form sends a `requestId`, so a second click records nothing.
- A cash refund leaves **today's** drawer (`return_refund` movement), even when the refund is dated earlier; a seller
  follows the usual drawer limit (200 DH). Card, transfer and cheque refunds do not touch the drawer.
- Where it shows: P&L summary (`refunds`) and its detail (`repair_refund` lines), dashboard KPIs and trend, the repairs
  report (`grossRevenue`, `refunds`, net `revenue` and `profit`, per technician), the Refunds page (type `repair`), and
  a printable refund receipt. Each refund records who processed it (`createdBy`).

**Reopening.** When the customer comes back with the same problem, a finished repair can be reopened: this creates a
new repair linked to it (`reopenedFromId`), for the same customer and device, free by default. A free reopened repair
can be completed at price 0; its costs count on the day it is completed. The original repair is unchanged.

**Deleting.** Only a repair with no money movement can be deleted: not paid (a paid one is refunded instead) and no
cost paid from the drawer (that one is cancelled instead). The server refuses the others with a clear message.

## Whole business (dashboard "Gains réels", profit reports)

| Figure | Definition |
|---|---|
| Revenue | Net sales + realized repair revenue |
| Cost of goods | Cost of goods sold (products and devices sold) |
| Repair costs | Parts + technician/external + other direct costs of the realized repairs |
| **Gross profit** | Revenue − cost of goods − repair costs = sales gross profit + repair profit |
| Direct expenses | Business expenses only (Expenses page, by expense date) |
| **Net profit** | Gross profit − direct expenses |
| Margin | Net profit ÷ revenue |

The dashboard's sales KPI ("Ventes du jour") stays sales only. Repair revenue and profit have their own figures and
are included in the profit KPI, the profit/trend chart, the store breakdown, the sales report's profit block and the
repairs report. Every period selector (today, week, month, custom range) uses these definitions.

## What is not modelled

- Depreciation, accruals and stock write-downs: net profit is cash-basis for expenses (by expense date) and
  realization-basis for repairs, not a full accrual accounting.
- TVA is excluded from the profit figures only to the extent it is excluded from the prices entered.

## Business expenses (Expenses page)

- Categories: rent, salaries, utilities, telecom, transport, supplies, advertising, premises upkeep, fees, taxes, other.
- Counted in **direct expenses** on the date of the expense (not the date it was entered). Deleted expenses are kept
  (soft delete) but excluded everywhere.
- **Not** for stock purchases (supplier orders: their cost is counted when the goods are sold) or repair costs (entered
  on the repair): counting them here too would deduct them twice. The form says so.
- Cash expenses take the money out of the store's cash drawer (cash out, "Dépense - …"). Changing the amount or the
  payment method, or deleting, records the reversal (cash in, "Annulation dépense - …"). Card and bank transfer do
  not touch the drawer. Manual drawer withdrawals are movements of cash, not expenses.
- Duplicates: each form submission carries an idempotency key (a resent form creates one expense), and an expense with
  the same day, amount and description needs an explicit confirmation.
- Managers only: cashiers and viewers cannot see or change expenses.

## Supplier invoices and payments

| Figure | Definition |
|---|---|
| Invoice total | Σ lines (quantity × unit purchase price) − discount + VAT (rate × (subtotal − discount)) + additional charges |
| Amount paid | Sum of the invoice's payments that are not voided |
| **Remaining balance** | **Invoice total − amount paid** (a payment can never exceed it) |
| Payment status | Unpaid (nothing paid) · Partially paid · Paid (remaining 0) · Overdue (confirmed, remaining > 0, due date passed) |
| Supplier balance (what you owe) | Remaining of confirmed invoices + remaining of submitted purchase orders that have no invoice |

- **Draft** invoices owe nothing and move nothing. **Confirming** makes the invoice owed; only then can it be paid and its
  goods received. **Cancelling** keeps the invoice in the history and removes it from the balance; it is refused while
  goods are received or payments remain (void them first).
- **Cash**: a cash payment takes the money out of the store's drawer once (`cash_out`, "Paiement fournisseur - FF-…").
  Card, bank transfer and cheque do not touch the drawer. An unpaid invoice never moves cash. A payment is never deleted:
  voiding it keeps the record and, for cash, puts the money back (`cash_in`, "Annulation paiement fournisseur - FF-…").
- **Stock**: each line keeps its received quantity; receiving adds at most what is still open (a "purchase" movement)
  and sets the product's cost price to the invoice price, so receiving twice or editing the invoice never adds stock
  twice. A line without a product creates it (name, barcode, cost, selling price, category) when first received.
  An edit cannot remove a received line or bring its quantity below what was received, nor bring the total below what
  was paid.
- **Profit**: stock purchases are not business expenses. Their cost is counted in the cost of goods sold when the goods
  are sold, so supplier invoices and their payments never change Direct expenses or net profit directly.
- **From a purchase order**: the invoice takes over the order's debt and its earlier payments (copied as "paid on the
  order", without a new drawer movement); the order can no longer be paid directly and its goods stay received on the
  order. Cancelling the invoice gives the debt back to the order. The same purchase is therefore counted once in the
  supplier balance, the statement, the dashboard and the suppliers report.
- **Account statement** (per supplier): every invoice and non-invoiced order (purchase) and every payment, oldest first,
  with a running balance, an opening balance for the chosen period, totals and overdue invoices; printable and as PDF.

## Returns and refunds (Refunds page)

Customer returns (sales returns, `lib/sales.ts processReturn`):

- Every return line points to the sale line it comes from. It can be returned up to what was sold, never more. The
  check and the update happen in one step, so a double submit never refunds twice. A phone can be returned once,
  while it is still sold on that sale.
- The refund is capped at what the customer paid for the returned quantity. The server works this out itself and
  never takes it from the request.
- Revenue drops by the refund. A resellable item goes back into stock, and its cost comes off the cost of goods sold.
- A damaged product does not go back into stock. It is recorded coming back, then written off (a `damage`
  movement), and its cost stays in the cost of goods sold, so the loss shows in the profit.
- A damaged phone goes back to inventory flagged defective in its notes, with its IMEI history kept. It is still
  stock, so its cost comes off the cost of goods sold.
- On a sale not fully paid, what is still owed on that sale goes down first; only the rest is given back, and never
  more than the money really received on it. Two items of 500 DH with 400 paid (600 owed): one item back leaves 100
  owed and gives no money. The return's total is the value credited, its amount paid is the money given back, and its
  note says how much debt was cancelled.
- A phone is refunded only on a sale that really contains it, not returned and not cancelled. Marking a phone as sold
  or returned by hand only corrects its status; it never allows a refund.
- The refund method is recorded on the return. Only a cash refund leaves the drawer.
- The original sale is never changed beyond its returned quantities and what is still owed on it. A sale with returns can no longer be
  cancelled, because cancelling would refund it a second time.

Supplier returns (purchase returns, `lib/supplierReturns.ts`):

- Every return is linked to the order or invoice the goods came from. A line can be returned up to what was
  received, minus what was already returned, and no more than what is in stock. Phones are returned one by one, by
  IMEI.
- The return is valued at the original purchase cost.
- Products leave the stock (a `return` movement). Devices are marked returned to the supplier: they leave stock and
  can no longer be sold, but their record stays.
- There is no income and no expense. Stock was never a cost, so the return only lowers the inventory value and what
  is owed to the supplier. On the P&L it shows as a stock movement with no profit impact.
- The supplier balance drops by the return's value. Money the supplier refunds and replacement goods it sends bring
  the balance back up. A credit note is that same reduction on paper.
- "Pending" is the return's value minus refunds, credit notes and replacements: what the supplier still owes.
- A cash refund from the supplier goes into the drawer. Replacement goods come back into stock at the same cost; a
  replacement phone is a new device with its own IMEI.
- Nothing is deleted. A return entered by mistake can be cancelled only while nothing has been settled on it: its
  goods come back into stock and it stays in the history. An order with returns cannot be deleted.
