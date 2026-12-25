<script setup>
import { useMoney } from '@/composables/useMoney';
const money = useMoney();
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { focusForScan } from '@/utils/scanFocus';
import { useI18n } from 'vue-i18n';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import {
  ArrowsRightLeftIcon,
  ArrowUturnLeftIcon,
  BoltIcon,
  BookmarkIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
  EyeIcon,
  LockClosedIcon,
  MagnifyingGlassIcon,
  MinusIcon,
  PlusIcon,
  ShieldCheckIcon,
  ShoppingCartIcon,
  TrashIcon,
  UserIcon,
  ViewfinderCircleIcon,
  XMarkIcon,
} from '@heroicons/vue/24/outline';
import { useCartStore } from '@/stores/cart';
import { useAuthStore } from '@/stores/auth';
import { authApi } from '@/api/auth';
import { settingsApi } from '@/api/misc';
import { employeesApi } from '@/api/employees';
import { customersApi } from '@/api/customers';
import { productsApi, brandsApi } from '@/api/products';
import ProductImage from '@/components/products/ProductImage.vue';
import { intlLocale } from '@/i18n';
import { useBarcodeScanner } from '@/composables/useBarcodeScanner';
import { PAYMENT_METHODS, SALE_TYPES, paymentMethod as methodInfo } from '@/config/saleOptions';
import { soldUnitsApi, formatImei } from '@/api/soldUnits';
import { transactionsApi } from '@/api/transactions';
import { checkoutApi } from '@/api/checkout';
import { repairsApi } from '@/api/repairs';
import { formatCurrency, hasManagerRole } from '@/utils/format';
import ReceiptModal from '@/components/pos/ReceiptModal.vue';
import ProductDetailsModal from '@/components/pos/ProductDetailsModal.vue';
import PackChoiceModal from '@/components/pos/PackChoiceModal.vue';
import UnitSelectionModal from '@/components/pos/UnitSelectionModal.vue';
import { can } from '@/utils/permissions';
import ReturnModal from '@/components/pos/ReturnModal.vue';
import { splitReturn } from '@/utils/returnSplit';
import TradeInModal from '@/components/pos/TradeInModal.vue';
import Toast from '@/components/ui/Toast.vue';
import Pagination from '@/components/ui/Pagination.vue';
import ScanButton from '@/components/scan/ScanButton.vue';
import PosProductCard from '@/components/pos/PosProductCard.vue';
import PosUnitCard from '@/components/pos/PosUnitCard.vue';
import CartLinePrice from '@/components/pos/CartLinePrice.vue';
import PosScanSheet from '@/components/pos/PosScanSheet.vue';
import { resolveScan, scannedLineId } from '@/utils/posScan';
import { cashSuggestions, parseAmount, round2, settlePayment } from '@/utils/payment';
import { usePhoneScanHandler } from '@/composables/usePhoneScanner';
import { useRoute, useRouter } from 'vue-router';
import { cartWarranty, warrantyFields, warrantyLength, withSaleWarranties } from '@/utils/warranty';

/** Keystrokes closer than this (ms) are treated as a barcode scanner, not a person typing. */
const SCAN_KEY_INTERVAL = 60;

const { t, locale } = useI18n();
const cart = useCartStore();
const auth = useAuthStore();
// Exchanges follow the right to take returns at the till.
const canExchange = computed(() => can(auth.currentUser, 'refunds', 'create'));
const queryClient = useQueryClient();

const DASHBOARD_KEYS = ['dashboard-kpis', 'dashboard-sales-trend', 'dashboard-top-products', 'dashboard-recent-transactions'];
const invalidate = (...keys) => [...keys, ...DASHBOARD_KEYS].forEach((k) => queryClient.invalidateQueries({ queryKey: [k] }));

onMounted(async () => {
  try {
    const res = await authApi.getProfile();
    if (res.success && res.data?.user) {
      auth.updateUser(res.data.user);
      cart.setApplyTva(res.data.user.applyTva ?? false);
    }
  } catch {
    if (auth.currentUser?.applyTva !== undefined) cart.setApplyTva(auth.currentUser.applyTva);
  }
});

// ── Sellers ──
const storeId = computed(() => auth.currentUser?.currentStoreId ?? null);
watch(storeId, () => cart.setSelectedEmployee(null));
const { data: sellable, refetch: refetchSellable } = useQuery({
  queryKey: ['employees', 'sellable', storeId],
  queryFn: () => employeesApi.getSellable(),
});
const sellers = computed(() => sellable.value?.employees ?? []);
const hasSellers = computed(() => sellers.value.length > 0);
const isManager = computed(() => hasManagerRole(auth.currentUser?.roles));
const sellerRequired = computed(() => isManager.value && hasSellers.value);
watch(
  sellable,
  (data) => {
    if (!data) return;
    if (!isManager.value) {
      cart.setSelectedEmployee(null);
      return;
    }
    const current = cart.selectedEmployeeId;
    if (current && !data.employees.some((e) => e.id === current)) cart.setSelectedEmployee(null);
    if (!cart.selectedEmployeeId && data.selfEmployeeId) cart.setSelectedEmployee(data.selfEmployeeId);
  },
  { immediate: true },
);
const sellerError = ref('');
function onSellerChange(e) {
  const id = e.target.value;
  cart.setSelectedEmployee(id || null);
  if (id) sellerError.value = '';
}

// ── Screen state ──
const search = ref('');
const showPayment = ref(false);
// Money received, by method: the first row is the main method (left empty = the exact amount still due), the others
// are extra methods. Arithmetic in utils/payment.js.
const payRows = ref([{ method: 'cash', amount: '', reference: '' }]);
const giveGapAsDiscount = ref(false); // a direct sale / trade-in paid short: the gap becomes a discount (explicit)
const saleType = ref('sale'); // sale | credit | reservation
const processing = ref(false);
const paymentError = ref('');
const showReceipt = ref(false);
const lastTransactionNumber = ref('');
const showCustomerModal = ref(false);
const customer = ref(null);
const customerSearch = ref('');
const showNewCustomer = ref(false);
const newCustomer = ref({ firstName: '', lastName: '', phone: '' });
const toast = ref({ show: false, message: '', type: 'error' });
const notify = (message, type = 'error') => (toast.value = { show: true, message, type });

const { data: tenantSettings } = useQuery({ queryKey: ['tenant-settings'], queryFn: () => settingsApi.getTenantSettings(), staleTime: 300_000 });
const autoPrint = computed(() => tenantSettings.value?.settings?.printingSettings?.autoPrintReceipt === true);

// Quick (compact cards, "−" on the card) or Detailed (photo, specs, details window): remembered on this device.
const VIEW_MODE_KEY = 'pos_view_mode';
const detailedMode = ref(
  (() => {
    try {
      return localStorage.getItem(VIEW_MODE_KEY) !== 'quick';
    } catch {
      return true;
    }
  })(),
);
const showDetails = ref(false);
const showPack = ref(false);
const packProduct = ref(null);
const detailsItem = ref(null);
const scanError = ref('');
const unknownCode = ref('');
const searching = ref(false);
let lastKeyAt = 0;
let fastKeys = 0;
let scanTimer = null;

function onSearchInput() {
  const now = Date.now();
  fastKeys = now - lastKeyAt < SCAN_KEY_INTERVAL ? fastKeys + 1 : 1;
  lastKeyAt = now;
  if (fastKeys >= 4) {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      if (Date.now() - lastKeyAt >= 100 && search.value.trim().length >= 4 && !searching.value) lookup();
    }, 150);
  }
}
function onSearchPaste() {
  if (scanTimer) clearTimeout(scanTimer);
  scanTimer = setTimeout(() => {
    if (search.value.trim().length >= 4 && !searching.value) lookup();
  }, 100);
}

const showUnitPicker = ref(false);
const unitPickerProduct = ref(null);
const isPhoneSeller = computed(() => auth.activityType === 'phone_seller');

// Reserved-device flows
const showReservedChoice = ref(false);
const reservedChoiceUnit = ref(null);
const showReservedWarning = ref(false);
const reservedWarningUnit = ref(null);
const showCompleteReservation = ref(false);
const completeUnit = ref(null);
const completeAmount = ref(0);
const completeMethod = ref('cash');
const completing = ref(false);
const completeError = ref('');

const showReturnModal = ref(false);
const returning = ref(false);
const returnError = ref('');
const showTradeIn = ref(false);

const receipt = ref({ items: [], subtotal: 0, tax: 0, total: 0, amountPaid: 0, change: 0, paymentMethod: 'cash' });

// ── Data ──
const { data: customersData } = useQuery({
  queryKey: ['customers-for-pos', customerSearch],
  queryFn: () => customersApi.getAll({ query: customerSearch.value, limit: 10 }),
});
const customers = computed(() => customersData.value?.customers || []);
// ── Catalogue: paged on the server, so search and category filters always cover every product ──
const PAGE_SIZES = [20, 40, 60];
const savedPageSize = (() => {
  try {
    return Number(localStorage.getItem('pos_page_size'));
  } catch {
    return 0;
  }
})();
const pageSize = ref(PAGE_SIZES.includes(savedPageSize) ? savedPageSize : 20);
watch(pageSize, (n) => {
  try {
    localStorage.setItem('pos_page_size', String(n));
  } catch {
    /* private mode: the default is used next time */
  }
});
const page = ref(1);
const categoryFilter = ref('');
// A brand id, "none" (products without a brand), or '' (all brands).
const brandFilter = ref('');
const { data: brandData } = useQuery({ queryKey: ['brands'], queryFn: () => brandsApi.getAll(), staleTime: 60_000 });
// Brands that have something to sell: products, or (phone shops) devices in stock of the same name.
const sameBrand = (a, b) => String(a || '').trim().localeCompare(String(b || '').trim(), undefined, { sensitivity: 'base' }) === 0;
const posBrands = computed(() => (brandData.value?.brands || []).filter((b) => b.productCount > 0 || (inventoryUnits.value || []).some((u) => sameBrand(u.brand, b.name))));
// The search box also drives device and return searches; the product query follows it after a short pause.
const productQuery = ref('');
let productQueryTimer = null;
watch(search, (v) => {
  clearTimeout(productQueryTimer);
  const q = v.trim().length >= 2 ? v.trim() : '';
  productQueryTimer = setTimeout(() => (productQuery.value = q), q ? 250 : 0);
});
watch([productQuery, categoryFilter, brandFilter, pageSize], () => (page.value = 1));
const productParams = computed(() => ({
  sort: 'pos',
  page: page.value,
  limit: pageSize.value,
  query: productQuery.value || undefined,
  categoryId: categoryFilter.value || undefined,
  brandId: brandFilter.value || undefined,
}));
const {
  data: productsData,
  isLoading: productsLoading,
  isFetching: productsFetching,
} = useQuery({ queryKey: ['pos-products', productParams], queryFn: () => productsApi.getAll(productParams.value), placeholderData: keepPreviousData });
const products = computed(() => productsData.value?.products || []);
const productMeta = computed(() => productsData.value?.meta || { total: 0, totalPages: 0 });
// Stock sold elsewhere can shrink the list: never stay on a page that no longer exists.
watch(productMeta, (m) => {
  if (m.totalPages && page.value > m.totalPages) page.value = m.totalPages;
});
const { data: categoryCounts } = useQuery({ queryKey: ['pos-products', 'category-counts'], queryFn: () => productsApi.getCategoryCounts(), staleTime: 60_000 });
const productGrid = ref(null);
watch(page, () => productGrid.value?.scrollTo({ top: 0 }));
const { data: inventoryUnits, isLoading: unitsLoading, suspense: unitsReady } = useQuery({
  queryKey: ['pos-inventory-units'],
  queryFn: () => soldUnitsApi.getInventory(),
  enabled: computed(() => isPhoneSeller.value && !cart.isReturnMode),
});
const { data: soldUnitsData, isLoading: soldUnitsLoading } = useQuery({
  queryKey: ['pos-sold-units', search],
  queryFn: () => soldUnitsApi.getSoldItems({ query: search.value, limit: 50 }),
  enabled: computed(() => isPhoneSeller.value && cart.isReturnMode),
});
const { data: soldItemsData, isLoading: soldItemsLoading } = useQuery({
  queryKey: ['pos-sold-items', search],
  queryFn: () => transactionsApi.getSoldItems({ query: search.value, limit: 50 }),
  enabled: computed(() => cart.isReturnMode),
});
const soldUnits = computed(() => soldUnitsData.value?.units || []);
const soldItems = computed(() => soldItemsData.value?.items || []);
// Repair count per device (badges): only the counts, not every repair.
const { data: repairCounts } = useQuery({ queryKey: ['pos-repair-counts'], queryFn: () => repairsApi.countsByUnit(), enabled: isPhoneSeller });
const repairsByUnit = computed(() => new Map(Object.entries(repairCounts.value || {})));

