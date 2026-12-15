import { computed, effectScope, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAuthStore } from '@/stores/auth';
import { bluetoothSupport, createBrowserManager } from '@/printing/manager';
import { profileOf } from '@/printing/registry';

/**
 * CaissePro's door to the print engine (src/printing). One manager for the whole app: printers and their connection
 * belong to the signed-in business and store, on this computer, and outlive the page that opened them.
 */
let manager = null;

function getManager(auth) {
  if (manager) return manager;
  manager = createBrowserManager();
  // Outside any component: signing out or changing store closes the connections wherever the user is.
  effectScope(true).run(() =>
    watch(
      () => (auth.isAuthenticated && auth.tenantId ? `${auth.tenantId}:${auth.currentStoreId || 'main'}` : null),
      (scope) => manager.setScope(scope),
      { immediate: true },
    ),
  );
  return manager;
}

export function usePrinters() {
  const { t, te } = useI18n();
  const m = getManager(useAuthStore());
  const support = bluetoothSupport();
  /** The printer labels go to, when this browser can reach it. */
  const target = computed(() => (support === 'ok' ? m.printer(m.state.defaultId) : null));
  return {
    manager: m,
    state: m.state,
    support,
    canPrint: typeof window !== 'undefined' && typeof window.print === 'function',
    target,
    targetProfile: computed(() => (target.value ? profileOf(target.value.profileId) : null)),
    connectionOf: (id) => m.state.connections[id] || null,
    errorText: (e) => {
      const key = `printers.errors.${typeof e === 'string' ? e : e?.code}`;
      return te(key) || te(key, 'fr') ? t(key) : t('common.genericError');
    },
  };
}
