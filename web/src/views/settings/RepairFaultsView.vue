<script setup>
/**
 * Settings → Repair faults: the fault catalog the repair form offers, per business. Categories and faults can be added,
 * renamed (a default goes back to its standard name), enabled or disabled, archived or restored, moved and reordered.
 * Only a manager changes it; others see it read-only.
 */
import { computed, nextTick, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArchiveBoxIcon, ArrowDownIcon, ArrowLeftIcon, ArrowPathIcon, ArrowUpIcon, CheckIcon, PencilSquareIcon, PlusIcon, XMarkIcon } from '@heroicons/vue/24/outline';
import { repairFaultsApi } from '@/api/repairFaults';
import { apiErrorMessage } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { actsAsManager } from '@/utils/permissions';
import { faultCategoryLabel, faultLabel } from '@/utils/repairFaults';
import Toast from '@/components/ui/Toast.vue';

const { t } = useI18n();
const auth = useAuthStore();
const queryClient = useQueryClient();
const manager = computed(() => actsAsManager(auth.currentUser));

const { data: catalog, isLoading } = useQuery({ queryKey: ['repair-faults', 'all'], queryFn: () => repairFaultsApi.catalog(true) });
const active = computed(() => (catalog.value || []).filter((c) => !c.archivedAt));
const archivedCats = computed(() => (catalog.value || []).filter((c) => c.archivedAt));
const liveFaults = (c) => c.faults.filter((f) => !f.archivedAt);
const archivedFaults = (c) => c.faults.filter((f) => f.archivedAt);

const toast = ref({ show: false, message: '', type: 'success' });
const notify = (message, type = 'success') => (toast.value = { show: true, message, type });
const refresh = () => queryClient.invalidateQueries({ queryKey: ['repair-faults'] });
const run = useMutation({
  mutationFn: (fn) => fn(),
  onSuccess: () => {
    refresh();
    notify(t('repairFaults.settings.saved'));
  },
  onError: (e) => notify(apiErrorMessage(e, t('errors.serverError')), 'error'),
});
const busy = computed(() => run.isPending.value);

