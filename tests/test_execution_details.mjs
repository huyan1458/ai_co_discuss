import assert from "node:assert/strict";
import test from "node:test";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";

test("execution step and elapsed popovers receive the run, segment reader and start time", async (context) => {
  const vite = await createServer({ configFile: false, plugins: [vue()], server: { middlewareMode: true, ws: false, watch: null } });
  context.after(() => vite.close());
  const { default: Notes } = await vite.ssrLoadModule("/frontend/ExecutionNotes.vue");
  const { default: Details } = await vite.ssrLoadModule("/frontend/ExecutionDetails.vue");
  const reads = [];
  const read_segments = (id) => {
    reads.push(id);
    return [{ phase: "tool", tool: "read_file", start_ms: 500, end_ms: 1000 }];
  };
  const app = createSSRApp({
    render: () => h("div", [
      h(Notes, { steps: 1, "run-id": 41, "read-segments": read_segments }),
      h(Details, { label: "2s", elapsed: 2, "run-id": 42, "read-segments": read_segments, "started-at": 1700000000 }),
    ]),
  });
  // Open each popover via the same model event as the real trigger, without a browser or network.
  app.component("UPopover", {
    emits: ["update:open"],
    setup(_props, { emit, slots }) {
      emit("update:open", true);
      return () => h("section", [slots.default?.(), slots.content?.()]);
    },
  });
  app.component("UButton", { render: () => h("button") });
  app.component("USkeleton", { render: () => h("i") });
  const html = await renderToString(app);
  assert.deepEqual(reads, [41, 42]);
  assert.match(html, /read_file ×1/);
  const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  assert.deepEqual([...html.matchAll(/<time\b[^>]*>([^<]+)<\/time>/g)].map((match) => match[1]),
    [clock.format(1700000000000), clock.format(1700000002000)]);
});
