<script setup>
import { format_datetime } from "./timezone.js";
/**
 * The room directory’s “Published” entry with copy, open, renew and revoke.
 */
import { computed, inject, ref, watch } from "vue";
import { t } from "./i18n.js";
import { expired_label, load_all_sites, renew_items, site_command, sites_state } from "./sites.js";
import ConfirmDialog from "./ConfirmDialog.vue";

defineProps({ visible: { type: Boolean, default: true } });
const { view, bridge } = inject("discussion");

// A site lives seven days from its last deploy or renewal; under a day left is marked.
const LIFETIME_MS = 7 * 24 * 3600 * 1000;
const SOON_MS = 24 * 3600 * 1000;

const open = ref(false);
const revoking = ref(null);
const busy = ref("");
const live = computed(() => (sites_state.all || []).filter((site) => site.status === "active" || site.renewable).sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at)));
watch(() => live.value.length, (count) => { if (!count) open.value = false; });

const host = (site) => site.url.replace(/^https?:\/\//, "").replace(/\/$/, "");
const time_text = (value) => format_datetime(value, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const soon = (site) => Date.parse(site.expires_at) - Date.now() < SOON_MS;
const life_left = (site) => Math.max(2, Math.min(100, (Date.parse(site.expires_at) - Date.now()) / LIFETIME_MS * 100));
function expiry_label(site) {
  if (site.status !== "active") return expired_label();
  const hours = Math.max(0, Math.round((Date.parse(site.expires_at) - Date.now()) / 3600000));
  return hours >= 24 ? t("{days} 天 {hours} 小时后过期", { days: Math.floor(hours / 24), hours: hours % 24 }) : t("{hours} 小时后过期", { hours });
}
const size_label = (bytes) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

async function copy(site) {
  await navigator.clipboard.writeText(site.url);
  bridge.notify("info", t("已复制 {value1}", { value1: host(site) }));
}
async function run(site, action, payload = {}) {
  busy.value = site.site_id;
  try {
    const result = await site_command(bridge, action, site.room_id, { site_id: site.site_id, ...payload });
    if (action === "renew") bridge.notify("info", t("已续期，{time} 前有效", { time: time_text(result.expires_at) }));
  } catch (error) { bridge.notify("error", error.message); }
  finally { busy.value = ""; }
}

// Online pages connect to the computer's relay after mount: wait until local or relayed rooms are ready, then load.
const sites_ready = computed(() => !view.value.room_source?.computer || Boolean(view.value.room_source?.remote));
watch([sites_ready, open], ([ready, shown], [was_ready] = []) => {
  if (ready && (shown || !was_ready)) load_all_sites(bridge);
}, { immediate: true });
</script>

<template>
  <UButton v-show="visible && live.length" icon="i-lucide-globe" color="neutral" variant="ghost" class="channel-archive-toggle" aria-haspopup="dialog" @click="open = true"><span class="channel-archive-label">{{ t("已发布") }}</span><small class="channel-archive-count">{{ live.length }}</small></UButton>
  <UModal v-model:open="open" :title="t('已发布的网站')" :description="t('每个网站从最近一次部署或续期起有效 7 天；过期后停止访问，续期即可恢复原地址。')"
    :ui="{ content: 'glass-panel studio-modal channel-folder-modal channel-manage-modal share-dialog', body: 'dialog-body' }">
    <template #body>
      <ul class="shared-rooms">
        <li v-for="site in live" :key="site.site_id" class="shared-room" :class="{ 'is-soon': soon(site) }">
          <div class="shared-room-main">
            <strong class="site-title-row"><span class="site-title-label" :title="site.title || host(site)">{{ site.title || host(site) }}</span><UBadge v-if="site.password_protected" class="site-password-badge" color="neutral" variant="soft" size="xs">{{ t('需密码') }}</UBadge></strong>
            <a class="shared-room-url" :href="site.url" target="_blank" rel="noopener noreferrer" :title="site.url">{{ host(site) }}</a>
            <small class="site-source">{{ t("来自「{room}」#{message} · {count} 个文件 · {size}", { room: site.room_title || site.room_id, message: site.message_id || "-", count: site.file_count, size: size_label(site.bytes) }) }}</small>
          </div>
          <div class="shared-room-side">
            <span class="shared-room-expiry"><UIcon name="i-lucide-clock" />{{ expiry_label(site) }}</span>
            <div class="shared-room-actions">
              <template v-if="site.status === 'active'"><UTooltip :text="t('复制链接')"><UButton icon="i-lucide-copy" size="xs" color="neutral" variant="ghost" :aria-label="t('复制网站地址')" @click="copy(site)" /></UTooltip>
              <UTooltip :text="t('在新窗口打开')"><UButton icon="i-lucide-external-link" size="xs" color="neutral" variant="ghost" :aria-label="t('打开网站')" :to="site.url" target="_blank" rel="noopener noreferrer" /></UTooltip></template>
              <UDropdownMenu :items="[renew_items((days) => run(site, 'renew', { days }))]" :content="{ align: 'start', sideOffset: 4 }" :ui="{ content: 'channel-menu' }">
                <UButton icon="i-lucide-timer-reset" :label="t('续期')" size="xs" color="neutral" variant="soft" :loading="busy === site.site_id" :aria-label="t('续期网站 {value1}', { value1: host(site) })" /></UDropdownMenu>
              <UTooltip :text="t('撤销网站')"><UButton icon="i-lucide-link-2-off" size="xs" color="neutral" variant="ghost" class="shared-room-revoke" :aria-label="t('撤销网站')" @click="revoking = site" /></UTooltip>
            </div>
          </div>
          <span class="shared-room-life" aria-hidden="true"><i :style="{ width: `${life_left(site)}%` }"></i></span>
        </li>
      </ul>
    </template>
  </UModal>
  <ConfirmDialog :open="Boolean(revoking)" :title="t('撤销网站 {value1}', { value1: revoking ? host(revoking) : '' })" :description="t('网站立即无法访问，文件随即删除；同一地址不会再分配给别人。')"
    :confirm-label="t('撤销网站')" danger @update:open="(value) => { if (!value) revoking = null; }" @confirm="run(revoking, 'revoke')" />

</template>

<style scoped>
.site-source { color: var(--ui-text-dimmed); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
