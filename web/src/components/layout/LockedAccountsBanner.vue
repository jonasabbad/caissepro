<script setup>
// H-06 (owner decision D7): the business admin sees accounts whose sign-in was locked by wrong passwords in the last day.
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { LockClosedIcon } from '@heroicons/vue/24/outline';
import { useAuthStore } from '@/stores/auth';

const { t } = useI18n();
const auth = useAuthStore();
const locked = computed(() => auth.currentUser?.lockedAccounts ?? []);
const names = computed(() => locked.value.map((a) => (a.name ? `${a.name} (${a.email})` : a.email)).join(', '));
</script>

<template>
  <div v-if="locked.length" class="flex items-start gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900" role="status">
    <LockClosedIcon class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
    <p>
      <span class="font-medium">{{ t('lockedAccounts.title') }}</span>
      <span class="ms-1">{{ t('lockedAccounts.text', { names }) }}</span>
    </p>
  </div>
</template>