// Category chips: categories that have products (whole catalogue), in catalogue order.
const posCategories = computed(() => categoryCounts.value?.categories ?? []);
const filteredProducts = products;
/** Pieces of each catalogue product already in the cart (pack lines included), for the badge on its card. */
const inCart = computed(() => {
  const m = new Map();
  for (const i of cart.items) if (!i.soldUnit) m.set(i.realProductId ?? i.productId, (m.get(i.realProductId ?? i.productId) || 0) + i.quantity);
  return m;
});
/** Pieces on the line sold by the piece: what "−" on a quick card lowers (boxes are changed in the cart). */
const singlesInCart = (p) => cart.items.find((i) => i.productId === p.id && !i.soldUnit)?.quantity ?? 0;
const unitInCart = (u) => cart.items.some((i) => i.soldUnitId === u.id);
const filteredUnits = computed(() => {
  if (!inventoryUnits.value) return [];
  if (!search.value || search.value.length < 2) return inventoryUnits.value;
  const q = search.value.toLowerCase();
  return inventoryUnits.value.filter(
    (u) =>
      u.brand.toLowerCase().includes(q) ||
      u.model.toLowerCase().includes(q) ||
      u.imei?.toLowerCase().includes(q) ||
      u.serialNumber?.toLowerCase().includes(q) ||
      u.ref?.toLowerCase().includes(q),
  );
});
// The devices shown under the products: those of the chosen brand (by name), none for "No brand". A scan or a search
// still finds any device (filteredUnits).
const listedUnits = computed(() => {
  if (!brandFilter.value) return filteredUnits.value;
  if (brandFilter.value === 'none') return [];
  const name = (brandData.value?.brands || []).find((b) => b.id === brandFilter.value)?.name;
  return filteredUnits.value.filter((u) => sameBrand(u.brand, name));
});
// Devices in stock are listed under the products, with their own pages.
const unitPage = ref(1);
const unitPages = computed(() => Math.max(1, Math.ceil(listedUnits.value.length / pageSize.value)));
watch([search, pageSize, brandFilter], () => (unitPage.value = 1));
watch(unitPages, (n) => unitPage.value > n && (unitPage.value = n));
const pagedUnits = computed(() => listedUnits.value.slice((unitPage.value - 1) * pageSize.value, unitPage.value * pageSize.value));
// Two lists on screen: each one keeps its pager under its own cards; one list: the products pager stays in the footer.
const showUnits = computed(() => isPhoneSeller.value && !cart.isReturnMode && pagedUnits.value.length > 0);
const unitsSection = ref(null);
function goUnitPage(p) {
  unitPage.value = p;
  nextTick(() => unitsSection.value?.scrollIntoView({ block: 'start' }));
}
const cartOnlyDevices = computed(() => cart.items.length > 0 && cart.items.every((i) => i.soldUnit !== undefined));
// Everything the grid shows is loaded (a scanned code waits for it: devices are found in the list in stock).
const dataLoading = computed(
  () => productsLoading.value || (isPhoneSeller.value && (unitsLoading.value || soldUnitsLoading.value)) || (cart.isReturnMode && soldItemsLoading.value),
);
// Devices in stock still coming: the products are shown meanwhile (the device list is the larger one).
const unitsPending = computed(() => isPhoneSeller.value && !cart.isReturnMode && unitsLoading.value);
const gridLoading = computed(() => (cart.isReturnMode ? dataLoading.value : productsLoading.value || (unitsPending.value && !filteredProducts.value.length)));

// ── Adding devices ──
function selectUnit(u) {
  if (u.reservedAt && u.reservedByCustomerId) {
    if (customer.value?.id === u.reservedByCustomerId) openCompleteReservation(u);
    else if (customer.value) {
      reservedWarningUnit.value = u;
      showReservedWarning.value = true;
    } else {
      reservedChoiceUnit.value = u;
      showReservedChoice.value = true;
    }
    return;
  }
  addUnitToCart(u);
}
function openCompleteReservation(u) {
  completeUnit.value = u;
  completeAmount.value = (Number(u.salePrice) || 0) - (Number(u.reservationDeposit) || 0);
  completeMethod.value = 'cash';
  completeError.value = '';
  showCompleteReservation.value = true;
}
function choiceComplete() {
  if (reservedChoiceUnit.value) openCompleteReservation(reservedChoiceUnit.value);
  closeReservedChoice();
}
function choiceSellOther() {
  if (reservedChoiceUnit.value) {
    reservedWarningUnit.value = reservedChoiceUnit.value;
    showReservedWarning.value = true;
  }
  closeReservedChoice();
}
function closeReservedChoice() {
  showReservedChoice.value = false;
  reservedChoiceUnit.value = null;
}
function addUnitToCart(u) {
  cart.addItem(
    {
      id: `unit-${u.id}`,
      name: `${u.brand} ${u.model}`,
      sku: u.imei || u.serialNumber || u.id,
      barcode: u.imei,
      retailPrice: Number(u.salePrice),
      costPrice: Number(u.purchasePrice) + Number(u.repairCost || 0),
      stockQuantity: 1,
      variants: { brand: u.brand, model: u.model, storage: u.storage || '', color: u.color || '' },
      ...warrantyFields(u),
    },
    1,
    { id: u.id, imei: u.imei, serialNumber: u.serialNumber, condition: u.condition },
  );
}
function confirmReservedWarning() {
  if (reservedWarningUnit.value) addUnitToCart(reservedWarningUnit.value);
  closeReservedWarning();
}
function closeReservedWarning() {
  showReservedWarning.value = false;
  reservedWarningUnit.value = null;
}
async function confirmCompleteReservation() {
  if (!completeUnit.value?.reservationTransactionId) {
    completeError.value = t('pos.reservationNotFound');
    return;
  }
  if (completeAmount.value <= 0) {
    completeError.value = t('pos.invalidAmount');
    return;
  }
  completing.value = true;
  completeError.value = '';
  try {
    await transactionsApi.addPayment(completeUnit.value.reservationTransactionId, { method: completeMethod.value, amount: completeAmount.value });
    showCompleteReservation.value = false;
    completeUnit.value = null;
    invalidate('pos-inventory-units', 'transactions');
    notify(t('pos.reservationCompleted'), 'success');
  } catch (e) {
    completeError.value = e.response?.data?.message || t('pos.paymentError');
  } finally {
    completing.value = false;
  }
}
function closeCompleteReservation() {
  showCompleteReservation.value = false;
  completeUnit.value = null;
  completeError.value = '';
}

// ── Customers ──
function chooseCustomer(c) {
  const pending = pendingSaleOption.value;
  customer.value = c;
  cart.setCustomer(c.id);
  closeCustomerModal();
  // A sale option that needed a customer is applied once one is chosen.
  if (pending) chooseSaleOption(pending);
}
function clearCustomer() {
  customer.value = null;
  cart.setCustomer(null);
}
function closeCustomerModal() {
  pendingSaleOption.value = null;
  showCustomerModal.value = false;
  showNewCustomer.value = false;
  newCustomer.value = { firstName: '', lastName: '', phone: '' };
}
const createCustomer = useMutation({
  mutationFn: (payload) => customersApi.create(payload),
  onSuccess: (c) => {
    queryClient.invalidateQueries({ queryKey: ['customers-for-pos'] });
    chooseCustomer(c);
  },
});
function submitNewCustomer() {
  const f = newCustomer.value;
  if (!f.firstName.trim()) return;
  createCustomer.mutate({ firstName: f.firstName.trim(), lastName: f.lastName.trim() || '', phone: f.phone.trim() || undefined });
}

// ── Adding products ──
const isCatalogDevice = (p) => p.variants?.brand && p.variants?.model;
const productSnapshot = (p) => ({
  id: p.id,
  name: p.name,
  sku: p.sku,
  barcode: p.barcode,
  retailPrice: Number(p.retailPrice),
  costPrice: Number(p.costPrice),
  stockQuantity: p.stockQuantity,
  variants: p.variants,
  packSize: p.packSize,
  packCostPrice: p.packCostPrice,
  packRetailPrice: p.packRetailPrice,
  imageUrl: p.imageUrl,
  ...warrantyFields(p),
});
function selectProduct(p) {
  if (!(isPhoneSeller.value && isCatalogDevice(p)) && !cart.isReturnMode && Number(p.stockQuantity) - (inCart.value.get(p.id) || 0) <= 0) {
    scanError.value = Number(p.stockQuantity) <= 0 ? `${p.name} — ${t('pos.outOfStockLong')}` : t('pos.noStockLeft', { name: p.name });
    return;
  }
  if (isPhoneSeller.value && isCatalogDevice(p)) {
    unitPickerProduct.value = p;
    showUnitPicker.value = true;
    return;
  }
  if (Number(p.packSize) > 1 && !cart.isReturnMode) {
    packProduct.value = p;
    showPack.value = true;
    return;
  }
  cart.addItem(productSnapshot(p));
}
const packUnitsInCart = computed(() => {
  const p = packProduct.value;
  return p ? cart.items.filter((i) => !i.soldUnit && (i.realProductId ?? i.productId) === p.id).reduce((s, i) => s + i.quantity, 0) : 0;
});
function closePack() {
  showPack.value = false;
  packProduct.value = null;
}
function packChooseUnit() {
  const p = packProduct.value;
  if (p) {
    cart.addItem(productSnapshot(p));
    sayAddedInSheet(p.name, cart.items.find((i) => i.productId === p.id));
  }
  closePack();
}
function packChooseBox() {
  const p = packProduct.value;
  if (p && !cart.addPackItem(productSnapshot(p))) {
    scanError.value = t('pos.packStockShort', { name: p.name });
    if (showScanSheet.value) sayScan('error', scanError.value);
  } else if (p) sayAddedInSheet(p.name, cart.items.find((i) => i.productId === `pack-${p.id}`));
  closePack();
}
/** After a choice made in a dialog (piece or box, which phone), the phone cashier shows the line it went into. */
function sayAddedInSheet(name, line) {
  if (!showScanSheet.value || !line) return;
  const n = line.saleMode === 'pack' ? line.quantity / (line.packSize || 1) : line.quantity;
  sayScan('success', t('pos.scanSheet.added', { name, n }), line.productId);
}
function onUnitPicked(u) {
  const p = unitPickerProduct.value;
  if (!p) return;
  cart.addItem(
    {
      id: `unit-${u.id}`,
      name: p.name,
      sku: u.imei || u.serialNumber || p.sku,
      barcode: u.imei || p.barcode,
      retailPrice: Number(u.salePrice),
      costPrice: Number(u.purchasePrice) + Number(u.repairCost || 0),
      stockQuantity: 1,
      variants: p.variants,
    },
    1,
    { id: u.id, imei: u.imei, serialNumber: u.serialNumber, condition: u.condition },
  );
  sayAddedInSheet(p.name, cart.items.find((i) => i.productId === `unit-${u.id}`));
  closeUnitPicker();
}
function closeUnitPicker() {
  showUnitPicker.value = false;
  unitPickerProduct.value = null;
}

/**
 * Enter / scanner: exact device REF/IMEI/serial first, then the product search (exact SKU/barcode wins).
 * An exact code goes straight into the cart. A typed, partial search takes the first card shown: added at once in Quick
 * mode, its details opened first in Detailed mode.
 */
