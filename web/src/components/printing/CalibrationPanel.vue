<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ltr } from '@/i18n';
import { defaultPlacement, fromBlanks, headWidthMm, measure, MAX_MARGIN_MM, MAX_OFFSET_MM, ROLLS, sizeKey } from '@/printing/calibration';
import { gridPage, loadLabelFonts, planPage, testPage } from '@/printing/labelImage';
import { profileOf } from '@/printing/registry';
import { labelTemplatesApi } from '@/api/labelTemplates';
import { LABEL_PRESETS, normalizeLayout, pageOf } from '@/utils/labelRenderer';
import { usePrinters } from '@/composables/usePrinters';
import { paintLabel } from './paintLabel';

/**
 * Where labels sit in one printer, for one label size: first measured on a printed grid, then refined by hand. What
 * is on screen is used by the test prints at once, and by every label only once saved.
 */
const props = defineProps({ printer: { type: Object, required: true } });
const { t } = useI18n();
const { manager, support, errorText } = usePrinters();
const profile = computed(() => profileOf(props.printer.profileId));
const head = computed(() => headWidthMm(profile.value));

// ── Label size ──
const limits = computed(() => profile.value.media);
// The sizes of the shop's own templates come first: they are the ones to calibrate.
const used = ref([]);
const sizes = computed(() => {
  const all = LABEL_PRESETS.filter((x) => x.paper === 'roll' && x.columns === 1 && x.width <= limits.value.maxWidthMm).map((x) => sizeKey(x.width, x.height));
  return [...new Set([...used.value, ...all, ...Object.keys(props.printer.calibrations)])];
});
const saved = (key) => key in props.printer.calibrations;
const choice = ref(Object.keys(props.printer.calibrations)[0] || sizes.value[0]);
const opened = choice.value;
const custom = ref({ width: 40, height: 30 });
const size = computed(() => {
  if (choice.value === 'custom') return { width: Number(custom.value.width), height: Number(custom.value.height) };
  const [width, height] = choice.value.split('x').map(Number);
  return { width, height };
});
const sizeOk = computed(() => size.value.width >= 10 && size.value.width <= limits.value.maxWidthMm && size.value.height >= 10 && size.value.height <= limits.value.maxHeightMm);
const key = computed(() => sizeKey(size.value.width || 0, size.value.height || 0));

// ── Settings on screen ──
const draft = ref(null);
const note = ref('');
const load = () => {
  draft.value = sizeOk.value ? manager.placement(props.printer.id, size.value.width, size.value.height) : defaultPlacement(profile.value);
  readings.value = { left: '', right: '', top: 0, bottom: size.value.height || '' };
  found.value = null;
  blanks.value = { left: '', right: '' };
  centred.value = null;
  note.value = '';
  problem.value = '';
};
const FIELDS = [
  ['x', -MAX_OFFSET_MM, MAX_OFFSET_MM],
  ['y', -MAX_OFFSET_MM, MAX_OFFSET_MM],
];
const MARGINS = ['top', 'bottom', 'left', 'right'];
const nudge = (field, by) => {
  draft.value[field] = Math.round(Math.min(MAX_OFFSET_MM, Math.max(-MAX_OFFSET_MM, (Number(draft.value[field]) || 0) + by)) * 10) / 10;
};
/** Empty boxes count as 0 while typing. */
const place = computed(() => {
  const d = draft.value;
  if (!d) return null;
  const n = (v, lo, hi) => Math.min(hi, Math.max(lo, Number(v) || 0));
  return { roll: d.roll, x: n(d.x, -MAX_OFFSET_MM, MAX_OFFSET_MM), y: n(d.y, -MAX_OFFSET_MM, MAX_OFFSET_MM), margins: Object.fromEntries(MARGINS.map((k) => [k, n(d.margins[k], 0, MAX_MARGIN_MM)])) };
});
const changed = computed(() => sizeOk.value && JSON.stringify(place.value) !== JSON.stringify(normal(manager.placement(props.printer.id, size.value.width, size.value.height))));
const normal = (c) => ({ roll: c.roll, x: c.x, y: c.y, margins: Object.fromEntries(MARGINS.map((k) => [k, c.margins[k]])) });

// The roll position belongs to the printer: once other sizes rely on it, only the offset moves.
const keepRoll = () => Object.keys(props.printer.calibrations).some((k) => k !== key.value);
const number = (v) => (v === '' || v === null ? NaN : Number(v));

