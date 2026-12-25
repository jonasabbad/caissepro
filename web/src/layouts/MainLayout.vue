<script setup>
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useQuery } from '@tanstack/vue-query';
import {
  HomeIcon,
  ShoppingCartIcon,
  BanknotesIcon,
  CubeIcon,
  DevicePhoneMobileIcon,
  ArrowsRightLeftIcon,
  UsersIcon,
  TruckIcon,
  ClipboardDocumentListIcon,
  CreditCardIcon,
  DocumentTextIcon,
  WrenchScrewdriverIcon,
  WalletIcon,
  ChartBarIcon,
  ScaleIcon,
  ArrowUturnLeftIcon,
  ReceiptPercentIcon,
  TagIcon,
  CheckBadgeIcon,
  UserGroupIcon,
  CalendarDaysIcon,
  SparklesIcon,
  Squares2X2Icon,
  FireIcon,
  QueueListIcon,
  ArrowRightOnRectangleIcon,
  Bars3Icon,
  XMarkIcon,
  LockClosedIcon,
  LockOpenIcon,
  TicketIcon,
  ExclamationTriangleIcon,
  ViewfinderCircleIcon,
} from '@heroicons/vue/24/outline';
import GlobalSearch from '@/components/layout/GlobalSearch.vue';
import ScanIdentify from '@/components/scan/ScanIdentify.vue';
import PhoneScannerPair from '@/components/scan/PhoneScannerPair.vue';
import { useScreenReceiver } from '@/composables/usePhoneScanner';
import KeyboardShortcuts from '@/components/layout/KeyboardShortcuts.vue';
import SubscriptionBanner from '@/components/layout/SubscriptionBanner.vue';
import LockedAccountsBanner from '@/components/layout/LockedAccountsBanner.vue';
import AnnouncementBanner from '@/components/layout/AnnouncementBanner.vue';
import PaperOrderModal from '@/components/layout/PaperOrderModal.vue';
import UnlockModal from '@/components/layout/UnlockModal.vue';
import BankTransferModal from '@/components/subscription/BankTransferModal.vue';
import { useAuthStore } from '@/stores/auth';
import { useSubscriptionStore } from '@/stores/subscription';
import { useActivity } from '@/composables/useActivity';
import { settingsApi } from '@/api/misc';
import LanguageSwitcher from '@/components/layout/LanguageSwitcher.vue';
import AppSidebar from '@/components/layout/AppSidebar.vue';
import { useSidebar } from '@/composables/useSidebar';
import { APP_CONFIG, Modules, Roles, SELLER_MODE_ROUTES } from '@/config/constants';
import { can, NAV_MODULES } from '@/utils/permissions';
import { hasManagerRole } from '@/utils/format';

// Label printing progress, on every page (loaded apart: it is not needed to start).
const PrintJobsDock = defineAsyncComponent(() => import('@/components/printing/PrintJobsDock.vue'));

// Tools for ChatGPT's browser (WebMCP): only loaded for the owner of a business that has AI integrations.
const WebMcpTools = defineAsyncComponent(() => import('@/components/integrations/WebMcpTools.vue'));

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
// On a computer, receive the scans of the phones that send to it (Phone button).
useScreenReceiver(auth.currentUser?.firstName);
const sub = useSubscriptionStore();
const { hasNavItem, productsLabelKey } = useActivity();

// A cashier account whose permissions were never set only has the till (POS-only screen, as before permissions).
// Once the owner sets its permissions it gets the menu, showing only what it may open.
const isCashierOnly = computed(() => auth.currentUser?.roles?.includes(Roles.CASHIER) && auth.currentUser?.roles?.length === 1 && !auth.currentUser?.customPermissions);
const onSubscriptionPage = computed(() => route.path.startsWith('/app/subscription'));
const isBlocked = computed(() => sub.blocked && !onSubscriptionPage.value);
const gatewayEnabled = computed(() => sub.status?.platformSettings?.paymentGatewayEnabled ?? true);
const platformRib = computed(() => sub.status?.platformSettings?.rib ?? null);
const platformBank = computed(() => sub.status?.platformSettings?.bankName ?? null);
const platformHolder = computed(() => sub.status?.platformSettings?.accountHolderName ?? null);
const renewalAmount = computed(() => Number(sub.status?.platformSettings?.firstPlanMonthlyPrice) || 0);

const showBankTransfer = ref(false);
const sidebarOpen = ref(false);
const { collapsed: sidebarCollapsed } = useSidebar();
// Phones: while the menu is open, the page behind it does not scroll (only the menu does).
watch(sidebarOpen, (open) => {
  document.documentElement.style.overflow = open ? 'hidden' : '';
});
onBeforeUnmount(() => (document.documentElement.style.overflow = ''));
const showPaperOrder = ref(false);
const showUnlock = ref(false);
const locking = ref(false);

