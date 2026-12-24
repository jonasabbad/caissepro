<script setup>
import { useI18n } from 'vue-i18n';
import { ArrowDownTrayIcon, ArrowPathIcon, CheckCircleIcon, XMarkIcon } from '@heroicons/vue/24/outline';

/** CaissePro Mobile notices, shown under the header of either mode: install, paired, sales turned off, offline. */
defineProps({
  notice: { type: String, default: '' },
  offline: Boolean,
  canInstall: Boolean,
  iosHint: Boolean,
});
const emit = defineEmits(['retry', 'install', 'dismiss']);
const { t } = useI18n();
</script>

<template>
  <div v-if="canInstall || iosHint || notice === 'paired' || notice === 'salesOff' || offline" class="shrink-0 space-y-2 px-3 pt-2">
    <div v-if="canInstall || iosHint" class="flex items-start gap-3 rounded-xl border border-primary-200 bg-primary-50 p-3 text-sm text-primary-900">
      <ArrowDownTrayIcon class="mt-0.5 h-5 w-5 shrink-0" />
      <div class="min-w-0 flex-1">
        <p class="font-semibold">{{ t('scan.mobile.installTitle') }}</p>
        <p v-if="iosHint" class="text-xs">{{ t('scan.app.iosHint') }} {{ t('scan.mobile.iosPairInApp') }}</p>
        <button v-else type="button" class="btn-primary btn-sm mt-2" @click="emit('install')">{{ t('scan.app.install') }}</button>
      </div>
      <button type="button" class="rounded p-1" :aria-label="t('common.close')" @click="emit('dismiss')"><XMarkIcon class="h-4 w-4" /></button>
    </div>
    <p v-if="notice === 'paired'" class="flex items-center gap-1.5 rounded-xl border border-success-200 bg-success-50 px-3 py-2 text-sm text-success-800" role="status">
      <CheckCircleIcon class="h-5 w-5 shrink-0" /> {{ t('scan.phoneApp.paired') }}
    </p>
    <p v-else-if="notice === 'salesOff'" class="rounded-xl border border-warning-200 bg-warning-50 px-3 py-2 text-sm text-warning-900" role="status">{{ t('scan.mobile.salesOff') }}</p>
    <div v-if="offline" class="flex items-start gap-3 rounded-xl border border-warning-200 bg-warning-50 px-3 py-2 text-sm text-warning-900" role="alert" data-testid="mobile-offline">
      <div class="min-w-0 flex-1">
        <p class="font-semibold">{{ t('scan.phone.offline') }}</p>
        <p class="text-xs">{{ t('scan.mobile.offlineHint') }}</p>
      </div>
      <button type="button" class="btn-secondary btn-sm shrink-0" @click="emit('retry')"><ArrowPathIcon class="h-4 w-4" /> {{ t('common.retry') }}</button>
    </div>
  </div>
</template>
