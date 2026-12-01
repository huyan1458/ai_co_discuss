// One normal path of "Deploy as website" on this computer: a member stages and publishes a built folder of a room whose
// launch configuration has the real shape (`cwd`, `participants` keyed by member name). The site service and the room
// website are stand-ins, so the official service code (codiscuss_site) is not needed here.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { drafts_root } from "../runner/account_space.mjs";
import { account_roots, room_site_preview } from "../runner/discussion_launch.mjs";
import { seal_compressed } from "../runner/relay_channel.mjs";
import { relayed_command } from "../runner/remote_launch.mjs";
import { PAGE_FILE_MAX_BYTES, project_html_kind, read_project_page } from "../runner/project_files.mjs";
import { site_cli, site_command, site_preview_manifest } from "../runner/site_deploy.mjs";
import { t as runner_text } from "../runner/i18n.mjs";

const ROOM = "room0001";
const SITE = "http://room.test";
const ORIGIN = "https://sites.test";

function setup() {
  const base = mkdtempSync(join(tmpdir(), "site-deploy-"));
  const home = join(base, "home"), project = join(base, "project"), runtime = join(base, "runtime");
  const draft_directory = join(drafts_root(home), "this-room");
  for (const dir of [home, join(project, "dist", "assets"), runtime, draft_directory]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(project, "dist", "index.html"), "<!doctype html><title>demo</title><script src=\"/assets/app.js\"></script>");
  writeFileSync(join(project, "dist", "assets", "app.js"), "console.log(1);");
  writeFileSync(join(runtime, "task.json"), "{}");
  const extra = join(base, "extra");
  mkdirSync(join(extra, "dist"), { recursive: true });
  mkdirSync(join(extra, "custom"), { recursive: true });
  writeFileSync(join(extra, "dist", "index.html"), '<iframe src="other.html"></iframe>');
  writeFileSync(join(extra, "custom", "demo.htm"), '<link rel="stylesheet" href="theme.css">');
  writeFileSync(join(extra, "custom", "theme.css"), "body { color: red; }");
  const config = join(base, "launch.json");
  writeFileSync(config, JSON.stringify({ room: ROOM, site: SITE, token: "owner-token", cwd: project, directory: runtime, draft_directory, extra_directories: [{ path: extra, access: "write" }],
    participants: { Claude: { label: "Opus", project_access: "write" } } }));
  writeFileSync(join(home, "rooms.json"), JSON.stringify({ configs: [config] }));
  return { base, home, project, runtime, extra, draft_directory, config };
}

/** Stand-ins for the site service and the room website, recording what reached each. */
function fake_network({ guest_phase = "" } = {}) {
  const calls = [];
  const files = new Map();
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetcher = async (url, init = {}) => {
    const { origin, pathname } = new URL(url);
    calls.push({ origin, method: init.method || "GET", path: pathname, headers: init.headers || {} });
    if (origin === SITE) {
      if (guest_phase && pathname.endsWith("/guest")) return reply({ ok: true, data: { phase: guest_phase } });
      return reply(pathname.endsWith("/sites") && init.method === "POST" ? { ok: true, stage_id: JSON.parse(init.body).stage_id } : { sites: [], stages: [] });
    }
    if (pathname === "/api/devices") return reply({ device_id: "dev_1", device_token: "secret-device-token" });
    if (pathname === "/api/sites") return reply({ id: "abcdefghij", url: "https://abcdefghij.sites.test" });
    if (/\/versions$/.test(pathname)) return reply({ version: 1 });
    if (/\/files\//.test(pathname)) { files.set(decodeURIComponent(pathname.split("/files/")[1]), init.body); return reply({ ok: true }); }
    if (/\/activate$/.test(pathname)) return reply({ url: "https://abcdefghij.sites.test", current_version: 1, previous_version: 0, file_count: files.size, bytes: 40, status: "active", expires_at: new Date(Date.now() + 7 * 864e5).toISOString() });
    return reply({ error: "unexpected" }, 404);
  };
  return { fetcher, calls, files };
}

test("password validation blocks before upload and older hosts cannot publish a requested protected version", async t => {
  const { base, home } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const net = fake_network();
  let diagnostics_status = 200;
  const fetcher = (url, init) => String(url).endsWith("/diagnostics")
    ? Response.json({ status: "draft" }, { status: diagnostics_status }) : net.fetcher(url, init);
  const publish = password => site_command(home, "site-publish", { room_id: ROOM, dir: "dist", password },
    { fetcher, sites_origin: ORIGIN });
  for (const invalid of ["123", "    ", "abc" + String.fromCharCode(10), "x".repeat(33), 1234]) {
    await assert.rejects(publish(invalid), error => error.code === "invalid");
  }
  assert.equal(net.calls.length, 0);
  const unsupported = error => error.code === "invalid" && error.message === runner_text("托管服务尚不支持访问密码");
  await assert.rejects(publish("A73KMX"), unsupported);
  diagnostics_status = 404;
  await assert.rejects(publish("A73KMX"), unsupported);
  assert.ok(net.calls.every(call => !call.path.includes("/versions")), "the old host receives no upload or activation");
});

test("keeping a password uses versioned activation, rejects mixed old hosts before switching, and checks receipts", async t => {
  const { home, base } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const net = fake_network();
  let supported = false, v2_activate = false, protected_site = false, remote_active_version = 1, next_version = 2;
  const fetcher = async (url, init) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/diagnostics")) return Response.json(supported ? { password_protected: true } : {});
    if (pathname.endsWith("/versions")) return Response.json({ version: next_version++ });
    if (pathname.endsWith("/activate")) {
      remote_active_version = Number(pathname.split("/versions/")[1].split("/")[0]);
      return net.fetcher(url, init);
    }
    if (pathname.endsWith("/activate-v2")) {
      if (!v2_activate) return Response.json({ error: "not found", code: "missing" }, { status: 404 });
      assert.deepEqual(JSON.parse(init.body), { require_password_protected: true });
      const version = Number(pathname.split("/versions/")[1].split("/")[0]);
      remote_active_version = version;
      return Response.json({ url: "https://abcdefghij.sites.test", current_version: version, previous_version: 1,
        file_count: net.files.size, bytes: 40, status: "active", expires_at: new Date(Date.now() + 7 * 864e5).toISOString(),
        password_protected: protected_site });
    }
    return net.fetcher(url, init);
  };
  const publish = () => site_command(home, "site-publish", {
    room_id: ROOM, dir: "dist", site_id: "abcdefghij", keep_password: true,
  }, { fetcher, sites_origin: ORIGIN });
  const saved = () => net.calls.filter(call => call.origin === SITE && call.method === "POST");
  await assert.rejects(publish(), { code: "invalid" });
  assert.ok(net.calls.every(call => !call.path.includes("/versions")));
  supported = true;
  await assert.rejects(publish(), error => error.code === "invalid" && error.message === runner_text("托管服务尚不支持访问密码"));
  assert.equal(remote_active_version, 1, "old activate endpoint is never called so remote active version stays unchanged");
  assert.equal(saved().length, 0);
  v2_activate = true;
  await assert.rejects(publish(), { code: "conflict" });
  assert.equal(saved().length, 0);
  protected_site = true;
  assert.equal((await publish()).password_protected, true);
  assert.equal(saved().length, 1);
});

