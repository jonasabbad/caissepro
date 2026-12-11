import { computed } from 'vue';
import { useAuthStore } from '@/stores/auth';
import { seesMoney } from '@/utils/permissions';

/** `true` when the signed-in account may see costs and profit (see utils/permissions.js seesMoney). */
export function useMoney() {
  const auth = useAuthStore();
  return computed(() => seesMoney(auth.user));
}