onMounted(() => {
  sub.fetchStatus();
  sub.fetchUsage();
});

const { data: tenantSettings } = useQuery({
  queryKey: ['tenant-settings'],
  queryFn: () => settingsApi.getTenantSettings(),
  staleTime: 300_000,
});
const storeTitle = computed(() => tenantSettings.value?.storeName || t('app.name'));

async function lockAccount() {
  locking.value = true;
  try {
    await auth.lock();
    if (!SELLER_MODE_ROUTES.has(route.name)) router.push({ name: 'pos' });
  } finally {
    locking.value = false;
  }
}

const navigation = computed(() => [
  { id: 'dashboard', name: t('nav.dashboard'), href: '/app/dashboard', icon: HomeIcon },
  { id: 'pos', name: t('nav.pos'), href: '/app/pos', icon: ShoppingCartIcon },
  // Phones only: opens CaissePro Scanner (on a computer, POS and Products have their own scan buttons).
  { id: 'scan', name: t('nav.scan'), href: '/scanner', icon: ViewfinderCircleIcon, mobileOnly: true },
  { id: 'cashDrawer', name: t('nav.cashDrawer'), href: '/app/cash-drawer', icon: BanknotesIcon },
  { id: 'products', name: t(productsLabelKey.value), href: '/app/products', icon: CubeIcon },
  { id: 'soldUnits', name: t('nav.soldUnits'), href: '/app/sold-units', icon: DevicePhoneMobileIcon },
  { id: 'categories', name: t('nav.categories'), href: '/app/categories', icon: TagIcon },
  { id: 'brands', name: t('nav.brands'), href: '/app/brands', icon: CheckBadgeIcon },
  { id: 'inventoryMovements', name: t('nav.inventoryMovements'), href: '/app/inventory-movements', icon: ArrowsRightLeftIcon },
  { id: 'customers', name: t('nav.customers'), href: '/app/customers', icon: UsersIcon },
  { id: 'suppliers', name: t('nav.suppliers'), href: '/app/suppliers', icon: TruckIcon },
  { id: 'supplierOrders', name: t('nav.supplierOrders'), href: '/app/supplier-orders', icon: ClipboardDocumentListIcon },
  { id: 'supplierInvoices', name: t('nav.supplierInvoices'), href: '/app/supplier-invoices', icon: DocumentTextIcon },
  { id: 'transactions', name: t('nav.transactions'), href: '/app/transactions', icon: CreditCardIcon },
  { id: 'invoices', name: t('nav.invoices'), href: '/app/invoices', icon: DocumentTextIcon },
  { id: 'repairs', name: t('nav.repairs'), href: '/app/repairs', icon: WrenchScrewdriverIcon },
  { id: 'debts', name: t('nav.debts'), href: '/app/debts', icon: WalletIcon },
  { id: 'expenses', name: t('nav.expenses'), href: '/app/expenses', icon: ReceiptPercentIcon },
  { id: 'profitLoss', name: t('nav.profitLoss'), href: '/app/profit-loss', icon: ScaleIcon },
  { id: 'refunds', name: t('nav.refunds'), href: '/app/refunds', icon: ArrowUturnLeftIcon },
  { id: 'defectiveItems', name: t('nav.defectiveItems'), href: '/app/defective-items', icon: ExclamationTriangleIcon },
  { id: 'reports', name: t('nav.reports'), href: '/app/reports', icon: ChartBarIcon },
  { id: 'users', name: t('nav.users'), href: '/app/users', icon: UsersIcon },
  { id: 'employees', name: t('employees.title'), href: '/app/employees', icon: UserGroupIcon },
  { id: 'appointments', name: t('nav.appointments'), href: '/app/appointments', icon: CalendarDaysIcon },
  { id: 'services', name: t('nav.services'), href: '/app/services', icon: SparklesIcon },
  { id: 'tables', name: t('nav.tables'), href: '/app/tables', icon: Squares2X2Icon },
  { id: 'kitchen', name: t('nav.kitchen'), href: '/app/kitchen', icon: FireIcon },
  { id: 'menu', name: t('nav.menu'), href: '/app/menu', icon: QueueListIcon },
]);

const visibleNavigation = computed(() =>
  navigation.value.filter((item) => {
    if (auth.sellerMode && !SELLER_MODE_ROUTES.has(router.resolve(item.href).name)) return false;
    if (item.id === 'scan') return true; // every activity
    if (!hasNavItem(item.id)) return false;
    if (item.id === 'users') return false; // accounts are managed on the Sellers page
    const user = auth.currentUser;
    if (NAV_MODULES[item.id] && !can(user, NAV_MODULES[item.id], item.id === 'categories' ? 'edit' : 'view')) return false;
    if (['employees', 'expenses', 'profitLoss', 'refunds', 'defectiveItems', 'categories'].includes(item.id)) return hasManagerRole(user?.roles) || (!!user?.customPermissions && item.id === 'employees');
    return true;
  }),
);