test("preview manifests freeze a dedicated root and hide staged exclusions and sensitive paths", async t => {
  const { base, home, project, config } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const profile = JSON.parse(readFileSync(config, "utf8"));
  const dir = join(project, "dist");
  mkdirSync(join(dir, "scene"));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "config.json"), "{}");
  writeFileSync(join(dir, ".env-local.json"), "{}");
  writeFileSync(join(dir, "device.pem"), "private");
  writeFileSync(join(dir, "scene", "index.html"), "<p>Second page</p>");
  writeFileSync(join(dir, "index.html"), '<a href="/scene/index.html">Next</a>');
  writeFileSync(join(project, "index.html"), '<script src="/dist/assets/app.js"></script>');
  const bare = path => site_preview_manifest(home, { room_id: ROOM, path }, profile, project);
  assert.throws(() => bare("index.html"), { code: "invalid_path" });
  const first = bare("dist/index.html");
  assert.equal(first.entry, "index.html");
  assert.deepEqual(Object.keys(first.files).sort(), ["assets/app.js", "index.html", "scene/index.html"]);
  writeFileSync(join(dir, "assets", "app.js"), "console.log(22);");
  assert.notEqual(bare("dist/index.html").files["assets/app.js"].version, first.files["assets/app.js"].version);
  const net = fake_network();
  const manifests = [];
  for (const exclusion of ["assets/app.js", "/assets\\app.js"]) {
    const { stage_id } = await site_command(home, "site-stage", { room_id: ROOM, dir: "dist", exclude: [exclusion] },
      { fetcher: net.fetcher, sites_origin: ORIGIN });
    manifests.push(site_preview_manifest(home, { room_id: ROOM, stage_id }, profile, null).files);
    assert.throws(() => site_preview_manifest(home, { room_id: "another", stage_id }, profile, null), { code: "auth" });
  }
  assert.deepEqual(manifests[0], manifests[1]);
  assert.deepEqual(Object.keys(manifests[0]).sort(), ["index.html", "scene/index.html"]);
  const named = await site_command(home, "site-stage", { room_id: ROOM, dir: join(project, "dist", "scene") },
    { fetcher: net.fetcher, sites_origin: ORIGIN });
  assert.equal(site_preview_manifest(home, { room_id: ROOM, stage_id: named.stage_id }, profile, null).entry, "index.html");
});

