<script setup>
/**
 * Reported problems (pannes signalées) picker: a closed field that opens a searchable list of the business's fault
 * catalog, grouped by category, with checkboxes. Several faults can be ticked without the list closing; the chosen
 * ones show as removable chips under the field. A fault not in the list is added from the search ("Ajouter « … »").
 * Keyboard: ↓/↑ move, Enter or Space tick, Escape closes, Backspace in an empty search removes the last chip.
 * Same look as SearchableSelect (components/ui), the app's single-choice combobox.
 */
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { CheckIcon, ChevronDownIcon, MagnifyingGlassIcon, PlusIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import { faultCategoryLabel, faultLabel, foldText } from '@/utils/repairFaults';

const props = defineProps({
  modelValue: { type: Array, default: () => [] }, // [{ id, code, name }]
  categories: { type: Array, default: () => [] }, // catalog: [{ id, code, name, faults: [...] }]
  loading: Boolean,
  disabled: Boolean,
  id: { type: String, default: 'reported-faults' },
  /** Id of the field's label, read out with the field. */
  labelledby: { type: String, default: undefined },
  /** async (name) => fault: adds a custom fault to the catalog. Without it, nothing can be added from the list. */
  addCustom: { type: Function, default: null },
});
const emit = defineEmits(['update:modelValue']);
const { t } = useI18n();

const open = ref(false);
const search = ref('');
const highlighted = ref(-1);
const adding = ref(false);
const addError = ref('');
const rootRef = ref(null);
const triggerRef = ref(null);
const inputRef = ref(null);
const listRef = ref(null);

const selectedIds = computed(() => new Set(props.modelValue.map((f) => f.id)));
const groups = computed(() => {
  const q = foldText(search.value);
  return props.categories
    .map((c) => {
      const cat = faultCategoryLabel(c);
      const catMatch = q && foldText(cat).includes(q);
      const faults = (c.faults || []).filter((f) => !q || catMatch || foldText(faultLabel(f)).includes(q));
      return { id: c.id, label: cat, faults };
    })
    .filter((g) => g.faults.length);
});
// The options in the order shown, for the keyboard; the "add" row comes last.
const flat = computed(() => groups.value.flatMap((g) => g.faults));
const allLabels = computed(() => new Set(props.categories.flatMap((c) => (c.faults || []).map((f) => foldText(faultLabel(f))))));
const canCreate = computed(() => {
  const v = search.value.trim();
  return !!props.addCustom && v.length > 0 && v.length <= 80 && !allLabels.value.has(foldText(v)) && !props.modelValue.some((f) => foldText(faultLabel(f)) === foldText(v));
});
const rowCount = computed(() => flat.value.length + (canCreate.value ? 1 : 0));
const optionId = (i) => `${props.id}-opt-${i}`;
const indexOf = (f) => flat.value.indexOf(f);

function openList() {
  if (props.disabled || open.value) return;
  open.value = true;
  search.value = '';
  addError.value = '';
  highlighted.value = -1;
  nextTick(() => inputRef.value?.focus());
}
function close(refocus = false) {
  if (!open.value) return;
  open.value = false;
  search.value = '';
  if (refocus) nextTick(() => triggerRef.value?.focus());
}
function toggle(f) {
  const next = selectedIds.value.has(f.id) ? props.modelValue.filter((x) => x.id !== f.id) : [...props.modelValue, { id: f.id, code: f.code ?? null, name: f.name ?? null }];
  emit('update:modelValue', next);
}
function remove(f) {
  emit(
    'update:modelValue',
    props.modelValue.filter((x) => x.id !== f.id),
  );
}
async function create() {
  if (!canCreate.value || adding.value) return;
  adding.value = true;
  addError.value = '';
  try {
    const f = await props.addCustom(search.value.trim());
    if (!selectedIds.value.has(f.id)) emit('update:modelValue', [...props.modelValue, { id: f.id, code: f.code ?? null, name: f.name ?? null }]);
    search.value = '';
    highlighted.value = -1;
    nextTick(() => inputRef.value?.focus());
  } catch (e) {
    addError.value = e?.response?.data?.message || t('repairFaults.picker.addError');
  } finally {
    adding.value = false;
  }
}
function scrollHighlighted() {
  nextTick(() => document.getElementById(optionId(highlighted.value))?.scrollIntoView({ block: 'nearest' }));
}
function choose(i) {
  if (i < 0) return;
  if (i < flat.value.length) toggle(flat.value[i]);
  else if (canCreate.value) create();
}
function onTriggerKeydown(e) {
  if (['Enter', ' ', 'ArrowDown'].includes(e.key)) {
    e.preventDefault();
    openList();
  }
}
function onSearchKeydown(e) {
  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault();
      if (rowCount.value) highlighted.value = Math.min(highlighted.value + 1, rowCount.value - 1);
      scrollHighlighted();
      break;
    case 'ArrowUp':
      e.preventDefault();
      highlighted.value = Math.max(highlighted.value - 1, 0);
      scrollHighlighted();
      break;
    case 'Home':
      if (!search.value) {
        e.preventDefault();
        highlighted.value = 0;
        scrollHighlighted();
      }
      break;
    case 'End':
      if (!search.value) {
        e.preventDefault();
        highlighted.value = rowCount.value - 1;
        scrollHighlighted();
      }
      break;
    case 'Enter':
      e.preventDefault();
      if (highlighted.value >= 0) choose(highlighted.value);
      else if (canCreate.value) create();
      else if (flat.value.length === 1) toggle(flat.value[0]);
      break;
    case ' ':
      // Space ticks the highlighted fault; with no highlight it is typed into the search.
      if (highlighted.value >= 0) {
        e.preventDefault();
        choose(highlighted.value);
      }
      break;
    case 'Backspace':
      if (!search.value && props.modelValue.length) remove(props.modelValue[props.modelValue.length - 1]);
      break;
    case 'Escape':
      e.preventDefault();
      close(true);
      break;
    case 'Tab':
      close();
      break;
  }
}
const onOutside = (e) => rootRef.value && !rootRef.value.contains(e.target) && close();
onMounted(() => document.addEventListener('mousedown', onOutside, true));
onUnmounted(() => document.removeEventListener('mousedown', onOutside, true));