// ── Measured on a label already printed ──
const blanks = ref({});
const centred = ref(null);
function centre() {
  const c = fromBlanks(number(blanks.value.left), number(blanks.value.right), size.value.width, profile.value, place.value, keepRoll());
  if (!c) return (centred.value = { error: t('printers.calibration.badBlanks') });
  Object.assign(draft.value, c);
  // Used up: the same numbers must not move the print a second time.
  blanks.value = { left: '', right: '' };
  centred.value = { ok: t('printers.calibration.centred', { x: ltr(String(c.x)) }) };
}

// ── Measured on the grid ──
const readings = ref({});
const found = ref(null);
function apply() {
  const r = Object.fromEntries(Object.entries(readings.value).map(([k, v]) => [k, number(v)]));
  const m = measure(r, size.value.width, size.value.height, profile.value, draft.value.roll, keepRoll());
  if (!m) found.value = { error: t('printers.calibration.badReadings') };
  else if (m.wrongSize) found.value = { error: t('printers.calibration.wrongSize', { seen: m.widthMm ?? Math.round((r.right - r.left) * 10) / 10, chosen: size.value.width }) };
  else {
    Object.assign(draft.value, { roll: m.roll, x: m.x, y: m.y });
    found.value = { ok: t('printers.calibration.measured', { roll: t(`printers.calibration.rolls.${m.roll}`), x: ltr(String(m.x)), y: ltr(String(m.y)) }) };
  }
}

// ── Preview ──
const canvas = ref(null);
const problem = ref('');
function preview() {
  problem.value = '';
  if (!canvas.value || !place.value) return;
  if (!sizeOk.value) {
    problem.value = t('printers.calibration.sizeLimits', { width: limits.value.maxWidthMm, height: limits.value.maxHeightMm });
    return;
  }
  const { width, height } = size.value;
  try {
    const b = testPage(profile.value, width, height, profile.value.model, place.value);
    paintLabel(canvas.value, b, planPage({ width, height, columns: 1, gapX: 0, paper: 'roll' }, profile.value, place.value));
  } catch (e) {
    problem.value = errorText(e);
  }
}

// ── Actions ──
const busy = ref('');
const error = ref('');
async function act(what, fn) {
  busy.value = what;
  error.value = '';
  note.value = '';
  try {
    await fn();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = '';
  }
}
const print = (pattern) => act(pattern, () => manager.testPrint(props.printer.id, size.value.width, size.value.height, { pattern, place: place.value }));
const save = () =>
  act('save', async () => {
    const [w, h, c] = [size.value.width, size.value.height, place.value];
    await manager.saveCalibration(props.printer.id, w, h, c);
    choice.value = sizeKey(w, h);
    load();
    note.value = t('printers.calibration.saved', { size: ltr(`${w} × ${h} mm`) });
  });
const reset = () =>
  act('reset', async () => {
    const { width, height } = size.value;
    await manager.saveCalibration(props.printer.id, width, height, null);
    load();
    if (!sizes.value.includes(sizeKey(width, height))) {
      custom.value = { width, height };
      choice.value = 'custom';
    }
    note.value = t('printers.calibration.resetDone');
  });

watch(key, load, { immediate: true });
watch([place, key], preview, { deep: true });
onMounted(async () => {
  const [phones, others] = await Promise.all([labelTemplatesApi.getForSoldUnits(), labelTemplatesApi.getAll()]);
  used.value = [phones, ...(others || [])].filter((x) => x?.width && x.paper !== 'sheet').map((x) => pageOf(normalizeLayout(x))).filter((x) => x.width <= limits.value.maxWidthMm && x.height <= limits.value.maxHeightMm).map((x) => sizeKey(x.width, x.height));
  if (choice.value === opened && !changed.value && used.value.length && !used.value.some(saved)) choice.value = used.value[0];
  await loadLabelFonts([{ labels: [{ lines: [{ text: 'تجربة' }] }] }]);
  preview();
});

// The grid as it is printed, to show where to read the numbers.
const gridCanvas = ref(null);
watch(
  [gridCanvas, key],
  () => {
    if (!gridCanvas.value || !sizeOk.value) return;
    const b = gridPage(profile.value, size.value.height);
    paintLabel(gridCanvas.value, b, { pageWidth: b.width, height: b.height, x0: 0, y0: 0, reach: { left: 0, top: 0, right: b.width, bottom: b.height } });
  },
  { flush: 'post' },
);
</script>

