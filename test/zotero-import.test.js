import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import axios from "axios";
import zotero from "../src/services/zotero.service.js";

const workerSource = await readFile(new URL("../public/background.js", import.meta.url), "utf8");
const file = { filename: "sample.pdf", bytes: new TextEncoder().encode("%PDF-1.4 example") };
const results = [{ name: "Method", result: "Analytical" }];
const uploadUrl = "https://uploads.example.test/file";

function mockImport(failure) {
  const localStorage = new Map();
  const items = new Map();
  const pendingUploads = new Map();
  let runtimeListener;
  let failed = false;
  let creations = 0;
  let uploads = 0;
  let registrations = 0;
  let tagWrites = 0;

  function interrupt(phase) {
    if (failure === phase && !failed) {
      failed = true;
      throw new Error("Response lost");
    }
  }

  function restartWorker() {
    vm.runInNewContext(workerSource, {
      AbortController, Blob, crypto, URL, URLSearchParams, console,
      fetch: async (url, options) => {
        if (url === uploadUrl) {
          interrupt("upload");
          const bytes = new Uint8Array(await options.body.arrayBuffer());
          assert.deepEqual(bytes, file.bytes);
          pendingUploads.get("upload-key").uploaded = true;
          uploads++;
          return { status: 201 };
        }

        registrations++;
        const upload = pendingUploads.get(options.body.get("upload"));
        assert.ok(upload?.uploaded);
        interrupt("register");
        const item = items.get(upload.itemKey);
        item.data.md5 = upload.hash;
        interrupt("register-response");
        return { ok: true, status: 204 };
      },
      chrome: {
        runtime: {
          onMessage: { addListener: (listener) => { runtimeListener = listener } },
          onConnect: { addListener() {} },
        },
        tabs: { onRemoved: { addListener() {} } },
        webRequest: { onBeforeRequest: { addListener() {} }, onHeadersReceived: { addListener() {} } },
        storage: { local: {
          async get(key) { return { [key]: localStorage.get(key) } },
          async set(values) { for (const [key, value] of Object.entries(values)) localStorage.set(key, value) },
          async remove(key) { localStorage.delete(key) },
        } },
      },
    });
  }

  const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });
  axios.get = async (url) => {
    const key = new URL(url).pathname.split("/").at(-1);
    if (!items.has(key)) throw httpError(404);
    return { data: structuredClone(items.get(key)) };
  };
  axios.post = async (url, payload) => {
    if (url.endsWith("/items")) {
      const [metadata] = payload;
      assert.equal(metadata.version, 0);
      assert.match(metadata.key, /^[A-Z2-9]{8}$/);
      interrupt("create");
      if (items.has(metadata.key)) return { data: { failed: { 0: { code: 412 } } } };
      const resource = {
        key: metadata.key,
        version: 1,
        data: { ...metadata, tags: [{ tag: "Manual" }] },
        links: { alternate: { href: `https://www.zotero.org/user/items/${metadata.key}` } },
      };
      items.set(metadata.key, resource);
      creations++;
      interrupt("create-response");
      return { data: { successful: { 0: structuredClone(resource) } } };
    }
    const key = new URL(url).pathname.split("/").at(-2);
    const hash = new URLSearchParams(payload).get("md5");
    pendingUploads.set("upload-key", { itemKey: key, hash });
    return { data: { url: uploadUrl, contentType: "application/octet-stream", prefix: "", suffix: "", uploadKey: "upload-key" } };
  };
  axios.patch = async (url, payload) => {
    interrupt("tags");
    const key = new URL(url).pathname.split("/").at(-1);
    items.get(key).data.tags = payload.tags;
    tagWrites++;
    interrupt("tags-response");
    return { status: 204 };
  };
  globalThis.chrome = { runtime: {
    sendMessage: (message) => new Promise((resolve) => {
      assert.equal(runtimeListener(message, {}, resolve), true);
    }),
  } };
  restartWorker();

  return {
    restartWorker,
    run: () => zotero.saveToZotero("api-key", "123", file, "Sample", results),
    stats: () => ({ creations, uploads, registrations, tagWrites, items: [...items.values()] }),
  };
}

test("an interrupted Zotero import resumes on the original attachment after a worker restart", async (t) => {
  const originals = { get: axios.get, post: axios.post, patch: axios.patch, chrome: globalThis.chrome };
  t.after(() => {
    axios.get = originals.get;
    axios.post = originals.post;
    axios.patch = originals.patch;
    globalThis.chrome = originals.chrome;
  });

  for (const phase of ["create", "create-response", "upload", "register", "register-response", "tags", "tags-response"]) {
    await t.test(phase, async () => {
      const fixture = mockImport(phase);
      await assert.rejects(fixture.run(), /Response lost/);
      fixture.restartWorker();
      const completed = await fixture.run();
      const { creations, uploads, registrations, tagWrites, items } = fixture.stats();
      assert.equal(creations, 1);
      assert.equal(uploads, 1);
      assert.equal(registrations, phase === "register" ? 2 : 1);
      assert.equal(tagWrites, 1);
      assert.equal(items.length, 1);
      assert.equal(items[0].key, completed.item.key);
      assert.ok(items[0].data.md5);
      assert.deepEqual(items[0].data.tags, [
        { tag: "Manual" },
        { tag: "DeClassIFY:Method:Analytical", type: 1 },
      ]);
    });
  }
});
