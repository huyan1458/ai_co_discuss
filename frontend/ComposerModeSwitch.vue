<script setup>
import { computed, ref } from "vue";
import UPopover from "@nuxt/ui/components/Popover.vue";
import UTooltip from "@nuxt/ui/components/Tooltip.vue";
import { t } from "./i18n.js";

const props = defineProps({
  modelValue: { type: String, default: "text" },
  variant: { type: String, default: "rail" },
  imageReady: Boolean,
  imageHint: String,
  imageStatus: { type: String, default: "" },
  videoReady: Boolean,
  videoHint: String,
  videoStatus: { type: String, default: "" },
  disabled: Boolean,
});
const emit = defineEmits(["update:modelValue"]);
const menu_open = ref(false);

const options = computed(() => {
  const img_fallback = props.imageHint || t("请先开启并配置本房间的 API 生图");
  const vid_fallback = props.videoHint || t("请先开启并配置本房间的视频生成");
  return [
    {
      value: "text",
      icon: "i-lucide-message-square",
      menuTitle: t("文字"),
      desc: t("发消息或 @ 成员协作"),
      ready: !props.disabled,
      hint: "",
      status: "",
    },
    {
      value: "image",
      icon: "i-lucide-image",
      menuTitle: t("生图"),
      desc: props.imageReady ? t("输入提示词生成或编辑图片") : img_fallback,
      ready: !props.disabled && props.imageReady,
      hint: img_fallback,
      status: props.imageStatus,
    },
    {
      value: "video",
      icon: "i-lucide-clapperboard",
      menuTitle: t("视频生成"),
      desc: props.videoReady ? t("输入提示词或参考图生成视频") : vid_fallback,
      ready: !props.disabled && props.videoReady,
      hint: vid_fallback,
      status: props.videoStatus,
    },
  ];
});

const active_option = computed(() => options.value.find(item => item.value === props.modelValue) || options.value[0]);
const background_status = computed(() => {
  if (props.imageStatus === "running" || props.videoStatus === "running") return "running";
  if (props.imageStatus || props.videoStatus) return "pending";
  return "";
});

function pick(option) {
  if (!option.ready) return;
  emit("update:modelValue", option.value);
  menu_open.value = false;
}
</script>

<template>
  <!-- Desktop (> 700px): tactile vertical side-rail docked outside the composer's left edge, keeping the box interior free. -->
  <div
    v-if="variant === 'rail'"
    class="composer-mode-rail"
    :class="{ 'is-media-active': modelValue !== 'text' }"
    role="group"
    :aria-label="t('输入模式')"
  >
    <UTooltip
      v-for="option in options"
      :key="option.value"
      :delay-duration="120"
      :content="{ side: 'left', sideOffset: 8, collisionPadding: 12 }"
      :ui="{ content: 'channel-key-tip mode-rail-tooltip' }"
    >
      <button
        type="button"
        class="mode-rail-btn"
        :class="{ 'is-media': option.value !== 'text' }"
        :aria-label="option.menuTitle"
        :aria-disabled="!option.ready || undefined"
        :aria-pressed="modelValue === option.value"
        @click="pick(option)"
      >
        <UIcon :name="option.icon" class="mode-rail-icon" aria-hidden="true" />
        <i v-if="option.status" class="mode-lamp is-rail-corner" :data-status="option.status" aria-hidden="true" />
      </button>
      <template #content>
        <span class="mode-rail-tip-title">{{ option.menuTitle }}</span>
        <span class="mode-rail-tip-desc">{{ option.desc }}</span>
      </template>
    </UTooltip>
  </div>

  <!-- Mobile (<= 700px): one quiet button next to the paperclip; tap to switch, never a persistent bar. -->
  <div v-else class="composer-mode-mobile">
    <UPopover v-model:open="menu_open" :content="{ side: 'top', align: 'start', sideOffset: 8, collisionPadding: 12 }" :ui="{ content: 'channel-menu mode-menu-popover' }">
      <button
        type="button"
        class="mode-mobile-trigger"
        :class="{ 'is-active': modelValue !== 'text', 'is-open': menu_open }"
        :aria-label="t('输入模式：{mode}', { mode: active_option.menuTitle })"
        :title="t('输入模式：{mode}', { mode: active_option.menuTitle })"
      >
        <UIcon :name="modelValue === 'text' ? 'i-lucide-sparkles' : active_option.icon" class="mode-mobile-icon" aria-hidden="true" />
        <i v-if="background_status" class="mode-lamp is-corner" :data-status="background_status" aria-hidden="true" />
      </button>
      <template #content>
        <div class="mode-menu" role="group" :aria-label="t('输入模式')">
          <div class="mode-menu-head">{{ t('输入模式') }}</div>
          <button
            v-for="option in options"
            :key="option.value"
            type="button"
            class="mode-menu-item"
            :aria-pressed="option.value === modelValue"
            :aria-disabled="!option.ready || undefined"
            @click="pick(option)"
          >
            <span class="mode-menu-glyph" :class="{ 'is-media': option.value !== 'text' }">
              <UIcon :name="option.icon" aria-hidden="true" />
            </span>
            <span class="mode-menu-copy">
              <span class="mode-menu-title">
                <strong>{{ option.menuTitle }}</strong>
                <i v-if="option.status" class="mode-lamp" :data-status="option.status" aria-hidden="true" />
              </span>
              <small>{{ option.desc }}</small>
            </span>
            <UIcon v-if="option.value === modelValue" name="i-lucide-check" class="mode-menu-check" aria-hidden="true" />
          </button>
        </div>
      </template>
    </UPopover>
  </div>