// ── Categories ──
const newCategory = ref('');
function addCategory() {
  const name = newCategory.value.trim();
  if (!name) return;
  run.mutate(() => repairFaultsApi.addCategory(name));
  newCategory.value = '';
}
function moveCategory(c, step) {
  const ids = active.value.map((x) => x.id);
  const i = ids.indexOf(c.id);
  const j = i + step;
  if (j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  run.mutate(() => repairFaultsApi.reorder({ categories: [...ids, ...archivedCats.value.map((x) => x.id)] }));
}
const archiveCategory = (c, archived) => run.mutate(() => repairFaultsApi.updateCategory(c.id, { archived }));

// ── Faults ──
const newFault = ref({});
function addFault(c) {
  const name = (newFault.value[c.id] || '').trim();
  if (!name) return;
  run.mutate(() => repairFaultsApi.addFault(c.id, name));
  newFault.value[c.id] = '';
}
function moveFault(c, f, step) {
  const ids = liveFaults(c).map((x) => x.id);
  const i = ids.indexOf(f.id);
  const j = i + step;
  if (j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  run.mutate(() => repairFaultsApi.reorder({ faults: { [c.id]: [...ids, ...archivedFaults(c).map((x) => x.id)] } }));
}
const setFault = (f, patch) => run.mutate(() => repairFaultsApi.updateFault(f.id, patch));

// ── Renaming (categories and faults) ──
const editing = ref(null); // { kind, id, value }
function startRename(kind, item) {
  editing.value = { kind, id: item.id, value: kind === 'category' ? faultCategoryLabel(item) : faultLabel(item) };
  nextTick(() => document.getElementById(`rename-${item.id}`)?.focus());
}
function saveRename(item) {
  const e = editing.value;
  if (!e) return;
  const value = e.value.trim();
  // For a default entry, its standard name typed back (or nothing) keeps it translated.
  const standard = item.code ? (e.kind === 'category' ? faultCategoryLabel({ code: item.code }) : faultLabel({ code: item.code })) : null;
  const name = !value || value === standard ? (item.code ? '' : value) : value;
  if (!name && !item.code) return;
  run.mutate(() => (e.kind === 'category' ? repairFaultsApi.updateCategory(item.id, { name }) : repairFaultsApi.updateFault(item.id, { name })));
  editing.value = null;
}
const resetName = (kind, item) => run.mutate(() => (kind === 'category' ? repairFaultsApi.updateCategory(item.id, { name: '' }) : repairFaultsApi.updateFault(item.id, { name: '' })));
const showArchived = ref({});
</script>

<template>
  <div class="max-w-4xl space-y-6">
    <div class="flex items-center gap-3">
      <RouterLink to="/app/settings" class="rounded-lg p-2 hover:bg-gray-100" :aria-label="t('common.back')"><ArrowLeftIcon class="h-5 w-5 rtl:-scale-x-100" /></RouterLink>
      <div>
        <h1 class="text-2xl font-bold text-gray-900">{{ t('repairFaults.settings.title') }}</h1>
        <p class="text-sm text-gray-500">{{ t('repairFaults.settings.intro') }}</p>
      </div>
    </div>

    <p v-if="!manager" class="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">{{ t('repairFaults.settings.managersOnly') }}</p>

    <div v-if="isLoading" class="card p-8 text-center text-gray-500">{{ t('common.loading') }}</div>

    <template v-else>
      <form v-if="manager" class="card flex flex-col gap-2 p-4 sm:flex-row" @submit.prevent="addCategory">
        <input v-model="newCategory" type="text" maxlength="80" class="input flex-1" :placeholder="t('repairFaults.settings.categoryName')" :aria-label="t('repairFaults.settings.categoryName')" />
        <button type="submit" class="btn-primary inline-flex items-center justify-center gap-2" :disabled="busy || !newCategory.trim()">
          <PlusIcon class="h-4 w-4" /> {{ t('repairFaults.settings.addCategory') }}
        </button>
      </form>

      <section v-for="(c, ci) in active" :key="c.id" class="card overflow-hidden">
        <header class="flex flex-wrap items-center gap-2 border-b border-gray-100 bg-gray-50 px-4 py-3">
          <template v-if="editing?.kind === 'category' && editing.id === c.id">
            <input :id="`rename-${c.id}`" v-model="editing.value" maxlength="80" class="input h-9 min-w-0 flex-1" @keydown.enter.prevent="saveRename(c)" @keydown.esc="editing = null" />
            <button type="button" class="btn-sm btn-primary" :aria-label="t('common.save')" @click="saveRename(c)"><CheckIcon class="h-4 w-4" /></button>
            <button type="button" class="btn-sm btn-secondary" :aria-label="t('common.cancel')" @click="editing = null"><XMarkIcon class="h-4 w-4" /></button>
          </template>
          <template v-else>
            <h2 class="min-w-0 flex-1 font-semibold text-gray-900">
              {{ faultCategoryLabel(c) }}
              <span class="ms-1 text-xs font-normal text-gray-500">{{ t('repairFaults.settings.count', { n: liveFaults(c).length }) }}</span>
            </h2>
            <div v-if="manager" class="flex items-center gap-1">
              <button type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-30" :disabled="busy || ci === 0" :title="t('repairFaults.settings.moveUp')" :aria-label="t('repairFaults.settings.moveUp')" @click="moveCategory(c, -1)"><ArrowUpIcon class="h-4 w-4" /></button>
              <button type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-30" :disabled="busy || ci === active.length - 1" :title="t('repairFaults.settings.moveDown')" :aria-label="t('repairFaults.settings.moveDown')" @click="moveCategory(c, 1)"><ArrowDownIcon class="h-4 w-4" /></button>
              <button type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-30" :title="t('repairFaults.settings.rename')" :aria-label="t('repairFaults.settings.rename')" @click="startRename('category', c)"><PencilSquareIcon class="h-4 w-4" /></button>
              <button v-if="c.code && c.name" type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-30" :title="t('repairFaults.settings.resetName')" :aria-label="t('repairFaults.settings.resetName')" @click="resetName('category', c)"><ArrowPathIcon class="h-4 w-4" /></button>
              <button type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-danger-600 disabled:cursor-not-allowed disabled:opacity-30" :disabled="busy" :title="t('repairFaults.settings.archive')" :aria-label="t('repairFaults.settings.archive')" @click="archiveCategory(c, true)"><ArchiveBoxIcon class="h-4 w-4" /></button>
            </div>
          </template>
        </header>

        <ul class="divide-y divide-gray-100">
          <li v-for="(f, fi) in liveFaults(c)" :key="f.id" class="flex flex-wrap items-center gap-2 px-4 py-2.5">
            <template v-if="editing?.kind === 'fault' && editing.id === f.id">
              <input :id="`rename-${f.id}`" v-model="editing.value" maxlength="80" class="input h-9 min-w-0 flex-1" @keydown.enter.prevent="saveRename(f)" @keydown.esc="editing = null" />
              <button type="button" class="btn-sm btn-primary" :aria-label="t('common.save')" @click="saveRename(f)"><CheckIcon class="h-4 w-4" /></button>
              <button type="button" class="btn-sm btn-secondary" :aria-label="t('common.cancel')" @click="editing = null"><XMarkIcon class="h-4 w-4" /></button>
            </template>
            <template v-else>
              <span :class="['min-w-0 flex-1 text-sm', f.enabled ? 'text-gray-900' : 'text-gray-400 line-through']">
                {{ faultLabel(f) }}
                <span v-if="f.isCustom" class="ms-1 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-500 no-underline">{{ t('repairFaults.custom') }}</span>
              </span>
              <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-gray-600">
                <input type="checkbox" class="rounded border-gray-300" :checked="f.enabled" :disabled="!manager || busy" @change="setFault(f, { enabled: $event.target.checked })" />
                {{ f.enabled ? t('repairFaults.settings.enabled') : t('repairFaults.settings.disabled') }}
              </label>
              <div v-if="manager" class="flex items-center gap-1">
                <select
                  class="input h-8 w-auto py-0 pe-7 text-xs"
                  :value="c.id"
                  :aria-label="t('repairFaults.settings.moveTo')"
                  :title="t('repairFaults.settings.moveTo')"
                  :disabled="busy"
                  @change="setFault(f, { categoryId: $event.target.value })"
                >
                  <option v-for="o in active" :key="o.id" :value="o.id">{{ faultCategoryLabel(o) }}</option>
                </select>
                <button type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-30" :disabled="busy || fi === 0" :aria-label="t('repairFaults.settings.moveUp')" :title="t('repairFaults.settings.moveUp')" @click="moveFault(c, f, -1)"><ArrowUpIcon class="h-4 w-4" /></button>
                <button type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-30" :disabled="busy || fi === liveFaults(c).length - 1" :aria-label="t('repairFaults.settings.moveDown')" :title="t('repairFaults.settings.moveDown')" @click="moveFault(c, f, 1)"><ArrowDownIcon class="h-4 w-4" /></button>
                <button type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-30" :aria-label="t('repairFaults.settings.rename')" :title="t('repairFaults.settings.rename')" @click="startRename('fault', f)"><PencilSquareIcon class="h-4 w-4" /></button>
                <button v-if="f.code && f.name" type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-30" :aria-label="t('repairFaults.settings.resetName')" :title="t('repairFaults.settings.resetName')" @click="resetName('fault', f)"><ArrowPathIcon class="h-4 w-4" /></button>
                <button type="button" class="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 hover:text-danger-600 disabled:cursor-not-allowed disabled:opacity-30" :disabled="busy" :aria-label="t('repairFaults.settings.archive')" :title="t('repairFaults.settings.archive')" @click="setFault(f, { archived: true })"><ArchiveBoxIcon class="h-4 w-4" /></button>
              </div>
            </template>
          </li>
          <li v-if="!liveFaults(c).length" class="px-4 py-3 text-sm text-gray-400">{{ t('repairFaults.settings.empty') }}</li>
        </ul>

        <div v-if="manager || archivedFaults(c).length" class="space-y-2 border-t border-gray-100 px-4 py-3">
          <form v-if="manager" class="flex flex-col gap-2 sm:flex-row" @submit.prevent="addFault(c)">
            <input v-model="newFault[c.id]" type="text" maxlength="80" class="input h-9 flex-1 text-sm" :placeholder="t('repairFaults.settings.faultName')" :aria-label="t('repairFaults.settings.faultName')" />
            <button type="submit" class="btn-sm btn-secondary inline-flex items-center justify-center gap-1" :disabled="busy || !(newFault[c.id] || '').trim()">
              <PlusIcon class="h-4 w-4" /> {{ t('repairFaults.settings.addFault') }}
            </button>
          </form>
          <template v-if="archivedFaults(c).length">
            <button type="button" class="text-xs text-blue-600 hover:text-blue-800" @click="showArchived[c.id] = !showArchived[c.id]">
              {{ showArchived[c.id] ? t('repairFaults.settings.hideArchived') : t('repairFaults.settings.showArchived', { n: archivedFaults(c).length }) }}
            </button>
            <ul v-if="showArchived[c.id]" class="space-y-1">
              <li v-for="f in archivedFaults(c)" :key="f.id" class="flex items-center justify-between gap-2 text-sm text-gray-500">
                <span class="min-w-0 truncate">{{ faultLabel(f) }}</span>
                <button v-if="manager" type="button" class="btn-sm btn-secondary" :disabled="busy" @click="setFault(f, { archived: false })">{{ t('repairFaults.settings.restore') }}</button>
              </li>
            </ul>
          </template>
        </div>
      </section>

      <section v-if="archivedCats.length" class="card p-4">
        <h2 class="mb-2 text-sm font-semibold text-gray-700">{{ t('repairFaults.settings.archived') }}</h2>
        <ul class="space-y-1">
          <li v-for="c in archivedCats" :key="c.id" class="flex items-center justify-between gap-2 text-sm text-gray-500">
            <span class="min-w-0 truncate">{{ faultCategoryLabel(c) }} · {{ t('repairFaults.settings.count', { n: liveFaults(c).length }) }}</span>
            <button v-if="manager" type="button" class="btn-sm btn-secondary" :disabled="busy" @click="archiveCategory(c, false)">{{ t('repairFaults.settings.restore') }}</button>
          </li>
        </ul>
      </section>
    </template>

    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>