const isActive = (href) => (href === '/app/dashboard' ? route.path === '/app/dashboard' : route.path.startsWith(href));


async function logout() {
  await auth.logout();
  router.push({ name: 'login' });
}

async function stopImpersonation() {
  window.location.href = (await auth.stopImpersonation()) ? '/app/superadmin' : '/login';
}

const roleLabel = computed(() => {
  const role = auth.currentUser?.roles?.[0];
  return role ? t(`roles.${role}`) : '';
});

const initials = computed(() => `${auth.currentUser?.firstName?.[0] ?? ''}${auth.currentUser?.lastName?.[0] ?? ''}`);
const supportLink = `https://wa.me/${APP_CONFIG.support.whatsapp}?text=${encodeURIComponent('Bonjour, je souhaite renouveler mon abonnement.')}`;
</script>

<template>
  <div class="min-h-screen bg-gray-50 print:min-h-0 print:bg-white">
    <Transition name="sidebar-backdrop">
      <div v-if="sidebarOpen" class="fixed inset-0 z-40 bg-slate-950/50 backdrop-blur-sm print:hidden lg:hidden" @click="sidebarOpen = false" />
    </Transition>

    <AppSidebar v-if="!isCashierOnly" :items="visibleNavigation" :open="sidebarOpen" :store-title="storeTitle" :is-active="isActive" @close="sidebarOpen = false" @logout="logout" />

    <div :class="['print:ps-0 transition-[padding] duration-200', !isCashierOnly && (sidebarCollapsed ? 'lg:ps-[4.5rem]' : 'lg:ps-64')]">
      <!-- Cashier-only header -->
      <header v-if="isCashierOnly" class="safe-top sticky top-0 z-30 bg-white shadow-sm print:hidden">
        <div class="flex h-16 items-center justify-between px-4 lg:px-8">
          <div class="text-sm font-medium text-gray-900">{{ auth.currentUser?.firstName }} {{ auth.currentUser?.lastName }}</div>
          <div class="flex items-center gap-2">
            <button class="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-stone-700 transition-colors hover:bg-gray-100" @click="showPaperOrder = true">
              <TicketIcon class="h-4 w-4" />
              <span class="hidden sm:inline">{{ t('paperOrders.button') }}</span>
            </button>
            <LanguageSwitcher compact />
            <button class="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-red-600 transition-colors hover:bg-red-50" @click="logout">
              <ArrowRightOnRectangleIcon class="h-4 w-4" /> {{ t('nav.logout') }}
            </button>
          </div>
        </div>
      </header>

      <!-- Main header -->
      <header v-else class="safe-top sticky top-0 z-30 bg-white shadow-sm print:hidden">
        <div class="flex h-16 items-center justify-between px-4 lg:px-8">
          <button class="rounded-lg p-2 hover:bg-gray-100 lg:hidden" @click="sidebarOpen = !sidebarOpen">
            <XMarkIcon v-if="sidebarOpen" class="h-6 w-6" />
            <Bars3Icon v-else class="h-6 w-6" />
          </button>
          <div class="flex flex-1 justify-center"><GlobalSearch /></div>
          <div class="flex shrink-0 items-center gap-1.5 sm:gap-3">
            <ScanIdentify />
            <PhoneScannerPair />
            <LanguageSwitcher compact />
            <template v-if="auth.hasModule(Modules.SELLER_MODE)">
              <button
                v-if="auth.sellerMode"
                class="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 sm:px-3 text-sm font-medium text-amber-800 transition-colors hover:bg-amber-100"
                @click="showUnlock = true"
              >
                <LockOpenIcon class="h-4 w-4" />
                <span class="hidden sm:inline">{{ t('sellerMode.unlock') }}</span>
              </button>
              <button
                v-else
                :disabled="locking"
                class="flex items-center gap-2 rounded-lg border border-stone-200 px-2.5 py-2 sm:px-3 text-sm font-medium text-stone-700 transition-colors hover:border-stone-300 hover:bg-gray-50 disabled:opacity-50"
                @click="lockAccount"
              >
                <LockClosedIcon class="h-4 w-4" />
                <span class="hidden sm:inline">{{ t('sellerMode.lock') }}</span>
              </button>
            </template>
            <button
              class="flex items-center gap-2 rounded-lg border border-stone-200 px-2.5 py-2 sm:px-3 text-sm font-medium text-stone-700 transition-colors hover:border-stone-300 hover:bg-gray-50"
              @click="showPaperOrder = true"
            >
              <TicketIcon class="h-4 w-4" />
              <span class="hidden sm:inline">{{ t('paperOrders.button') }}</span>
            </button>
            <div class="flex items-center gap-3">
              <div class="hidden text-end sm:block">
                <p class="text-sm font-medium text-gray-900">{{ auth.currentUser?.firstName }} {{ auth.currentUser?.lastName }}</p>
                <p class="text-xs text-gray-500">{{ roleLabel }}</p>
              </div>
              <div class="hidden h-10 w-10 items-center justify-center rounded-full bg-primary-100 min-[360px]:flex">
                <span class="text-sm font-medium text-primary-800">{{ initials }}</span>
              </div>
            </div>
          </div>
        </div>
      </header>

      <SubscriptionBanner @show-bank-transfer="showBankTransfer = true" />
      <LockedAccountsBanner />
      <AnnouncementBanner />

      <div v-if="auth.isImpersonating" class="flex items-center justify-between bg-amber-500 px-4 py-2 text-white print:hidden">
        <div class="flex items-center gap-2 text-sm font-medium">
          <ExclamationTriangleIcon class="h-5 w-5" />
          <span>{{ t('impersonation.banner', { name: `${auth.currentUser?.firstName} ${auth.currentUser?.lastName}` }) }}</span>
        </div>
        <button class="rounded-md bg-white px-3 py-1 text-sm font-medium text-amber-700 transition-colors hover:bg-amber-50" @click="stopImpersonation">
          {{ t('impersonation.stop') }}
        </button>
      </div>

      <!-- Blocked (expired / suspended / cancelled) -->
      <div v-if="isBlocked" class="flex min-h-[60vh] items-center justify-center p-8">
        <div class="max-w-md text-center">
          <div class="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-full bg-red-100">
            <LockClosedIcon class="h-8 w-8 text-red-600" />
          </div>
          <h2 class="mb-2 text-xl font-bold text-gray-900">
            {{
              sub.blockedReason === 'suspended'
                ? t('subscription.expired.suspendedTitle')
                : sub.blockedReason === 'cancelled'
                  ? t('subscription.expired.cancelledTitle')
                  : t('subscription.expired.title')
            }}
          </h2>
          <p class="mb-6 text-gray-500">
            {{
              sub.blockedReason === 'suspended'
                ? t('subscription.expired.suspendedMessage')
                : sub.blockedReason === 'cancelled'
                  ? t('subscription.expired.cancelledMessage')
                  : t('subscription.expired.message')
            }}
          </p>
          <div class="space-y-3">
            <RouterLink
              v-if="gatewayEnabled"
              to="/app/subscription"
              class="block w-full rounded-lg bg-stone-900 py-2.5 text-sm font-medium text-white transition-colors hover:bg-stone-800"
            >
              {{ t('subscription.expired.renew') }}
            </RouterLink>
            <button
              v-else
              class="block w-full rounded-lg bg-stone-900 py-2.5 text-sm font-medium text-white transition-colors hover:bg-stone-800"
              @click="showBankTransfer = true"
            >
              {{ t('subscription.expired.renew') }}
            </button>
            <a
              :href="supportLink"
              target="_blank"
              rel="noopener"
              class="block w-full rounded-lg border border-gray-200 py-2.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50"
            >
              {{ t('subscription.expired.contactSupport') }}
            </a>
          </div>
        </div>
      </div>

      <main v-else class="safe-bottom p-4 print:p-0 lg:p-8">
        <Suspense>
          <RouterView />
          <template #fallback>
            <div class="flex h-64 items-center justify-center">
              <p class="text-gray-500">{{ t('common.loading') }}</p>
            </div>
          </template>
        </Suspense>
      </main>
    </div>

    <div class="print:hidden"><KeyboardShortcuts /></div>
    <PrintJobsDock />
    <WebMcpTools v-if="auth.currentUser?.aiIntegrations" />

    <BankTransferModal
      :show="showBankTransfer"
      :amount="renewalAmount"
      :rib="platformRib"
      :bank-name="platformBank"
      :account-holder-name="platformHolder"
      @close="showBankTransfer = false"
    />
    <PaperOrderModal :show="showPaperOrder" @close="showPaperOrder = false" />
    <UnlockModal :show="showUnlock" @close="showUnlock = false" />

    <div v-if="auth.lockNotice" class="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex justify-center px-4 print:hidden">
      <div class="flex items-center gap-2 rounded-lg bg-stone-900 px-4 py-3 text-sm text-white shadow-sm">
        <LockClosedIcon class="h-4 w-4 shrink-0" />
        <span>{{ t('sellerMode.blocked') }}</span>
      </div>
    </div>
  </div>
</template>
