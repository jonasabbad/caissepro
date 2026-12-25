<script setup>
/**
 * Settings › AI integrations (owner only, for the businesses that have the module): keys for ChatGPT or an MCP
 * client, what each may do, revoking or replacing a key, and the log of everything they did. The key is shown once.
 */
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { ArrowLeftIcon, ArrowPathIcon, ClipboardDocumentIcon, KeyIcon, NoSymbolIcon, PencilSquareIcon, PlusIcon, SparklesIcon } from '@heroicons/vue/24/outline';
import { integrationsApi } from '@/api/integrations';
import { apiErrorMessage } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { formatDateTime } from '@/utils/format';
import { modelContext } from '@/webmcp/register';
import { refreshWebMcp, webMcpState } from '@/webmcp/state';
import Toast from '@/components/ui/Toast.vue';
import ConfirmModal from '@/components/ui/ConfirmModal.vue';

const { t } = useI18n();
const auth = useAuthStore();
const queryClient = useQueryClient();
const allowed = computed(() => !!auth.currentUser?.aiIntegrations);

const toast = ref({ show: false, message: '', type: 'success' });
const notify = (message, type = 'success') => (toast.value = { show: true, message, type });
const fail = (e) => notify(apiErrorMessage(e, t('common.error')), 'error');

const { data, isLoading } = useQuery({ queryKey: ['integrations'], queryFn: () => integrationsApi.list(), enabled: allowed });
const integrations = computed(() => data.value?.integrations || []);
const SCOPES = computed(() => data.value?.scopes || []);
const SENSITIVE = ['products:read_cost', 'products:set_price', 'products:set_stock'];
const scopeLabel = (s) => t(`integrations.scopes.${s.replace(':', '_')}`);
const refresh = () => {
  refreshWebMcp(); // the tools offered to ChatGPT's browser follow the permissions at once
  queryClient.invalidateQueries({ queryKey: ['integrations'] });
  loadAudit(true);
};

// ── Copy ──
const copiedWhat = ref('');
async function copy(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    copiedWhat.value = what;
    setTimeout(() => copiedWhat.value === what && (copiedWhat.value = ''), 2000);
  } catch {
    notify(t('common.error'), 'error');
  }
}

// ── New integration ──
const form = ref({ name: '', provider: 'chatgpt', expiresInDays: null, scopes: [] });
watch(
  data,
  (d) => {
    if (d && !form.value.scopes.length) form.value.scopes = [...d.defaultScopes];
  },
  { immediate: true },
);
const shownKey = ref(null); // { name, key } — shown once
const createMutation = useMutation({
  mutationFn: () => integrationsApi.create({ ...form.value, name: form.value.name.trim() }),
  onSuccess: (r) => {
    shownKey.value = { name: r.integration.name, key: r.key };
    form.value = { name: '', provider: 'chatgpt', expiresInDays: null, scopes: [...(data.value?.defaultScopes || [])] };
    refresh();
  },
  onError: fail,
});
function submitCreate() {
  if (!form.value.name.trim() || createMutation.isPending.value) return;
  if (!form.value.scopes.length) return notify(t('integrations.atLeastOne'), 'error');
  createMutation.mutate();
}

// ── ChatGPT in the browser (WebMCP) ──
const webmcpOn = computed(() => integrations.value.some((i) => i.auth === 'browser' && i.status === 'active'));
const webmcpSupported = !!modelContext();
const webmcpMutation = useMutation({ mutationFn: () => integrationsApi.webmcpEnable(), onSuccess: refresh, onError: fail });

// ── Edit permissions ──
const editing = ref(null); // { id, scopes }
const editMutation = useMutation({
  mutationFn: () => integrationsApi.update(editing.value.id, { scopes: editing.value.scopes }),
  onSuccess: () => {
    editing.value = null;
    notify(t('integrations.saved'));
    refresh();
  },
  onError: fail,
});
function saveEdit() {
  if (!editing.value.scopes.length) return notify(t('integrations.atLeastOne'), 'error');
  editMutation.mutate();
}

