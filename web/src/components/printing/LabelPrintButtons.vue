<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { DocumentArrowDownIcon, PrinterIcon, ShareIcon } from '@heroicons/vue/24/outline';
import { normalizeLayout, printLabels } from '@/utils/labelRenderer';
import { usePrinters } from '@/composables/usePrinters';
import { deliverPdf, labelPdf, printMethods } from '@/printing/labelPdf';

/**
 * Prints stickers on the label printer of this computer when there is one, with the browser's print window always
 * one click away; without a label printer, the print window as before. Everywhere, a PDF of the labels at their exact
 * size: on an iPhone or iPad, the way to a label printer's own app or to AirPrint.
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
const { manager, target, errorText, connectionOf } = usePrinters();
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
const methods = printMethods();
/** The PDF is ready but the browser wants a new tap before showing the share sheet. */
const pending = ref(null);
async function pdf() {
  busy.value = true;
  error.value = '';
  pending.value = null;
  try {
    const groups = await props.groups();
    if (!groups.length) return;
    const blob = await labelPdf(groups.map((g) => ({ ...g, layout: normalizeLayout(g.layout) })), props.title || props.label);
    const stamp = new Date().toISOString().slice(0, 16).replace(/\D/g, '');
    const file = new File([blob], `${props.kind}-${stamp}.pdf`, { type: 'application/pdf' });
    if (!(await deliverPdf(file, methods.share))) pending.value = file;
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}
async function sharePending() {
  const file = pending.value;
  pending.value = null;
  try {
    if (!(await deliverPdf(file, true))) pending.value = file;
  } catch (e) {
    error.value = errorText(e);
  }
}
async function printWindow() {
  busy.value = true;
  error.value = '';
  try {
    const groups = await props.groups();
    if (groups.length) printLabels(groups, { title: props.title || props.label });
  } catch {
    error.value = t('common.genericError');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col items-end gap-1">
    <div class="flex flex-wrap justify-end gap-2">
      <template v-if="target && !directBlocked">
        <button type="button" class="btn-secondary" :disabled="disabled || busy" @click="printWindow">{{ t('printers.window') }}</button>
        <button type="button" class="btn-primary" :disabled="disabled || busy" :title="target.name" data-testid="print-direct" @click="direct">
          <span v-if="busy" class="h-5 w-5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
          <PrinterIcon v-else class="h-5 w-5" />
          {{ busy && connectionOf(target.id)?.status === 'connecting' ? t('printers.connecting') : label }}
        </button>
      </template>
      <button v-else type="button" class="btn-primary" :disabled="disabled || busy" data-testid="print-window" @click="printWindow"><PrinterIcon class="h-5 w-5" /> {{ label }}</button>
      <button v-if="pending" type="button" class="btn-primary" data-testid="print-pdf-share" @click="sharePending"><ShareIcon class="h-5 w-5" /> {{ t('printers.pdf.share') }}</button>
      <button v-else type="button" class="btn-secondary" :disabled="disabled || busy" :title="t('printers.pdf.hint')" data-testid="print-pdf" @click="pdf">
        <component :is="methods.share ? ShareIcon : DocumentArrowDownIcon" class="h-5 w-5" /> {{ t('printers.pdf.button') }}
      </button>
    </div>
    <p v-if="methods.ios && !target" class="max-w-xs text-end text-xs text-gray-500" data-testid="pdf-ios">{{ t('printers.pdf.ios') }}</p>
    <p v-if="target && !directBlocked && !error" class="text-xs text-gray-500">{{ t('printers.printsOn', { name: target.name }) }}</p>
    <p v-if="uncalibrated && !directBlocked" class="max-w-xs text-end text-xs text-warning-800" data-testid="uncalibrated">
      {{ t('printers.calibration.never') }} <RouterLink :to="{ name: 'printers' }" class="font-medium underline">{{ t('printers.calibration.open') }}</RouterLink>
    </p>
    <p v-if="error" class="max-w-xs text-end text-xs text-danger-700" role="alert">{{ error }}</p>
  </div>
</template>
