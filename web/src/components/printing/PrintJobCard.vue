<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { CheckCircleIcon, ExclamationTriangleIcon, PrinterIcon, QuestionMarkCircleIcon, XCircleIcon } from '@heroicons/vue/24/outline';
import { usePrinters } from '@/composables/usePrinters';
import { formatDateTime } from '@/utils/format';

/** One print job: how far it is, what is certain, and what the user must look at. */
const props = defineProps({ job: { type: Object, required: true }, dated: { type: Boolean, default: false } });
const { t } = useI18n();
const { manager, errorText } = usePrinters();

const active = computed(() => ['waiting', 'preparing', 'sending'].includes(props.job.status));
const percent = computed(() => Math.round(((props.job.done + props.job.part) / props.job.total) * 100));
const look = computed(
  () =>
    ({
      confirmed: { icon: CheckCircleIcon, cls: 'text-success-600' },
      checked: { icon: CheckCircleIcon, cls: 'text-success-600' },
      sent: { icon: CheckCircleIcon, cls: 'text-gray-500' },
      uncertain: { icon: QuestionMarkCircleIcon, cls: 'text-warning-600' },
      failed: { icon: XCircleIcon, cls: 'text-danger-600' },
      cancelled: { icon: ExclamationTriangleIcon, cls: 'text-gray-500' },
    })[props.job.status] || { icon: PrinterIcon, cls: 'text-primary-600' },
);
const left = computed(() => props.job.total - props.job.done);
const stopping = ref(false);
const error = ref('');
function stop() {
  stopping.value = true;
  manager.cancel(props.job.id);
}
async function resume() {
  error.value = '';
  try {
    await manager.resume(props.job.id);
  } catch (e) {
    error.value = errorText(e);
  }
}
</script>

<template>
  <div class="flex items-start gap-3" :data-status="job.status">
    <component :is="look.icon" :class="['mt-0.5 h-5 w-5 shrink-0', look.cls]" />
    <div class="min-w-0 flex-1">
      <p class="text-sm font-medium text-gray-900">{{ t(`printers.status.${job.status}`) }} · {{ t('printers.count', { done: job.done, total: job.total }) }}</p>
      <p class="truncate text-xs text-gray-500">
        {{ t(`printers.kinds.${job.kind}`) }} · {{ job.printerName }}<template v-if="dated"> · {{ formatDateTime(job.createdAt) }}</template>
      </p>
      <div v-if="active" class="mt-2 h-1.5 overflow-hidden rounded-full bg-gray-200" role="progressbar" :aria-valuenow="percent" aria-valuemin="0" aria-valuemax="100">
        <div class="h-full rounded-full bg-primary-600 transition-all" :style="{ width: `${percent}%` }" />
      </div>
      <p v-if="job.error" class="mt-1 text-xs text-gray-700">{{ errorText(job.error) }}</p>
      <p v-else-if="job.status === 'sent'" class="mt-1 text-xs text-gray-500">{{ t('printers.sentHint') }}</p>

      <div v-if="job.status === 'uncertain'" class="mt-2 rounded-lg bg-warning-50 p-2.5">
        <p class="text-sm font-medium text-warning-900">{{ t('printers.question', { n: job.done + 1 }) }}</p>
        <p class="text-xs text-warning-900">{{ t('printers.questionHint') }}</p>
        <div class="mt-2 flex gap-2">
          <button type="button" class="btn-secondary btn-sm" @click="manager.answer(job.id, true)">{{ t('printers.cameOut') }}</button>
          <button type="button" class="btn-secondary btn-sm" @click="manager.answer(job.id, false)">{{ t('printers.didNot') }}</button>
        </div>
      </div>
      <button v-if="active" type="button" class="mt-2 text-xs font-medium text-danger-600 hover:underline" :disabled="stopping" @click="stop">{{ stopping ? t('printers.stopping') : t('printers.stop') }}</button>
      <button v-if="job.canResume && ['failed', 'cancelled'].includes(job.status)" type="button" class="btn-primary btn-sm mt-2" @click="resume">{{ t('printers.printRest', { n: left }) }}</button>
      <p v-if="error" class="mt-1 text-xs text-danger-700" role="alert">{{ error }}</p>
    </div>
    <slot />
  </div>
</template>
