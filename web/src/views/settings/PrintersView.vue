<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { AdjustmentsHorizontalIcon, ArrowLeftIcon, CheckCircleIcon, NoSymbolIcon, Battery50Icon, PencilSquareIcon, PlusIcon, PrinterIcon, StarIcon, TrashIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import { StarIcon as StarSolid } from '@heroicons/vue/24/solid';
import { profileOf, profiles } from '@/printing/registry';
import { usePrinters } from '@/composables/usePrinters';
import { printMethods } from '@/printing/labelPdf';
import { useAuthStore } from '@/stores/auth';
import { can } from '@/utils/permissions';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';
import CalibrationPanel from '@/components/printing/CalibrationPanel.vue';
import PrintJobCard from '@/components/printing/PrintJobCard.vue';

/** Label printers of this computer: add, connect, test, choose the one labels go to. Kept in this browser only. */
const { t } = useI18n();
const auth = useAuthStore();
const { manager, state, support, errorText, connectionOf } = usePrinters();
const canEdit = computed(() => can(auth.currentUser, 'settings', 'edit'));
// What this device can print with. Without Bluetooth the page stays: the other ways are listed, and printers saved here stay visible.
const methods = printMethods();
const ways = computed(() => [
  { key: 'bluetooth', ok: support === 'ok', text: support === 'ok' ? t('printers.methods.bluetoothOk') : methods.ios ? t('printers.methods.bluetoothIos') : errorText(support) },
  { key: 'window', ok: true, text: methods.ios ? t('printers.methods.windowIos') : t('printers.methods.windowText') },
  { key: 'pdf', ok: true, text: methods.ios ? t('printers.methods.pdfIos') : t('printers.methods.pdfText') },
]);

const errors = ref({});
const busy = ref({});
async function act(id, what, fn) {
  busy.value = { ...busy.value, [id]: what };
  errors.value = { ...errors.value, [id]: '' };
  try {
    await fn();
  } catch (e) {
    errors.value = { ...errors.value, [id]: { text: errorText(e), code: e?.code } };
  } finally {
    busy.value = { ...busy.value, [id]: '' };
  }
}
const connect = (p, all = false) => act(p.id, 'connect', () => manager.connect(p.id, { all }));
const disconnect = (p) => act(p.id, 'disconnect', () => manager.disconnect(p.id));

// The test label is printed from the calibration, where its size is chosen: a test of the wrong size misleads.
const calibrating = ref(null);
const toggle = (p) => (calibrating.value = calibrating.value === p.id ? null : p.id);

// ── Add / edit ──
const form = ref(null);
const formProfile = computed(() => (form.value ? profileOf(form.value.profileId) : null));
function openForm(p) {
  const profile = p ? profileOf(p.profileId) : profiles()[0];
  form.value = p ? { ...p } : { profileId: profile.id, name: '', density: profile.density.default, speed: profile.speed.default, media: profile.media.kinds[0] };
}
function modelChanged() {
  const p = formProfile.value;
  Object.assign(form.value, { density: p.density.default, speed: p.speed.default, media: p.media.kinds[0] });
}
async function save() {
  await manager.savePrinter({ ...form.value, name: form.value.name.trim() || `${formProfile.value.manufacturer} ${formProfile.value.model}` });
  form.value = null;
}
const removing = ref(null);
async function remove() {
  await manager.removePrinter(removing.value.id);
  removing.value = null;
}
const finished = computed(() => state.jobs.some((j) => !['waiting', 'preparing', 'sending', 'uncertain'].includes(j.status)));
</script>

<template>
  <div class="mx-auto max-w-4xl space-y-6">
    <div class="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
      <div class="flex items-start gap-3">
        <RouterLink to="/app/settings?tab=printing" class="rounded-lg p-2 hover:bg-gray-100" :aria-label="t('common.back')"><ArrowLeftIcon class="h-5 w-5 rtl:-scale-x-100" /></RouterLink>
        <div>
          <h1 class="text-2xl font-bold text-gray-900">{{ t('printers.title') }}</h1>
          <p class="mt-1 text-sm text-gray-500">{{ t('printers.subtitle') }}</p>
        </div>
      </div>
      <button v-if="canEdit && support === 'ok'" type="button" class="btn-primary shrink-0 self-start whitespace-nowrap" @click="openForm(null)"><PlusIcon class="h-5 w-5" /> {{ t('printers.add') }}</button>
    </div>

    <section class="card space-y-3 p-4 sm:p-5" data-testid="print-methods">
      <h2 class="font-semibold text-gray-900">{{ t('printers.methods.title') }}</h2>
      <ul class="space-y-3">
        <li v-for="w in ways" :key="w.key" class="flex items-start gap-3" :data-testid="`method-${w.key}`">
          <CheckCircleIcon v-if="w.ok" class="mt-0.5 h-5 w-5 shrink-0 text-success-600" />
          <NoSymbolIcon v-else class="mt-0.5 h-5 w-5 shrink-0 text-gray-400" />
          <div class="min-w-0 text-sm">
            <p class="font-medium text-gray-900">{{ t(`printers.methods.${w.key}`) }} <span class="ms-1 text-xs font-normal" :class="w.ok ? 'text-success-700' : 'text-gray-500'">{{ w.ok ? t('printers.methods.available') : t('printers.methods.unavailable') }}</span></p>
            <p class="mt-0.5 text-gray-600">{{ w.text }}</p>
          </div>
        </li>
      </ul>
      <p class="text-sm text-gray-600">
        {{ t('printers.methods.where') }} <RouterLink :to="{ name: 'label-templates' }" class="font-medium text-primary-700 underline">{{ t('printers.methods.templates') }}</RouterLink>
      </p>
    </section>

    <div v-if="!state.printers.length" class="card p-10 text-center" data-testid="no-printers">
      <PrinterIcon class="mx-auto h-10 w-10 text-gray-300" />
      <p class="mt-3 font-medium text-gray-900">{{ t('printers.none') }}</p>
      <p class="mx-auto mt-1 max-w-md text-sm text-gray-500">{{ support === 'ok' ? t('printers.noneHint') : t('printers.noneElsewhere') }}</p>
    </div>

    <article v-for="p in state.printers" :key="p.id" class="card space-y-4 p-4 sm:p-5" data-testid="printer-card">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="break-words text-lg font-semibold text-gray-900">{{ p.name }}</h2>
            <span v-if="state.defaultId === p.id" class="badge badge-info">{{ t('printers.default') }}</span>
            <span v-if="connectionOf(p.id)?.status === 'connected'" class="badge badge-success">{{ t('printers.connected') }}</span>
            <span v-else class="badge bg-gray-100 text-gray-600">{{ connectionOf(p.id) ? t('printers.connecting') : t('printers.disconnected') }}</span>
          </div>
          <p class="mt-1 text-sm text-gray-500">{{ profileOf(p.profileId).manufacturer }} {{ profileOf(p.profileId).model }} · Bluetooth · <bdi>{{ t('printers.head', { mm: Math.round(profileOf(p.profileId).printableDots / (profileOf(p.profileId).dpi / 25.4)), dpi: profileOf(p.profileId).dpi }) }}</bdi></p>
          <p v-if="profileOf(p.profileId).status !== 'tested'" class="mt-1 text-xs text-warning-700">{{ t('printers.untested') }}</p>
        </div>
        <div v-if="canEdit" class="flex gap-1">
          <button type="button" class="rounded-lg p-2 hover:bg-gray-100" :title="t('printers.setDefault')" :aria-label="t('printers.setDefault')" :aria-pressed="state.defaultId === p.id" @click="manager.setDefault(state.defaultId === p.id ? null : p.id)">
            <StarSolid v-if="state.defaultId === p.id" class="h-5 w-5 text-warning-500" /><StarIcon v-else class="h-5 w-5 text-gray-500" />
          </button>
          <button type="button" class="rounded-lg p-2 hover:bg-gray-100" :title="t('common.edit')" :aria-label="t('common.edit')" @click="openForm(p)"><PencilSquareIcon class="h-5 w-5 text-gray-500" /></button>
          <button type="button" class="rounded-lg p-2 hover:bg-danger-50" :title="t('common.delete')" :aria-label="t('common.delete')" @click="removing = p"><TrashIcon class="h-5 w-5 text-danger-600" /></button>
        </div>
      </div>

      <div v-if="connectionOf(p.id)?.status === 'connected'" class="flex flex-wrap gap-x-5 gap-y-1 text-sm text-gray-600">
        <span v-if="connectionOf(p.id).deviceName"><bdi>{{ connectionOf(p.id).deviceName }}</bdi></span>
        <span v-if="connectionOf(p.id).health.battery !== null" class="inline-flex items-center gap-1"><Battery50Icon class="h-4 w-4" /> <bdi>{{ connectionOf(p.id).health.battery }}%</bdi></span>
        <span v-if="connectionOf(p.id).health.paper !== null" :class="!connectionOf(p.id).health.paper && 'font-medium text-danger-700'">{{ connectionOf(p.id).health.paper ? t('printers.paperOk') : t('printers.paperOut') }}</span>
        <span v-if="connectionOf(p.id).health.cover === 'open'" class="font-medium text-danger-700">{{ t('printers.coverOpen') }}</span>
        <span v-if="!connectionOf(p.id).replies" class="text-warning-700">{{ t('printers.noReplies') }}</span>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <button v-if="connectionOf(p.id)?.status === 'connected'" type="button" class="btn-secondary" :disabled="!!busy[p.id]" @click="disconnect(p)">{{ t('printers.disconnect') }}</button>
        <button v-else type="button" class="btn-primary" :disabled="!!busy[p.id] || support !== 'ok'" @click="connect(p)">{{ busy[p.id] ? t('printers.connecting') : p.deviceName ? t('printers.reconnect') : t('printers.connect') }}</button>
        <button v-if="canEdit" type="button" class="btn-secondary" :aria-expanded="calibrating === p.id" @click="toggle(p)"><AdjustmentsHorizontalIcon class="h-5 w-5" /> {{ t('printers.calibration.open') }}</button>
      </div>
      <p v-if="!Object.keys(p.calibrations).length && calibrating !== p.id" class="text-xs text-warning-700">{{ t('printers.calibration.never') }}</p>
      <div v-if="errors[p.id]" class="rounded-lg border border-danger-200 bg-danger-50 p-3 text-sm text-danger-700" role="alert">
        {{ errors[p.id].text }}
        <button v-if="['no-device', 'wrong-device', 'connect-failed', 'connect-timeout'].includes(errors[p.id].code)" type="button" class="ms-1 font-medium underline" @click="connect(p, true)">{{ t('printers.showAll') }}</button>
      </div>
      <CalibrationPanel v-if="calibrating === p.id" :key="`${p.id}:${p.profileId}`" :printer="p" />
    </article>
    <p v-if="state.printers.length" class="text-xs text-gray-500">{{ t('printers.reloadHint') }}</p>

    <section v-if="state.jobs.length" class="card overflow-hidden">
      <div class="flex items-center justify-between border-b border-gray-100 px-4 py-3 sm:px-5">
        <h2 class="font-semibold text-gray-900">{{ t('printers.history') }}</h2>
        <button v-if="finished" type="button" class="text-sm text-gray-500 hover:underline" @click="manager.clearHistory()">{{ t('printers.clear') }}</button>
      </div>
      <div class="divide-y divide-gray-100"><PrintJobCard v-for="j in state.jobs" :key="j.id" :job="j" dated class="px-4 py-3 sm:px-5" /></div>
    </section>

    <Teleport to="body">
      <div v-if="form" class="modal-overlay" @click.self="form = null">
        <form class="modal-content max-w-md" role="dialog" aria-modal="true" :aria-label="form.id ? t('printers.edit') : t('printers.add')" @submit.prevent="save">
          <div class="modal-header">
            <h3 class="text-lg font-semibold text-gray-900">{{ form.id ? t('printers.edit') : t('printers.add') }}</h3>
            <button type="button" class="rounded p-1 hover:bg-gray-100" :aria-label="t('common.close')" @click="form = null"><XMarkIcon class="h-5 w-5 text-gray-500" /></button>
          </div>
          <div class="modal-body space-y-4">
            <div>
              <label for="pr-model" class="label">{{ t('printers.model') }}</label>
              <select id="pr-model" v-model="form.profileId" class="input" @change="modelChanged">
                <option v-for="x in profiles()" :key="x.id" :value="x.id">{{ x.manufacturer }} {{ x.model }}</option>
              </select>
              <p class="mt-1 text-xs text-gray-500">{{ t('printers.modelHint') }}</p>
            </div>
            <div>
              <label for="pr-name" class="label">{{ t('printers.name') }}</label>
              <input id="pr-name" v-model="form.name" class="input" maxlength="60" :placeholder="`${formProfile.manufacturer} ${formProfile.model}`" />
            </div>
            <div>
              <label for="pr-media" class="label">{{ t('printers.media') }}</label>
              <select id="pr-media" v-model="form.media" class="input"><option v-for="k in formProfile.media.kinds" :key="k" :value="k">{{ t(`printers.medias.${k}`) }}</option></select>
            </div>
            <div>
              <label for="pr-density" class="label">{{ t('printers.density') }} : <bdi>{{ form.density }}</bdi></label>
              <input id="pr-density" v-model.number="form.density" type="range" :min="formProfile.density.min" :max="formProfile.density.max" class="w-full" />
            </div>
            <div>
              <label for="pr-speed" class="label">{{ t('printers.speed') }} : <bdi>{{ form.speed }}</bdi></label>
              <input id="pr-speed" v-model.number="form.speed" type="range" :min="formProfile.speed.min" :max="formProfile.speed.max" class="w-full" />
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn-secondary" @click="form = null">{{ t('common.cancel') }}</button>
            <button type="submit" class="btn-primary">{{ t('common.save') }}</button>
          </div>
        </form>
      </div>
    </Teleport>
    <ConfirmModal :show="!!removing" :title="t('printers.remove')" :message="t('printers.removeConfirm', { name: removing?.name ?? '' })" :confirm-text="t('common.delete')" :cancel-text="t('common.cancel')" @confirm="remove" @cancel="removing = null" />
  </div>
</template>