async function lookup() {
  if (searching.value || showPack.value) return;
  const q = search.value.trim();
  if (!q) return;
  searching.value = true;
  scanError.value = '';
  unknownCode.value = '';
  if (scanTimer) {
    clearTimeout(scanTimer);
    scanTimer = null;
  }
  try {
    // The page shows products before the device list arrives: a code typed or scanned that early waits for it.
    if (unitsPending.value) await unitsReady().catch(() => undefined);
    if (isPhoneSeller.value && inventoryUnits.value) {
      const lq = q.toLowerCase();
      const unit = inventoryUnits.value.find((u) => u.ref?.toLowerCase() === lq || u.imei?.toLowerCase() === lq || u.serialNumber?.toLowerCase() === lq);
      if (unit) {
        search.value = '';
        fastKeys = 0;
        selectUnit(unit);
        return;
      }
    }
    const found = (await productsApi.getAll({ query: q, limit: 10, sort: 'pos' })).products;
    if (!found?.length) {
      // No product, but devices on screen match what was typed (model, end of the IMEI): never sold without a look.
      const units = isPhoneSeller.value && !cart.isReturnMode && search.value.trim() === q && q.length >= 2 ? filteredUnits.value : [];
      if (units.length === 1) {
        search.value = '';
        fastKeys = 0;
        openDetails({ ...units[0], _isUnit: true });
        return;
      }
      if (units.length) {
        notify(t('pos.pickFromList'), 'info');
        return;
      }
      scanError.value = t('pos.noProductFor', { q });
      unknownCode.value = q;
      return;
    }
    const exact = found.find((x) => x.barcode === q || x.sku === q);
    const p = exact || found.find((x) => !categoryFilter.value || x.categoryId === categoryFilter.value) || found[0];
    search.value = '';
    fastKeys = 0;
    if (Number(p.packSize) > 1 && !cart.isReturnMode) {
      packProduct.value = p;
      showPack.value = true;
    } else if (detailedMode.value && !exact) {
      openDetails(p);
    } else selectProduct(p);
  } catch {
    scanError.value = t('pos.lookupError');
  } finally {
    searching.value = false;
  }
}
// ── Scanned codes (camera, phone scan sheet, paired phone, "Scan to identify" ?scan=…) ──
// A scanned code must match exactly (device REF / IMEI / serial, product barcode / SKU): an unknown code is reported,
// never replaced by the closest search result. Typing in the search box keeps the search.
const showScanSheet = ref(false);
const cartPanel = ref(null);
const scanFeedback = ref(null);
// `lineId`: the cart line a successful scan went into (the phone cashier keeps showing it while scanning on).
const sayScan = (type, text, lineId = null) => {
  scanFeedback.value = { type, text, at: Date.now(), lineId };
  if (type === 'error' && !showScanSheet.value) scanError.value = text;
};
async function findProductByCode(code) {
  try {
    return await productsApi.getByBarcode(code);
  } catch (e) {
    if (e?.response?.status === 404) return null;
    throw e;
  }
}
const qtyInCart = (productId) => cart.items.filter((i) => !i.soldUnit && (i.realProductId ?? i.productId) === productId).reduce((s, i) => s + i.quantity, 0);
/** Adds the product (or device) behind a scanned code, through the same steps as a tap on its card. */
async function addScannedCode(raw) {
  if (cart.isReturnMode) return;
  scanError.value = '';
  unknownCode.value = '';
  if (unitsPending.value) await unitsReady().catch(() => undefined);
  const res = await resolveScan(raw, { units: isPhoneSeller.value ? (inventoryUnits.value ?? []) : [], findByCode: findProductByCode });
  if (res.kind === 'invalid') return sayScan('error', t('pos.scanSheet.invalid', { code: res.code || '—' }));
  if (res.kind === 'error') return sayScan('error', t('pos.lookupError'));
  if (res.kind === 'unknown') {
    unknownCode.value = res.code;
    return sayScan('error', t('pos.scanSheet.unknown', { code: res.code }));
  }
  if (res.kind === 'unit') {
    const before = cart.items.length;
    selectUnit(res.unit);
    if (cart.items.length > before) {
      sayScan('success', t('pos.scanSheet.added', { name: `${res.unit.brand} ${res.unit.model}`, n: 1 }), scannedLineId(cart.items, { unitId: res.unit.id }));
    }
    return;
  }
  addPicked(res.product);
}
/** A product chosen in the scan sheet's search, or found by its code. */
function addPicked(p) {
  const before = qtyInCart(p.id);
  selectProduct(p);
  const after = qtyInCart(p.id);
  if (after > before) sayScan('success', t('pos.scanSheet.added', { name: p.name, n: after }), scannedLineId(cart.items, { productId: p.id }));
  else if (scanError.value) sayScan('error', scanError.value);
}
/** Checkout from the phone bar or the scan sheet; when something is missing (e.g. the seller), show the cart. */
function goCheckout() {
  showScanSheet.value = false;
  openPayment();
  if (!showPayment.value) nextTick(() => cartPanel.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}
usePhoneScanHandler((code) => onCameraScan(code));
function onCameraScan(code) {
  if (cart.isReturnMode) return;
  addScannedCode(code);
}
const route = useRoute();
const router = useRouter();
// ?cashier=1 (from CaissePro Scanner on a phone): open the phone cashier straight away. With from=scanner, the
// cashier offers the way back to the scanner mode (send scans to a computer).
const cashierFromScanner = ref(false);
function backToScanner() {
  showScanSheet.value = false;
  router.push({ path: '/scanner', query: { mode: 'send' } });
}
watch(
  () => route.query.cashier,
  (v) => {
    if (!v) return;
    cashierFromScanner.value = route.query.from === 'scanner';
    router.replace({ query: { ...route.query, cashier: undefined, from: undefined } });
    if (cart.isReturnMode) toggleReturnMode(); // a sale, not a return
    showScanSheet.value = true;
  },
  { immediate: true },
);
watch(
  () => [route.query.scan, dataLoading.value],
  ([code, loading]) => {
    if (typeof code !== 'string' || !code || loading) return;
    router.replace({ query: { ...route.query, scan: undefined } });
    onCameraScan(code);
  },
  { immediate: true },
);
// A scan while the search box is not focused (e.g. after clicking in the cart) still adds the product.
useBarcodeScanner((code) => {
  if (showPayment.value || showReceipt.value || cart.isReturnMode) return;
  search.value = code;
  lookup();
});

function openDetails(item) {
  detailsItem.value = item;
  showDetails.value = true;
}
function onDetailsAdd(item) {
  closeDetails();
  if (item._isUnit) selectUnit(item);
  else selectProduct(item);
}
function closeDetails() {
  showDetails.value = false;
  detailsItem.value = null;
}
// Written out in full: Tailwind reads the class names from the source.
const cardGrid = computed(() =>
  detailedMode.value
    ? 'grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4 2xl:grid-cols-5 2xl:gap-4'
    : 'grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6',
);
const searchInput = ref(null);
function setDetailedMode(v) {
  detailedMode.value = v;
  try {
    localStorage.setItem(VIEW_MODE_KEY, v ? 'detailed' : 'quick');
  } catch {
    /* private mode: Detailed next time */
  }
  // Ready to type or scan, except on a touch screen, where it would open the keyboard over the cards.
  nextTick(() => focusForScan(searchInput.value));
}

// ── Returns ──
function toggleReturnMode() {
  cart.setReturnMode(!cart.isReturnMode);
  search.value = '';
  customer.value = null;
}
function syncReturnCustomer() {
  if (cart.returnCustomer && !customer.value) {
    const [first, ...rest] = cart.returnCustomer.name.split(' ');
    customer.value = { id: cart.returnCustomer.id, firstName: first, lastName: rest.join(' ') || '' };
  }
}
function addReturnUnit(u) {
  if (!cart.isEmpty && cart.returnCustomer && u.customerId !== cart.returnCustomer.id) {
    notify(t('returnMode.differentCustomerError'));
    return;
  }
  const id = `return-unit-${u.id}`;
  const name = u.customer ? `${u.customer.firstName} ${u.customer.lastName || ''}`.trim() : undefined;
  const paid = Number(u.paidAmount || u.salePrice);
  cart.addReturnItem({
    productId: id,
    product: { id, name: `${u.brand} ${u.model}`, sku: u.imei || u.serialNumber || u.id, barcode: u.imei, retailPrice: paid, costPrice: Number(u.purchasePrice), stockQuantity: 1 },
    quantity: 1,
    unitPrice: paid,
    discount: 0,
    total: paid,
    profit: 0,
    soldUnitId: u.id,
    soldUnit: { id: u.id, imei: u.imei, serialNumber: u.serialNumber, condition: u.condition },
    originalTransactionId: u.transactionId || '',
    originalAmount: paid,
    saleRemaining: Number(u.saleRemaining) || 0,
    refundAmount: paid,
    originalCustomerId: u.customerId,
    originalCustomerName: name,
  });
  syncReturnCustomer();
}
function addReturnItem(it) {
  if (!cart.isEmpty && cart.returnCustomer && it.customerId !== cart.returnCustomer.id) {
    notify(t('returnMode.differentCustomerError'));
    return;
  }
  cart.addReturnItem({
    productId: `return-item-${it.transactionItemId}`,
    product: { id: it.productId, name: it.productName, sku: it.sku, retailPrice: it.unitPrice, costPrice: 0, stockQuantity: it.quantity },
    quantity: it.quantity,
    unitPrice: it.unitPrice,
    discount: 0,
    total: it.totalPrice,
    profit: 0,
    transactionItemId: it.transactionItemId,
    originalTransactionId: it.transactionId,
    originalAmount: it.totalPrice,
    saleRemaining: Number(it.saleRemaining) || 0,
    refundAmount: it.totalPrice,
    originalCustomerId: it.customerId,
    originalCustomerName: it.customerName,
  });
  syncReturnCustomer();
}
const returnSplit = computed(() => splitReturn(cart.items.map((i) => ({ saleId: i.originalTransactionId, owed: i.saleRemaining, refund: i.refundAmount ?? i.total }))));
function openReturnConfirm() {
  returnError.value = '';
  showReturnModal.value = true;
}
async function confirmReturn(refunds) {
  returning.value = true;
  returnError.value = '';
  try {
    const items = cart.items.map((i) => ({
      soldUnitId: i.soldUnitId,
      transactionItemId: i.transactionItemId,
      productId: i.soldUnitId ? undefined : i.product.id,
      productName: i.product.name,
      originalTransactionId: i.originalTransactionId || '',
      originalAmount: i.originalAmount || i.total,
      refundAmount: refunds[i.productId] ?? i.refundAmount ?? i.total,
      quantity: i.quantity,
    }));
    const { transaction: tx, refund } = await checkoutApi.processReturn({ items, customerId: customer.value?.id });
    lastTransactionNumber.value = tx.transactionNumber;
    showReturnModal.value = false;
    cart.setReturnMode(false);
    customer.value = null;
    invalidate('transactions', 'pos-products', 'pos-inventory-units', 'pos-sold-units', 'pos-sold-items');
    notify(`${t('returnMode.returnSuccess')} — ${tx.transactionNumber} — ${t('returnMode.moneyBack')}: ${formatCurrency(refund.moneyBack)}`, 'success');
  } catch (e) {
    returnError.value = e.response?.data?.message || t('returnMode.returnError');
    notify(returnError.value);
  } finally {
    returning.value = false;
  }
}

// ── Trade-in ──
function onTradeIn(device) {
  cart.addTradeIn(device);
  showTradeIn.value = false;
}

// ── Payment ──
// Total owed (after trade-ins), what was received, the change handed back (cash only, never revenue) and what is
// still owed: all from utils/payment.js. The sale's total never includes the change.
const amountDue = computed(() => (cart.hasTradeIn ? cart.totalAfterTradeIn : cart.total));
const payType = computed(() => (cart.hasTradeIn ? 'exchange' : saleType.value));
const settlement = computed(() => settlePayment({ due: amountDue.value, rows: payRows.value, saleType: payType.value, allowDiscount: giveGapAsDiscount.value }));
const mainRow = computed(() => payRows.value[0]);
const quickAmounts = computed(() => (mainRow.value.method === 'cash' && payRows.value.length === 1 && payType.value !== 'reservation' ? cashSuggestions(amountDue.value) : []));
const amountInput = ref(null);
function setMainAmount(v) {
  mainRow.value.amount = String(v);
}
const formatNumber = (n) => new Intl.NumberFormat(intlLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
// A new amount means a new decision about any gap.
watch(
  () => payRows.value.map((r) => r.amount).join('|') + payType.value,
  () => (giveGapAsDiscount.value = false),
);

// ── Sale options (config/saleOptions.js): every type and method is offered; requirements are resolved on click ──
const SALE_TONE = {
  gray: 'border-gray-900 bg-gray-50 text-gray-900 ring-1 ring-gray-900',
  blue: 'border-blue-600 bg-blue-50 text-blue-800 ring-1 ring-blue-600',
  purple: 'border-purple-600 bg-purple-50 text-purple-800 ring-1 ring-purple-600',
  green: 'border-green-600 bg-green-50 text-green-800 ring-1 ring-green-600',
};
const visibleSaleTypes = computed(() => SALE_TYPES.filter((o) => !o.phoneSellerOnly || isPhoneSeller.value));
// Paid short: switching to a credit sale keeps the rest as the customer's debt (offered next to the discount).
const creditOption = SALE_TYPES.find((o) => o.key === 'credit');
const isSaleOptionActive = (o) => (o.action === 'tradeIn' ? cart.hasTradeIn : saleType.value === o.key);
const pendingSaleOption = ref(null);
const saleOptionHint = ref('');
function chooseSaleOption(o) {
  saleOptionHint.value = '';
  if (o.needsCustomer && !customer.value) {
    pendingSaleOption.value = o;
    showCustomerModal.value = true;
    return;
  }
  if (o.devicesOnly && !cartOnlyDevices.value) {
    saleOptionHint.value = t('reservation.soldUnitsOnly');
    return;
  }
  if (o.action === 'tradeIn') showTradeIn.value = true;
  else saleType.value = o.key;
}
// Another method (e.g. part by card): the first method not used yet; the main amount can stay empty (= the rest).
function addPayRow() {
  const used = new Set(payRows.value.map((r) => r.method));
  const m = PAYMENT_METHODS.find((x) => !used.has(x.key)) || PAYMENT_METHODS[1];
  payRows.value.push({ method: m.key, amount: '', reference: '' });
}
function removePayRow(i) {
  payRows.value.splice(i, 1);
}

let saleRequestId = null;
function openPayment() {
  if (sellerRequired.value && !cart.selectedEmployeeId) {
    sellerError.value = t('employees.selectSellerRequired');
    return;
  }
  // One key per payment dialog: the same sale sent twice (double click, slow network, retry after an error) is
  // recorded once by the server, which gives the first sale back.
  saleRequestId = crypto.randomUUID();
  // Nothing pre-filled: the cashier types what the customer hands over (empty = the exact amount).
  payRows.value = [{ method: 'cash', amount: '', reference: '' }];
  giveGapAsDiscount.value = false;
  saleType.value = 'sale';
  paymentError.value = '';
  saleOptionHint.value = '';
  showPayment.value = true;
  nextTick(() => amountInput.value?.focus());
}

/** The one-line summary kept next to the Confirm button (the detailed panel above may be scrolled away). */
const payStatus = computed(() => {
  const s = settlement.value;
  if (s.errors.includes('invalidAmount')) return { label: t('pos.pay.invalidAmount'), amount: null, tone: 'bg-danger-50 text-danger-700' };
  if (s.errors.includes('nonCashOver')) return { label: t('pos.pay.tooMuch'), amount: null, tone: 'bg-danger-50 text-danger-700' };
  if (s.change > 0) return { label: t('payment.change'), amount: s.change, tone: 'bg-success-50 text-success-800' };
  if (s.remaining > 0) {
    if (saleType.value === 'credit' && !cart.hasTradeIn) return { label: t('pos.remainingCredit'), amount: s.remaining, tone: 'bg-blue-50 text-blue-800' };
    if (saleType.value === 'reservation') return { label: t('pos.pay.remainingAtPickup'), amount: s.remaining, tone: 'bg-purple-50 text-purple-800' };
    if (s.discount > 0) return { label: t('pos.discount'), amount: s.discount, tone: 'bg-amber-50 text-amber-900' };
    return { label: t('payment.amountDue'), amount: s.remaining, tone: 'bg-amber-50 text-amber-900' };
  }
  return { label: t('payment.change'), amount: 0, tone: 'bg-gray-50 text-gray-700' };
});

/** Why the payment cannot be confirmed yet (shown on the button and above it), or ''. */
const paymentBlocker = computed(() => {
  const s = settlement.value;
  if (s.errors.includes('invalidAmount')) return t('pos.pay.invalidAmount');
  if (s.errors.includes('nonCashOver')) return t('pos.pay.nonCashOver');
  if (s.errors.includes('remaining')) return t('pos.pay.remainingBlocked', { amount: formatCurrency(s.remaining) });
  if (payRows.value.some((r, i) => methodInfo(r.method)?.reference === 'required' && s.amounts[i] > 0 && !String(r.reference || '').trim())) {
    return t('pos.referenceMissing');
  }
  return '';
});

/**
 * Records the sale through the usual checkout. The total is the cart's (minus a gap given as a discount, when the
 * cashier chose it); the money received is sent by method, cash last, and the server keeps the change out of the
 * payments and of the cash drawer.
 */
async function completePayment() {
  if (sellerRequired.value && !cart.selectedEmployeeId) {
    sellerError.value = t('employees.selectSellerRequired');
    return;
  }
  if (paymentBlocker.value) {
    paymentError.value = paymentBlocker.value;
    return;
  }
  const s = settlement.value;
  processing.value = true;
  paymentError.value = '';
  try {
    const items = cart.items.map((i) => ({
      productId: i.realProductId ?? i.productId,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      ...(i.saleMode === 'pack' && { saleMode: 'pack' }),
      ...(i.discount > 0 && { discount: i.discount }),
      ...(i.soldUnitId && { soldUnitId: i.soldUnitId }),
    }));
    // Money received by method (change included: the server takes it out of the cash, it is never recorded).
    const payments = s.payments;
    // Only a gap the cashier chose to give as a discount changes the total; extra money received never does.
    const adjust = s.discount;
    let tx;
    if (cart.hasTradeIn) {
      tx = (
        await checkoutApi.checkoutWithTradeIn({
          customerId: customer.value?.id,
          employeeId: cart.selectedEmployeeId ?? undefined,
          items,
          type: 'exchange',
          payments,
          discountAmount: adjust === 0 ? undefined : adjust,
          taxRate: cart.applyTva ? cart.taxRate : 0,
          notes: `Reprise: ${cart.tradeInDevices.map((d) => `${d.brand} ${d.model}`).join(', ')}`,
          tradeInDevices: cart.tradeInDevices,
          requestId: saleRequestId ?? undefined,
        })
      ).transaction;
    } else {
      const discount = cart.discountAmount + adjust;
      tx = await checkoutApi.checkout({
        customerId: customer.value?.id,
        employeeId: cart.selectedEmployeeId ?? undefined,
        items,
        type: saleType.value,
        payments,
        discountAmount: discount === 0 ? undefined : discount,
        taxRate: cart.applyTva ? cart.taxRate : 0,
        notes: saleType.value === 'sale' ? undefined : `Type: ${saleType.value}`,
        requestId: saleRequestId ?? undefined,
      });
    }

    receipt.value = {
      // Each line with the warranty saved on its sale line (none without one).
      items: withSaleWarranties(
        cart.items.map((i) => ({
          productId: i.soldUnitId ? undefined : i.product?.id,
          soldUnitId: i.soldUnitId,
          saleMode: i.saleMode,
          id: i.productId,
          name: i.saleMode === 'pack' && i.packSize ? t('pos.packLineName', { name: i.product.name, size: i.packSize }) : i.product.name,
          // The price charged for this sale (it may differ from the product's own price); boxes as before.
          retailPrice: i.saleMode === 'pack' ? i.product.retailPrice : i.unitPrice,
          quantity: i.quantity,
          total: i.total,
        })),
        tx?.items,
      ),
      subtotal: cart.subtotal,
      tax: cart.taxAmount,
      total: round2(cart.total - adjust),
      amountPaid: s.received,
      change: s.change,
      paymentMethod: payments.length > 1 ? 'mixed' : payments[0]?.method || mainRow.value.method,
    };
    lastTransactionNumber.value = tx.transactionNumber;
    saleRequestId = null;
    showPayment.value = false;
    showReceipt.value = true;
    cart.clear();
    invalidate('transactions', 'pos-products', 'pos-inventory-units');
  } catch (e) {
    const msg = e.response?.data?.message || '';
    if (String(e.response?.data?.originalMessage ?? msg).startsWith('Sélectionnez le vendeur')) {
      refetchSellable();
      showPayment.value = false;
      paymentError.value = t('employees.selectSellerRequired');
      sellerError.value = t('employees.selectSellerRequired');
    } else paymentError.value = msg || t('pos.paymentError');
  } finally {
    processing.value = false;
  }
}

const formatSoldAt = (d) =>
  new Intl.DateTimeFormat(intlLocale(), { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(d));

// Completing a reservation offers the same methods as a sale.
const COMPLETE_METHODS = computed(() => PAYMENT_METHODS.map((m) => ({ ...m, label: t(m.label) })));

// ── Keyboard: F2 pay, Esc closes the top-most dialog, Ctrl/Cmd+K or "/" focuses search ──
function onKeydown(e) {
  if (e.key === 'F2' && !cart.isEmpty && !showPayment.value && !showReceipt.value) {
    e.preventDefault();
    openPayment();
  }
  if (e.key === 'Escape') {
    if (showPack.value) closePack();
    else if (showUnitPicker.value) closeUnitPicker();
    else if (showDetails.value) closeDetails();
    else if (showReceipt.value) showReceipt.value = false;
    else if (showCustomerModal.value) closeCustomerModal();
    else if (showPayment.value) showPayment.value = false;
  }
  if ((e.key === 'k' && (e.metaKey || e.ctrlKey)) || (e.key === '/' && !(e.target instanceof HTMLInputElement))) {
    e.preventDefault();
    searchInput.value?.focus();
  }
}
onMounted(() => {
  document.addEventListener('keydown', onKeydown);
  focusForScan(searchInput.value);
});
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown);
  if (scanTimer) clearTimeout(scanTimer);
});