test("preview parts bind owner and version and fit the encrypted relay frame", async t => {
  const { base, home, project, config } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const owner = createServer((request, response) => {
    response.writeHead(request.headers["x-discussion-token"] === "owner-token" && request.url === "/api/rooms/room0001/inbox" ? 200 : 403,
      { "Content-Type": "application/json" }).end("{}");
  });
  await new Promise(resolve => owner.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => owner.close(resolve)));
  const site = "http://127.0.0.1:" + owner.address().port;
  const profile = JSON.parse(readFileSync(config, "utf8"));
  writeFileSync(config, JSON.stringify({ ...profile, site }));
  const data = randomBytes(600 * 1024);
  const file = join(project, "dist", "assets", "video.mp4");
  writeFileSync(file, data);
  const read = (input, options = {}) => room_site_preview(home, { room_id: ROOM, token: "owner-token", site, ...input },
    { trust: true, ...options });
  const foreign_project = join(base, "other-room-project");
  const foreign_draft = join(home + "-workspace", "other-room");
  for (const dir of [foreign_project, foreign_draft]) {
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "index.html"), "<p>Sample deliverable</p>");
  }
  const foreign_config = join(base, "other-room.json");
  writeFileSync(foreign_config, JSON.stringify({ ...profile, site, room: "room0002", token: "other-owner",
    cwd: foreign_project, draft_directory: foreign_draft, extra_directories: [] }));
  writeFileSync(join(home, "rooms.json"), JSON.stringify({ configs: [config, foreign_config] }));
  writeFileSync(join(home, "launch-projects.json"), JSON.stringify({ projects: [{ path: project }, { path: foreign_project }] }));
  const roots = account_roots(home);
  for (const foreign of [foreign_project, foreign_draft]) {
    const root = roots.find(item => item.path === foreign).id;
    for (const manifest_only of [false, true]) {
      await assert.rejects(read({ preview_op: "open", root, path: "dist/index.html" }, { manifest_only }),
        { code: "auth", http_status: 403, message: runner_text("预览文件不在授权目录内") });
    }
  }
  const own_account_root = roots.find(item => item.path === project).id;
  assert.equal((await read({ preview_op: "open", root: own_account_root, path: "dist/index.html" })).entry, "index.html");
  assert.equal((await read({ preview_op: "open", root: 1, path: "dist/index.html" })).entry, "index.html");
  const net = fake_network();
  const staged = await site_command(home, "site-stage", { room_id: ROOM, dir: "dist", exclude: ["/assets\\app.js"], site, preview: true },
    { fetcher: net.fetcher, sites_origin: ORIGIN });
  const scoped = await read({ preview_op: "open", stage_id: staged.stage_id });
  const excluded = { preview_id: scoped.preview_id, preview_path: "assets/app.js" };
  assert.equal((await read({ ...excluded, preview_op: "stat" })).status, 404);
  assert.equal((await read({ ...excluded, preview_op: "read", version: "v1", offset: 0, length: 1 })).status, 404);
  const opened = await read({ preview_op: "open", path: "dist/index.html" });
  const { preview_id, part_bytes, label, files } = opened;
  assert.match(label, /^[a-z2-7]{16}$/);
  assert.equal((await read({ preview_op: "open", path: "dist/index.html" })).label, label);
  assert.notEqual(scoped.label, label, "different authorized manifests cannot share a preview origin");
  const second_dir = join(project, "dist2");
  mkdirSync(second_dir);
  writeFileSync(join(second_dir, "index.html"), "<p>Second delivery</p>");
  assert.notEqual((await read({ preview_op: "open", path: "dist2/index.html" })).label, label);
  const resource = { preview_id, preview_path: "assets/video.mp4" };
  const stat = await read({ ...resource, preview_op: "stat" });
  assert.equal(stat.bytes, data.length);
  assert.deepEqual(files["assets/video.mp4"], { bytes: stat.bytes, version: stat.version, content_type: stat.content_type });
  assert.equal((await read({ ...resource, preview_op: "stat", preview_path: "../launch.json" })).status, 404);
  const request = { ...resource, preview_op: "read", offset: 17, length: part_bytes, version: stat.version };
  const part = await read(request);
  assert.deepEqual(Buffer.from(part.data, "base64"), data.subarray(17, 17 + part_bytes));
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const envelope = await seal_compressed(key, { status: 200, body: part }, "preview-test");
  assert.ok(Buffer.byteLength(JSON.stringify({ type: "response", id: "preview-test", envelope })) < 1024 * 1024 - 1024);
  assert.equal((await read({ ...request, length: part_bytes + 1 })).status, 416);
  assert.equal((await read({ ...request, version: "old" })).status, 409);
  await assert.rejects(read({ ...request, token: "not-owner" }));
  writeFileSync(file, Buffer.from("changed"));
  assert.equal((await read(request)).status, 409);
});

test("rechecking a published stage reads current files and does not create a room draft", async t => {
  const { base, home, project } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const net = fake_network();
  const opts = { fetcher: net.fetcher, sites_origin: ORIGIN };
  const staged = await site_command(home, "site-stage", { room_id: ROOM, dir: "dist" }, opts);
  writeFileSync(join(project, "dist", "latest.js"), `const key = '${["sk", "live", "1234567890abcdefghijklmno"].join("_")}';`);
  const before = net.calls.length;
  const fresh = await site_command(home, "site-stage", { room_id: ROOM, stage_id: staged.stage_id, preview: true }, opts);
  assert.equal(fresh.stage_id, staged.stage_id);
  assert.equal(fresh.file_count, staged.file_count + 1);
  assert.ok(fresh.bytes > staged.bytes);
  assert.ok(fresh.spots.some(spot => spot.path === "latest.js"));
  assert.equal(net.calls.length, before);
});