const summary = computed(() =>
  props.modelValue.length ? t('repairFaults.picker.selected', { n: props.modelValue.length }, props.modelValue.length) : t('repairFaults.picker.placeholder'),
);
</script>

<template>
  <div ref="rootRef" class="relative">
    <div
      :id="id"
      ref="triggerRef"
      role="combobox"
      :aria-expanded="open"
      :aria-controls="`${id}-list`"
      aria-haspopup="listbox"
      :aria-labelledby="labelledby"
      :aria-disabled="disabled"
      :tabindex="disabled ? -1 : 0"
      :class="[
        'flex h-[2.625rem] w-full cursor-pointer select-none items-center gap-2 rounded-lg border bg-white px-3 text-sm transition-colors',
        open ? 'border-primary-500 ring-1 ring-primary-500' : 'border-gray-300',
        disabled && 'cursor-not-allowed bg-gray-50 opacity-60',
      ]"
      @click="open ? close() : openList()"
      @keydown="onTriggerKeydown"
    >
      <span :class="['min-w-0 flex-1 truncate', modelValue.length ? 'text-gray-900' : 'text-gray-400']">{{ summary }}</span>
      <svg v-if="loading" class="h-4 w-4 shrink-0 animate-spin text-gray-400" fill="none" viewBox="0 0 24 24">
        <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" />
        <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
      </svg>
      <ChevronDownIcon v-else :class="['h-4 w-4 shrink-0 text-gray-400 transition-transform', open && 'rotate-180']" />
    </div>

    <Transition
      enter-active-class="transition duration-100 ease-out"
      enter-from-class="opacity-0 -translate-y-1"
      enter-to-class="opacity-100 translate-y-0"
      leave-active-class="transition duration-75 ease-in"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <div v-if="open" class="absolute z-30 mt-1 w-full overflow-hidden rounded-lg border border-gray-200 bg-white shadow-lg">
        <div class="relative border-b border-gray-100 p-2">
          <MagnifyingGlassIcon class="pointer-events-none absolute start-4 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            ref="inputRef"
            v-model="search"
            type="text"
            class="input h-9 ps-8 text-sm"
            :placeholder="t('repairFaults.picker.search')"
            :aria-label="t('repairFaults.picker.search')"
            :aria-controls="`${id}-list`"
            :aria-activedescendant="highlighted >= 0 ? optionId(highlighted) : undefined"
            autocomplete="off"
            @input="highlighted = -1"
            @keydown="onSearchKeydown"
          />
        </div>
        <ul :id="`${id}-list`" ref="listRef" role="listbox" aria-multiselectable="true" class="max-h-[min(18rem,55vh)] overflow-y-auto overscroll-contain py-1 text-sm">
          <template v-for="g in groups" :key="g.id">
            <li role="presentation" class="sticky top-0 z-10 bg-gray-50 px-3 py-1.5 text-xs font-semibold text-gray-500">{{ g.label }}</li>
            <li
              v-for="f in g.faults"
              :id="optionId(indexOf(f))"
              :key="f.id"
              role="option"
              :aria-selected="selectedIds.has(f.id)"
              :class="['flex cursor-pointer items-center gap-3 px-3 py-2.5 sm:py-2', highlighted === indexOf(f) ? 'bg-gray-100' : '']"
              @mousedown.prevent="toggle(f)"
              @mouseenter="highlighted = indexOf(f)"
            >
              <span
                :class="[
                  'flex h-4 w-4 shrink-0 items-center justify-center rounded border',
                  selectedIds.has(f.id) ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-300 bg-white',
                ]"
                aria-hidden="true"
              >
                <CheckIcon v-if="selectedIds.has(f.id)" class="h-3 w-3" stroke-width="3" />
              </span>
              <span :class="['min-w-0 flex-1', selectedIds.has(f.id) ? 'font-medium text-gray-900' : 'text-gray-700']">{{ faultLabel(f) }}</span>
              <span v-if="f.isCustom" class="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500">{{ t('repairFaults.custom') }}</span>
            </li>
          </template>
          <li
            v-if="canCreate"
            :id="optionId(flat.length)"
            role="option"
            :aria-selected="false"
            :class="['flex cursor-pointer items-center gap-2 border-t border-gray-100 px-3 py-2.5 font-medium text-primary-700', highlighted === flat.length ? 'bg-gray-100' : '']"
            @mousedown.prevent="create"
            @mouseenter="highlighted = flat.length"
          >
            <PlusIcon class="h-4 w-4 shrink-0" />
            <span class="min-w-0 flex-1 truncate">{{ adding ? t('common.saving') : t('repairFaults.picker.add', { value: search.trim() }) }}</span>
          </li>
          <li v-if="!flat.length && !canCreate" class="px-3 py-3 text-gray-400">{{ loading ? t('common.loading') : t('common.noResults') }}</li>
        </ul>
        <p v-if="addError" class="border-t border-gray-100 px-3 py-2 text-xs text-danger-700">{{ addError }}</p>
        <div class="flex items-center justify-between gap-2 border-t border-gray-100 bg-gray-50 px-3 py-2">
          <span class="text-xs text-gray-500">{{ t('repairFaults.picker.selected', { n: modelValue.length }, modelValue.length) }}</span>
          <button type="button" class="btn-sm btn-primary" @mousedown.prevent @click="close(true)">{{ t('repairFaults.picker.done') }}</button>
        </div>
      </div>
    </Transition>

    <ul v-if="modelValue.length" class="mt-2 flex flex-wrap gap-1.5" :aria-label="t('repairFaults.label')">
      <li v-for="f in modelValue" :key="f.id" class="inline-flex max-w-full items-center gap-1 rounded-full bg-gray-100 py-1 pe-1 ps-3 text-sm text-gray-800">
        <span class="truncate">{{ faultLabel(f) }}</span>
        <button
          v-if="!disabled"
          type="button"
          class="rounded-full p-0.5 text-gray-500 hover:bg-gray-200 hover:text-gray-800"
          :aria-label="t('repairFaults.picker.remove', { name: faultLabel(f) })"
          @click="remove(f)"
        >
          <XMarkIcon class="h-3.5 w-3.5" />
        </button>
      </li>
    </ul>
  </div>
</template>
