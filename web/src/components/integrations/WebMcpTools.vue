<script setup>
/**
 * Registers the WebMCP tools while the owner is signed in, and shows the photo panel a tool can open. The tools go
 * away when the owner signs out, locks the account for selling, or turns the access off.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQueryClient } from '@tanstack/vue-query';
import { useAuthStore } from '@/stores/auth';
import { integrationsApi } from '@/api/integrations';
import { apiErrorMessage } from '@/api/http';
import { compressImage } from '@/utils/image';
import { modelContext, registerTools } from '@/webmcp/register';
import { webMcpState } from '@/webmcp/state';

const { t } = useI18n();
const auth = useAuthStore();
const queryClient = useQueryClient();
const owner = computed(() => (auth.currentUser?.aiIntegrations && !auth.sellerMode ? auth.currentUser.id : null));

let stop = null;
let run = 0;
function clear() {
  run++;
  stop?.();
  stop = null;
  webMcpState.count = 0;
}
async function start() {
  clear();
  const ctx = modelContext();
  if (!ctx || !owner.value) return;
  const mine = run;
  try {
    const { enabled, tools } = await integrationsApi.webmcpTools();
    if (!enabled || mine !== run) return;
    const r = await registerTools(ctx, tools, {
      call: integrationsApi.webmcpCall,
      openUpload,
      onWrite: () => queryClient.invalidateQueries({ queryKey: ['products'] }),
    });
    if (mine !== run) return r.stop();
    stop = r.stop;
    webMcpState.count = r.count;
  } catch (e) {
    console.warn('[webmcp] tools not registered:', e?.message);
  }
}
watch([owner, () => webMcpState.version], start, { immediate: true });
onBeforeUnmount(clear);

// ── Photo panel ──
const product = ref(null);
const file = ref(null);
const busy = ref(false);
const message = ref('');
const failed = ref(false);
function openUpload(p) {
  product.value = p;
  file.value = null;
  message.value = '';
  failed.value = false;
}
watch(owner, () => (product.value = null));
async function upload() {
  if (!file.value || busy.value) return;
  busy.value = true;
  message.value = '';
  failed.value = false;
  try {
    // Redrawn in the browser (smaller, and without the photo's hidden data such as its location), as on product pages.
    const dataUrl = await compressImage(file.value);
    await integrationsApi.webmcpCall('set_product_image', { productId: product.value.id, dataUrl });
    message.value = t('integrations.webmcp.uploaded');
    queryClient.invalidateQueries({ queryKey: ['products'] });
  } catch (e) {
    failed.value = true;
    message.value = e?.response ? apiErrorMessage(e, t('products.image.failed')) : t('products.image.invalid');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="product" class="modal-overlay">
      <form class="modal-content max-w-md" role="dialog" aria-modal="true" aria-labelledby="webmcp-upload-title" data-testid="webmcp-upload" @submit.prevent="upload">
        <div class="modal-header"><h3 id="webmcp-upload-title" class="text-lg font-bold text-gray-900">{{ t('integrations.webmcp.uploadTitle') }}</h3></div>
        <div class="modal-body space-y-3">
          <p class="font-medium text-gray-900">{{ product.name }}</p>
          <p class="text-sm text-gray-500">{{ t('integrations.webmcp.uploadHelp') }}</p>
          <label class="label" for="webmcp-file">{{ t('integrations.webmcp.choose') }}</label>
          <input id="webmcp-file" type="file" accept="image/png,image/jpeg,image/webp" class="input" @change="file = $event.target.files?.[0] ?? null" />
          <p v-if="message" role="status" :class="['text-sm', failed ? 'text-danger-700' : 'text-success-700']">{{ message }}</p>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn-secondary" @click="product = null">{{ t('integrations.webmcp.close') }}</button>
          <button type="submit" class="btn-primary" :disabled="!file || busy">{{ busy ? t('integrations.webmcp.uploading') : t('integrations.webmcp.upload') }}</button>
        </div>
      </form>
    </div>
  </Teleport>
</template>