<template>
  <section class="space-y-5 rounded-lg border border-gray-200 p-4" :aria-label="t('printers.calibration.title')" data-testid="calibration">
    <div>
      <h3 class="font-semibold text-gray-900">{{ t('printers.calibration.title') }}</h3>
      <p class="mt-1 text-sm text-gray-500">{{ t('printers.calibration.hint') }}</p>
    </div>

    <div class="flex flex-wrap items-end gap-3">
      <div>
        <label :for="`cal-size-${printer.id}`" class="label">{{ t('printers.calibration.size') }}</label>
        <select :id="`cal-size-${printer.id}`" v-model="choice" class="input w-auto">
          <option v-for="s in sizes" :key="s" :value="s">{{ $ltr(`${s.replace('x', ' × ')} mm`) }}{{ saved(s) ? ' ✓' : '' }}</option>
          <option value="custom">{{ t('printers.calibration.custom') }}</option>
        </select>
      </div>
      <template v-if="choice === 'custom'">
        <div>
          <label :for="`cal-w-${printer.id}`" class="label">{{ t('printers.calibration.width') }}</label>
          <input :id="`cal-w-${printer.id}`" v-model="custom.width" type="number" min="10" :max="limits.maxWidthMm" step="0.5" class="input w-28" />
        </div>
        <div>
          <label :for="`cal-h-${printer.id}`" class="label">{{ t('printers.calibration.height') }}</label>
          <input :id="`cal-h-${printer.id}`" v-model="custom.height" type="number" min="10" :max="limits.maxHeightMm" step="0.5" class="input w-28" />
        </div>
      </template>
    </div>

    <!-- The quickest: a label that came out off-centre says by how much. -->
    <div class="space-y-3 rounded-lg bg-gray-50 p-4" data-testid="cal-centre">
      <div>
        <h4 class="text-sm font-semibold text-gray-900">{{ t('printers.calibration.centre') }}</h4>
        <p class="mt-1 text-sm text-gray-600">{{ t('printers.calibration.centreHint') }}</p>
      </div>
      <div dir="ltr" class="flex flex-wrap items-end gap-3">
        <div v-for="k in ['left', 'right']" :key="k">
          <label :for="`cal-b-${k}-${printer.id}`" class="label">{{ t(`printers.calibration.blanks.${k}`) }}</label>
          <input :id="`cal-b-${k}-${printer.id}`" v-model="blanks[k]" type="number" min="0" :max="size.width" step="0.1" class="input w-32" inputmode="decimal" />
        </div>
        <button type="button" class="btn-secondary" :disabled="!sizeOk" data-testid="cal-centre-apply" @click="centre">{{ t('printers.calibration.centreApply') }}</button>
      </div>
      <p v-if="centred" class="rounded-lg border p-3 text-sm" :class="centred.error ? 'border-warning-200 bg-warning-50 text-warning-900' : 'border-success-200 bg-success-50 text-success-800'" role="status">{{ centred.error || centred.ok }}</p>
    </div>

    <!-- 1. Measure -->
    <div class="space-y-3">
      <h4 class="text-sm font-semibold text-gray-900">{{ t('printers.calibration.step1') }}</h4>
      <div class="grid gap-4 sm:grid-cols-2">
        <div class="space-y-3">
          <p class="text-sm text-gray-600">{{ t('printers.calibration.step1Hint') }}</p>
          <button type="button" class="btn-secondary" :disabled="!!busy || !sizeOk || support !== 'ok'" @click="print('grid')">{{ t('printers.calibration.printGrid') }}</button>
        </div>
        <div dir="ltr" class="flex items-center justify-center rounded-lg bg-gray-100 p-2"><canvas ref="gridCanvas" class="h-auto max-h-56 max-w-full bg-white shadow-sm" /></div>
      </div>
      <div dir="ltr" class="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div v-for="k in ['left', 'right', 'top', 'bottom']" :key="k">
          <label :for="`cal-r-${k}-${printer.id}`" class="label">{{ t(`printers.calibration.edges.${k}`) }}</label>
          <input :id="`cal-r-${k}-${printer.id}`" v-model="readings[k]" type="number" min="0" :max="k === 'top' || k === 'bottom' ? size.height : Math.round(head)" step="0.5" class="input" inputmode="decimal" />
        </div>
      </div>
      <button type="button" class="btn-secondary" :disabled="!sizeOk" data-testid="cal-apply" @click="apply">{{ t('printers.calibration.apply') }}</button>
      <p v-if="found" class="rounded-lg border p-3 text-sm" :class="found.error ? 'border-warning-200 bg-warning-50 text-warning-900' : 'border-success-200 bg-success-50 text-success-800'" role="status">{{ found.error || found.ok }}</p>
    </div>

    <!-- 2. Adjust -->
    <div class="space-y-3">
      <h4 class="text-sm font-semibold text-gray-900">{{ t('printers.calibration.step2') }}</h4>
      <div class="grid gap-5 sm:grid-cols-2">
        <div class="space-y-4">
          <div>
            <label :for="`cal-roll-${printer.id}`" class="label">{{ t('printers.calibration.roll') }}</label>
            <select :id="`cal-roll-${printer.id}`" v-model="draft.roll" class="input"><option v-for="r in ROLLS" :key="r" :value="r">{{ t(`printers.calibration.rolls.${r}`) }}</option></select>
            <p class="mt-1 text-xs text-gray-500">{{ t('printers.calibration.rollHint') }}</p>
          </div>
          <div v-for="[f, min, max] in FIELDS" :key="f">
            <label :for="`cal-${f}-${printer.id}`" class="label">{{ t(`printers.calibration.${f}`) }}</label>
            <div class="flex gap-2" dir="ltr">
              <button type="button" class="btn-secondary px-3" :aria-label="`${t(`printers.calibration.${f}`)} − 0.5`" @click="nudge(f, -0.5)">−</button>
              <input :id="`cal-${f}-${printer.id}`" v-model="draft[f]" type="number" :min="min" :max="max" step="0.1" class="input text-center" />
              <button type="button" class="btn-secondary px-3" :aria-label="`${t(`printers.calibration.${f}`)} + 0.5`" @click="nudge(f, 0.5)">+</button>
            </div>
            <p class="mt-1 text-xs text-gray-500">{{ t(`printers.calibration.${f}Hint`) }}</p>
          </div>
          <fieldset>
            <legend class="label">{{ t('printers.calibration.margins') }}</legend>
            <div dir="ltr" class="grid grid-cols-2 gap-3">
              <div v-for="m in MARGINS" :key="m">
                <label :for="`cal-m-${m}-${printer.id}`" class="mb-1 block text-xs text-gray-500">{{ t(`printers.calibration.sides.${m}`) }}</label>
                <input :id="`cal-m-${m}-${printer.id}`" v-model="draft.margins[m]" type="number" min="0" :max="MAX_MARGIN_MM" step="0.5" class="input" />
              </div>
            </div>
          </fieldset>
        </div>
        <div>
          <p class="label">{{ t('printers.calibration.preview') }}</p>
          <div v-show="!problem" dir="ltr" class="flex justify-center rounded-lg bg-gray-100 p-3"><canvas ref="canvas" class="h-auto max-w-full bg-white shadow-sm" data-testid="cal-preview" /></div>
          <p v-if="problem" class="rounded-lg border border-warning-200 bg-warning-50 p-3 text-sm text-warning-900" role="alert">{{ problem }}</p>
          <p v-else class="mt-2 text-xs text-gray-500">{{ t('printers.calibration.previewHint') }}</p>
        </div>
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-2 border-t border-gray-100 pt-4">
      <button type="button" class="btn-secondary" :disabled="!!busy || !!problem || support !== 'ok'" data-testid="cal-test" @click="print('label')">{{ t('printers.test') }}</button>
      <button type="button" class="btn-primary" :disabled="!!busy || !!problem || (!changed && saved(key))" data-testid="cal-save" @click="save">{{ t('common.save') }}</button>
      <button type="button" class="btn-secondary" :disabled="!!busy || !sizeOk" data-testid="cal-reset" @click="reset">{{ t('printers.calibration.reset') }}</button>
      <span v-if="changed" class="text-sm text-warning-700">{{ t('printers.calibration.unsaved') }}</span>
      <span v-else-if="note" class="text-sm text-success-700" role="status">{{ note }}</span>
    </div>
    <p v-if="error" class="rounded-lg border border-danger-200 bg-danger-50 p-3 text-sm text-danger-700" role="alert">{{ error }}</p>
  </section>
</template>
