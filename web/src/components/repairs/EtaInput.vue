<script setup>
/**
 * Expected completion picker: a day, and optionally a time in 24 hours (hour and minute lists, so the browser's
 * AM/PM setting never applies). v-model: '' | 'YYYY-MM-DD' | 'YYYY-MM-DDTHH:mm', on the business's clock.
 */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

const props = defineProps({ modelValue: { type: String, default: '' }, id: { type: String, default: undefined }, compact: Boolean });
const emit = defineEmits(['update:modelValue']);
const { t } = useI18n();

const HOURS = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, '0'));

const parts = computed(() => {
  const [date = '', time = ''] = (props.modelValue || '').split('T');
  const [hour = '', minute = ''] = time ? time.split(':') : [];
  return { date, hour, minute };
});
// A minute saved off the 5-minute grid stays selectable.
const minutes = computed(() => (parts.value.minute && !MINUTES.includes(parts.value.minute) ? [...MINUTES, parts.value.minute].sort() : MINUTES));

function set(change) {
  const p = { ...parts.value, ...change };
  if (!p.date) return emit('update:modelValue', '');
  if (!p.hour) return emit('update:modelValue', p.date);
  emit('update:modelValue', `${p.date}T${p.hour}:${p.minute || '00'}`);
}
const cls = computed(() => ['input', props.compact && 'py-1 text-sm']);
</script>

<template>
  <div class="flex flex-wrap items-center gap-2" dir="ltr">
    <input :id="id" type="date" :class="[cls, 'w-auto min-w-[9.5rem] flex-1']" :value="parts.date" @input="set({ date: $event.target.value })" />
    <div class="flex items-center gap-1">
      <select
        :class="[cls, 'w-auto pe-8']"
        :value="parts.hour"
        :disabled="!parts.date"
        :aria-label="t('repairs.eta.hour')"
        @change="set({ hour: $event.target.value })"
      >
        <option value="">{{ t('repairs.eta.noTime') }}</option>
        <option v-for="h in HOURS" :key="h" :value="h">{{ h }}</option>
      </select>
      <span class="text-gray-500">:</span>
      <select
        :class="[cls, 'w-auto pe-8']"
        :value="parts.minute || (parts.hour ? '00' : '')"
        :disabled="!parts.hour"
        :aria-label="t('repairs.eta.minute')"
        @change="set({ minute: $event.target.value })"
      >
        <option v-if="!parts.hour" value="">--</option>
        <option v-for="m in minutes" :key="m" :value="m">{{ m }}</option>
      </select>
    </div>
  </div>
</template>