// ── Rotate / revoke (asked first) ──
const confirm = ref(null); // { kind: 'rotate' | 'revoke', item }
const actionMutation = useMutation({
  mutationFn: ({ kind, item }) => (kind === 'rotate' ? integrationsApi.rotate(item.id) : integrationsApi.revoke(item.id)),
  onSuccess: (r, { kind, item }) => {
    confirm.value = null;
    if (kind === 'rotate') shownKey.value = { name: item.name, key: r.key };
    else notify(t('integrations.revoked'));
    refresh();
  },
  onError: (e) => {
    confirm.value = null;
    fail(e);
  },
});

const statusClass = (s) => (s === 'active' ? 'bg-success-50 text-success-700' : s === 'expired' ? 'bg-amber-50 text-amber-700' : 'bg-gray-100 text-gray-600');

// ── Activity log ──
const auditFilter = ref('');
const entries = ref([]);
const auditLoading = ref(false);
const auditDone = ref(false);
async function loadAudit(reset = false) {
  if (!allowed.value) return;
  auditLoading.value = true;
  try {
    const before = reset ? undefined : entries.value.at(-1)?.createdAt;
    const page = await integrationsApi.audit({ integrationId: auditFilter.value, before, limit: 50 });
    entries.value = reset ? page : [...entries.value, ...page];
    auditDone.value = page.length < 50;
  } catch (e) {
    fail(e);
  } finally {
    auditLoading.value = false;
  }
}
watch([auditFilter, allowed], () => loadAudit(true), { immediate: true });
const outcomeClass = (o) => (o === 'ok' ? 'bg-success-50 text-success-700' : o === 'denied' ? 'bg-amber-50 text-amber-700' : 'bg-danger-50 text-danger-700');
</script>

