<script setup>
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowPathIcon, CheckCircleIcon, ComputerDesktopIcon, ExclamationTriangleIcon, VideoCameraSlashIcon, ViewfinderCircleIcon } from '@heroicons/vue/24/outline';
import { useBarcodeCamera } from '@/composables/useBarcodeCamera';
import { apiErrorMessage } from '@/api/http';
import { formatCurrency } from '@/utils/format';
import { itemCost } from '@/utils/cost';
import { formatImei } from '@/api/soldUnits';

/**
 * Scanner mode (CaissePro Mobile): the phone as a wireless barcode scanner for a computer's POS. Each code goes to
 * the computer this phone chose (it lands in that page's cart / search) and the phone shows what CaissePro knows
 * about it (name, selling price, stock; cost when the business shows it). The camera stays on: the same barcode held
 * in view is sent once.
 */
const props = defineProps({
  session: { type: Object, required: true },
  api: { type: Function, required: true },
  handleError: { type: Function, required: true },
});
const emit = defineEmits(['session']);
const { t } = useI18n();

const screens = computed(() => props.session.screens || []);
const current = computed(() => screens.value.find((s) => s.id === props.session.device.screenId) || null);

const video = ref(null);
const scanning = ref(false);
const busy = ref(false);
const result = ref(null);
const sent = ref(false);
const target = ref(null);
const error = ref('');
const recent = ref([]);
const manual = ref('');
const { status, error: cameraError, cameras, cameraId, start, stop, submit } = useBarcodeCamera(video, handle, { continuous: true });

async function handle(code) {
  busy.value = true;
  error.value = '';
  result.value = { code };
  sent.value = false;
  target.value = null;
  try {
    const r = await props.api().scan(code, true);
    result.value = r.result;
    sent.value = r.sent;
    target.value = r.target;
    recent.value = [{ code, name: label(r.result), sent: r.sent }, ...recent.value.filter((h) => h.code !== code)].slice(0, 8);
  } catch (e) {
    if (await props.handleError(e)) error.value = e?.response ? '' : t('scan.phone.offline');
    else error.value = apiErrorMessage(e);
  } finally {
    busy.value = false;
  }
}
function label(r) {
  const p = r?.products?.[0];
  if (p) return p.name;
  const u = r?.units?.[0];
  if (u) return `${u.brand} ${u.model}`;
  if (r?.modelBarcode) return `${r.modelBarcode.brand} ${r.modelBarcode.model}`;
  if (r?.imei?.device) return `${r.imei.device.brand} ${r.imei.device.model}`;
  return t('scan.phone.unknownShort');
}
function toggleCamera() {
  scanning.value = !scanning.value;
  if (scanning.value) start();
  else stop();
}
function submitManual() {
  const c = manual.value.trim();
  manual.value = '';
  if (c) submit(c);
}
async function chooseTarget(screenId) {
  try {
    const d = await props.api().setTarget(screenId || null);
    emit('session', { ...props.session, device: d });
  } catch (e) {
    if (!(await props.handleError(e))) error.value = apiErrorMessage(e);
  }
}
const showCost = computed(() => !!result.value?.showCost);
const stockClass = (n) => (n <= 0 ? 'text-danger-700' : n <= 3 ? 'text-warning-700' : 'text-success-700');

// Locked phone, other app or POS mode: the camera is released, and opened again when coming back.
let shown = true;
function resume() {
  if (shown && scanning.value && document.visibilityState === 'visible' && status.value !== 'scanning' && status.value !== 'starting') start();
}
function onVisibility() {
  if (document.visibilityState === 'hidden') stop();
  else resume();
}
onDeactivated(() => ((shown = false), stop()));
onActivated(() => ((shown = true), resume()));
// Opens the camera straight away when the phone already allowed it (launched from the home screen).
async function autoStart() {
  try {
    const p = await navigator.permissions?.query({ name: 'camera' });
    if (p?.state === 'granted') {
      scanning.value = true;
      resume();
    }
  } catch {
    /* the browser cannot tell: wait for the Scan button */
  }
}
onMounted(() => {
  document.addEventListener('visibilitychange', onVisibility);
  autoStart();
});
onBeforeUnmount(() => document.removeEventListener('visibilitychange', onVisibility));
</script>