test("a member stages and publishes a built folder of its room", async () => {
  const { base, home, runtime } = setup();
  try {
    const net = fake_network();
    const options = { fetcher: net.fetcher, sites_origin: ORIGIN };
    const staged = await site_command(home, "site-stage", { room_id: ROOM, dir: "dist", member: "Claude", execution_id: 7 }, options);
    assert.equal(staged.file_count, 2);
    assert.deepEqual(staged.entry, { root: 0, path: "dist/index.html", html_kind: "multi" });
    const published = await site_command(home, "site-publish", { room_id: ROOM, stage_id: staged.stage_id, member: "Claude", execution_id: 7 }, options);
    assert.equal(published.url, "https://abcdefghij.sites.test");
    assert.deepEqual([...net.files.keys()].sort(), ["assets/app.js", "index.html"]);
    // The room records the site with the owner's credential, never the device token.
    const room_writes = net.calls.filter((call) => call.origin === SITE && call.method === "POST");
    assert.ok(room_writes.length >= 2);
    assert.ok(room_writes.every((call) => call.headers["X-Discussion-Token"] === "owner-token"));
    // The launch's runtime folder (task files, credentials) is not something a member can publish.
    await assert.rejects(site_command(home, "site-stage", { room_id: ROOM, dir: runtime, member: "Claude" }, options));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("revoked actors cannot scan or restore stages, but their byline does not block the room owner", async t => {
  const { base, home, config, draft_directory, runtime } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const net = fake_network();
  const command = (action, payload, options = {}) => site_command(home, action,
    { room_id: ROOM, ...payload }, { fetcher: net.fetcher, sites_origin: ORIGIN, ...options });
  const { stage_id } = await command("site-stage", { dir: "dist", actor: "Claude", member: "Opus", preview: true });
  const profile = JSON.parse(readFileSync(config, "utf8"));
  profile.participants.Claude.project_access = "none";
  writeFileSync(config, JSON.stringify(profile));
  const no_access = { code: "auth", http_status: 403 };
  await assert.rejects(command("site-stage", { dir: "nonexistent", member: "Opus" }), no_access);
  await assert.rejects(command("site-publish", { dir: "nonexistent", actor: "Claude", member: "Other" }), no_access);
  await assert.rejects(command("site-publish", { stage_id, actor: "Claude" }), no_access);
  await assert.rejects(command("site-stage", { stage_id, resolve: true, actor: "Claude" }), no_access);
  assert.equal(net.calls.length, 0);
  const owner_stage = await command("site-stage", { dir: "dist", member: "Claude", entry: "web", preview: true });
  assert.equal(owner_stage.ready, true);
  await command("site-publish", { stage_id, member: "Claude", entry: "web" });
  assert.ok(net.files.has("index.html"));

  const own = join(draft_directory, "own.html");
  const sibling = join(drafts_root(home), "other-room");
  mkdirSync(sibling);
  writeFileSync(own, "<h1>Own draft</h1>");
  writeFileSync(join(sibling, "other.html"), "<h1>Other draft</h1>");
  const owner = { entry: "web", member: "Claude" };
  const own_stage = await command("site-stage", { ...owner, file: own, preview: true });
  await command("site-publish", { ...owner, stage_id: own_stage.stage_id });
  assert.equal(String(net.files.get("index.html")), "<h1>Own draft</h1>");
  await assert.rejects(command("site-stage", { ...owner, file: join(sibling, "other.html") }), no_access);
  const legacy = join(home, "site-stages.json");
  const rows = JSON.parse(readFileSync(legacy, "utf8"));
  rows["other-draft"] = { room_id: ROOM, kind: "file", local_path: join(sibling, "other.html") };
  writeFileSync(legacy, JSON.stringify(rows));
  await assert.rejects(command("site-publish", { ...owner, stage_id: "other-draft" }), no_access);
  delete profile.draft_directory;
  writeFileSync(config, JSON.stringify(profile));
  const fallback = runtime + "-drafts";
  mkdirSync(fallback);
  writeFileSync(join(fallback, "fallback.html"), "<h1>Fallback</h1>");
  assert.equal((await command("site-stage", { ...owner, file: join(fallback, "fallback.html"), preview: true })).ready, true);
});

test("every site CLI command rejects explicit bindings outside its credential without contacting a server", async t => {
  const { base, home, config } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const file = join(base, "access.json");
  const blocked = [];
  t.mock.method(process.stderr, "write", chunk => { blocked.push(JSON.parse(chunk)); return true; });
  const exit = process.exitCode;
  const fetcher = async () => assert.fail("binding violations must not send network requests");
  try {
    for (const sub of ["stage", "publish", "list", "diagnose", "renew", "rollback", "revoke"]) {
      for (const [binding, override] of [[{room: ROOM}, ["--room", "other-room"]], [{site: SITE}, ["--url", "https://other.test"]]]) {
        writeFileSync(file, JSON.stringify({ ...binding, token: "fixture" }));
        await site_cli([sub, "--access-file", file, ...override], { home, fetcher });
        assert.equal(blocked.at(-1).error.code, "auth", sub);
        assert.equal(blocked.at(-1).error.http_status, 403, sub);
      }
    }
    assert.equal(blocked.length, 14);
    const profile = JSON.parse(readFileSync(config, "utf8"));
    profile.participants.Claude.project_access = "none";
    writeFileSync(config, JSON.stringify(profile));
    writeFileSync(file, JSON.stringify({ room: ROOM, site: SITE, member: "Claude", token: "fixture" }));
    await site_cli(["publish", "--access-file", file, "--url", SITE + "/", "--dir", "nonexistent"], { home, fetcher });
    assert.equal(blocked.at(-1).error.http_status, 403);
    assert.match(blocked.at(-1).error.message, /Claude/);
  } finally { process.exitCode = exit; }
});

test("the deploy dialog's preview stage leaves no waiting card in the room until it is published", async () => {
  const { base, home } = setup();
  try {
    const net = fake_network();
    const options = { fetcher: net.fetcher, sites_origin: ORIGIN };
    const room_writes = () => net.calls.filter((call) => call.origin === SITE && call.method === "POST").length;
    const staged = await site_command(home, "site-stage", { room_id: ROOM, dir: "dist", member: "Claude", execution_id: 7, preview: true }, options);
    assert.equal(room_writes(), 0, "only opening the dialog writes nothing to the room");
    const published = await site_command(home, "site-publish", { room_id: ROOM, stage_id: staged.stage_id, member: "Claude", execution_id: 7 }, options);
    assert.equal(published.url, "https://abcdefghij.sites.test");
    assert.ok(room_writes() >= 1, "a confirmed deploy is recorded as the answer's site");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("HTML classification counts local subpages and resources but not other links, fragments or external URLs", t => {
  const { base, project } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const page = join(project, "classify.htm");
  writeFileSync(page, '<a href="https://example.test/other.html">link</a><a href="notes.pdf">PDF</a><a href="#top">top</a><!-- <img src="missing.png"> -->'
    + '<img src="data:image/png;base64,x" srcset="data:image/png;base64,x 1x, https://example.test/img.png 2x">'
    + '<script src="https://example.test/main.js"></script>'
    + '<script type="module">/* import("./comment.js") */ const text = "import(\\\'./example.js\\\')";</script>'
    + '<link rel="preload" href="https://example.test/main.js">'
    + '<svg><use href="#home"/><use xlink:href="https://example.test/icons.svg#home"/><image href="data:image/png;base64,x"/></svg>'
    + '<script type="module">/* export * from "./ignored.js" */ const example = "export * from \\\'./ignored.js\\\'";</script>');
  assert.equal(project_html_kind(page), "single");
  for (const data of ["data:image/svg+xml,%3Csvg%3E", "https://example.test/diagram.svg", "#diagram"]) {
    writeFileSync(page, `<object data="${data}" type="image/svg+xml"></object>`);
    assert.equal(project_html_kind(page), "single", data);
  }
  for (const element of ['<link rel="stylesheet" href="./site.css">', '<script src="/js/app.js"></script>',
    '<img src="images/photo.png">', '<iframe src="other.html"></iframe>',
    '<a href="scene/index.html">Next</a>', '<a href="/scene/index.html?lang=en#intro">Next</a>',
    '<style>@font-face {src: url(./font.woff2)}</style>', '<style>@import "site.css";</style>',
    '<div style="background: url(./tile.png)"></div>',
    '<script type="module">import { run } from "./first.js";</script>',
    '<script type="module">import "../side-effect.mjs";</script>',
    '<script type="module">const page = import("../page.mjs");</script>',
    '<img srcset="data:image/png;base64,x 1x, ./local.png 2x">',
    '<link rel=modulepreload href="./chunk.mjs">', '<link rel="preload" href="./main.js">',
    '<link rel="manifest" href="./manifest.webmanifest">',
    '<svg><use href="./icons.svg#home"/></svg>', '<svg><use xlink:href="./icons.svg#home"/></svg>',
    '<svg><image href="./a.png"/></svg>', '<svg><image xlink:href="./a.png"/></svg>',
    '<script type="module">export { run } from "./app.js";</script>',
    '<script type="module">export * from "./app.js";</script>',
    '<script type="module">export * as app from "./app.js";</script>',
    '<script type="module">export * from /* shared */ "./app.js";</script>',
    '<script type="module">export * from // shared\n  "./app.js";</script>',
    '<script type="module">import(/* chunk */ "./page.mjs");</script>',
    '<script type="module">import /* dep */ { run } /* sep */ from /* path */ "./first.js";</script>']) {
    writeFileSync(page, element);
    assert.equal(project_html_kind(page), "multi", element);
  }
});

test("SVG, object data and commented module re-exports route through classification into the deployment manifest", async t => {
  for (const [html, extras, expected] of [
    ['<svg><use href="./icons.svg#home"/></svg><script type="module">export * from "./app.js";</script>',
      { "icons.svg": '<svg xmlns="http://www.w3.org/2000/svg"><symbol id="home"/></svg>', "app.js": 'export const app = 1;' },
      ["app.js", "icons.svg", "index.html"]],
    ['<object data="./diagram.svg" type="image/svg+xml"></object>',
      { "diagram.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>' },
      ["diagram.svg", "index.html"]],
    ['<script type="module">export * from /* shared */ "./app.js"</script>',
      { "app.js": 'export const app = 1;' },
      ["app.js", "index.html"]],
  ]) {
    const { base, home, project } = setup();
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const folder = join(project, "preview");
    mkdirSync(folder);
    writeFileSync(join(folder, "index.html"), html);
    for (const [name, body] of Object.entries(extras)) writeFileSync(join(folder, name), body);
    const kind = project_html_kind(join(folder, "index.html"));
    assert.equal(kind, "multi", html);
    const target = kind === "multi"
      ? { dir: "preview", entry_name: "index.html" }
      : { path: "preview/index.html" };
    const net = fake_network();
    const options = { fetcher: net.fetcher, sites_origin: ORIGIN };
    const stage = await site_command(home, "site-stage", { room_id: ROOM, ...target, preview: true }, options);
    assert.deepEqual(stage.files.map(file => file.path).sort(), expected, html);
    await site_command(home, "site-publish", { room_id: ROOM, stage_id: stage.stage_id }, options);
    assert.deepEqual([...net.files.keys()].sort(), expected, html);
  }
});

test("an unclassified HTML entry can be staged as a file and resolved without an html_kind", async t => {
  const { base, home, project } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const path = "large.html";
  const file = join(project, path);
  writeFileSync(file, "<h1>Standalone</h1>");
  truncateSync(file, PAGE_FILE_MAX_BYTES + 1);
  const options = { fetcher: fake_network().fetcher, sites_origin: ORIGIN };
  const stage = await site_command(home, "site-stage", { room_id: ROOM, path }, options);
  assert.equal(stage.kind, "file");
  assert.deepEqual(stage.files.map(item => item.path), ["index.html"]);
  assert.equal(Object.hasOwn(stage.files[0], "entry"), false);
  assert.deepEqual(stage.entry, { root: 0, path });
  const resolved = await site_command(home, "site-stage", { room_id: ROOM, stage_id: stage.stage_id, resolve: true }, options);
  assert.equal(resolved.previewable, true);
  assert.deepEqual(resolved.entry, { root: 0, path });
});

test("legacy stages resolve their real project root, reject out-of-room paths, and can still publish", async t => {
  const { base, home, project, extra, runtime, draft_directory: drafts } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(join(drafts, "draft.html"), "<h1>Draft</h1>");
  writeFileSync(join(extra, "page.html"), "<h1>Extra file</h1>");
  const old = (local_path, kind = "directory") => ({ room_id: ROOM, local_path, kind, directory: "dist" });
  const stages_path = join(home, "site-stages.json");
  writeFileSync(stages_path, JSON.stringify({
    "old-extra": old(join(extra, "dist")),
    "old-direct": old(join(extra, "dist")),
    "old-file": old(join(extra, "page.html"), "file"),
    "old-draft": old(join(drafts, "draft.html"), "file"),
    "old-missing": old(join(project, "gone")),
    "old-runtime": old(runtime),
    "old-other-room": { ...old(join(extra, "dist")), room_id: "different-room" },
    "old-no-entry": old(join(extra, "custom")),
  }));
  const net = fake_network();
  const command = (action, stage_id, input = {}) => site_command(home, action, { room_id: ROOM, stage_id, ...input },
    { fetcher: net.fetcher, sites_origin: ORIGIN });
  const resolve = id => command("site-stage", id, { resolve: true });
  const relayed = relayed_command(SITE, "site-stage", { room_id: ROOM, stage_id: "old-extra", resolve: true });
  const result = await site_command(home, relayed.command, relayed.input, { fetcher: net.fetcher, sites_origin: ORIGIN });
  assert.deepEqual(result, { stage_id: "old-extra", previewable: true, entry: { root: 1, path: "dist/index.html", html_kind: "multi" } });
  assert.deepEqual(await resolve("old-file"), { stage_id: "old-file", previewable: true,
    entry: { root: 1, path: "page.html", html_kind: "single" } });
  assert.deepEqual(await resolve("old-draft"), { stage_id: "old-draft", previewable: false, entry: null, reason: "outside_project" });
  for (const id of ["old-missing", "unknown", "old-no-entry"]) await assert.rejects(resolve(id), { http_status: 404 });
  for (const id of ["old-runtime", "old-other-room"]) await assert.rejects(resolve(id), { http_status: 403 });
  assert.equal(net.calls.length, 0, "lookup does not contact the room or hosting service");
  const saved = JSON.parse(readFileSync(stages_path, "utf8"));
  assert.equal(saved["old-extra"].root, 1);
  assert.equal(saved["old-extra"].entry_name, "index.html");
  assert.equal(saved["old-file"].entry_name, "page.html");
  assert.deepEqual(await resolve("old-extra"), result);
  await assert.rejects(command("site-publish", "old-runtime"), { http_status: 403 });
  await command("site-publish", "old-direct");
  assert.match(String(net.files.get("index.html")), /other\.html/);
  await command("site-publish", "old-extra");
  assert.match(String(net.files.get("index.html")), /other\.html/);
  await command("site-publish", "old-file");
  assert.equal(String(net.files.get("index.html")), "<h1>Extra file</h1>");
  await command("site-publish", "old-draft");
  assert.equal(String(net.files.get("index.html")), "<h1>Draft</h1>");
});

test("a remote multi-file preview returns a marker without resolving its relative references", t => {
  const { base, project } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(join(project, "dist", "index.html"),
    '<iframe title="x > src=fake.html" src=./sub.HTM?mode=1#main></iframe>');
  const page = read_project_page(project, "dist/index.html");
  assert.equal(page.html_kind, "multi");
  assert.equal(page.multi_file, true);
  assert.equal(page.bytes.length, 0);
  assert.equal(page.version, "");
});

test("deployment input errors have their own CLI localization", () => {
  const messages = ["请把多文件 HTML 和资源放在独立子目录，再部署为网站", "找不到要部署的 HTML 入口",
    "目录已有其他 index.html，请将这份网页放在独立子目录后部署"];
  for (const text of messages) assert.match(runner_text(text, {}, "en"), /^(Move|The|This) /);
  assert.equal(runner_text("待部署的网页入口已不存在", {}, "en"), "The staged website entry no longer exists");
  assert.equal(runner_text("网站部署命令须使用凭据绑定的房间和网站", {}, "en"), "Website deployment commands must use the room and server bound to the credential");
});

test("extra roots and a named entry survive stage and publish, while a project root cannot be scanned implicitly", async t => {
  const { base, home, extra } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const net = fake_network();
  const options = { fetcher: net.fetcher, sites_origin: ORIGIN };
  const source = { room_id: ROOM, root: 1, preview: true };
  const stage = (dir, entry_name) => site_command(home, "site-stage", { ...source, dir, entry_name }, options);
  await assert.rejects(stage(".", "index.html"), { code: "invalid_path" });
  await assert.rejects(stage("dist", "other.html"), { code: "invalid" });
  const directory = await stage("dist");
  assert.deepEqual(directory.entry, { root: 1, path: "dist/index.html", html_kind: "multi" });
  const named = await stage("custom", "demo.htm");
  assert.deepEqual(named.entry, { root: 1, path: "custom/demo.htm", html_kind: "multi" });
  assert.deepEqual(named.files.map(file => file.path).sort(), ["index.html", "theme.css"]);
  writeFileSync(join(extra, "custom", "Index.html"), '<script src="theme.js"></script>');
  const capitalized = await stage("custom", "Index.html");
  assert.equal(capitalized.entry.path, "custom/Index.html");
  assert.ok(capitalized.files.some(file => file.path === "index.html"));
  await assert.rejects(stage("dist", "not-found.html"), { code: "invalid" });
  await assert.rejects(stage("custom", "not-found.html"), { code: "missing" });
  rmSync(join(extra, "custom", "Index.html"));
  await site_command(home, "site-publish", { room_id: ROOM, stage_id: named.stage_id }, options);
  assert.deepEqual([...net.files.keys()].sort(), ["index.html", "theme.css"]);
});

function diagnostic_fixture(t) {
  const { base, home } = setup();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const id = "abcdefghij";
  const url = `https://${id}.sites.test`;
  const identity = { device_id: "diagnostic-fixture", device_token: "private-device-fixture" };
  const digest = value => createHash("sha256").update(value).digest("hex");
  const manifest_file = (path, content) => ({ path, bytes: Buffer.byteLength(content), sha256: digest(content) });
  const state = { active: 1, staged: 1, uploaded: 2, registered: 1, source_room: ROOM, wrong_asset: false, old_worker: false };
  const fetcher = async (target, { method, headers, redirect } = {}) => {
    assert.equal(method, "GET", "diagnostics may not write, register, or synchronize");
    const { origin, pathname } = new URL(target);
    const html = `<h1>v${state.active}</h1>`, script = `console.log(${state.active});`;
    if (origin === url) {
      assert.equal(headers?.Authorization, undefined);
      assert.equal(headers?.["X-Discussion-Token"], undefined);
      assert.equal(redirect, "manual");
      return new Response(pathname === "/" ? html : state.wrong_asset ? "wrong bytes" : script);
    }
    if (origin === SITE) {
      assert.equal(pathname, `/api/rooms/${ROOM}/sites`);
      assert.equal(headers["X-Discussion-Token"], undefined);
      return Response.json({ sites: state.registered ? [{ site_id: id, room_id: ROOM, current_version: state.registered,
        status: "active" }] : [], stages: [{ site_id: id, stage_id: "staged-bundle", ready: true, file_count: 2, bytes: 28 }] });
    }
    assert.equal(origin, ORIGIN);
    assert.equal(headers.Authorization, `Bearer ${identity.device_token}`);
    if (state.old_worker && pathname === "/api/sites") return Response.json({ sites: [
      { id, url, status: "active", current_version: state.active, source: { room: state.source_room } },
    ] });
    assert.equal(pathname, `/api/sites/${id}/diagnostics`);
    if (state.old_worker) return Response.json({ code: "missing" }, { status: 404 });
    return Response.json({ site_id: id, url, source_room: state.source_room, status: "active", active_version: state.active,
      manifest: { version: state.staged, status: state.staged === state.active ? "ready" : "uploading",
        file_count: 2, uploaded: state.uploaded, bytes: 28 },
      samples: { entry: manifest_file("index.html", html), asset: manifest_file("assets/app.js", script) } });
  };
  return { state, enable_identity() { writeFileSync(join(home, "site-devices.json"), JSON.stringify({ [ORIGIN]: identity })); },
    diagnose: () => site_command(home, "site-diagnose", { room_id: ROOM, site_id: id }, { fetcher, sites_origin: ORIGIN }) };
}

test("diagnostics compare two deployments, partial upload, stale registration, and inconsistent public bytes", async t => {
  const f = diagnostic_fixture(t);
  await assert.rejects(f.diagnose(), { code: "auth" });
  f.enable_identity();
  const v1 = await f.diagnose();
  assert.equal(v1.last_confirmed_stage, "public_samples_verified");
  assert.equal(v1.registration.stage.stage_id, "staged-bundle");
  assert.equal(v1.probes.entry.status, "match");
  assert.equal(v1.probes.asset.status, "match");
  assert.doesNotMatch(JSON.stringify(v1), /private-device-fixture|owner-token/);

  Object.assign(f.state, { staged: 2, uploaded: 1 });
  const partial = await f.diagnose();
  assert.equal(partial.last_confirmed_stage, "upload_partial");
  assert.equal(partial.remote.manifest.version, 2);
  assert.equal(partial.remote.active_version, 1);
  assert.deepEqual(partial.probes, v1.probes, "probe the live version while the new manifest is still uploading");
  f.state.uploaded = 2;
  assert.equal((await f.diagnose()).last_confirmed_stage, "upload_complete");

  f.state.active = 2;
  const stale = await f.diagnose();
  assert.equal(stale.last_confirmed_stage, "remote_activated");
  assert.equal(stale.registration.version, 1);
  assert.equal(stale.registration_matches_active, false);
  assert.equal(stale.probes.entry.status, "match");
  assert.notEqual(stale.probes.entry.actual_sha256, v1.probes.entry.actual_sha256);

  Object.assign(f.state, { registered: 2, wrong_asset: true });
  const mismatch = await f.diagnose();
  assert.equal(mismatch.last_confirmed_stage, "room_registered");
  assert.equal(mismatch.probes.entry.status, "match");
  assert.equal(mismatch.probes.asset.status, "mismatch");
  assert.notEqual(mismatch.probes.asset.actual_sha256, mismatch.probes.asset.expected_sha256);
  f.state.wrong_asset = false;
  assert.equal((await f.diagnose()).last_confirmed_stage, "public_samples_verified");
});

test("diagnostics preserve room scope and report unavailable manifest evidence from older Workers", async t => {
  const f = diagnostic_fixture(t);
  f.enable_identity();
  Object.assign(f.state, { registered: 0, source_room: "other-room" });
  await assert.rejects(f.diagnose(), { code: "auth" });
  Object.assign(f.state, { registered: 1, source_room: ROOM, old_worker: true });
  const report = await f.diagnose();
  assert.equal(report.remote.details_available, false);
  assert.equal(report.remote.active_version, 1);
  assert.equal(report.probes.entry.status, "unverified");
  assert.equal(report.probes.asset, null);
  assert.equal(report.last_confirmed_stage, "room_registered");
  assert.equal(relayed_command(SITE, "site-diagnose", { room_id: ROOM, site: "https://external.test" }).input.site, SITE);
});

test("while a guest is waiting or active, owner browser deploy with member byline succeeds and member publish is refused", async t => {
  for (const guest_phase of ["waiting", "active"]) {
    const { base, home } = setup();
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const net = fake_network({ guest_phase });
    const options = { fetcher: net.fetcher, sites_origin: ORIGIN };
    const staged = await site_command(home, "site-stage", { room_id: ROOM, dir: "dist", actor: "Claude", member: "Claude", preview: true }, options);
    await assert.rejects(
      site_command(home, "site-publish", { room_id: ROOM, stage_id: staged.stage_id, actor: "Claude", member: "Claude" }, options),
      { code: "guest_present", http_status: 403 },
    );
    await assert.rejects(
      site_command(home, "site-publish", { room_id: ROOM, dir: "dist", actor: "Claude" }, options),
      { code: "guest_present", http_status: 403 },
    );
    await assert.rejects(
      site_command(home, "site-publish", { room_id: ROOM, stage_id: staged.stage_id, member: "Claude", entry: "web", token: "member-token" }, options),
      { code: "guest_present", http_status: 403 },
    );
    const published = await site_command(home, "site-publish",
      { room_id: ROOM, stage_id: staged.stage_id, member: "Claude", entry: "web", token: "owner-token" }, options);
    assert.equal(published.url, "https://abcdefghij.sites.test");
    assert.ok(net.files.has("index.html"));
  }
});
