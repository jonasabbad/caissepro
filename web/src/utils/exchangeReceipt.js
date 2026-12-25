import { dt } from '@/i18n';
import { formatCurrency } from '@/utils/format';
import { saleWarranty } from '@/utils/warranty';

/**
 * Receipt props (ReceiptModal / printReceipt, utils/receipt.js) for an exchange: the replacement items as the lines,
 * what came back and how the difference was settled as extra lines. Every text is escaped by the receipt template.
 */
export function exchangeReceiptProps(e) {
  const m = (v) => formatCurrency(v);
  const extraLines = [dt('doc.exchange.original', { number: e.original?.transactionNumber || '' })];
  for (const i of e.returned?.items || []) {
    extraLines.push(dt('doc.exchange.returnedLine', { qty: i.quantity, name: i.productName, amount: m(i.totalPrice) }));
  }
  extraLines.push(dt('doc.exchange.reason', { reason: dt(`doc.exchange.reasons.${e.reason}`) + (e.reasonNote ? ` — ${e.reasonNote}` : '') }));
  if (e.discountAmount > 0) extraLines.push(dt('doc.exchange.discount', { amount: m(e.discountAmount) }));
  extraLines.push(dt('doc.exchange.credit', { amount: m(e.returnedValue) }));
  if (e.balance > 0) extraLines.push(dt('doc.exchange.collected', { amount: m(e.balance), method: methodText(e.settlementMethod) }));
  else if (e.balance < 0) extraLines.push(dt('doc.exchange.refunded', { amount: m(-e.balance), method: methodText(e.settlementMethod) }));
  else extraLines.push(dt('doc.exchange.even'));
  const sale = e.sale || { items: [], subtotal: 0, taxAmount: 0, discountAmount: 0, totalAmount: 0 };
  return {
    transactionNumber: e.exchangeNumber,
    date: e.createdAt,
    title: dt('doc.exchange.title'),
    docLabel: dt('doc.exchange.docLabel'),
    // The replacements' own warranty, counted from the day of the exchange.
    items: sale.items.map((i) => ({ id: i.id, name: i.productName, retailPrice: i.unitPrice, quantity: i.quantity, total: i.totalPrice, warranty: saleWarranty(i) })),
    subtotal: sale.subtotal,
    tax: sale.taxAmount,
    total: sale.totalAmount,
    amountPaid: 0,
    change: 0,
    paymentMethod: 'cash',
    hidePayment: true,
    extraLines,
    customerName: e.customer ? `${e.customer.firstName} ${e.customer.lastName || ''}`.trim() : undefined,
    storeName: e.store?.name || 'CaissePro',
    cashierName: e.user ? `${e.user.firstName} ${e.user.lastName || ''}`.trim() : undefined,
    footerNote: dt('doc.exchange.footer'),
  };
}

const methodText = (method) =>
  String(method || '')
    .split('+')
    .filter(Boolean)
    .map((x) => dt(`doc.methods.${x}`))
    .join(' + ');