<template>
  <div class="flex flex-1 flex-col" data-testid="mobile-scanner">
  <slot name="notices" />
  <div class="flex flex-1 flex-col gap-3 p-3 pb-28">
    <!-- Where the scans go, and whether that computer is connected -->
    <div class="rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm">
      <label class="flex items-center justify-between gap-2" for="scan-target">
        <span class="flex items-center gap-2 font-medium text-gray-900"><ComputerDesktopIcon class="h-5 w-5 shrink-0 text-gray-500" /> {{ t('scan.phoneApp.sendTo') }}</span>
        <span v-if="current" class="flex items-center gap-1.5 text-xs" :class="current.online ? 'text-success-700' : 'text-warning-700'" data-testid="mobile-scanner-target-status">
          <span class="h-2 w-2 rounded-full" :class="current.online ? 'bg-success-500' : 'bg-warning-500'" /> {{ current.online ? t('scan.phoneApp.online') : t('scan.phoneApp.offline') }}
        </span>
      </label>
      <select id="scan-target" class="input mt-2 h-11" :value="session.device.screenId || ''" @change="chooseTarget($event.target.value)">
        <option value="">{{ t('scan.phoneApp.lookupOnly') }}</option>
        <option v-for="s in screens" :key="s.id" :value="s.id">{{ s.name }}{{ s.userName ? ` (${s.userName})` : '' }} — {{ s.online ? t('scan.phoneApp.online') : t('scan.phoneApp.offline') }}</option>
      </select>
      <p v-if="current && !current.online" class="mt-1 text-xs text-warning-700">{{ t('scan.phoneApp.targetOffline', { name: current.name }) }}</p>
      <p v-else-if="!session.device.screenId" class="mt-1 text-xs text-gray-500">{{ t('scan.phoneApp.noTargetHint') }}</p>
    </div>

    <!-- Camera -->
    <div dir="ltr" class="relative aspect-[4/3] w-full overflow-hidden rounded-xl bg-black">
      <video ref="video" class="h-full w-full object-cover" muted playsinline />
      <div v-if="status === 'scanning'" class="pointer-events-none absolute inset-x-6 top-1/2 h-24 -translate-y-1/2 rounded-lg border-2 border-white/80"><div class="absolute inset-x-2 top-1/2 h-0.5 bg-danger-500/80" /></div>
      <div v-if="status === 'starting'" class="absolute inset-0 flex items-center justify-center text-sm text-white/80"><ArrowPathIcon class="me-2 h-5 w-5 animate-spin" /> {{ t('scan.starting') }}</div>
      <div v-if="status === 'idle'" class="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-sm text-white/80"><ViewfinderCircleIcon class="h-10 w-10" /><p dir="auto">{{ t('scan.phone.tapToScan') }}</p></div>
      <div v-if="status === 'error'" class="absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center text-sm text-white">
        <VideoCameraSlashIcon class="h-8 w-8 text-white/70" />
        <p dir="auto">{{ t(`scan.errors.${cameraError}`) }}</p>
      </div>
    </div>
    <select v-if="cameras.length > 1" v-model="cameraId" class="input py-1.5 text-sm" :aria-label="t('scan.camera')">
      <option v-for="(c, i) in cameras" :key="c.deviceId" :value="c.deviceId">{{ c.label || `${t('scan.camera')} ${i + 1}` }}</option>
    </select>

    <!-- Last scan -->
    <section v-if="result" class="rounded-xl border border-gray-200 bg-white p-4" aria-live="polite" data-testid="mobile-scanner-result">
      <p class="font-mono text-lg font-semibold text-gray-900" dir="ltr">{{ result.code }}</p>
      <p v-if="busy" class="mt-2 flex items-center gap-2 text-sm text-gray-500"><ArrowPathIcon class="h-4 w-4 animate-spin" /> {{ t('common.loading') }}</p>
      <p v-else-if="error" class="mt-2 rounded-lg bg-danger-50 p-3 text-sm text-danger-700" role="alert">{{ error }}</p>
      <template v-else>
        <p v-if="sent" class="mt-2 flex items-center gap-1.5 rounded-lg bg-success-50 px-3 py-2 text-sm text-success-800"><CheckCircleIcon class="h-5 w-5 shrink-0" /> {{ t('scan.phoneApp.sentTo', { name: target?.name }) }}</p>
        <p v-else-if="target && !target.online" class="mt-2 flex items-center gap-1.5 rounded-lg bg-warning-50 px-3 py-2 text-sm text-warning-800"><ExclamationTriangleIcon class="h-5 w-5 shrink-0" /> {{ t('scan.phoneApp.notSent', { name: target.name }) }}</p>
        <div v-for="p in result.products || []" :key="p.id" class="mt-3 border-t border-gray-100 pt-3">
          <p v-if="p.category?.name || p.categoryName" class="text-xs font-semibold uppercase tracking-wide text-gray-500">{{ p.category?.name || p.categoryName }}</p>
          <p class="text-lg font-semibold text-gray-900">{{ p.name }}</p>
          <dl class="mt-2 grid grid-cols-3 gap-2 text-sm">
            <div class="rounded-xl border border-primary-200 bg-primary-50 px-3 py-2"><dt class="text-xs font-semibold text-primary-700">{{ t('scan.phone.price') }}</dt><dd class="font-bold tabular-nums text-primary-900">{{ formatCurrency(p.retailPrice) }}</dd></div>
            <div v-if="showCost && p.costPrice != null" class="rounded-xl border border-orange-200 bg-orange-50 px-3 py-2"><dt class="text-xs font-semibold text-orange-700">{{ t('scan.phone.cost') }}</dt><dd class="font-bold tabular-nums text-orange-800">{{ formatCurrency(itemCost(p, false)) }}</dd></div>
            <div class="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2"><dt class="text-xs font-semibold text-gray-600">{{ t('scan.phone.stock') }}</dt><dd class="font-bold tabular-nums" :class="stockClass(p.stockQuantity)">{{ p.stockQuantity }}</dd></div>
          </dl>
        </div>
        <div v-for="u in result.units || []" :key="u.id" class="mt-3 border-t border-gray-100 pt-3">
          <p class="text-xs font-semibold uppercase tracking-wide text-gray-500">{{ t('scan.device') }} · {{ t(`scan.states.${u.soldAt ? 'sold' : u.reservedAt ? 'reserved' : 'inStock'}`) }}</p>
          <p class="text-lg font-semibold text-gray-900">{{ u.brand }} {{ u.model }}</p>
          <p v-if="u.storage || u.color" class="text-sm text-gray-600">{{ $ltr([u.storage, u.color].filter(Boolean).join(' · ')) }}</p>
          <p class="font-mono text-xs text-gray-500" dir="ltr">{{ u.imei ? formatImei(u.imei) : u.serialNumber || u.ref }}</p>
          <dl class="mt-2 grid grid-cols-2 gap-2 text-sm">
            <div class="rounded-xl border border-primary-200 bg-primary-50 px-3 py-2"><dt class="text-xs font-semibold text-primary-700">{{ t('scan.phone.price') }}</dt><dd class="font-bold tabular-nums text-primary-900">{{ formatCurrency(u.salePrice) }}</dd></div>
            <div v-if="showCost && u.purchasePrice != null" class="rounded-xl border border-orange-200 bg-orange-50 px-3 py-2"><dt class="text-xs font-semibold text-orange-700">{{ t('scan.phone.cost') }}</dt><dd class="font-bold tabular-nums text-orange-800">{{ formatCurrency(itemCost(u, true)) }}</dd></div>
          </dl>
        </div>
        <div v-if="result.modelBarcode" class="mt-3 rounded-lg border border-primary-200 bg-primary-50 p-3 text-sm">
          <p class="font-semibold text-primary-900">{{ t('scan.boxModel', { device: [result.modelBarcode.brand, result.modelBarcode.model, result.modelBarcode.storage, result.modelBarcode.color].filter(Boolean).join(' ') }) }}</p>
          <p class="text-xs text-primary-800">{{ t('scan.boxModelHint') }}</p>
        </div>
        <div v-if="result.imei" class="mt-3 rounded-lg bg-gray-50 p-3 text-sm">
          <p class="font-semibold text-gray-900">{{ result.imei.device ? t('scan.imeiIdentified', { device: [result.imei.device.brand, result.imei.device.model].join(' ') }) : t('scan.imeiUnknown') }}</p>
          <p class="text-xs text-gray-500">{{ t('scan.imeiNotInStock') }}</p>
        </div>
        <p v-if="!result.found && !result.imei" class="mt-3 rounded-lg border border-warning-200 bg-warning-50 p-3 text-sm text-warning-900">{{ t('scan.unknown') }} — {{ t('scan.phone.unknownPaired') }}</p>
      </template>
    </section>

    <form class="flex gap-2" @submit.prevent="submitManual">
      <input v-model="manual" class="input h-11 font-mono" dir="ltr" autocomplete="off" :placeholder="t('scan.manualPlaceholder')" :aria-label="t('scan.manualPlaceholder')" />
      <button type="submit" class="btn-secondary" :disabled="!manual.trim()">{{ t('scan.use') }}</button>
    </form>

    <section v-if="recent.length > 1" class="rounded-xl border border-gray-200 bg-white p-3">
      <p class="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">{{ t('scan.phone.recent') }}</p>
      <ul class="divide-y divide-gray-100 text-sm">
        <li v-for="h in recent.slice(1)" :key="h.code" class="flex items-center justify-between gap-2 py-1.5">
          <span class="truncate text-gray-800">{{ h.name }}</span><span class="font-mono text-xs text-gray-500" dir="ltr">{{ h.code }}</span>
        </li>
      </ul>
    </section>

    <div class="fixed inset-x-0 bottom-0 z-20 border-t border-gray-200 bg-white/95 p-3 backdrop-blur" style="padding-bottom: max(0.75rem, env(safe-area-inset-bottom))">
      <button type="button" :class="['mx-auto flex h-14 w-full max-w-lg justify-center text-lg', scanning ? 'btn-secondary' : 'btn-primary']" :aria-pressed="scanning" data-testid="mobile-scanner-toggle" @click="toggleCamera">
        <ViewfinderCircleIcon class="h-6 w-6" /> {{ scanning ? t('scan.mobile.stopScanning') : t('scan.phone.scan') }}
      </button>
    </div>
  </div>
  </div>
</template>
