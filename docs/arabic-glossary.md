# Arabic terminology

One Arabic term per concept across the interface (`web/src/i18n/ar`). Moroccan business usage, in clear Modern
Standard Arabic. Brand names, model names, IMEI, ICE, RIB, SKU codes and amounts in DH stay in Latin script.

| Concept | Arabic | Not |
|---|---|---|
| Point of sale (POS screen) | نقطة البيع | الكاشير، الصندوق |
| Cash drawer (money) | الصندوق | رصيد الصندوق |
| Cash drawer (hardware) | درج النقود | |
| Customer / customers | الزبون / الزبناء | العميل / العملاء |
| Walk-in customer | زبون عابر | |
| Supplier / supplier orders | المورد / طلبيات الموردين | |
| Price · cost price · selling price | السعر · سعر الشراء · سعر البيع | الثمن، الأثمنة |
| Revenue (dashboards, reports) | الإيرادات | رقم المعاملات |
| Turnover (tax: flat-rate tax, VAT) | رقم المعاملات | |
| Gross profit · net profit · margin | الربح الإجمالي · الربح الصافي · الهامش | الهامش الإجمالي (for profit) |
| Cost of goods sold | تكلفة البضائع المباعة | |
| Expenses (Expenses page) | المصاريف / مصروف | |
| Repair costs (on a repair) | تكاليف الإصلاح / تكلفة | مصروف |
| Money in / out of the drawer | المبالغ الداخلة / الخارجة | المداخيل / المصاريف |
| Refund (money back) | استرداد · ردّ المبلغ | استرجاع، إرجاع |
| Product return · returned item | إرجاع · المنتج المرتجع | المُرجع (reads like المرجع, the reference) |
| Trade-in | استبدال جهاز · استبدال | استرجاع |
| Replacement item (exchange, supplier) | منتج بديل | استبدال (that is trade-in) |
| Product exchange (swap at the till) | تبديل منتج · تبديل | استبدال (that is trade-in) |
| Faulty / damaged item | سلع متضررة · منتج متضرر · جهاز متضرر | معيب، معيوب، معطّل، تالف (alone) |
| Write-off (declared a loss) | تسجيل كخسارة · مسجّل كخسارة | شطب، إتلاف |
| Faulty item set aside (not for sale) | موضوع جانباً | الحجر، مخزون المعيب |
| Credit sale / pay by credit | بيع بالدين / بالدين | كريدي، آجل |
| Debt payment | تسديد دين | |
| Customer who owes money | زبون عليه دين · ديون الزبناء | مستحقات الزبناء (reads as owed to them) |
| Already (done, paid, sold) | من قبل · تم … من قبل | مسبقاً ("paid in advance") |
| Payment · payment method | الدفع · طريقة الدفع | الأداء، وسيلة الدفع |
| Sales receipt · repair ticket | الوصل · تذكرة الإصلاح | التذكرة (for a receipt) |
| Deposit (reservation) | العربون | |
| Bank transfer · bank card | تحويل بنكي · بطاقة بنكية | تحويل، بطاقة |
| Barcode | الباركود | الرمز الشريطي |
| Brand | العلامة التجارية | الماركة، العلامة |
| Technician | التقني | المصلح |
| Manager · super admin | المدير · المشرف العام | المسير |
| First name · last name | الاسم الشخصي · الاسم العائلي | الاسم الأول، النسب |
| Excl. VAT · incl. VAT | دون احتساب الضريبة · شامل الضريبة | |
| Standalone invoice | فاتورة مستقلة | فاتورة حرة |
| Label template · variant | القالب · قالب خاص | نسخة |
| Signing in as another account (support) | الدخول بالنيابة | انتحال الهوية |

Notes

- Do not describe positions as "right"/"left" in Arabic text: the layout is mirrored. Say "المجاورة" (adjacent).
- Stored values (movement reasons, clothing colours and sizes, category names) are kept in French in the database and
  translated when displayed.

# English wording

Plain shop English, US spelling (color, check, catalog).

| Concept | English | Not |
|---|---|---|
| Item returned broken | Faulty item · set aside | Defective stock, quarantined |
| Declared a loss | Write off · written off | Declared lost |
| Item given in an exchange | Replacement item | Replacement (alone) |
| Item the customer returns | Returned item | Item brought back |
| Legacy `exchange` transaction type | Trade-in | Exchange (that is the product swap) |
| Money owed by customers | Owed by customers · customers who owe you | Receivables |
| Repair given back | Handed over | Delivered |
