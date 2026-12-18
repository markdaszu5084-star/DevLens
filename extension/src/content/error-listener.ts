import {
  MAX_PAGE_ERROR_BUFFER,
  PAGE_HOOK_KEY,
  PAGE_HOOK_VERSION,
  installPageErrorHook,
} from "../shared/page-error-hook";

installPageErrorHook(
  window as unknown as Window & Record<string, unknown>,
  PAGE_HOOK_KEY,
  PAGE_HOOK_VERSION,
  MAX_PAGE_ERROR_BUFFER
);
