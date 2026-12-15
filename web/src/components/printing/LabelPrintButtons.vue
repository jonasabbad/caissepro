<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { PrinterIcon } from '@heroicons/vue/24/outline';
import { printLabels } from '@/utils/labelRenderer';
import { usePrinters } from '@/composables/usePrinters';

/**
 * Prints stickers on the label printer of this computer when there is one, with the browser's print window always
 * one click away; without a label printer, the print window as before.
 */
const props = defineProps({
  /** () => [{ layout, labels }], possibly a promise. */
  groups: { type: Function, required: true },
  kind: { type: String, required: true },
  label: { type: String, required: true },
  title: { type: String, default: '' },
  disabled: { type: Boolean, default: false },
  /** This label cannot go to the label printer (said in the preview): only the print window is offered. */
  directBlocked: { type: Boolean, default: false },
});
const { t } = useI18n();
const { manager, canPrint, target, errorText, connectionOf } = usePrinters();
/** The preview shows the label as it should be; only a calibrated printer is known to print it there. */
const uncalibrated = computed(() => !!target.value && !Object.keys(target.value.calibrations).length);
const busy = ref(false);
const error = ref('');

async function direct() {
  busy.value = true;
  error.value = '';
  try {
    // First, right on the click: the browser only opens its list of devices then.
    await manager.connect(target.value.id);
    const groups = await props.groups();
    if (groups.length) await manager.print({ kind: props.kind, groups });
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
async function output(asPdf) {
  busy.value = true;
  error.value = '';
  try {
    const groups = await props.groups();
    if (!groups.length) return;
    if (!asPdf) return printLabels(groups, { title: props.title || props.label });
    const { labelPdf } = await import('@/utils/labelPdf');
    const pdf = await labelPdf(groups);
    pdf?.save('CaissePro-labels.pdf');
  } catch (e) {
    error.value = ['barcode-too-wide', 'no-room'].includes(e.message) ? errorText(e.message) : t('common.genericError');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col items-end gap-1">
    <div class="flex flex-wrap justify-end gap-2">
      <button type="button" class="btn-secondary" :disabled="disabled || busy" data-testid="label-pdf" @click="output(true)">PDF</button>
      <template v-if="target && !directBlocked">
        <button v-if="canPrint" type="button" class="btn-secondary" :disabled="disabled || busy" @click="output(false)">{{ t('printers.window') }}</button>
        <button type="button" class="btn-primary" :disabled="disabled || busy" :title="target.name" data-testid="print-direct" @click="direct">
          <span v-if="busy" class="h-5 w-5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
          <PrinterIcon v-else class="h-5 w-5" />
          {{ busy && connectionOf(target.id)?.status === 'connecting' ? t('printers.connecting') : label }}
        </button>
      </template>
      <button v-else-if="canPrint" type="button" class="btn-primary" :disabled="disabled || busy" data-testid="print-window" @click="output(false)"><PrinterIcon class="h-5 w-5" /> {{ label }}</button>
    </div>
    <p v-if="target && !directBlocked && !error" class="text-xs text-gray-500">{{ t('printers.printsOn', { name: target.name }) }}</p>
    <p v-if="uncalibrated && !directBlocked" class="max-w-xs text-end text-xs text-warning-800" data-testid="uncalibrated">
      {{ t('printers.calibration.never') }} <RouterLink :to="{ name: 'printers' }" class="font-medium underline">{{ t('printers.calibration.open') }}</RouterLink>
    </p>
    <p v-if="error" class="max-w-xs text-end text-xs text-danger-700" role="alert">{{ error }}</p>
  </div>
</template>