<template>
  <div class="space-y-6">
    <div class="flex items-start gap-3">
      <RouterLink to="/app/settings" class="rounded-lg p-2 hover:bg-gray-100"><ArrowLeftIcon class="h-5 w-5 rtl:rotate-180" /></RouterLink>
      <div>
        <h1 class="flex items-center gap-2 text-2xl font-bold text-gray-900"><SparklesIcon class="h-6 w-6 text-primary-600" /> {{ t('integrations.title') }}</h1>
        <p class="mt-1 max-w-3xl text-sm text-gray-500">{{ t('integrations.subtitle') }}</p>
      </div>
    </div>

    <div v-if="!allowed" class="card p-8 text-center text-gray-500" data-testid="integrations-unavailable">{{ t('integrations.unavailable') }}</div>
    <div v-else-if="isLoading" class="card p-8 text-center text-gray-500">…</div>
    <template v-else>
      <!-- Connection -->
      <section class="card space-y-3 p-5" data-testid="integrations-connect">
        <div>
          <h2 class="font-semibold text-gray-900">{{ t('integrations.connect') }}</h2>
          <p class="text-sm text-gray-500">{{ t('integrations.connectHelp') }}</p>
          <p class="text-sm text-gray-500">{{ t('integrations.connectOauth') }}</p>
        </div>
        <div v-for="(url, k) in { openapiUrl: data.endpoints.openapi, mcpUrl: data.endpoints.mcp, restUrl: data.endpoints.rest }" :key="k" class="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
          <span class="w-56 shrink-0 text-sm font-medium text-gray-700">{{ t(`integrations.${k}`) }}</span>
          <code dir="ltr" class="min-w-0 flex-1 truncate rounded bg-gray-50 px-2 py-1.5 text-xs text-gray-800">{{ url }}</code>
          <button type="button" class="btn-secondary btn-sm inline-flex items-center gap-1.5" @click="copy(url, k)">
            <ClipboardDocumentIcon class="h-4 w-4" /> {{ copiedWhat === k ? t('integrations.copied') : t('integrations.copy') }}
          </button>
        </div>
      </section>

      <!-- ChatGPT in the browser (WebMCP) -->
      <section class="card space-y-3 p-5" data-testid="integrations-webmcp">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="max-w-3xl">
            <h2 class="font-semibold text-gray-900">{{ t('integrations.webmcp.title') }}</h2>
            <p class="text-sm text-gray-500">{{ t('integrations.webmcp.help') }}</p>
          </div>
          <button v-if="!webmcpOn" type="button" class="btn-primary btn-sm" :disabled="webmcpMutation.isPending.value" @click="webmcpMutation.mutate()">{{ t('integrations.webmcp.enable') }}</button>
        </div>
        <p class="text-sm text-gray-700">
          {{ webmcpOn ? t('integrations.webmcp.on') : t('integrations.webmcp.off') }}
          <span v-if="!webmcpSupported">{{ t('integrations.webmcp.unsupported') }}</span>
          <span v-else-if="webMcpState.count">{{ t('integrations.webmcp.ready', { n: webMcpState.count }) }}</span>
        </p>
        <p class="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">{{ t('integrations.webmcp.warning') }}</p>
      </section>

      <!-- New integration -->
      <section class="card p-5">
        <h2 class="mb-4 font-semibold text-gray-900">{{ t('integrations.new') }}</h2>
        <form class="space-y-4" @submit.prevent="submitCreate">
          <div class="grid gap-4 sm:grid-cols-3">
            <div>
              <label class="label" for="int-name">{{ t('integrations.name') }}</label>
              <input id="int-name" v-model="form.name" class="input" maxlength="80" :placeholder="t('integrations.namePlaceholder')" required />
            </div>
            <div>
              <label class="label" for="int-provider">{{ t('integrations.provider') }}</label>
              <select id="int-provider" v-model="form.provider" class="input">
                <option v-for="p in ['chatgpt', 'mcp', 'other']" :key="p" :value="p">{{ t(`integrations.providers.${p}`) }}</option>
              </select>
            </div>
            <div>
              <label class="label" for="int-expiry">{{ t('integrations.expires') }}</label>
              <select id="int-expiry" v-model="form.expiresInDays" class="input">
                <option :value="null">{{ t('integrations.expiresNever') }}</option>
                <option v-for="d in [30, 90, 365]" :key="d" :value="d">{{ t('integrations.expiresDays', { days: d }) }}</option>
              </select>
            </div>
          </div>
          <fieldset>
            <legend class="label">{{ t('integrations.permissions') }}</legend>
            <div class="grid gap-2 sm:grid-cols-2">
              <label v-for="s in SCOPES" :key="s" class="flex cursor-pointer items-start gap-2 rounded-lg border border-gray-200 p-2.5 text-sm">
                <input v-model="form.scopes" type="checkbox" :value="s" class="mt-0.5 h-4 w-4 rounded border-gray-300 text-primary-600" />
                <span>
                  {{ scopeLabel(s) }}
                  <span v-if="SENSITIVE.includes(s)" class="ms-1 rounded bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-700">{{ t('integrations.sensitive') }}</span>
                  <code dir="ltr" class="block text-xs text-gray-400">{{ s }}</code>
                </span>
              </label>
            </div>
          </fieldset>
          <div class="flex justify-end">
            <button type="submit" class="btn-primary inline-flex items-center gap-2" :disabled="createMutation.isPending.value || !form.name.trim()">
              <PlusIcon class="h-5 w-5" /> {{ createMutation.isPending.value ? t('integrations.creating') : t('integrations.create') }}
            </button>
          </div>
        </form>
      </section>

      <!-- Integrations -->
      <section class="card overflow-hidden">
        <div class="border-b border-gray-200 px-5 py-4"><h2 class="font-semibold text-gray-900">{{ t('integrations.list') }}</h2></div>
        <p v-if="!integrations.length" class="p-5 text-sm text-gray-500">{{ t('integrations.none') }}</p>
        <div v-else class="divide-y divide-gray-100">
          <div v-for="i in integrations" :key="i.id" class="space-y-3 px-5 py-4" data-testid="integration-row">
            <div class="flex flex-wrap items-start justify-between gap-3">
              <div class="min-w-0">
                <p class="flex flex-wrap items-center gap-2 font-medium text-gray-900">
                  <KeyIcon class="h-4 w-4 text-gray-400" /> {{ i.name }}
                  <span :class="['rounded-full px-2 py-0.5 text-xs font-medium', statusClass(i.status)]">{{ t(`integrations.status.${i.status}`) }}</span>
                  <span class="text-xs text-gray-500">{{ t(`integrations.providers.${i.provider}`) }}</span>
                </p>
                <p class="mt-1 text-xs text-gray-500">
                  <span v-if="i.auth === 'oauth'">{{ t('integrations.oauthBadge') }}</span><span v-else-if="i.auth === 'browser'">{{ t('integrations.webmcp.badge') }}</span><code v-else dir="ltr">{{ i.keyPrefix }}…</code> · {{ t('integrations.createdAt', { date: formatDateTime(i.createdAt) }) }} ·
                  {{ i.lastUsedAt ? `${t('integrations.lastUsed')} ${formatDateTime(i.lastUsedAt)}` : t('integrations.never') }}
                  <template v-if="i.expiresAt"> · {{ t('integrations.expiresAt', { date: formatDateTime(i.expiresAt) }) }}</template>
                </p>
              </div>
              <div v-if="i.status === 'active'" class="flex flex-wrap gap-2">
                <button type="button" class="btn-secondary btn-sm inline-flex items-center gap-1.5" @click="editing = { id: i.id, scopes: [...i.scopes] }">
                  <PencilSquareIcon class="h-4 w-4" /> {{ t('integrations.edit') }}
                </button>
                <button v-if="i.auth === 'key'" type="button" class="btn-secondary btn-sm inline-flex items-center gap-1.5" @click="confirm = { kind: 'rotate', item: i }">
                  <ArrowPathIcon class="h-4 w-4" /> {{ t('integrations.rotate') }}
                </button>
                <button type="button" class="btn-sm inline-flex items-center gap-1.5 rounded-lg border border-danger-200 bg-white text-danger-700 hover:bg-danger-50" @click="confirm = { kind: 'revoke', item: i }">
                  <NoSymbolIcon class="h-4 w-4" /> {{ t('integrations.revoke') }}
                </button>
              </div>
            </div>
            <div v-if="editing?.id === i.id" class="space-y-3 rounded-lg bg-gray-50 p-3">
              <div class="grid gap-2 sm:grid-cols-2">
                <label v-for="s in SCOPES" :key="s" class="flex cursor-pointer items-start gap-2 text-sm">
                  <input v-model="editing.scopes" type="checkbox" :value="s" class="mt-0.5 h-4 w-4 rounded border-gray-300 text-primary-600" />
                  <span>
                    {{ scopeLabel(s) }}
                    <span v-if="SENSITIVE.includes(s)" class="ms-1 rounded bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-700">{{ t('integrations.sensitive') }}</span>
                  </span>
                </label>
              </div>
              <div class="flex justify-end gap-2">
                <button type="button" class="btn-secondary btn-sm" @click="editing = null">{{ t('integrations.cancel') }}</button>
                <button type="button" class="btn-primary btn-sm" :disabled="editMutation.isPending.value" @click="saveEdit">{{ t('integrations.save') }}</button>
              </div>
            </div>
            <div v-else class="flex flex-wrap gap-1.5">
              <span v-for="s in i.scopes" :key="s" :class="['rounded px-2 py-0.5 text-xs', SENSITIVE.includes(s) ? 'bg-amber-50 text-amber-800' : 'bg-gray-100 text-gray-700']">{{ scopeLabel(s) }}</span>
            </div>
          </div>
        </div>
      </section>

      <!-- Activity log -->
      <section class="card overflow-hidden">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-gray-200 px-5 py-4">
          <h2 class="font-semibold text-gray-900">{{ t('integrations.audit') }}</h2>
          <div class="flex items-center gap-2">
            <select v-model="auditFilter" class="input py-1.5 text-sm" :aria-label="t('integrations.integration')">
              <option value="">{{ t('integrations.auditAll') }}</option>
              <option v-for="i in integrations" :key="i.id" :value="i.id">{{ i.name }}</option>
            </select>
            <button type="button" class="btn-secondary btn-sm inline-flex items-center gap-1.5" :disabled="auditLoading" @click="loadAudit(true)">
              <ArrowPathIcon class="h-4 w-4" /> {{ t('integrations.refresh') }}
            </button>
          </div>
        </div>
        <p v-if="!entries.length && !auditLoading" class="p-5 text-sm text-gray-500">{{ t('integrations.auditEmpty') }}</p>
        <div v-else class="overflow-x-auto">
          <table class="min-w-full text-sm" data-testid="integrations-audit">
            <thead class="bg-gray-50 text-start text-xs font-medium uppercase text-gray-500">
              <tr>
                <th class="px-4 py-2 text-start">{{ t('integrations.when') }}</th>
                <th class="px-4 py-2 text-start">{{ t('integrations.integration') }}</th>
                <th class="px-4 py-2 text-start">{{ t('integrations.action') }}</th>
                <th class="px-4 py-2 text-start">{{ t('integrations.result') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-100">
              <tr v-for="e in entries" :key="e.id" class="align-top">
                <td class="whitespace-nowrap px-4 py-2 text-gray-600">{{ formatDateTime(e.createdAt) }}</td>
                <td class="px-4 py-2 text-gray-800">{{ e.integrationName }}</td>
                <td class="px-4 py-2">
                  <code dir="ltr" class="text-xs text-gray-800">{{ e.action }}</code>
                  <span v-if="e.byUser" class="ms-1 text-xs text-gray-500">({{ t('integrations.byUser') }})</span>
                  <p v-if="e.detail" dir="ltr" class="mt-0.5 max-w-[14rem] truncate text-xs text-gray-500 sm:max-w-xs" :title="e.detail">{{ e.detail }}</p>
                </td>
                <td class="whitespace-nowrap px-4 py-2">
                  <span :class="['rounded-full px-2 py-0.5 text-xs font-medium', outcomeClass(e.outcome)]">{{ t(`integrations.outcome.${e.outcome}`) }} · {{ e.statusCode }}</span>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="!auditDone" class="border-t border-gray-100 p-3 text-center">
            <button type="button" class="btn-secondary btn-sm" :disabled="auditLoading" @click="loadAudit(false)">{{ t('integrations.more') }}</button>
          </div>
        </div>
      </section>
    </template>

    <!-- The key, shown once -->
    <Teleport to="body">
      <div v-if="shownKey" class="modal-overlay">
        <div class="modal-content max-w-lg" data-testid="integration-key">
          <div class="modal-header"><h3 class="text-lg font-bold text-gray-900">{{ t('integrations.keyTitle') }} — {{ shownKey.name }}</h3></div>
          <div class="modal-body space-y-3">
            <p class="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">{{ t('integrations.keyOnce') }}</p>
            <code dir="ltr" class="block break-all rounded-lg bg-gray-900 p-3 font-mono text-sm text-white select-all">{{ shownKey.key }}</code>
            <button type="button" class="btn-secondary inline-flex items-center gap-2" @click="copy(shownKey.key, 'key')">
              <ClipboardDocumentIcon class="h-5 w-5" /> {{ copiedWhat === 'key' ? t('integrations.copied') : t('integrations.copy') }}
            </button>
          </div>
          <div class="modal-footer"><button type="button" class="btn-primary" @click="shownKey = null">{{ t('integrations.done') }}</button></div>
        </div>
      </div>
    </Teleport>

    <ConfirmModal
      :show="!!confirm"
      :title="confirm ? t(`integrations.${confirm.kind}Title`) : ''"
      :message="confirm ? t(`integrations.${confirm.kind}Message`, { name: confirm.item.name }) : ''"
      :confirm-text="confirm ? t(`integrations.${confirm.kind}`) : ''"
      :cancel-text="t('integrations.cancel')"
      :type="confirm?.kind === 'revoke' ? 'danger' : 'warning'"
      :loading="actionMutation.isPending.value"
      @confirm="actionMutation.mutate(confirm)"
      @cancel="confirm = null"
    />
    <Toast :show="toast.show" :message="toast.message" :type="toast.type" @close="toast.show = false" />
  </div>
</template>
