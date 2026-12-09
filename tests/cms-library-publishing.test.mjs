import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
function load(path, imports = {}) {
  const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const loadedModule = { exports: {} };
  new Function("require", "module", "exports", compiled)((id) => Object.hasOwn(imports, id) ? imports[id] : require(id), loadedModule, loadedModule.exports);
  return loadedModule.exports;
}
const images = load("src/lib/cms/image-reference.ts");
const duplicate = load("src/lib/cms/content-duplicate.ts");
class FakeResponse {
  constructor(body, options = {}) { this.body = body; this.status = options.status ?? 200; }
  static json(body, options) { return new FakeResponse(body, options); }
}
function harness(role = "publisher", sameOrigin = true) {
  const records = new Map();
  let idSequence = 0, uploads = 0;
  const client = {
    from() {
      return {
        select() { return { eq(_key, id) { return { async maybeSingle() { return { data: records.get(id) ?? null, error: null }; } }; } }; },
        insert(row) { return { select() { return { async single() { const saved = { ...row, id: ++idSequence }; records.set(saved.legacy_key, saved); return { data: saved, error: null }; } }; } }; },
        update(row) { return { eq(_key, id) { return { select() { return { async single() { const prior = [...records.values()].find((record) => record.id === id); const saved = { ...prior, ...row }; records.set(saved.legacy_key, saved); return { data: saved, error: null }; } }; } }; } }; },
      };
    },
    storage: { from(bucket) { return bucket === "cms-staging" ? { async download() { return { data: new Blob(["image"]), error: null }; } } : { async upload() { uploads++; return { error: null }; } }; } },
  };
  const route = load("src/app/api/admin/cms/[collection]/route.ts", {
    "next/server": { NextResponse: FakeResponse }, "next/cache": { revalidatePath() {} },
    "@/lib/cms/admin-server": { getAdmin: async () => ({ role, client, user: { id: "test-user" } }), sameOrigin: () => sameOrigin },
    "@/lib/cms/content-duplicate": duplicate, "@/lib/cms/image-reference": images,
    "@/lib/security/public-rate-limit": { consumePublicRateLimit: async () => true },
    "@/lib/cms/public-content": { resolveServicePresentation: () => ({}) },
  });
  async function save(collection, item, originalId) {
    return route.PATCH({ json: async () => ({ item, originalId }) }, { params: Promise.resolve({ collection }) });
  }
  return { save, records, get uploads() { return uploads; } };
}
const staged = "/api/admin/media?path=11111111-1111-1111-1111-111111111111%2F22222222-2222-2222-2222-222222222222.webp";
test("gallery draft, publish, and retry preserve the same record and promote the image", async () => {
  const h = harness();
  const item = { id: duplicate.freshLegacyKey("gallery"), caption: "CA Autobody Team", category: "Workshop", image: staged, status: "draft" };
  const draft = await h.save("gallery", item);
  assert.equal(draft.status, 200); assert.equal(draft.body.item.status, "draft"); assert.equal(h.uploads, 0);
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
  const published = await h.save("gallery", { ...item, status: "published" }, item.id);
  assert.equal(published.status, 200); assert.equal(published.body.item.status, "published");
  assert.match(published.body.item.image, /^https:\/\/example\.supabase\.co\/storage\/v1\/object\/public\/cms-public\//);
  assert.equal(h.records.size, 1); assert.equal(h.uploads, 1);
  const retry = await h.save("gallery", { ...published.body.item, status: "published" }, item.id);
  assert.equal(retry.status, 200); assert.equal(h.records.size, 1); assert.equal(h.uploads, 1);
});
test("new FAQs save using their own generated key", async () => {
  const h = harness();
  const item = { id: duplicate.freshLegacyKey("faqs"), question: "Question?", answer: "Answer", category: "General", visible: true, status: "draft" };
  const result = await h.save("faqs", item);
  assert.equal(result.status, 200); assert.match(result.body.item.id, /^faq-/); assert.equal(h.records.size, 1);
});
test("server rejects missing IDs and unsafe images with useful errors", async () => {
  const h = harness();
  const item = { id: "", caption: "Team", image: staged, status: "draft" };
  assert.match((await h.save("gallery", item)).body.error, /missing its ID/);
  assert.match((await h.save("gallery", { ...item, id: "gallery-test", image: "" })).body.error, /Add a gallery image/);
  assert.match((await h.save("gallery", { ...item, id: "gallery-test", image: "javascript:alert(1)" })).body.error, /invalid/);
  assert.equal(h.records.size, 0);
});
test("publish permission and same-origin checks still apply", async () => {
  const item = { id: "gallery-test", image: staged, status: "published" };
  const editor = harness("editor");
  assert.equal((await editor.save("gallery", item)).status, 403); assert.equal(editor.records.size, 0); assert.equal(editor.uploads, 0);
  assert.equal((await harness("publisher", false).save("gallery", item)).status, 403);
});
function editorHarness(collection, existing, saveImpl) {
  const state = []; let cursor = 0;
  const React = {
    useState(initial) { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], (value) => { state[index] = typeof value === "function" ? value(state[index]) : value; }]; },
    useRef(initial) { const index = cursor++; if (!(index in state)) state[index] = { current: initial }; return state[index]; },
    useMemo(fn) { return fn(); },
    useEffect(fn) { fn(); },
  };
  const element = (type, props) => ({ type, props: props || {} });
  const ImageField = () => null;
  const routes = [];
  const component = load("src/components/Admin/AdminLibraryEditor.tsx", {
    react: React, "react/jsx-runtime": { jsx: element, jsxs: element },
    "next/link": () => null, "next/navigation": { useRouter: () => ({ replace: (value) => routes.push(value) }) },
    sweetalert2: { fire: async () => ({}) }, "@/components/Admin/CmsImageField": ImageField,
    "@/lib/cms/useCmsCollection": { useCmsCollection: () => ({ items: existing ? [existing] : [], ready: true, error: "", role: "publisher", save: saveImpl }) },
    "@/lib/cms/content-duplicate": duplicate, "@/lib/siteContent": { faqCategories: [] },
  }).default;
  function render() { cursor = 0; return component({ collection, id: existing?.id }); }
  function find(tree, predicate) {
    if (!tree) return null;
    if (Array.isArray(tree)) { for (const child of tree) { const result = find(child, predicate); if (result) return result; } return null; }
    if (typeof tree !== "object") return null;
    if (predicate(tree)) return tree;
    return find(tree.props?.children, predicate);
  }
  return { render, find, routes, ImageField };
}
test("editor generates one gallery ID and keeps it when a save is retried", async () => {
  const attempts = [];
  const ui = editorHarness("gallery", null, async (item) => { attempts.push(item); if (attempts.length === 1) throw new Error("Network failed"); return item; });
  let tree = ui.render();
  ui.find(tree, (el) => el.props?.["aria-label"] === "Image caption").props.onChange({ target: { value: "Team" } });
  tree = ui.render(); ui.find(tree, (el) => el.type === ui.ImageField).props.onChange(staged);
  tree = ui.render(); ui.find(tree, (el) => el.type === "button" && el.props.children === "Save draft").props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = ui.render(); ui.find(tree, (el) => el.type === "button" && el.props.children === "Save draft").props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempts.length, 2); assert.match(attempts[0].id, /^gallery-/); assert.equal(attempts[0].id, attempts[1].id);
  assert.equal(ui.routes[0], `/caautobodyadmin/gallery/${attempts[0].id}`);
});
test("FAQ editor generates an ID and redirects to the existing singular FAQ route", async () => {
  const attempts = [];
  const ui = editorHarness("faqs", null, async (item) => { attempts.push(item); return item; });
  let tree = ui.render();
  ui.find(tree, (el) => el.props?.["aria-label"] === "FAQ question").props.onChange({ target: { value: "Question?" } });
  tree = ui.render(); ui.find(tree, (el) => el.type === "textarea").props.onChange({ target: { value: "Answer" } });
  tree = ui.render(); ui.find(tree, (el) => el.type === "button" && el.props.children === "Save draft").props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(attempts[0].id, /^faq-/); assert.equal(ui.routes[0], `/caautobodyadmin/faq/${attempts[0].id}`);
});
test("new gallery items can publish directly and keep independent IDs", async () => {
  const attempts = [];
  async function publishNew() {
    const ui = editorHarness("gallery", null, async (item) => { attempts.push(item); return item; });
    let tree = ui.render(); ui.find(tree, (el) => el.props?.["aria-label"] === "Image caption").props.onChange({ target: { value: "Team" } });
    tree = ui.render(); ui.find(tree, (el) => el.type === ui.ImageField).props.onChange(staged);
    tree = ui.render(); ui.find(tree, (el) => el.type === "button" && el.props.children === "Publish").props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await publishNew(); await publishNew();
  assert.equal(attempts[0].status, "published"); assert.notEqual(attempts[0].id, attempts[1].id);
});
test("editing an existing gallery item preserves its ID", async () => {
  const existing = { id: "gallery-legacy", image: "/images/team.webp", caption: "Team", category: "Workshop", status: "published" };
  const attempts = [];
  const ui = editorHarness("gallery", existing, async (item, originalId) => { attempts.push({ item, originalId }); return item; });
  ui.render();
  const tree = ui.render(); ui.find(tree, (el) => el.type === "button" && el.props.children === "Update").props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(attempts[0].item.id, existing.id); assert.equal(attempts[0].originalId, existing.id);
});
test("preview of a new gallery item saves a private draft", async () => {
  const attempts = [], opened = [];
  const previousWindow = globalThis.window;
  globalThis.window = { open(url) { const tab = { closed: false, opener: {}, location: { replace(value) { opened.push(value); } } }; return url === "about:blank" ? tab : null; } };
  try {
    const ui = editorHarness("gallery", null, async (item) => { attempts.push(item); return item; });
    let tree = ui.render(); ui.find(tree, (el) => el.props?.["aria-label"] === "Image caption").props.onChange({ target: { value: "Team" } });
    tree = ui.render(); ui.find(tree, (el) => el.type === ui.ImageField).props.onChange(staged);
    tree = ui.render(); ui.find(tree, (el) => el.type === "button" && el.props.children === "Preview").props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(attempts[0].status, "draft"); assert.equal(opened[0], `/caautobodyadmin/gallery/${attempts[0].id}/preview`);
  } finally { globalThis.window = previousWindow; }
});