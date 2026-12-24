<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { ArrowPathIcon, Cog6ToothIcon, ComputerDesktopIcon, QrCodeIcon, ShoppingCartIcon, VideoCameraSlashIcon, ViewfinderCircleIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import { useBarcodeCamera } from '@/composables/useBarcodeCamera';
import { useScannerApp } from '@/composables/useScannerApp';
import { useDeviceSession } from '@/mobile/useDeviceSession';
import { loadMode, saveMode } from '@/mobile/deviceStore';
import LanguageSwitcher from '@/components/layout/LanguageSwitcher.vue';
import MobilePos from '@/components/mobile/MobilePos.vue';
import MobileScanner from '@/components/mobile/MobileScanner.vue';
import MobileNotices from '@/components/mobile/MobileNotices.vue';

/**
 * CaissePro Mobile (/scanner): the phone app, installable on the home screen. No sign-in on the phone: it is paired
 * once with a QR code shown by a computer (Phone → Add a phone), then stays paired (see mobile/useDeviceSession.js).
 * - Mobile POS: scan or search, cart, checkout on the phone, as the user who paired it (only when that pairing was
 *   allowed to sell);
 * - Scanner: the phone scans for a computer's POS.
 * The mode is remembered; settings show the connection and "Disconnect this phone".
 */
const { t } = useI18n();
const router = useRouter();
const device = useDeviceSession();
const { state } = device;
const app = useScannerApp();
const { canInstall, iosHint } = app;

const session = computed(() => state.session);
const mode = ref(loadMode() || '');
// The tabs are always there: Mobile POS shows why sales are off instead of disappearing.
const activeMode = computed(() => mode.value || (device.canSell.value ? 'pos' : 'scanner'));
function setMode(m) {
  mode.value = m;
  saveMode(m);
}
const settingsOpen = ref(false);
/** Mobile POS fills the screen under the top bar and tabs: its total and Checkout stay at the bottom. */
const posFull = computed(() => device.paired.value && !!session.value && activeMode.value === 'pos');
const checking = ref(false);
async function checkSales() {
  checking.value = true;
  try {
    await device.connect();
  } finally {
    checking.value = false;
  }
}

// ── Pairing: the installed app scans the computer's QR code itself (on iPhone the home screen app does not share
// Safari's storage, so a pairing made in Safari would not reach it) ──
const pairVideo = ref(null);
const pairManual = ref('');
const pairCam = useBarcodeCamera(pairVideo, (text) => claim(text), { rawQr: true });
async function claim(text) {
  pairCam.stop();
  if (await device.claim(text)) {
    settingsOpen.value = false;
    if (!loadMode()) setMode(device.canSell.value ? 'pos' : 'scanner');
  }
}
function submitPairManual() {
  const v = pairManual.value.trim();
  pairManual.value = '';
  if (v) claim(v);
}

/** A QR code opened with the phone's camera app brings the one-time code in the #fragment (never sent as part of the address). */
async function claimFromHash() {
  if (!/(^|[#&])(p|t)=/.test(window.location.hash)) return false;
  const text = window.location.href;
  router.replace({ path: '/scanner', hash: '' });
  await claim(text);
  return true;
}
const onHash = () => claimFromHash();

async function disconnect() {
  settingsOpen.value = false;
  await device.disconnect();
}
const onSession = (s) => (state.session = s);

const storeLine = computed(() => [session.value?.business, session.value?.store].filter(Boolean).join(' · '));
const statusText = computed(() => (state.status === 'online' ? t('scan.mobile.online') : t('scan.mobile.reconnecting')));
watch(
  () => state.notice,
  (n) => n === 'paired' && setTimeout(() => state.notice === 'paired' && (state.notice = ''), 4000),
);

onMounted(async () => {
  app.attach();
  window.addEventListener('hashchange', onHash);
  if (!(await claimFromHash())) await device.connect();
});
onBeforeUnmount(() => {
  app.detach();
  window.removeEventListener('hashchange', onHash);
});
</script>

<template>
  <div :class="['mx-auto flex w-full max-w-lg flex-col bg-gray-50', posFull ? 'h-[100dvh] overflow-hidden' : 'min-h-[100dvh]']">
    <!-- Top bar: business, connection, language, settings -->
    <header class="sticky top-0 z-30 shrink-0 flex items-center justify-between gap-2 border-b border-gray-200 bg-white px-4 py-2.5" style="padding-top: max(0.625rem, env(safe-area-inset-top))">
      <div class="min-w-0">
        <p class="font-bold text-gray-900">{{ t('scan.mobile.appName') }}</p>
        <p v-if="device.paired.value && session" class="flex items-center gap-1.5 truncate text-xs text-gray-500" data-testid="mobile-connection">
          <span class="h-2 w-2 shrink-0 rounded-full" :class="state.status === 'online' ? 'bg-success-500' : 'animate-pulse bg-warning-500'" />
          <span class="truncate">{{ storeLine || session.device.name }}</span>
        </p>
        <p v-else-if="device.paired.value" class="flex items-center gap-1.5 text-xs text-warning-700"><span class="h-2 w-2 animate-pulse rounded-full bg-warning-500" /> {{ t('scan.mobile.reconnecting') }}</p>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <LanguageSwitcher compact />
        <button v-if="device.paired.value" type="button" class="rounded-lg border border-gray-200 p-2 text-gray-600" :aria-label="t('scan.mobile.settings')" data-testid="mobile-settings" @click="settingsOpen = true">
          <Cog6ToothIcon class="h-5 w-5" />
        </button>
      </div>
    </header>

    <MobileNotices
      v-if="!device.paired.value"
      :can-install="canInstall"
      :ios-hint="iosHint"
      @install="app.install()"
      @dismiss="app.dismiss()"
    />

    <div v-if="state.status === 'loading'" class="flex flex-1 items-center justify-center text-sm text-gray-500">
      <ArrowPathIcon class="me-2 h-5 w-5 animate-spin" /> {{ t('common.loading') }}
    </div>

    <!-- Not paired: scan the computer's QR code -->
    <main v-else-if="state.status === 'unpaired'" class="flex flex-1 flex-col gap-3 p-4" data-testid="mobile-pair">
      <div v-if="state.notice && state.notice !== 'paired'" class="rounded-xl border border-warning-200 bg-warning-50 p-4 text-sm text-warning-900" role="alert">
        <p class="font-semibold">{{ t(`scan.phoneApp.reasons.${state.notice}.title`) }}</p>
        <p class="mt-1">{{ t(`scan.phoneApp.reasons.${state.notice}.hint`) }}</p>
      </div>
      <div class="rounded-xl border border-gray-200 bg-white p-5 text-center">
        <QrCodeIcon class="mx-auto h-12 w-12 text-primary-600" />
        <p class="mt-2 text-lg font-semibold text-gray-900">{{ t('scan.mobile.pairTitle') }}</p>
        <ol class="mt-2 list-decimal space-y-1 ps-5 text-start text-sm text-gray-600">
          <li>{{ t('scan.mobile.pairStep1') }}</li>
          <li>{{ t('scan.mobile.pairStep2') }}</li>
        </ol>
        <div v-show="pairCam.status.value !== 'idle'" dir="ltr" class="relative mt-4 aspect-square w-full overflow-hidden rounded-xl bg-black">
          <video ref="pairVideo" class="h-full w-full object-cover" muted playsinline />
          <div v-if="pairCam.status.value === 'scanning'" class="pointer-events-none absolute inset-10 rounded-2xl border-2 border-white/80" />
          <div v-if="pairCam.status.value === 'starting' || state.pairing" class="absolute inset-0 flex items-center justify-center text-sm text-white/80"><ArrowPathIcon class="me-2 h-5 w-5 animate-spin" /> {{ state.pairing ? t('scan.mobile.pairing') : t('scan.starting') }}</div>
          <div v-if="pairCam.status.value === 'error'" class="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-sm text-white">
            <VideoCameraSlashIcon class="h-8 w-8 text-white/70" />
            <p dir="auto">{{ t(`scan.errors.${pairCam.error.value}`) }}</p>
          </div>
        </div>
        <button v-if="pairCam.status.value !== 'scanning'" type="button" class="btn-primary mt-4 h-14 w-full justify-center text-lg" :disabled="state.pairing || pairCam.status.value === 'starting'" data-testid="mobile-pair-scan" @click="pairCam.start()">
          <ViewfinderCircleIcon class="h-6 w-6" /> {{ t('scan.mobile.pairScan') }}
        </button>
        <button v-else type="button" class="btn-secondary mt-4 h-12 w-full justify-center" @click="pairCam.stop()">{{ t('common.cancel') }}</button>
        <form class="mt-3 flex gap-2" @submit.prevent="submitPairManual">
          <input v-model="pairManual" class="input font-mono text-sm" dir="ltr" autocomplete="off" :placeholder="t('scan.mobile.pairPaste')" :aria-label="t('scan.mobile.pairPaste')" />
          <button type="submit" class="btn-secondary" :disabled="!pairManual.trim() || state.pairing">{{ t('scan.use') }}</button>
        </form>
        <p class="mt-4 flex items-start gap-2 text-start text-xs text-gray-500"><ComputerDesktopIcon class="h-4 w-4 shrink-0" /> {{ t('scan.mobile.pairSecurity') }}</p>
      </div>
    </main>

    <!-- Paired -->
    <template v-else>
      <template v-if="session">
        <MobileNotices :notice="state.notice" :offline="state.status === 'offline'" :can-install="canInstall" :ios-hint="iosHint" @retry="device.connect()" @install="app.install()" @dismiss="app.dismiss()" />

        <!-- Mode switch: Mobile POS | Scanner, always at the top; the cart is kept when switching -->
        <div class="mx-3 mt-2 grid shrink-0 grid-cols-2 gap-1 rounded-xl border border-gray-200 bg-white p-1" role="tablist" :aria-label="t('scan.app.modeLabel')">
          <button
            v-for="m in ['pos', 'scanner']"
            :key="m"
            type="button"
            role="tab"
            :aria-selected="activeMode === m"
            :class="['flex h-11 items-center justify-center gap-2 rounded-lg text-sm font-semibold', activeMode === m ? 'bg-gray-900 text-white' : 'text-gray-700 active:bg-gray-100']"
            :data-testid="`mobile-mode-${m}`"
            @click="setMode(m)"
          >
            <ShoppingCartIcon v-if="m === 'pos'" class="h-5 w-5" /><ViewfinderCircleIcon v-else class="h-5 w-5" />
            {{ m === 'pos' ? t('scan.mobile.modePos') : t('scan.mobile.modeScanner') }}
          </button>
        </div>

        <!-- KeepAlive: switching modes keeps the cart, the search and the last scan on screen -->
        <KeepAlive>
          <MobilePos
            v-if="activeMode === 'pos' && device.canSell.value"
            :key="`pos-${session.device.id}`"
            class="mt-2"
            :session="session"
            :api="device.api"
            :handle-error="device.handleError"
            :online="state.status === 'online'"
          />
          <MobileScanner v-else-if="activeMode === 'scanner'" :key="`scan-${session.device.id}`" :session="session" :api="device.api" :handle-error="device.handleError" @session="onSession" />
        </KeepAlive>

        <!-- Mobile POS while this phone may not sell: why, and how to turn it on -->
        <section v-if="activeMode === 'pos' && !device.canSell.value" class="m-3 rounded-2xl border border-warning-200 bg-warning-50 p-4 text-sm text-warning-900" role="status" data-testid="mobile-pos-off">
          <p class="text-base font-semibold">{{ t('scan.mobile.posOffTitle') }}</p>
          <p class="mt-1">{{ device.salesReason.value === 'account' ? t('scan.mobile.posOffAccount') : t('scan.mobile.posOffDevice', { tab: t('scan.devices.settingsTab') }) }}</p>
          <div class="mt-3 flex flex-wrap gap-2">
            <button type="button" class="btn-primary h-11" :disabled="checking" data-testid="mobile-pos-check" @click="checkSales">
              <ArrowPathIcon class="h-5 w-5" :class="checking && 'animate-spin'" /> {{ t('scan.mobile.checkAgain') }}
            </button>
            <button type="button" class="btn-secondary h-11" @click="setMode('scanner')"><ViewfinderCircleIcon class="h-5 w-5" /> {{ t('scan.mobile.modeScanner') }}</button>
          </div>
        </section>
      </template>
      <template v-else>
        <MobileNotices :offline="state.status === 'offline'" @retry="device.connect()" />
        <div class="flex flex-1 items-center justify-center p-6 text-center text-sm text-gray-500">{{ t('scan.mobile.offlineHint') }}</div>
      </template>
    </template>

    <!-- Settings: connection and disconnect -->
    <Teleport to="body">
      <div v-if="settingsOpen" class="fixed inset-0 z-50 flex items-end bg-black/40" @click.self="settingsOpen = false">
        <div class="mx-auto w-full max-w-lg rounded-t-2xl bg-white p-4" style="padding-bottom: max(1rem, env(safe-area-inset-bottom))" role="dialog" :aria-label="t('scan.mobile.settings')" data-testid="mobile-settings-sheet">
          <div class="flex items-center justify-between">
            <p class="text-lg font-bold text-gray-900">{{ t('scan.mobile.settings') }}</p>
            <button type="button" class="rounded p-1" :aria-label="t('common.close')" @click="settingsOpen = false"><XMarkIcon class="h-5 w-5" /></button>
          </div>
          <dl class="mt-3 divide-y divide-gray-100 rounded-xl border border-gray-200 text-sm">
            <div class="flex items-center justify-between gap-3 px-3 py-2.5">
              <dt class="text-gray-500">{{ t('scan.mobile.connection') }}</dt>
              <dd class="flex items-center gap-1.5 font-medium" :class="state.status === 'online' ? 'text-success-700' : 'text-warning-700'"><span class="h-2 w-2 rounded-full" :class="state.status === 'online' ? 'bg-success-500' : 'bg-warning-500'" /> {{ statusText }}</dd>
            </div>
            <div v-if="session" class="flex items-center justify-between gap-3 px-3 py-2.5"><dt class="text-gray-500">{{ t('scan.mobile.thisPhone') }}</dt><dd class="truncate font-medium text-gray-900">{{ session.device.name }}</dd></div>
            <div v-if="storeLine" class="flex items-center justify-between gap-3 px-3 py-2.5"><dt class="text-gray-500">{{ t('scan.mobile.business') }}</dt><dd class="truncate font-medium text-gray-900">{{ storeLine }}</dd></div>
            <div v-if="session?.pos" class="flex items-center justify-between gap-3 px-3 py-2.5"><dt class="text-gray-500">{{ t('scan.mobile.sellsAs') }}</dt><dd class="truncate font-medium text-gray-900">{{ [session.pos.user.firstName, session.pos.user.lastName].filter(Boolean).join(' ') }}</dd></div>
            <div v-if="session" class="flex items-center justify-between gap-3 px-3 py-2.5"><dt class="text-gray-500">{{ t('scan.mobile.access') }}</dt><dd class="font-medium text-gray-900">{{ session.pos ? t('scan.mobile.accessSales') : t('scan.mobile.accessScan') }}</dd></div>
          </dl>
          <div class="mt-3 flex items-center justify-between gap-3 rounded-xl border border-gray-200 px-3 py-2 text-sm">
            <span class="text-gray-500">{{ t('scan.mobile.language') }}</span>
            <LanguageSwitcher compact />
          </div>
          <p class="mt-2 text-xs text-gray-500">{{ t('scan.mobile.staysPaired') }}</p>
          <button type="button" class="btn-danger mt-4 h-12 w-full justify-center" data-testid="mobile-disconnect" @click="disconnect">{{ t('scan.mobile.disconnect') }}</button>
        </div>
      </div>
    </Teleport>
  </div>
</template>
