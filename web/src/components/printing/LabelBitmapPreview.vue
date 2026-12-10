<script setup>
import { ref, watch } from 'vue';
import { drawPage, loadLabelFonts, pageWidthMm, planPage } from '@/printing/labelImage';
import { placementOf } from '@/printing/calibration';
import { usePrinters } from '@/composables/usePrinters';
import { paintLabel } from './paintLabel';

/** The exact dots of a label as calibrated for this computer's printer, enlarged; or why this label cannot go to this printer. */
const props = defineProps({
  layout: { type: Object, required: true },
  label: { type: Object, required: true },
  profile: { type: Object, required: true },
});
const emit = defineEmits(['problem']);
const { errorText, target } = usePrinters();
const canvas = ref(null);
const problem = ref('');

async function draw() {
  problem.value = '';
  const { layout, label, profile } = props;
  try {
    const labels = Array(Math.max(1, layout.columns)).fill(label);
    await loadLabelFonts([{ layout, labels }]);
    const c = placementOf(target.value, profile, pageWidthMm(layout), layout.height);
    const b = drawPage(layout, labels, profile, c);
    if (canvas.value) paintLabel(canvas.value, b, planPage(layout, profile, c));
  } catch (e) {
    problem.value = errorText(e);
  }
  emit('problem', problem.value);
}
watch(() => [props.layout, props.label, props.profile, target.value, canvas.value], draw, { immediate: true });
</script>

<template>
  <div>
    <div v-show="!problem" dir="ltr" class="flex w-full justify-center rounded-lg bg-gray-100 p-2">
      <canvas ref="canvas" class="h-auto max-w-full bg-white shadow-sm" data-testid="label-bitmap" />
    </div>
    <p v-if="problem" class="rounded-lg border border-warning-200 bg-warning-50 p-3 text-sm text-warning-900" role="alert">{{ problem }}</p>
  </div>
</template>
