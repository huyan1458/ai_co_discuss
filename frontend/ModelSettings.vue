<script setup>
import { computed, inject, ref, watch } from "vue";
import { cached_media_settings, read_media_settings, write_media_settings } from "./ImageService.vue";
import { t } from "./i18n.js";

const open = defineModel("open", { type: Boolean });
const { bridge, view } = inject("discussion");
const scope = computed(() => view.value.file_cache_scope);
const settings = computed(() => cached_media_settings(scope.value, "model"));
const region = ref("global");
const entered = ref("");
const saving = ref(false);
watch(scope, () => { open.value = false; });
watch(open, async visible => {
  entered.value = "";
  if (!visible) return;
  const original = settings.value?.region;
  region.value = original || "global";
  try {
    const latest = await read_media_settings(bridge, scope.value, "model");
    if (open.value && region.value === (original || "global")) region.value = latest.region;
  } catch (error) { bridge.notify("error", error.message); }
});
async function save(clear = false) {
  const current = scope.value;
  const input = { region: region.value };
  saving.value = true;
  try {
    if (clear) input.clear = true;
    else if (entered.value.trim()) {
      const algorithm = { name: "RSA-OAEP", hash: "SHA-256" };
      const publicKey = await crypto.subtle.importKey("jwk", settings.value.public_key, algorithm, false, ["encrypt"]);
      const bytes = await crypto.subtle.encrypt(algorithm, publicKey, new TextEncoder().encode(entered.value.trim()));
      input.sealed_key = btoa(String.fromCharCode(...new Uint8Array(bytes)));
    }
    if (scope.value !== current) return;
    await write_media_settings(bridge, current, "model", input);
    if (scope.value === current) open.value = false;
  } catch (error) { bridge.notify("error", error.message); }
  finally { saving.value = false; }
}
</script>

<template>
  <UModal v-model:open="open" :title="t('设置 Tripo')" :description="t('密钥保存在本机，添加 Tripo 的房间可以使用。')" :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal', body: 'dialog-body' }">
    <template #body>
      <form class="grid gap-4" @submit.prevent="save()">
        <label class="grid gap-1">Tripo API Key · {{ settings?.configured ? t('已配置') : t('未配置') }}
          <UInput v-model="entered" type="password" autocomplete="new-password" aria-label="Tripo API Key" />
        </label>
        <label class="grid gap-1">{{ t('地区') }}
          <USelect v-model="region" :aria-label="t('地区')" :items="[{ value: 'global', label: t('国际（默认）') }, { value: 'cn', label: t('中国大陆') }]" />
        </label>
        <div class="flex items-center justify-between gap-2">
          <UButton type="button" variant="ghost" color="error" :disabled="saving || !settings?.configured" @click="save(true)">{{ t('清除密钥') }}</UButton>
          <UButton type="submit" :disabled="saving || !settings">{{ t('保存') }}</UButton>
        </div>
      </form>
    </template>
  </UModal>
</template>
