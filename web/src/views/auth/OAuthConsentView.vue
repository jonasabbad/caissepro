<script setup>
/**
 * AI integrations by sign-in: ChatGPT (an MCP connector) sends the owner here to approve its access. The server
 * checks everything again (routes/oauth.ts): owner only, business with the module, ChatGPT's return address, PKCE.
 */
import { computed, onMounted, ref, watchEffect } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { ExclamationTriangleIcon, ShieldCheckIcon } from '@heroicons/vue/24/outline';
import { integrationsApi } from '@/api/integrations';
import { apiErrorMessage } from '@/api/http';
import BrandLogo from '@/components/brand/BrandLogo.vue';
import LanguageSwitcher from '@/components/layout/LanguageSwitcher.vue';

const { t } = useI18n();
const route = useRoute();
watchEffect(() => (document.title = `${t('integrations.consent.title')} — CaissePro`));

const KEYS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];
const params = computed(() => Object.fromEntries(KEYS.filter((k) => typeof route.query[k] === 'string').map((k) => [k, route.query[k]])));
const SENSITIVE = ['products:read_cost', 'products:set_price', 'products:set_stock'];
const scopeLabel = (s) => t(`integrations.scopes.${s.replace(':', '_')}`);

const info = ref(null);
const error = ref('');
const chosen = ref([]);
const busy = ref(false);

onMounted(async () => {
  try {
    const d = await integrationsApi.authorizeInfo(params.value);
    // Ticked first: what this connection already has, else what was asked. Sensitive ones are never ticked for the owner.
    const asked = d.requestedScopes.filter((s) => !SENSITIVE.includes(s));
    chosen.value = [...(d.currentScopes ?? (asked.length ? asked : d.defaultScopes))];
    info.value = d;
  } catch (e) {
    error.value = e?.response?.status === 404 ? t('integrations.unavailable') : apiErrorMessage(e, t('common.error'));
  }
});

async function answer(approve) {
  if (busy.value || (approve && !chosen.value.length)) return;
  busy.value = true;
  error.value = '';
  try {
    const { redirectUrl } = approve ? await integrationsApi.approve(params.value, chosen.value) : await integrationsApi.deny(params.value);
    window.location.assign(redirectUrl);
  } catch (e) {
    error.value = apiErrorMessage(e, t('common.error'));
    busy.value = false;
  }
}
</script>

<template>
  <div class="relative flex min-h-screen flex-col justify-center bg-gray-50 px-4 py-16 sm:px-6">
    <div class="absolute end-4 top-4"><LanguageSwitcher /></div>
    <div class="mx-auto w-full max-w-lg">
      <div class="mb-8 flex justify-center"><BrandLogo size="lg" /></div>
      <div class="card space-y-5 p-6" data-testid="oauth-consent">
        <div v-if="error" role="alert" class="flex gap-2 rounded-lg bg-danger-50 p-3 text-sm text-danger-700" data-testid="oauth-error">
          <ExclamationTriangleIcon class="h-5 w-5 shrink-0" /> <span>{{ error }}</span>
        </div>
        <template v-if="info">
          <div class="flex items-start gap-3">
            <ShieldCheckIcon class="h-8 w-8 shrink-0 text-primary-600" />
            <div class="min-w-0">
              <h1 class="break-words text-lg font-bold text-gray-900">{{ t('integrations.consent.heading', { app: info.client.name }) }}</h1>
              <p class="mt-1 text-sm text-gray-600">{{ t('integrations.consent.intro', { business: info.business }) }}</p>
              <p class="mt-1 text-xs text-gray-500">{{ t('integrations.consent.returnTo') }} <bdi dir="ltr" class="font-medium">{{ info.client.redirectHost }}</bdi></p>
            </div>
          </div>
          <fieldset>
            <legend class="label">{{ t('integrations.permissions') }}</legend>
            <div class="space-y-2">
              <label v-for="s in info.scopes" :key="s" class="flex cursor-pointer items-start gap-2 rounded-lg border border-gray-200 p-2.5 text-sm">
                <input v-model="chosen" type="checkbox" :value="s" class="mt-0.5 h-4 w-4 rounded border-gray-300 text-primary-600" />
                <span>
                  {{ scopeLabel(s) }}
                  <span v-if="SENSITIVE.includes(s)" class="ms-1 rounded bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-700">{{ t('integrations.sensitive') }}</span>
                </span>
              </label>
            </div>
          </fieldset>
          <p class="text-xs text-gray-500">{{ t('integrations.consent.note') }}</p>
          <div class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button type="button" class="btn-secondary" :disabled="busy" data-testid="oauth-deny" @click="answer(false)">{{ t('integrations.consent.deny') }}</button>
            <button type="button" class="btn-primary" :disabled="busy || !chosen.length" data-testid="oauth-approve" @click="answer(true)">{{ t('integrations.consent.approve') }}</button>
          </div>
        </template>
        <p v-else-if="!error" class="text-center text-sm text-gray-500">…</p>
        <RouterLink v-else to="/app/dashboard" class="btn-secondary inline-block">{{ t('integrations.consent.back') }}</RouterLink>
      </div>
    </div>
  </div>
</template>
