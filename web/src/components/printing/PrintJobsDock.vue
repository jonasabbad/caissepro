<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import { XMarkIcon } from '@heroicons/vue/24/outline';
import { usePrinters } from '@/composables/usePrinters';
import PrintJobCard from './PrintJobCard.vue';

/** Print jobs started since the page was opened, on every page: progress, then the result. */
const { t } = useI18n();
const { state } = usePrinters();
const route = useRoute();
const since = new Date().toISOString();
const hidden = ref(new Set());
const hide = (id) => (hidden.value = new Set(hidden.value).add(id));
const ACTIVE = ['waiting', 'preparing', 'sending'];

const jobs = computed(() => (route.name === 'printers' ? [] : state.jobs.filter((j) => j.createdAt >= since && !hidden.value.has(j.id)).slice(0, 3)));
// Good results leave by themselves; anything that needs a look stays.
const timers = new Map();
watch(
  () => state.jobs.map((j) => [j.id, j.status]),
  (list) => {
    for (const [id, status] of list) if (['confirmed', 'checked', 'sent'].includes(status) && !timers.has(id)) timers.set(id, setTimeout(() => hide(id), 6000));
  },
);
onBeforeUnmount(() => timers.forEach(clearTimeout));
</script>

<template>
  <Teleport to="body">
    <div v-if="jobs.length" class="fixed inset-x-3 bottom-20 z-[60] space-y-2 print:hidden sm:inset-x-auto sm:start-4 sm:w-80 lg:bottom-4" aria-live="polite" data-testid="print-dock">
      <PrintJobCard v-for="j in jobs" :key="j.id" :job="j" class="rounded-xl border border-gray-200 bg-white p-3 shadow-xl">
        <button v-if="!ACTIVE.includes(j.status)" type="button" class="rounded p-1 text-gray-400 hover:bg-gray-100" :aria-label="t('common.close')" @click="hide(j.id)"><XMarkIcon class="h-4 w-4" /></button>
      </PrintJobCard>
    </div>
  </Teleport>
</template>