</template>

<style scoped>
/* Desktop vertical side-rail: 40px wide × 92px tall (2px border + 6px padding + 3×26px buttons + 2×3px gaps = 92px,
   matching the 1-row composer height pixel-for-pixel). */
.composer-mode-rail {
  --rail-bg: linear-gradient(180deg, #35373e 0%, #2f3137 100%);
  --rail-border: var(--channel-edge-panel, var(--ui-border));
  --rail-border-media: color-mix(in srgb, var(--channel-accent) 32%, var(--channel-edge-panel, var(--ui-border)));
  --rail-btn-fg: #9ba3b1;
  --rail-active-fg: var(--ui-text-highlighted);
  --rail-active-bg: linear-gradient(180deg, #454852 0%, #3b3e47 100%);
  --rail-active-shadow: inset 0 1px 0 #ffffff1a, 0 1px 2px rgb(0 0 0 / .32);
  --rail-active-pip: #d5dce8;
  --rail-media-fg: #ffffff;
  --rail-media-bg: linear-gradient(
    180deg,
    color-mix(in srgb, var(--channel-accent) 26%, #414550) 0%,
    color-mix(in srgb, var(--channel-accent) 16%, #363942) 100%
  );
  --rail-media-shadow: inset 0 1px 0 color-mix(in srgb, var(--channel-accent) 42%, #ffffff1f), 0 1px 3px rgb(0 0 0 / .36);
  --rail-media-icon: color-mix(in srgb, var(--channel-accent) 72%, #ffffff);
  --rail-lamp-ring: #32343b;

  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  width: 40px;
  padding: 3px;
  border: 1px solid var(--rail-border);
  border-radius: 12px;
  background: var(--rail-bg);
  box-shadow: var(--channel-shadow-panel, 0 1px 3px rgb(0 0 0 / .2));
  transition: border-color .15s ease, box-shadow .15s ease;
}

.composer-mode-rail.is-media-active {
  border-color: var(--rail-border-media);
}

.mode-rail-btn {
  box-sizing: border-box;
  position: relative;
  display: grid;
  place-items: center;
  width: 32px;
  height: 26px;
  padding: 0;
  border-radius: 8.5px;
  color: var(--rail-btn-fg);
  transition: background-color .14s ease, color .14s ease, box-shadow .14s ease;
}

.mode-rail-icon {
  width: 15.5px;
  height: 15.5px;
  transition: transform .14s ease, color .14s ease;
}

.mode-rail-btn:not([aria-disabled="true"]):hover {
  color: var(--ui-text-highlighted);
  background: var(--channel-ghost-hover);
}

/* Tactile left indicator pip for the active slot. */
.mode-rail-btn::before {
  content: "";
  position: absolute;
  left: 2px;
  top: 50%;
  width: 2.5px;
  height: 11px;
  border-radius: 999px;
  background: transparent;
  transform: translateY(-50%) scaleY(.4);
  opacity: 0;
  transition: opacity .14s ease, transform .14s ease, background-color .14s ease;
}

.mode-rail-btn[aria-pressed="true"] {
  color: var(--rail-active-fg);
  background: var(--rail-active-bg);
  box-shadow: var(--rail-active-shadow);
}

.mode-rail-btn[aria-pressed="true"]::before {
  background: var(--rail-active-pip);
  opacity: .95;
  transform: translateY(-50%) scaleY(1);
}

.mode-rail-btn.is-media[aria-pressed="true"] {
  color: var(--rail-media-fg);
  background: var(--rail-media-bg);
  box-shadow: var(--rail-media-shadow);
}

.mode-rail-btn.is-media[aria-pressed="true"]::before {
  background: var(--channel-accent);
}

.mode-rail-btn.is-media[aria-pressed="true"] .mode-rail-icon {
  color: var(--rail-media-icon);
}

.mode-rail-btn[aria-disabled="true"] {
  opacity: .36;
  cursor: not-allowed;
}

/* Status lamp when a media task is running or waiting for publish/confirmation. */
.mode-lamp {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-waiting, #e5a50a);
}

.mode-lamp[data-status="running"] {
  background: var(--status-running, #22c55e);
  box-shadow: 0 0 6px color-mix(in srgb, var(--status-running, #22c55e) 60%, transparent);
}

.mode-lamp.is-rail-corner {
  position: absolute;
  top: 4px;
  right: 4px;
  box-shadow: 0 0 0 1.5px var(--rail-lamp-ring);
}

.mode-lamp.is-rail-corner[data-status="running"] {
  box-shadow: 0 0 0 1.5px var(--rail-lamp-ring), 0 0 6px color-mix(in srgb, var(--status-running, #22c55e) 60%, transparent);
}

.mode-lamp.is-corner {
  position: absolute;
  top: 5px;
  right: 5px;
}

/* Mobile single button beside paperclip */
.composer-mode-mobile {
  display: none;
  align-items: center;
  flex-shrink: 0;
}

.mode-mobile-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border-radius: 8px;
  color: var(--ui-text-muted);
  transition: background-color .12s ease, color .12s ease, box-shadow .12s ease;
}

.mode-mobile-icon {
  width: 16px;
  height: 16px;
}

.mode-mobile-trigger:hover,
.mode-mobile-trigger.is-open {
  background: var(--channel-ghost-hover);
  color: var(--ui-text-highlighted);
}

.mode-mobile-trigger.is-active {
  color: var(--channel-accent);
  background: color-mix(in srgb, var(--channel-accent) 14%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--channel-accent) 32%, transparent);
}

.mode-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: min(18rem, calc(100vw - 28px));
  padding: 5px;
}

.mode-menu-head {
  padding: 4px 8px 5px;
  border-bottom: 1px solid var(--ui-border-muted);
  margin-bottom: 2px;
  color: var(--ui-text-dimmed);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .02em;
}

.mode-menu-item {
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) 16px;
  align-items: center;
  gap: 10px;
  padding: 7px 8px;
  border-radius: 7px;
  text-align: left;
  color: var(--ui-text);
  transition: background-color .12s ease;
}

.mode-menu-glyph {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  border: 1px solid var(--channel-edge-control, var(--ui-border));
  background: color-mix(in srgb, var(--ui-bg-elevated) 65%, transparent);
  color: var(--ui-text-toned);
}

.mode-menu-glyph > [class*="icon"] {
  width: 15px;
  height: 15px;
}

.mode-menu-item[aria-pressed="true"] {
  background: color-mix(in srgb, var(--channel-accent) 12%, transparent);
}

.mode-menu-item[aria-pressed="true"] .mode-menu-glyph {
  border-color: color-mix(in srgb, var(--channel-accent) 38%, transparent);
  background: color-mix(in srgb, var(--channel-accent) 16%, transparent);
  color: var(--channel-accent);
}

.mode-menu-item:not([aria-disabled="true"]):hover {
  background: var(--channel-ghost-hover);
}

.mode-menu-item[aria-disabled="true"] {
  opacity: .55;
  cursor: not-allowed;
}

.mode-menu-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.mode-menu-title {
  display: flex;
  align-items: center;
  gap: 6px;
}

.mode-menu-title strong {
  color: var(--ui-text-highlighted);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.25;
}

.mode-menu-item[aria-disabled="true"] .mode-menu-title strong {
  color: var(--ui-text-muted);
}

.mode-menu-copy small {
  color: var(--ui-text-muted);
  font-size: 11.5px;
  line-height: 1.4;
}

.mode-menu-check {
  width: 15px;
  height: 15px;
  color: var(--channel-accent);
}

@media (pointer: coarse) {
  .mode-rail-btn {
    height: 28px;
  }
  .mode-mobile-trigger {
    width: 38px;
    height: 38px;
  }
  .mode-lamp.is-corner {
    top: 7px;
    right: 7px;
  }
}

@media (max-width: 700px) {
  .composer-mode-rail {
    display: none;
  }
  .composer-mode-mobile {
    display: inline-flex;
  }
}
</style>

<style>
/* Unscoped theme tokens & portalled tooltip rules so Vue's scoped compiler never strips descendant selectors after :global(). */
:root[data-theme="channel-light"] .composer-mode-rail {
  --rail-bg: #ffffff;
  --rail-border: var(--channel-edge-panel, #c9c9c9);
  --rail-border-media: color-mix(in srgb, var(--channel-accent) 34%, var(--channel-edge-panel, #c9c9c9));
  --rail-btn-fg: #647084;
  --rail-active-fg: #171a1f;
  --rail-active-bg: #eef2f7;
  --rail-active-shadow: inset 0 0 0 1px #d8e0eb, inset 0 1px 0 #ffffff;
  --rail-active-pip: #475569;
  --rail-media-fg: var(--channel-accent);
  --rail-media-bg: color-mix(in srgb, var(--channel-accent) 11%, #ffffff);
  --rail-media-shadow: inset 0 0 0 1px color-mix(in srgb, var(--channel-accent) 28%, transparent), 0 1px 2px rgb(9 105 218 / .08);
  --rail-media-icon: var(--channel-accent);
  --rail-lamp-ring: #ffffff;
}

.mode-rail-tooltip {
  display: flex !important;
  flex-direction: column;
  align-items: flex-start !important;
  gap: 2px;
  max-width: 236px;
  height: auto !important;
  padding: 6px 10px !important;
  white-space: normal !important;
  text-align: left;
}

.mode-rail-tooltip .mode-rail-tip-title {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--ui-text-highlighted);
}

.mode-rail-tooltip .mode-rail-tip-desc {
  font-size: 11px;
  font-weight: 400;
  line-height: 1.4;
  color: var(--ui-text-muted);
}
</style>
