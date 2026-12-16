<script setup>
import { useI18n } from 'vue-i18n';
import { useRoute } from 'vue-router';
import { computed } from 'vue';
import { XMarkIcon, ArrowUpOnSquareIcon, PlusCircleIcon, CheckCircleIcon } from '@heroicons/vue/24/outline';
import { useInstallApp } from './useInstallApp';

/**
 * Offer to install CaissePro (phones and tablets in a browser tab only): Android opens the browser's own install
 * window; iPhone / iPad (no install window for web pages) get the Add to Home Screen steps. The Scanner page has its
 * own offer (CaissePro Scanner).
 */
const { t } = useI18n();
const route = useRoute();
const { how, showBanner, install, snooze, sheetOpen, browser } = useInstallApp();
// Not over the Scanner (it has its own offer) nor the POS (its cart bar sits at the bottom): the menu entry stays.
const here = computed(() => !route.path.startsWith('/scanner') && route.path !== '/app/pos');
const steps = computed(() => [
  { icon: ArrowUpOnSquareIcon, text: t(`pwa.install.ios.share.${browser.value === 'chrome' || browser.value === 'edge' ? 'chrome' : 'safari'}`) },
  { icon: PlusCircleIcon, text: t('pwa.install.ios.add') },
  { icon: CheckCircleIcon, text: t('pwa.install.ios.confirm') },
]);
</script>

<template>
  <Transition name="install-up">
    <div v-if="here && showBanner && !sheetOpen" class="install-banner print:hidden" role="region" :aria-label="t('pwa.install.title')" data-testid="install-banner">
      <img src="/app-icon-192.png" alt="" class="h-11 w-11 shrink-0 rounded-xl" width="44" height="44" />
      <div class="min-w-0 flex-1">
        <p class="text-sm font-semibold text-gray-900">{{ t('pwa.install.title') }}</p>
        <p class="text-xs text-gray-600">{{ t('pwa.install.pitch') }}</p>
      </div>
      <button type="button" class="btn-primary btn-sm shrink-0" data-testid="install-button" @click="install()">{{ t('pwa.install.button') }}</button>
      <button type="button" class="shrink-0 rounded-lg p-1.5 text-gray-400 hover:bg-gray-100" :aria-label="t('pwa.install.later')" :title="t('pwa.install.later')" @click="snooze()">
        <XMarkIcon class="h-5 w-5" />
      </button>
    </div>
  </Transition>

  <Teleport to="body">
    <div v-if="sheetOpen" class="fixed inset-0 z-[70] flex items-end justify-center bg-black/40 print:hidden sm:items-center" @click.self="sheetOpen = false">
      <div class="install-sheet" role="dialog" aria-modal="true" :aria-label="t('pwa.install.title')" data-testid="install-sheet">
        <div class="flex items-center gap-3">
          <img src="/app-icon-192.png" alt="" class="h-12 w-12 rounded-xl" width="48" height="48" />
          <div class="min-w-0 flex-1">
            <p class="font-semibold text-gray-900">{{ t('pwa.install.title') }}</p>
            <p class="text-xs text-gray-500">{{ t('pwa.install.ios.intro') }}</p>
          </div>
          <button type="button" class="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100" :aria-label="t('common.close')" @click="sheetOpen = false"><XMarkIcon class="h-5 w-5" /></button>
        </div>
        <ol class="mt-4 space-y-3">
          <li v-for="(s, i) in steps" :key="i" class="flex items-start gap-3 text-sm text-gray-800">
            <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary-50 text-xs font-bold text-primary-700">{{ i + 1 }}</span>
            <component :is="s.icon" class="mt-0.5 h-5 w-5 shrink-0 text-primary-600" />
            <span class="pt-0.5">{{ s.text }}</span>
          </li>
        </ol>
        <p v-if="how === 'ios'" class="mt-4 rounded-lg bg-gray-50 p-3 text-xs text-gray-600">{{ t('pwa.install.ios.note') }}</p>
        <button type="button" class="btn-secondary mt-4 w-full" @click="sheetOpen = false">{{ t('pwa.install.gotIt') }}</button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.install-banner {
  position: fixed;
  inset-inline: 0.75rem;
  bottom: calc(0.75rem + env(safe-area-inset-bottom));
  z-index: 45;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  border-radius: 1rem;
  border: 1px solid rgb(var(--c-neutral-200));
  background: #fff;
  padding: 0.75rem;
  box-shadow: 0 12px 32px -12px rgb(15 23 42 / 0.35);
}
@media (min-width: 640px) {
  .install-banner {
    inset-inline: auto 1rem;
    width: 26rem;
  }
}
.install-sheet {
  width: 100%;
  max-width: 28rem;
  border-radius: 1.25rem 1.25rem 0 0;
  background: #fff;
  padding: 1.25rem 1.25rem calc(1.25rem + env(safe-area-inset-bottom));
}
@media (min-width: 640px) {
  .install-sheet {
    border-radius: 1.25rem;
  }
}
.install-up-enter-active,
.install-up-leave-active {
  transition:
    transform 0.25s ease,
    opacity 0.25s ease;
}
.install-up-enter-from,
.install-up-leave-to {
  transform: translateY(1rem);
  opacity: 0;
}
</style>
