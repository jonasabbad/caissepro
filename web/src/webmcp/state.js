import { reactive } from 'vue';

/** What this browser was given (shown in Settings › AI integrations). `version` changes to register the tools again. */
export const webMcpState = reactive({ count: 0, version: 0 });
export const refreshWebMcp = () => webMcpState.version++;