const customerName = computed(() => (customer.value ? `${customer.value.firstName} ${customer.value.lastName || ''}`.trim() : undefined));
const cashierName = computed(() => (auth.currentUser ? `${auth.currentUser.firstName} ${auth.currentUser.lastName}` : undefined));
const customerLocked = computed(() => cart.isReturnMode && !cart.isEmpty);
</script>

<template>
  <div class="flex flex-col lg:flex-row gap-4 lg:gap-6 lg:h-[calc(100vh-8rem)] relative">
    <!-- Catalogue -->
    <div class="flex-1 flex flex-col min-h-0 min-w-0">
      <div class="flex items-center justify-between mb-4">
        <div v-if="!cart.isReturnMode" class="inline-flex rounded-lg border border-gray-200 bg-gray-50 p-0.5" role="group" data-testid="pos-view-mode">
          <button
            v-for="m in [
              { detailed: false, icon: BoltIcon, label: t('pos.quick'), hint: t('pos.quickHint') },
              { detailed: true, icon: EyeIcon, label: t('pos.detailed'), hint: t('pos.detailedHint') },
            ]"
            :key="m.label"
            type="button"
            :class="['flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-all', detailedMode === m.detailed ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700']"
            :aria-pressed="detailedMode === m.detailed"
            :title="m.hint"
            @click="setDetailedMode(m.detailed)"
          >
            <component :is="m.icon" class="w-3.5 h-3.5" /> {{ m.label }}
          </button>
        </div>
        <div v-else />
        <div class="flex items-center">
          <button
            :class="[
              'flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-medium transition-all',
              cart.isReturnMode ? 'bg-red-100 text-red-700 border border-red-300' : 'bg-gray-100 text-gray-600 border border-gray-200 hover:bg-gray-200',
            ]"
            :title="cart.isReturnMode ? t('returnMode.active') : t('returnMode.toggle')"
            @click="toggleReturnMode"
          >
            <ArrowUturnLeftIcon class="w-4 h-4" /><span class="hidden sm:inline">{{ t('returnMode.toggle') }}</span>
          </button>
          <RouterLink
            v-if="!cart.isReturnMode && canExchange"
            to="/app/exchanges/new"
            class="ms-2 flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-medium bg-gray-100 text-gray-600 border border-gray-200 hover:bg-gray-200"
            :title="t('exchanges.title')"
          >
            <ArrowsRightLeftIcon class="w-4 h-4" /><span class="hidden sm:inline">{{ t('exchanges.short') }}</span>
          </RouterLink>
        </div>
      </div>

      <div v-if="scanError" class="mb-4 p-3 bg-danger-50 border border-danger-200 rounded-lg flex items-center justify-between">
        <span class="text-sm text-danger-700">
          {{ scanError }}
          <RouterLink v-if="unknownCode" :to="{ path: '/app/products/new', query: { barcode: unknownCode } }" target="_blank" class="ms-2 font-medium underline">{{ t('scan.createProduct') }}</RouterLink>
        </span>
        <button class="text-danger-500 hover:text-danger-700" @click="scanError = ''"><XMarkIcon class="w-4 h-4" /></button>
      </div>

      <div class="mb-4 flex gap-2">
      <div class="relative flex-1">
        <MagnifyingGlassIcon class="absolute start-4 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
        <input
          ref="searchInput"
          v-model="search"
          type="text"
          :placeholder="cart.isReturnMode ? t('returnMode.searchSold') : t('pos.search')"
          :class="['input ps-12 text-lg', cart.isReturnMode && 'border-red-200 focus:border-red-400 focus:ring-red-200']"
          @input="onSearchInput"
          @paste="onSearchPaste"
          @keydown.enter.prevent="lookup"
        />
        <button v-if="search" class="absolute end-4 top-1/2 -translate-y-1/2 p-1 hover:bg-gray-100 rounded" @click="search = ''">
          <XMarkIcon class="w-5 h-5 text-gray-400" />
        </button>
      </div>
      <select
        v-if="!cart.isReturnMode && (posBrands.length || brandFilter)"
        v-model="brandFilter"
        :class="['input w-36 shrink-0 sm:w-44', brandFilter && 'border-black font-medium']"
        :aria-label="t('brands.field')"
        data-testid="pos-brand-filter"
      >
        <option value="">{{ t('brands.all') }}</option>
        <option value="none">{{ t('brands.none') }}</option>
        <option v-for="b in posBrands" :key="b.id" :value="b.id">{{ b.name }}</option>
      </select>
      <ScanButton v-if="!cart.isReturnMode" :title="t('scan.button')" @scan="onCameraScan" />
      </div>

      <div v-if="!cart.isReturnMode && posCategories.length > 1" class="mb-3 -mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
        <button
          :class="['shrink-0 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors', !categoryFilter ? 'border-black bg-black text-white' : 'border-gray-200 bg-white text-gray-600 hover:border-gray-400']"
          @click="categoryFilter = ''"
        >
          {{ t('pos.allCategories') }} <span class="opacity-60">{{ categoryCounts?.total ?? '' }}</span>
        </button>
        <button
          v-for="c in posCategories"
          :key="c.id"
          :class="['shrink-0 rounded-full border px-3 py-1.5 text-sm font-medium transition-colors', categoryFilter === c.id ? 'border-black bg-black text-white' : 'border-gray-200 bg-white text-gray-600 hover:border-gray-400']"
          @click="categoryFilter = categoryFilter === c.id ? '' : c.id"
        >
          {{ c.name }} <span class="opacity-60">{{ c.count }}</span>
        </button>
      </div>

      <div :class="['flex-1 flex flex-col rounded-xl shadow-sm border overflow-hidden min-h-[16rem]', cart.isReturnMode ? 'bg-red-50 border-red-200' : 'bg-white border-gray-200']">
        <div ref="productGrid" :class="['flex-1 overflow-y-auto p-3 sm:p-4 transition-opacity', productsFetching && !productsLoading && !cart.isReturnMode && 'opacity-60']">
          <div v-if="cart.isReturnMode" class="mb-4 p-3 bg-red-100 border border-red-200 rounded-lg">
            <p class="text-sm text-red-700 font-medium">{{ t('returnMode.soldItems') }}</p>
            <p class="text-xs text-red-600">{{ t('returnMode.addItemsToReturn') }}</p>
          </div>

          <div v-if="gridLoading" class="flex items-center justify-center h-32">
            <div :class="['animate-spin rounded-full h-8 w-8 border-b-2', cart.isReturnMode ? 'border-red-600' : 'border-black']" />
          </div>
          <div v-else-if="cart.isReturnMode && !soldItems.length && (!isPhoneSeller || !soldUnits.length)" class="flex flex-col items-center justify-center h-32 text-gray-400">
            <ArrowUturnLeftIcon class="w-12 h-12 mb-2 text-red-300" />
            <p>{{ t('returnMode.noSoldItems') }}</p>
          </div>
          <div v-else-if="!cart.isReturnMode && !filteredProducts.length && (!isPhoneSeller || !listedUnits.length)" class="flex flex-col items-center justify-center h-32 text-gray-400">
            <p v-if="search">{{ t('pos.noResultsFor', { q: search }) }}</p>
            <p v-else-if="brandFilter">{{ t('brands.noProductsForBrand') }}</p>
            <p v-else-if="categoryFilter">{{ t('pos.noProductsInCategory') }}</p>
            <p v-else>{{ t('products.noProducts') }}</p>
          </div>

          <!-- Return mode: sold devices + sold product lines -->
          <div v-else-if="cart.isReturnMode" class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
            <template v-if="isPhoneSeller">
              <button
                v-for="u in soldUnits"
                :key="`sold-unit-${u.id}`"
                class="bg-white hover:bg-red-50 rounded-lg p-3 text-start border border-red-200 hover:border-red-400 transition-all"
                @click="addReturnUnit(u)"
              >
                <div class="flex items-start justify-between gap-2 mb-1">
                  <p class="font-medium text-gray-900 text-sm line-clamp-1 flex-1">{{ u.brand }} {{ u.model }}</p>
                  <span class="text-[10px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 font-medium flex-shrink-0">{{ t('returnMode.deviceTag') }}</span>
                </div>
                <p class="text-xs text-gray-500 font-mono">{{ u.imei ? formatImei(u.imei) : u.serialNumber }}</p>
                <div class="flex items-center gap-2 mt-2">
                  <span v-if="u.storage" class="text-xs px-1.5 py-0.5 rounded bg-gray-200 text-gray-600">{{ u.storage }}</span>
                </div>
                <p class="font-bold text-red-600 mt-2">{{ formatCurrency(u.salePrice) }}</p>
                <div class="mt-2 pt-2 border-t border-red-100 text-xs text-gray-500">
                  <p v-if="u.customer">{{ u.customer.firstName }} {{ u.customer.lastName || '' }}</p>
                  <p>{{ t('returnMode.soldOn') }}: {{ formatSoldAt(u.soldAt) }}</p>
                </div>
              </button>
            </template>
            <button
              v-for="it in soldItems"
              :key="`sold-item-${it.transactionItemId}`"
              class="bg-white hover:bg-red-50 rounded-lg p-3 text-start border border-red-200 hover:border-red-400 transition-all"
              @click="addReturnItem(it)"
            >
              <div class="flex items-start justify-between gap-2 mb-1">
                <p class="font-medium text-gray-900 text-sm line-clamp-1 flex-1">{{ it.productName }}</p>
                <span v-if="isPhoneSeller" class="text-[10px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-700 font-medium flex-shrink-0">{{ t('returnMode.productTag') }}</span>
              </div>
              <p class="text-xs text-gray-500 font-mono">{{ it.sku }}</p>
              <div class="flex items-center justify-between mt-2">
                <p class="font-bold text-red-600">{{ formatCurrency(it.totalPrice) }}</p>
                <span class="text-xs text-gray-500">x{{ it.quantity }}</span>
              </div>
              <div class="mt-2 pt-2 border-t border-red-100 text-xs text-gray-500">
                <p v-if="it.customerName">{{ it.customerName }}</p>
                <p>{{ t('returnMode.soldOn') }}: {{ formatSoldAt(it.soldAt) }}</p>
              </div>
            </button>
          </div>

          <!-- Sale mode: products (one page) + devices in stock -->
          <template v-else>
          <p v-if="showUnits && filteredProducts.length" class="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{{ t('pos.productsTitle') }}</p>
          <div v-if="filteredProducts.length" :class="cardGrid">
            <PosProductCard
              v-for="p in filteredProducts"
              :key="p.id"
              :product="p"
              :detailed="detailedMode"
              :in-cart="inCart.get(p.id) || 0"
              :singles="singlesInCart(p)"
              :disabled="p.stockQuantity <= 0 && !(isPhoneSeller && !!isCatalogDevice(p))"
              @select="selectProduct(p)"
              @decrease="cart.updateItemQuantity(p.id, singlesInCart(p) - 1)"
              @details="openDetails(p)"
            />
          </div>
          <div v-if="showUnits && productMeta.total" class="mt-4 border-t border-gray-100 pt-3">
            <Pagination v-model:page="page" v-model:page-size="pageSize" :total-pages="productMeta.totalPages" :total="productMeta.total" :page-sizes="PAGE_SIZES" />
          </div>
          <div v-if="unitsPending && filteredProducts.length" class="mt-6 flex items-center gap-2 border-t border-gray-200 pt-6 text-xs font-semibold uppercase tracking-wide text-gray-500" role="status">
            <span class="h-4 w-4 animate-spin rounded-full border-2 border-gray-300 border-t-gray-700" />
            {{ t('pos.devicesInStock') }}
          </div>
          <template v-if="showUnits">
            <p ref="unitsSection" :class="['mb-2 scroll-mt-3 text-xs font-semibold uppercase tracking-wide text-gray-500', filteredProducts.length && 'mt-6 border-t border-gray-200 pt-6']">{{ t('pos.devicesInStock') }} <span class="text-gray-400">{{ listedUnits.length }}</span></p>
            <div :class="cardGrid">
              <PosUnitCard
                v-for="u in pagedUnits"
                :key="`unit-${u.id}`"
                :unit="u"
                :detailed="detailedMode"
                :repairs="Number(repairsByUnit.get(u.id)) || 0"
                :in-cart="unitInCart(u)"
                @select="selectUnit(u)"
                @details="openDetails({ ...u, _isUnit: true })"
              />
            </div>
            <div v-if="unitPages > 1" class="mt-4 border-t border-gray-100 pt-3">
              <Pagination :page="unitPage" :total-pages="unitPages" :total="listedUnits.length" :page-size="pageSize" @update:page="goUnitPage" />
            </div>
          </template>
          </template>
        </div>
        <div v-if="!cart.isReturnMode && !showUnits && productMeta.total" class="border-t border-gray-100 px-3 py-2.5 sm:px-4">
          <Pagination v-model:page="page" v-model:page-size="pageSize" :total-pages="productMeta.totalPages" :total="productMeta.total" :page-sizes="PAGE_SIZES" />
        </div>
      </div>
    </div>

    <!-- Cart -->
    <div ref="cartPanel" :class="['w-full scroll-mt-20 lg:w-80 xl:w-96 lg:shrink-0 flex flex-col rounded-xl shadow-lg lg:max-h-none', cart.isReturnMode ? 'bg-red-50' : 'bg-white']">
      <div :class="['p-4 border-b flex items-center justify-between', cart.isReturnMode ? 'border-red-200' : 'border-gray-100']">
        <div class="flex items-center gap-2">
          <ArrowUturnLeftIcon v-if="cart.isReturnMode" class="w-5 h-5 text-red-600" />
          <ShoppingCartIcon v-else class="w-5 h-5 text-gray-600" />
          <h2 :class="['font-semibold', cart.isReturnMode ? 'text-red-700' : 'text-gray-900']">{{ cart.isReturnMode ? t('returnMode.toggle') : t('pos.cart') }}</h2>
        </div>
        <span :class="['badge', cart.isReturnMode ? 'bg-red-100 text-red-700' : 'badge-info']">{{ cart.itemCount }}</span>
      </div>

      <button
        :class="['flex items-center gap-3 p-4 border-b border-gray-100 w-full', customerLocked ? 'cursor-not-allowed bg-gray-50' : 'hover:bg-gray-50']"
        @click="!customerLocked && (showCustomerModal = true)"
      >
        <div :class="['w-10 h-10 rounded-full flex items-center justify-center', customer ? 'bg-black text-white' : 'bg-gray-100']">
          <span v-if="customer" class="text-sm font-medium">{{ customer.firstName[0] }}{{ customer.lastName?.[0] || '' }}</span>
          <UserIcon v-else class="w-5 h-5 text-gray-500" />
        </div>
        <div class="text-start flex-1">
          <p class="text-sm font-medium text-gray-900">{{ customer ? `${customer.firstName} ${customer.lastName}` : t('pos.selectCustomer') }}</p>
          <p class="text-xs text-gray-500">
            <template v-if="customerLocked && customer">{{ t('returnMode.originalCustomer') }}</template>
            <template v-else>{{ customer?.phone || t('pos.walkIn') }}</template>
          </p>
        </div>
        <button v-if="customer && !customerLocked" class="p-1 hover:bg-gray-200 rounded" @click.stop="clearCustomer"><XMarkIcon class="w-4 h-4 text-gray-400" /></button>
        <LockClosedIcon v-if="customerLocked && customer" class="w-4 h-4 text-gray-400" />
      </button>

      <div v-if="sellerRequired && !cart.isReturnMode" class="p-4 border-b border-gray-100">
        <label for="pos-employee" class="block text-xs font-medium text-gray-500 mb-1.5">{{ t('employees.seller') }} <span class="text-danger-600">*</span></label>
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-full bg-gray-100 flex items-center justify-center shrink-0"><UserIcon class="w-5 h-5 text-gray-500" /></div>
          <select id="pos-employee" :value="cart.selectedEmployeeId ?? ''" :class="['input flex-1', { 'border-danger-300 focus:border-danger-400': sellerError }]" @change="onSellerChange">
            <option value="" disabled>{{ t('employees.selectSeller') }}</option>
            <option v-for="e in sellers" :key="e.id" :value="e.id">{{ e.firstName }} {{ e.lastName }}</option>
          </select>
        </div>
        <p v-if="sellerError" class="text-xs text-danger-600 mt-1.5">{{ sellerError }}</p>
      </div>
      <div v-else-if="hasSellers && !isManager && !cart.isReturnMode" class="p-4 border-b border-gray-100">
        <p class="text-xs text-gray-500">{{ t('employees.lockedToOwnAccount') }}</p>
      </div>

      <div class="flex-1 overflow-y-auto p-4 space-y-3 min-h-[8rem] max-h-[50vh] lg:max-h-none">
        <div v-if="cart.isEmpty" :class="['flex flex-col items-center justify-center h-full', cart.isReturnMode ? 'text-red-400' : 'text-gray-400']">
          <ArrowUturnLeftIcon v-if="cart.isReturnMode" class="w-12 h-12 mb-2" />
          <ShoppingCartIcon v-else class="w-12 h-12 mb-2" />
          <p class="font-medium">{{ cart.isReturnMode ? t('returnMode.emptyCartReturn') : t('pos.emptyCart') }}</p>
          <p class="text-sm">{{ cart.isReturnMode ? t('returnMode.addItemsToReturn') : t('pos.addProducts') }}</p>
        </div>
        <div v-for="item in cart.items" :key="item.productId" :class="['rounded-lg p-3', cart.isReturnMode ? 'bg-white border border-red-200' : 'bg-gray-50']">
          <div class="flex items-start justify-between mb-2 gap-3">
            <div v-if="!cart.isReturnMode" class="h-10 w-10 shrink-0 overflow-hidden rounded-lg border border-gray-200 bg-white">
              <ProductImage :src="item.product.imageUrl" :name="item.product.name" size="sm" />
            </div>
            <div class="min-w-0 flex-1">
              <p class="font-medium text-gray-900 text-sm">{{ item.product.name }}</p>
              <p class="text-xs text-gray-500">{{ item.product.sku }}</p>
              <p v-if="item.saleMode === 'pack'" class="text-xs text-primary-600 font-medium mt-1">
                {{ t('pos.boxOf', { n: item.packSize }) }} · {{ t('pos.boxesCount', { n: item.quantity / (item.packSize || 1) }) }} ({{ t('pos.piecesShort', { n: item.quantity }) }})
              </p>
              <p v-if="item.soldUnit" class="text-xs text-primary-600 font-mono mt-1">
                {{ item.soldUnit.imei ? `IMEI: ${formatImei(item.soldUnit.imei)}` : `S/N: ${item.soldUnit.serialNumber}` }}
              </p>
              <!-- Warranty of the product or device; nothing when it has none (or for returns). -->
              <p v-if="!cart.isReturnMode && cartWarranty(item.product)" class="mt-1 flex items-center gap-1 text-xs font-medium text-success-700" data-testid="cart-warranty">
                <ShieldCheckIcon class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {{ t('doc.warranty.length', { length: warrantyLength(cartWarranty(item.product).value, cartWarranty(item.product).unit, t, locale) }) }}
              </p>
              <CartLinePrice v-if="!cart.isReturnMode" :item="item" />
            </div>
            <button class="p-1 text-gray-400 hover:text-danger-500" @click="cart.removeItem(item.productId)"><TrashIcon class="w-4 h-4" /></button>
          </div>
          <div class="flex items-center justify-between">
            <div v-if="item.soldUnit" class="flex items-center gap-2">
              <span class="px-3 py-1.5 rounded-lg bg-gray-200 text-gray-600 text-sm font-medium">x1</span>
              <span class="text-xs text-gray-400">{{ t('pos.uniqueItem') }}</span>
            </div>
            <div v-else class="flex items-center gap-2">
              <button
                class="w-8 h-8 rounded-lg bg-white border border-gray-200 flex items-center justify-center hover:bg-gray-100"
                @click="cart.updateItemQuantity(item.productId, item.quantity - 1)"
              >
                <MinusIcon class="w-4 h-4" />
              </button>
              <span class="w-8 text-center font-medium">{{ item.saleMode === 'pack' ? item.quantity / (item.packSize || 1) : item.quantity }}</span>
              <button
                class="w-8 h-8 rounded-lg bg-white border border-gray-200 flex items-center justify-center hover:bg-gray-100"
                @click="cart.updateItemQuantity(item.productId, item.quantity + 1)"
              >
                <PlusIcon class="w-4 h-4" />
              </button>
            </div>
            <div class="text-end">
              <p class="font-bold text-gray-900">{{ formatCurrency(item.total) }}</p>
              <p v-if="money" :class="['text-xs', item.profit >= 0 ? 'text-success-600' : 'text-danger-600']">{{ formatCurrency(item.profit, 'DH', item.profit > 0 ? '+' : '') }}</p>
            </div>
          </div>
        </div>
      </div>

      <div :class="['border-t p-4 space-y-3', cart.isReturnMode ? 'border-red-200' : 'border-gray-100']">
        <template v-if="cart.isReturnMode">
          <div class="flex items-center justify-between text-sm">
            <span class="text-gray-500">{{ t('returnMode.totalOriginal') }}</span><span class="font-medium">{{ formatCurrency(cart.totalOriginal) }}</span>
          </div>
          <div class="h-px bg-red-200" />
          <div class="flex items-center justify-between">
            <span class="text-lg font-bold text-red-700">{{ returnSplit.debtReduced > 0 ? t('returnMode.moneyBack') : t('returnMode.totalToRefund') }}</span>
            <span class="text-2xl font-bold text-red-600">{{ formatCurrency(returnSplit.moneyBack) }}</span>
          </div>
          <div v-if="returnSplit.debtReduced > 0" class="flex items-center justify-between text-sm">
            <span class="text-gray-500">{{ t('returnMode.debtReduced') }}</span><span class="font-medium">{{ formatCurrency(returnSplit.debtReduced) }}</span>
          </div>
        </template>
        <template v-else>
          <div class="flex items-center justify-between text-sm">
            <span class="text-gray-500">{{ t('pos.subtotal') }}</span><span class="font-medium">{{ formatCurrency(cart.subtotal) }}</span>
          </div>
          <div v-if="cart.discountAmount > 0" class="flex items-center justify-between text-sm text-danger-600">
            <span>{{ t('pos.discount') }}</span><span class="font-medium">{{ formatCurrency(cart.discountAmount, 'DH', '-') }}</span>
          </div>
          <div v-if="cart.applyTva" class="flex items-center justify-between text-sm">
            <span class="text-gray-500">{{ t('pos.tax') }} ({{ cart.taxRate }}%)</span><span class="font-medium">{{ formatCurrency(cart.taxAmount) }}</span>
          </div>
          <div v-if="money" :class="['flex items-center justify-between text-sm', cart.totalProfit >= 0 ? 'text-success-600' : 'text-danger-600']">
            <span>{{ t('pos.profit') }}</span><span class="font-medium">{{ formatCurrency(cart.totalProfit, 'DH', cart.totalProfit > 0 ? '+' : '') }}</span>
          </div>
          <div class="h-px bg-gray-200" />
          <div class="flex items-center justify-between">
            <span class="text-lg font-bold text-gray-900">{{ t('pos.total') }}</span><span class="text-2xl font-bold text-black">{{ formatCurrency(cart.total) }}</span>
          </div>
        </template>
      </div>

      <div :class="['p-4 border-t flex gap-3', cart.isReturnMode ? 'border-red-200' : 'border-gray-100']">
        <button class="btn-secondary flex-1" :disabled="cart.isEmpty && !cart.isReturnMode" @click="cart.isReturnMode ? cart.setReturnMode(false) : cart.clear()">
          {{ cart.isReturnMode ? t('common.cancel') : t('pos.clear') }}
        </button>
        <button
          :class="['flex-1', cart.isReturnMode ? 'btn-primary bg-red-600 hover:bg-red-700' : 'btn-primary']"
          :disabled="cart.isEmpty || returning"
          @click="cart.isReturnMode ? openReturnConfirm() : openPayment()"
        >
          {{ cart.isReturnMode ? t('returnMode.returnToStock') : t('pos.checkout') }}
        </button>
      </div>
    </div>

    <!-- Payment: what is owed, how it is paid, the money received, the change to hand back -->
    <Teleport to="body">
      <div v-if="showPayment" class="fixed inset-0 z-50 flex items-end justify-center bg-gray-950/50 backdrop-blur-sm sm:items-center sm:p-4" @click.self="showPayment = false">
        <form
          role="dialog"
          aria-modal="true"
          aria-labelledby="pay-title"
          class="flex max-h-[100dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-2xl sm:max-h-[94dvh] sm:max-w-xl sm:rounded-2xl"
          novalidate
          @submit.prevent="completePayment"
        >
          <!-- Header -->
          <header class="flex items-start justify-between gap-3 border-b border-gray-100 px-5 py-4 sm:px-6">
            <div class="min-w-0">
              <h2 id="pay-title" class="text-lg font-semibold text-gray-900">{{ t('payment.title') }}</h2>
              <p class="truncate text-sm text-gray-500">
                {{ t('pos.scanSheet.items', { n: cart.itemCount }) }}<template v-if="customer"> · {{ `${customer.firstName || ''} ${customer.lastName || ''}`.trim() }}</template>
              </p>
            </div>
            <button type="button" class="-me-2 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-800" :aria-label="t('common.close')" @click="showPayment = false">
              <XMarkIcon class="h-5 w-5" />
            </button>
          </header>

          <div class="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6">
            <div v-if="paymentError" class="rounded-xl border border-danger-200 bg-danger-50 px-4 py-3 text-sm text-danger-700" role="alert">{{ paymentError }}</div>
            <div v-if="sellerRequired && !cart.selectedEmployeeId" class="rounded-xl border border-danger-200 bg-danger-50 px-4 py-3 text-sm text-danger-700" role="alert">
              {{ t('employees.selectSellerRequired') }}
            </div>

            <!-- Total owed -->
            <div class="rounded-2xl bg-gray-900 px-5 py-4 text-white">
              <p class="text-xs font-medium uppercase tracking-wider text-white/60">{{ t('pos.pay.totalDue') }}</p>
              <p class="mt-1 text-4xl font-bold tabular-nums tracking-tight" dir="ltr">{{ formatCurrency(amountDue) }}</p>
              <dl v-if="cart.hasTradeIn" class="mt-3 space-y-1 border-t border-white/10 pt-3 text-sm text-white/70">
                <div class="flex justify-between gap-3"><dt>{{ t('tradeIn.cartTotal') }}</dt><dd class="tabular-nums">{{ formatCurrency(cart.total) }}</dd></div>
                <div class="flex justify-between gap-3"><dt>{{ t('tradeIn.tradeInDeduction') }}</dt><dd class="tabular-nums">{{ formatCurrency(cart.totalTradeInValue, 'DH', '-') }}</dd></div>
              </dl>
            </div>

            <!-- Sale type -->
            <section>
              <h3 class="mb-2 text-sm font-semibold text-gray-900">{{ t('pos.saleType') }}</h3>
              <div :class="['grid grid-cols-2 gap-2', visibleSaleTypes.length > 3 ? 'sm:grid-cols-4' : 'sm:grid-cols-3']">
                <button
                  v-for="o in visibleSaleTypes"
                  :key="o.key"
                  type="button"
                  :class="[
                    'relative flex min-h-[4.5rem] flex-col items-start justify-between gap-1 rounded-xl border p-3 text-start transition-colors duration-150',
                    isSaleOptionActive(o) ? SALE_TONE[o.tone] : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300 hover:bg-gray-50',
                  ]"
                  :aria-pressed="isSaleOptionActive(o)"
                  @click="chooseSaleOption(o)"
                >
                  <component :is="o.icon" class="h-5 w-5" />
                  <span class="text-sm font-semibold leading-tight">{{ t(o.label) }}</span>
                  <span v-if="o.needsCustomer && !customer" class="text-[11px] font-normal text-gray-500">{{ t('pos.needsCustomer') }}</span>
                  <CheckCircleIcon v-if="isSaleOptionActive(o)" class="absolute end-2.5 top-2.5 h-5 w-5" />
                </button>
              </div>
              <p v-if="saleOptionHint" class="mt-2 text-xs text-amber-700">{{ saleOptionHint }}</p>
              <p v-else-if="!customer" class="mt-2 text-xs text-gray-500">{{ t('pos.customerOptionsHintClick') }}</p>
            </section>

            <!-- Payment method -->
            <section>
              <h3 class="mb-2 text-sm font-semibold text-gray-900">{{ t('payment.method') }}</h3>
              <div class="grid grid-cols-3 gap-2 sm:grid-cols-5" role="radiogroup" :aria-label="t('payment.method')">
                <button
                  v-for="m in PAYMENT_METHODS"
                  :key="m.key"
                  type="button"
                  role="radio"
                  :aria-checked="mainRow.method === m.key"
                  :class="[
                    'flex flex-col items-center justify-center gap-1 rounded-xl border px-2 py-2.5 text-center text-xs font-medium leading-tight transition-colors duration-150',
                    mainRow.method === m.key ? 'border-primary-600 bg-primary-50 text-primary-800 ring-1 ring-primary-600' : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300 hover:bg-gray-50',
                  ]"
                  @click="mainRow.method = m.key"
                >
                  <component :is="m.icon" class="h-5 w-5" /> {{ t(m.label) }}
                </button>
              </div>
              <input
                v-if="methodInfo(mainRow.method)?.reference"
                v-model="mainRow.reference"
                type="text"
                class="input mt-2"
                :aria-label="t('pos.pay.reference')"
                :placeholder="methodInfo(mainRow.method).reference === 'required' ? t('pos.referenceRequiredPh') : t('pos.referenceOptionalPh')"
              />
            </section>

            <!-- Amount received -->
            <section>
              <label for="pay-amount" class="mb-2 block text-sm font-semibold text-gray-900">
                {{ saleType === 'reservation' ? t('reservation.deposit') : saleType === 'credit' ? t('pos.pay.deposit') : t('pos.pay.received') }}
              </label>
              <div class="relative" dir="ltr">
                <input
                  id="pay-amount"
                  ref="amountInput"
                  v-model="mainRow.amount"
                  type="text"
                  inputmode="decimal"
                  enterkeyhint="done"
                  autocomplete="off"
                  :aria-invalid="Number.isNaN(parseAmount(mainRow.amount))"
                  :aria-describedby="'pay-amount-hint'"
                  :placeholder="formatNumber(settlement.exactRest ? settlement.mainAmount : 0)"
                  class="block h-16 w-full rounded-xl border border-gray-300 bg-white pl-4 pr-16 text-right text-3xl font-bold tabular-nums text-gray-900 placeholder:text-gray-300 focus:border-primary-500 focus:outline-none focus:ring-2 focus:ring-primary-500/25 aria-[invalid=true]:border-danger-400"
                />
                <span class="pointer-events-none absolute inset-y-0 right-4 flex items-center text-base font-semibold text-gray-400">DH</span>
              </div>
              <p id="pay-amount-hint" class="mt-1.5 text-xs text-gray-500">
                <template v-if="payRows.length > 1 && settlement.exactRest">{{ t('pos.splitPrimary', { amount: formatCurrency(settlement.mainAmount), method: t(methodInfo(mainRow.method).label) }) }}</template>
                <template v-else-if="saleType === 'credit'">{{ t('pos.depositCreditHint') }}</template>
                <template v-else-if="saleType === 'reservation'">{{ t('reservation.noDeposit') }}</template>
                <template v-else>{{ t('pos.pay.emptyIsExact', { amount: formatCurrency(amountDue) }) }}</template>
              </p>
              <div v-if="quickAmounts.length" class="mt-3 flex flex-wrap gap-2">
                <button
                  v-for="(v, i) in quickAmounts"
                  :key="v"
                  type="button"
                  :class="[
                    'h-10 rounded-full border px-4 text-sm font-semibold tabular-nums transition-colors',
                    parseAmount(mainRow.amount) === v ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300 hover:bg-gray-50',
                  ]"
                  @click="setMainAmount(v)"
                >
                  {{ i === 0 ? t('pos.pay.exact') : formatCurrency(v) }}
                </button>
              </div>

              <!-- Other methods (e.g. part by card) -->
              <ul v-if="payRows.length > 1" class="mt-4 space-y-2">
                <li v-for="(r, i) in payRows.slice(1)" :key="i" class="rounded-xl border border-gray-200 bg-gray-50 p-3">
                  <div class="flex items-center gap-2">
                    <select v-model="r.method" class="input h-11 min-w-0 flex-1 py-2" :aria-label="t('payment.method')">
                      <option v-for="m in PAYMENT_METHODS" :key="m.key" :value="m.key">{{ t(m.label) }}</option>
                    </select>
                    <div class="relative w-32 shrink-0 sm:w-36" dir="ltr">
                      <input
                        v-model="r.amount"
                        type="text"
                        inputmode="decimal"
                        autocomplete="off"
                        :aria-label="t('payment.amount')"
                        :aria-invalid="Number.isNaN(parseAmount(r.amount))"
                        placeholder="0,00"
                        class="input h-11 pr-10 text-right text-base font-semibold tabular-nums aria-[invalid=true]:border-danger-400"
                      />
                      <span class="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs font-semibold text-gray-400">DH</span>
                    </div>
                    <button type="button" class="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:bg-white hover:text-danger-600" :aria-label="t('pos.pay.removeMethod')" @click="removePayRow(i + 1)">
                      <TrashIcon class="h-5 w-5" />
                    </button>
                  </div>
                  <input
                    v-if="methodInfo(r.method)?.reference"
                    v-model="r.reference"
                    type="text"
                    class="input mt-2"
                    :aria-label="t('pos.pay.reference')"
                    :placeholder="methodInfo(r.method).reference === 'required' ? t('pos.referenceRequiredPh') : t('pos.referenceOptionalPh')"
                  />
                </li>
              </ul>
              <button
                v-if="!cart.hasTradeIn"
                type="button"
                class="mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-gray-300 text-sm font-medium text-gray-600 transition-colors hover:border-primary-400 hover:bg-primary-50/60 hover:text-primary-700"
                @click="addPayRow"
              >
                <PlusIcon class="h-4 w-4" /> {{ t('pos.splitAdd') }}
              </button>
            </section>

            <!-- Result: change to hand back, or what is still owed -->
            <section aria-live="polite" class="space-y-2">
              <div v-if="payRows.length > 1" class="flex items-center justify-between px-1 text-sm text-gray-600">
                <span>{{ t('pos.pay.receivedTotal') }}</span><span class="font-semibold tabular-nums text-gray-900" dir="ltr">{{ formatCurrency(settlement.received) }}</span>
              </div>

              <div v-if="settlement.errors.includes('invalidAmount')" class="rounded-2xl border border-danger-200 bg-danger-50 px-5 py-4 text-sm font-medium text-danger-700" role="alert">
                {{ t('pos.pay.invalidAmount') }}
              </div>
              <div v-else-if="settlement.errors.includes('nonCashOver')" class="rounded-2xl border border-danger-200 bg-danger-50 px-5 py-4 text-sm text-danger-700" role="alert">
                <p class="font-semibold">{{ t('pos.pay.tooMuch') }}</p>
                <p class="mt-0.5">{{ t('pos.pay.nonCashOver') }}</p>
              </div>

              <!-- Change -->
              <div v-else-if="settlement.change > 0" class="flex items-center justify-between gap-4 rounded-2xl border border-success-200 bg-success-50 px-5 py-4">
                <div class="min-w-0">
                  <p class="text-sm font-semibold text-success-800">{{ t('payment.change') }}</p>
                  <p class="mt-0.5 text-xs text-success-700">{{ t('pos.pay.changeHint', { received: formatCurrency(settlement.received), total: formatCurrency(amountDue) }) }}</p>
                </div>
                <p class="shrink-0 text-3xl font-bold tabular-nums text-success-700" dir="ltr">{{ formatCurrency(settlement.change) }}</p>
              </div>

              <!-- Still owed -->
              <template v-else-if="settlement.remaining > 0">
                <div v-if="saleType === 'credit'" class="flex items-center justify-between gap-4 rounded-2xl border border-blue-200 bg-blue-50 px-5 py-4">
                  <div class="min-w-0">
                    <p class="text-sm font-semibold text-blue-800">{{ t('pos.remainingCredit') }}</p>
                    <p class="mt-0.5 text-xs text-blue-700">{{ t('pos.pay.creditHint') }}</p>
                  </div>
                  <p class="shrink-0 text-3xl font-bold tabular-nums text-blue-700" dir="ltr">{{ formatCurrency(settlement.remaining) }}</p>
                </div>
                <div v-else-if="saleType === 'reservation'" class="flex items-center justify-between gap-4 rounded-2xl border border-purple-200 bg-purple-50 px-5 py-4">
                  <div class="min-w-0">
                    <p class="text-sm font-semibold text-purple-800">{{ t('pos.pay.remainingAtPickup') }}</p>
                    <p class="mt-0.5 text-xs text-purple-700">{{ t('pos.willBeReservedFor', { name: `${customer?.firstName || ''} ${customer?.lastName || ''}`.trim() }) }}</p>
                  </div>
                  <p class="shrink-0 text-3xl font-bold tabular-nums text-purple-700" dir="ltr">{{ formatCurrency(settlement.remaining) }}</p>
                </div>
                <div v-else class="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4">
                  <div class="flex items-center justify-between gap-4">
                    <p class="text-sm font-semibold text-amber-900">{{ t('payment.amountDue') }}</p>
                    <p class="text-3xl font-bold tabular-nums text-amber-700" dir="ltr">{{ formatCurrency(settlement.remaining) }}</p>
                  </div>
                  <div class="mt-3 grid gap-2 sm:grid-cols-2">
                    <label
                      :class="[
                        'flex cursor-pointer items-start gap-3 rounded-xl border bg-white p-3 text-sm transition-colors',
                        giveGapAsDiscount ? 'border-amber-500 ring-1 ring-amber-500' : 'border-amber-200 hover:border-amber-300',
                      ]"
                    >
                      <input v-model="giveGapAsDiscount" type="checkbox" class="mt-0.5 h-5 w-5 shrink-0 rounded border-gray-300 text-amber-600 focus:ring-amber-500" />
                      <span>
                        <span class="block font-semibold text-gray-900">{{ t('pos.pay.giveDiscount', { amount: formatCurrency(settlement.remaining) }) }}</span>
                        <span class="block text-xs text-gray-500">{{ t('pos.saleGoesTo', { amount: formatCurrency(round2(amountDue - settlement.remaining)) }) }}</span>
                      </span>
                    </label>
                    <button
                      v-if="!cart.hasTradeIn && creditOption"
                      type="button"
                      class="flex items-start gap-3 rounded-xl border border-amber-200 bg-white p-3 text-start text-sm transition-colors hover:border-amber-300"
                      @click="chooseSaleOption(creditOption)"
                    >
                      <component :is="creditOption.icon" class="mt-0.5 h-5 w-5 shrink-0 text-blue-600" />
                      <span>
                        <span class="block font-semibold text-gray-900">{{ t('pos.pay.toCredit') }}</span>
                        <span class="block text-xs text-gray-500">{{ customer ? t('pos.pay.toCreditHint') : t('pos.needsCustomer') }}</span>
                      </span>
                    </button>
                  </div>
                </div>
              </template>

              <!-- Paid exactly -->
              <div v-else class="flex items-center justify-between gap-4 rounded-2xl border border-gray-200 bg-gray-50 px-5 py-4">
                <div class="min-w-0">
                  <p class="text-sm font-semibold text-gray-800">{{ t('payment.change') }}</p>
                  <p class="mt-0.5 text-xs text-gray-500">{{ settlement.received > 0 ? t('pos.pay.paidExact') : t('pos.pay.nothingReceived') }}</p>
                </div>
                <p class="shrink-0 text-3xl font-bold tabular-nums text-gray-900" dir="ltr">{{ formatCurrency(0) }}</p>
              </div>
            </section>

            <!-- Trade-ins -->
            <div v-if="cart.hasTradeIn" class="overflow-hidden rounded-2xl border border-green-200 bg-white">
              <div class="divide-y divide-green-100 border-b border-green-100 bg-green-50">
                <div v-for="(d, i) in cart.tradeInDevices" :key="i" class="flex items-start justify-between gap-3 px-4 py-3">
                  <div class="flex min-w-0 items-start gap-3">
                    <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-green-100"><ArrowsRightLeftIcon class="h-5 w-5 text-green-700" /></div>
                    <div class="min-w-0">
                      <p v-if="i === 0" class="text-[11px] font-semibold uppercase tracking-wider text-green-700">{{ t('tradeIn.title') }}</p>
                      <p class="truncate font-medium text-gray-900">{{ d.brand }} {{ d.model }}</p>
                      <div class="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
                        <span v-if="d.condition" class="rounded border border-green-200 bg-white px-1.5 py-0.5 text-green-700">{{ t(`soldUnits.conditions.${d.condition}`) }}</span>
                        <span v-if="d.storage" class="rounded border border-gray-200 bg-white px-1.5 py-0.5 text-gray-600">{{ d.storage }}</span>
                        <span v-if="d.color" class="rounded border border-gray-200 bg-white px-1.5 py-0.5 text-gray-600">{{ d.color }}</span>
                        <span v-if="d.batteryHealth" class="rounded border border-gray-200 bg-white px-1.5 py-0.5 text-gray-600">🔋 {{ d.batteryHealth }}%</span>
                        <span class="font-semibold text-green-700">{{ formatCurrency(d.tradeInValue) }}</span>
                      </div>
                    </div>
                  </div>
                  <button type="button" class="shrink-0 rounded p-1 text-gray-500 hover:text-red-600" :aria-label="t('common.remove')" @click="cart.removeTradeIn(i)">
                    <XMarkIcon class="h-4 w-4" />
                  </button>
                </div>
                <button type="button" class="flex w-full items-center justify-center gap-1.5 px-4 py-2.5 text-sm font-medium text-green-700 transition-colors hover:bg-green-100" @click="showTradeIn = true">
                  <PlusIcon class="h-4 w-4" /> {{ t('tradeIn.addAnother') }}
                </button>
              </div>
              <div class="space-y-1.5 px-4 py-3 text-sm">
                <div v-if="settlement.discount > 0" class="flex justify-between text-amber-700">
                  <span>{{ t('pos.discount') }}</span><span class="tabular-nums">{{ formatCurrency(settlement.discount, 'DH', '-') }}</span>
                </div>
                <div class="flex items-center justify-between">
                  <span class="font-semibold text-gray-900">{{ t('tradeIn.finalAmount') }}</span>
                  <span class="text-xl font-bold tabular-nums text-green-700">{{ formatCurrency(settlement.saleTotal) }}</span>
                </div>
              </div>
            </div>
          </div>

          <!-- Actions -->
          <footer class="border-t border-gray-100 bg-white px-5 pt-3 sm:px-6" style="padding-bottom: max(1rem, env(safe-area-inset-bottom))">
            <!-- Always in view: what to hand back, or what is still owed -->
            <div :class="['mb-3 flex items-center justify-between gap-3 rounded-xl px-4 py-2.5', payStatus.tone]" aria-hidden="true">
              <span class="min-w-0 truncate text-sm font-semibold">{{ payStatus.label }}</span>
              <span v-if="payStatus.amount != null" class="shrink-0 text-xl font-bold tabular-nums" dir="ltr">{{ formatCurrency(payStatus.amount) }}</span>
            </div>
            <p v-if="paymentBlocker && !paymentError && !settlement.errors.length" class="mb-2 text-xs font-medium text-amber-700">{{ paymentBlocker }}</p>
            <div class="flex gap-3">
              <button type="button" class="btn-secondary h-12 px-5 text-base" :disabled="processing" @click="showPayment = false">{{ t('common.cancel') }}</button>
              <button
                type="submit"
                :class="['btn-primary h-12 flex-1 text-base', saleType === 'reservation' && 'bg-purple-600 hover:bg-purple-700 focus:ring-purple-500']"
                :disabled="processing || !!paymentBlocker"
              >
                <span v-if="processing" class="flex items-center gap-2"><span class="h-4 w-4 animate-spin rounded-full border-b-2 border-white" /> {{ t('pos.processing') }}</span>
                <span v-else>{{ saleType === 'reservation' ? t('reservation.title') : t('payment.complete') }}</span>
              </button>
            </div>
          </footer>
        </form>
      </div>
    </Teleport>

    <!-- Customer picker -->
    <Teleport to="body">
      <div v-if="showCustomerModal" class="modal-overlay" @click.self="closeCustomerModal">
        <div class="modal-content">
          <div class="modal-header">
            <h3 class="text-lg font-bold text-gray-900">{{ t('pos.selectCustomer') }}</h3>
            <button class="p-1 hover:bg-gray-100 rounded" @click="closeCustomerModal"><XMarkIcon class="w-5 h-5" /></button>
          </div>
          <div class="p-4 border-b space-y-3">
            <div class="flex gap-2">
              <div class="relative flex-1">
                <MagnifyingGlassIcon class="absolute start-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
                <input v-model="customerSearch" type="text" :placeholder="t('customers.search')" class="input ps-10" />
              </div>
              <button :class="['btn-primary shrink-0', showNewCustomer && 'bg-gray-200 text-gray-700 hover:bg-gray-300']" @click="showNewCustomer = !showNewCustomer">
                {{ showNewCustomer ? t('common.cancel') : t('customers.new') }}
              </button>
            </div>
            <div v-if="showNewCustomer" class="bg-gray-50 rounded-lg p-4 space-y-3">
              <div>
                <label class="label">{{ t('customers.firstName') }} *</label>
                <input v-model="newCustomer.firstName" type="text" class="input" :placeholder="t('customers.firstName')" required />
              </div>
              <div>
                <label class="label">{{ t('customers.lastName') }}</label>
                <input v-model="newCustomer.lastName" type="text" class="input" :placeholder="t('customers.lastName')" />
              </div>
              <div>
                <label class="label">{{ t('customers.phone') }}</label>
                <input v-model="newCustomer.phone" type="tel" class="input" :placeholder="t('customers.phone')" />
              </div>
              <button class="btn-primary w-full" :disabled="!newCustomer.firstName.trim() || createCustomer.isPending.value" @click="submitNewCustomer">
                {{ createCustomer.isPending.value ? t('common.loading') : t('customers.create') }}
              </button>
            </div>
          </div>
          <div class="modal-body max-h-80 overflow-y-auto p-0">
            <button v-for="c in customers" :key="c.id" class="w-full flex items-center gap-3 p-4 hover:bg-gray-50 border-b last:border-0" @click="chooseCustomer(c)">
              <div class="w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center">
                <span class="text-sm font-medium text-gray-600">{{ c.firstName[0] }}{{ c.lastName?.[0] || '' }}</span>
              </div>
              <div class="flex-1 text-start">
                <p class="font-medium text-gray-900">{{ c.firstName }} {{ c.lastName }}</p>
                <p class="text-sm text-gray-500">{{ c.phone }}</p>
              </div>
              <div v-if="c.balance < 0" class="text-end">
                <p class="text-sm font-medium text-danger-600">{{ formatCurrency(Math.abs(c.balance)) }}</p>
                <p class="text-xs text-gray-400">{{ t('pos.debt') }}</p>
              </div>
              <CheckCircleIcon v-if="customer?.id === c.id" class="w-5 h-5 text-success-500" />
            </button>
            <p v-if="!customers.length" class="p-4 text-center text-gray-500">{{ t('common.noResults') }}</p>
          </div>
          <div class="modal-footer">
            <button class="btn-secondary" @click="closeCustomerModal">{{ t('common.cancel') }}</button>
          </div>
        </div>
      </div>
    </Teleport>

    <ReceiptModal
      :is-open="showReceipt"
      :transaction-number="lastTransactionNumber"
      :items="receipt.items"
      :subtotal="receipt.subtotal"
      :tax="receipt.tax"
      :total="receipt.total"
      :amount-paid="receipt.amountPaid"
      :change="receipt.change"
      :payment-method="receipt.paymentMethod"
      :customer-name="customerName"
      :store-name="auth.storeName || 'CaissePro'"
      :cashier-name="cashierName"
      :apply-tva="cart.applyTva"
      :auto-print="autoPrint"
      @close="
        showReceipt = false;
        customer = null;
      "
    />
    <ProductDetailsModal :is-open="showDetails" :product="detailsItem" @close="closeDetails" @add-to-cart="onDetailsAdd" />
    <PackChoiceModal :is-open="showPack" :product="packProduct" :units-in-cart="packUnitsInCart" @close="closePack" @unit="packChooseUnit" @pack="packChooseBox" />
    <UnitSelectionModal
      v-if="unitPickerProduct"
      :is-open="showUnitPicker"
      :brand="unitPickerProduct?.variants?.brand || ''"
      :model="unitPickerProduct?.variants?.model || ''"
      :storage="unitPickerProduct?.variants?.storage"
      @close="closeUnitPicker"
      @select="onUnitPicked"
    />
    <ReturnModal :is-open="showReturnModal" :items="cart.items" :customer-name="cart.returnCustomer?.name" @close="showReturnModal = false" @confirm="confirmReturn" />

    <!-- Reserved device, no customer selected: complete it or sell to someone else -->
    <Teleport to="body">
      <div v-if="showReservedChoice && reservedChoiceUnit" class="modal-overlay" @click.self="closeReservedChoice">
        <div class="modal-content max-w-md">
          <div class="modal-header">
            <div class="flex items-center gap-3">
              <div class="w-10 h-10 rounded-full bg-purple-100 flex items-center justify-center"><BookmarkIcon class="w-5 h-5 text-purple-600" /></div>
              <h3 class="text-lg font-bold text-gray-900">{{ t('pos.reservedItem') }}</h3>
            </div>
            <button class="p-1 hover:bg-gray-100 rounded" @click="closeReservedChoice"><XMarkIcon class="w-5 h-5" /></button>
          </div>
          <div class="modal-body space-y-4">
            <div class="bg-gray-50 rounded-lg p-4">
              <p class="font-semibold text-gray-900">{{ reservedChoiceUnit.brand }} {{ reservedChoiceUnit.model }}</p>
              <p class="text-sm text-gray-500 font-mono">{{ reservedChoiceUnit.imei ? formatImei(reservedChoiceUnit.imei) : reservedChoiceUnit.serialNumber }}</p>
              <p class="font-bold text-gray-900 mt-1">{{ formatCurrency(reservedChoiceUnit.salePrice) }}</p>
            </div>
            <div class="bg-purple-50 rounded-lg p-4 space-y-2 text-sm">
              <div class="flex justify-between">
                <span class="text-gray-500">{{ t('reservation.reservedBy') }}</span>
                <span class="font-medium text-gray-900">{{ reservedChoiceUnit.reservedByCustomer?.firstName }} {{ reservedChoiceUnit.reservedByCustomer?.lastName }}</span>
              </div>
              <div v-if="reservedChoiceUnit.reservationDeposit" class="flex justify-between">
                <span class="text-gray-500">{{ t('debts.depositPaid') }}</span>
                <span class="font-medium text-purple-700">{{ formatCurrency(Number(reservedChoiceUnit.reservationDeposit)) }}</span>
              </div>
            </div>
            <p class="text-sm text-gray-600">{{ t('pos.whatToDo') }}</p>
            <div class="space-y-3">
              <button class="w-full p-4 border-2 border-purple-200 rounded-lg hover:border-purple-500 hover:bg-purple-50 transition-colors text-start" @click="choiceComplete">
                <div class="flex items-center gap-3">
                  <div class="w-10 h-10 rounded-full bg-purple-100 flex items-center justify-center"><CheckCircleIcon class="w-5 h-5 text-purple-600" /></div>
                  <div>
                    <p class="font-semibold text-gray-900">{{ t('pos.completeReservation') }}</p>
                    <p class="text-sm text-gray-500">{{ t('pos.customerPicksUp') }}</p>
                  </div>
                </div>
              </button>
              <button class="w-full p-4 border-2 border-gray-200 rounded-lg hover:border-warning-500 hover:bg-warning-50 transition-colors text-start" @click="choiceSellOther">
                <div class="flex items-center gap-3">
                  <div class="w-10 h-10 rounded-full bg-warning-100 flex items-center justify-center"><UserIcon class="w-5 h-5 text-warning-600" /></div>
                  <div>
                    <p class="font-semibold text-gray-900">{{ t('pos.sellToOther') }}</p>
                    <p class="text-sm text-gray-500">{{ t('pos.depositMustBeRefunded') }}</p>
                  </div>
                </div>
              </button>
            </div>
          </div>
          <div class="modal-footer"><button class="btn-secondary w-full" @click="closeReservedChoice">{{ t('common.cancel') }}</button></div>
        </div>
      </div>
    </Teleport>

    <!-- Complete a reservation: collect the balance and hand the device over -->
    <Teleport to="body">
      <div v-if="showCompleteReservation && completeUnit" class="modal-overlay" @click.self="closeCompleteReservation">
        <div class="modal-content max-w-md">
          <div class="modal-header">
            <div class="flex items-center gap-3">
              <div class="w-10 h-10 rounded-full bg-purple-100 flex items-center justify-center"><CheckCircleIcon class="w-5 h-5 text-purple-600" /></div>
              <h3 class="text-lg font-bold text-gray-900">{{ t('pos.completeReservation') }}</h3>
            </div>
            <button class="p-1 hover:bg-gray-100 rounded" @click="closeCompleteReservation"><XMarkIcon class="w-5 h-5" /></button>
          </div>
          <div class="modal-body space-y-4">
            <div v-if="completeError" class="bg-danger-50 border border-danger-200 rounded-lg p-3"><p class="text-sm text-danger-700">{{ completeError }}</p></div>
            <div class="bg-gray-50 rounded-lg p-4">
              <p class="font-semibold text-gray-900">{{ completeUnit.brand }} {{ completeUnit.model }}</p>
              <p class="text-sm text-gray-500 font-mono">{{ completeUnit.imei ? formatImei(completeUnit.imei) : completeUnit.serialNumber }}</p>
            </div>
            <div>
              <p class="text-sm text-gray-500">{{ t('pos.customer') }}</p>
              <p class="font-medium text-gray-900">{{ completeUnit.reservedByCustomer?.firstName }} {{ completeUnit.reservedByCustomer?.lastName }}</p>
            </div>
            <div class="bg-purple-50 rounded-lg p-4 space-y-2 text-sm">
              <div class="flex justify-between"><span class="text-gray-500">{{ t('pos.totalPrice') }}</span><span class="font-medium">{{ formatCurrency(completeUnit.salePrice) }}</span></div>
              <div class="flex justify-between">
                <span class="text-gray-500">{{ t('pos.depositPaid') }}</span><span class="font-medium text-purple-700">{{ formatCurrency(Number(completeUnit.reservationDeposit) || 0, 'DH', '-') }}</span>
              </div>
              <div class="flex justify-between pt-2 border-t border-purple-200">
                <span class="font-semibold text-gray-900">{{ t('payment.amountDue') }}</span>
                <span class="font-bold text-purple-700">{{ formatCurrency(Number(completeUnit.salePrice) - (Number(completeUnit.reservationDeposit) || 0)) }}</span>
              </div>
            </div>
            <div>
              <label class="block text-sm font-medium text-gray-700 mb-1">{{ t('payment.amount') }}</label>
              <div class="relative">
                <input
                  v-model.number="completeAmount"
                  type="number"
                  step="0.01"
                  min="0.01"
                  class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500 focus:border-transparent pe-16"
                />
                <span class="absolute end-3 top-1/2 -translate-y-1/2 text-gray-500">DH</span>
              </div>
            </div>
            <div>
              <label class="block text-sm font-medium text-gray-700 mb-2">{{ t('payment.method') }}</label>
              <div class="grid grid-cols-2 gap-2">
                <button
                  v-for="m in COMPLETE_METHODS"
                  :key="m.key"
                  type="button"
                  :class="[
                    'p-3 border rounded-lg text-sm font-medium transition-colors flex items-center gap-2',
                    completeMethod === m.key ? 'border-purple-500 bg-purple-50 text-purple-700' : 'border-gray-200 hover:border-gray-300 text-gray-700',
                  ]"
                  @click="completeMethod = m.key"
                >
                  <component :is="m.icon" class="w-5 h-5" /><span>{{ m.label }}</span>
                </button>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button class="btn-secondary" :disabled="completing" @click="closeCompleteReservation">{{ t('common.cancel') }}</button>
            <button class="btn-primary bg-purple-600 hover:bg-purple-700" :disabled="completing || completeAmount <= 0" @click="confirmCompleteReservation">
              <span v-if="completing" class="flex items-center gap-2"><span class="animate-spin rounded-full h-4 w-4 border-b-2 border-white" /> {{ t('pos.processing') }}</span>
              <span v-else>{{ t('customers.confirmPayment') }}</span>
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Selling a device someone else reserved -->
    <Teleport to="body">
      <div v-if="showReservedWarning && reservedWarningUnit" class="modal-overlay" @click.self="closeReservedWarning">
        <div class="modal-content max-w-md">
          <div class="modal-header">
            <div class="flex items-center gap-3">
              <div class="w-10 h-10 rounded-full bg-warning-100 flex items-center justify-center"><ExclamationTriangleIcon class="w-5 h-5 text-warning-600" /></div>
              <h3 class="text-lg font-bold text-gray-900">{{ t('reservation.warningTitle') }}</h3>
            </div>
            <button class="p-1 hover:bg-gray-100 rounded" @click="closeReservedWarning"><XMarkIcon class="w-5 h-5" /></button>
          </div>
          <div class="modal-body space-y-4">
            <div class="bg-gray-50 rounded-lg p-4">
              <p class="font-semibold text-gray-900">{{ reservedWarningUnit.brand }} {{ reservedWarningUnit.model }}</p>
              <p class="text-sm text-gray-500 font-mono">{{ reservedWarningUnit.imei ? formatImei(reservedWarningUnit.imei) : reservedWarningUnit.serialNumber }}</p>
              <p class="font-bold text-gray-900 mt-1">{{ formatCurrency(reservedWarningUnit.salePrice) }}</p>
            </div>
            <div class="bg-warning-50 border border-warning-200 rounded-lg p-4 text-sm text-warning-800">
              <p>
                {{
                  t('reservation.warningMessage', {
                    customer: `${reservedWarningUnit.reservedByCustomer?.firstName} ${reservedWarningUnit.reservedByCustomer?.lastName || ''}`,
                    deposit: formatCurrency(Number(reservedWarningUnit.reservationDeposit) || 0),
                  })
                }}
              </p>
            </div>
            <div class="space-y-2 text-sm">
              <div class="flex justify-between">
                <span class="text-gray-500">{{ t('reservation.reservedBy') }}</span>
                <span class="font-medium">{{ reservedWarningUnit.reservedByCustomer?.firstName }} {{ reservedWarningUnit.reservedByCustomer?.lastName }}</span>
              </div>
              <div v-if="reservedWarningUnit.reservationDeposit" class="flex justify-between">
                <span class="text-gray-500">{{ t('reservation.deposit') }}</span>
                <span class="font-medium">{{ formatCurrency(Number(reservedWarningUnit.reservationDeposit)) }}</span>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button class="btn-secondary" @click="closeReservedWarning">{{ t('common.cancel') }}</button>
            <button class="btn-primary bg-warning-600 hover:bg-warning-700" @click="confirmReservedWarning">{{ t('reservation.continueAnyway') }}</button>
          </div>
        </div>
      </div>
    </Teleport>

    <TradeInModal :is-open="showTradeIn" :cart-total="cart.total" @close="showTradeIn = false" @confirm="onTradeIn" />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />

    <!-- Phone / tablet: scan, running total and checkout always within thumb reach -->
    <template v-if="!cart.isReturnMode">
      <div class="h-24 shrink-0 lg:hidden" aria-hidden="true" />
      <div
        class="fixed inset-x-0 bottom-0 z-30 border-t border-gray-200 bg-white/95 px-3 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-2 shadow-[0_-4px_16px_-8px_rgb(0_0_0/0.2)] backdrop-blur print:hidden lg:hidden"
        role="region"
        :aria-label="t('pos.cart')"
      >
        <div class="mx-auto flex max-w-2xl items-center gap-2">
          <button type="button" class="btn-secondary h-12 shrink-0 gap-2 px-4 text-base" @click="showScanSheet = true">
            <ViewfinderCircleIcon class="h-6 w-6" /> <span>{{ t('pos.scanSheet.button') }}</span>
          </button>
          <button type="button" class="min-w-0 flex-1 rounded-lg px-2 py-1 text-end hover:bg-gray-50" :aria-label="t('pos.scanSheet.showCart')" @click="cartPanel?.scrollIntoView({ behavior: 'smooth', block: 'start' })">
            <span class="block text-[11px] font-medium text-gray-500">{{ t('pos.scanSheet.items', { n: cart.itemCount }) }}</span>
            <span class="block truncate text-xl font-bold tabular-nums text-gray-900" aria-live="polite">{{ formatCurrency(amountDue) }}</span>
          </button>
          <button type="button" class="btn-primary h-12 shrink-0 px-5 text-base" :disabled="cart.isEmpty" @click="goCheckout">{{ t('pos.checkout') }}</button>
        </div>
      </div>
    </template>

    <PosScanSheet
      :open="showScanSheet"
      :feedback="scanFeedback"
      :from-scanner="cashierFromScanner"
      @scanner="backToScanner"
      @close="showScanSheet = false"
      @code="addScannedCode"
      @pick="addPicked"
      @checkout="goCheckout"
    />
  </div>
</template>
