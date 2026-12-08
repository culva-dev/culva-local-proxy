import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getProviderCatalog, MODELS_DEV_URL, parseCatalog } from "../src/catalog.js";
import { configPath, loadConfig, maskedConfig, saveConfig, validateConfig } from "../src/config.js";
import { rankItems, CULVA_ART } from "../src/terminal.js";

function rawConfig() {
  return {
    culva: { apiKey: "culva-key-secret", baseUrl: "https://api.culva.dev" },
    provider: {
      id: "openai",
      name: "OpenAI",
      source: "models.dev",
      baseUrl: "https://api.openai.com/v1",
      apiStyle: "openai_compatible",
      authScheme: "bearer",
      apiKey: "provider-key-secret",
      customHeaders: { "x-private": "header-secret" },
      queryParams: { token: "query-secret" },
    },
    proxy: {
      host: "127.0.0.1",
      port: 8765,
      localToken: "local-token-0123456789",
      inputBudgetTokens: 8192,
      maxRecalledTokens: 512,
    },
  };
}

test("configuration owns endpoint and keys but no model", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "culva-npm-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "config.json");
  const saved = await saveConfig(rawConfig(), path);
  const mode = (await stat(path)).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.equal(saved.provider.baseUrl, "https://api.openai.com/v1");
  assert.equal("model" in saved.provider, false);
  assert.equal("models" in saved.provider, false);
  const disk = await readFile(path, "utf8");
  assert.match(disk, /provider-key-secret/);
  const loaded = await loadConfig(path, {
    CULVA_API_KEY: "culva-env-key",
    CULVA_LOCAL_PROVIDER_API_KEY: "provider-env-key",
    CULVA_LOCAL_PROXY_TOKEN: "local-env-token-012345",
  });
  assert.equal(loaded.culva.apiKey, "culva-env-key");
  assert.equal(loaded.provider.apiKey, "provider-env-key");
  assert.equal(loaded.proxy.localToken, "local-env-token-012345");
  const masked = JSON.stringify(maskedConfig(loaded));
  assert.doesNotMatch(masked, /provider-env-key|culva-env-key|local-env-token|header-secret|query-secret/);
});

test("read legacy config without migrating it; prefer the new path and key", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "culva-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: root };
  const { culva, ...rest } = rawConfig();
  const legacy = join(root, "spm", "local-proxy.json");
  const original = JSON.stringify({ ...rest, spm: culva });
  await mkdir(join(root, "spm"));
  await writeFile(legacy, original);
  assert.deepEqual((await loadConfig(undefined, env)).culva, validateConfig(rawConfig()).culva);
  const upgraded = await loadConfig(undefined, { ...env, CULVA_API_KEY: "override" });
  assert.equal(upgraded.culva.apiKey, "override");
  const current = configPath(env);
  assert.equal(current, join(root, "culva", "local-proxy.json"));
  await assert.rejects(loadConfig(current, env), { code: "ENOENT" });
  await assert.rejects(loadConfig(undefined, { ...env, CULVA_CONFIG_HOME: join(root, "isolated") }), { code: "ENOENT" });
  await saveConfig(upgraded, current);
  assert.equal("spm" in JSON.parse(await readFile(current, "utf8")), false);
  assert.equal(await readFile(legacy, "utf8"), original);
  await writeFile(current, JSON.stringify({ ...upgraded, spm: culva }));
  assert.equal((await loadConfig(undefined, env)).culva.apiKey, "override");
  await writeFile(current, "invalid JSON");
  await assert.rejects(loadConfig(undefined, env), SyntaxError);
});

test("configuration rejects non-loopback, insecure endpoints, and accidental model ownership", () => {
  assert.throws(() => validateConfig({ ...rawConfig(), proxy: { ...rawConfig().proxy, host: "0.0.0.0" } }), /loopback/);
  assert.throws(() => validateConfig({ ...rawConfig(), provider: { ...rawConfig().provider, baseUrl: "http://provider.example/v1" } }), /HTTPS/);
  const normalized = validateConfig({
    ...rawConfig(),
    provider: { ...rawConfig().provider, model: "must-be-ignored" },
  });
  assert.equal("model" in normalized.provider, false);
});

test("models.dev parser keeps every provider and only counts models", () => {
  const providers = parseCatalog({
    openai: { id: "openai", name: "OpenAI Live", api: "https://wrong.example", models: { a: {}, b: {} } },
    exotic: { id: "exotic", name: "Exotic Cloud", api: "https://api.exotic.example/v9", models: { x: {}, y: {}, z: {} } },
  });
  assert.equal(providers.length, 2);
  assert.equal(providers.find((item) => item.id === "openai").baseUrl, "https://api.openai.com/v1");
  assert.equal(providers.find((item) => item.id === "openai").modelCount, 2);
  assert.equal(providers.find((item) => item.id === "exotic").modelCount, 3);
  assert.equal(providers.find((item) => item.id === "exotic").reviewed, false);
  assert.equal("models" in providers[0], false);
});

test("models.dev CDN model wrapper groups models by provider without owning models", () => {
  const providers = parseCatalog({
    data: [
      { id: "anthropic/claude-one" },
      { id: "anthropic/claude-two" },
      { id: "openai/gpt-one" },
      { id: "missing-model-separator" },
      { id: "/missing-provider" },
      { id: "missing-model/" },
      null,
    ],
  });
  assert.equal(providers.length, 2);
  assert.equal(providers.find((item) => item.id === "anthropic").modelCount, 2);
  assert.equal(providers.find((item) => item.id === "openai").modelCount, 1);
  assert.equal(providers.find((item) => item.id === "anthropic").baseUrl, "https://api.anthropic.com/v1");
  assert.equal("models" in providers[0], false);
});

test("models.dev CDN parser rejects malformed data wrappers", () => {
  for (const data of [null, {}, "models", 1, true]) {
    assert.throws(() => parseCatalog({ data }), /invalid catalog/);
  }
});

test("models.dev fetch is cached without placing model selection in configuration", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "culva-npm-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cachePath = join(root, "catalog.json");
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    assert.equal(String(url), MODELS_DEV_URL);
    return new Response(JSON.stringify({ data: [{ id: "openai/gpt-test" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const fresh = await getProviderCatalog({ fetchImpl, cachePath });
  const cached = await getProviderCatalog({ fetchImpl: async () => { throw new Error("must not fetch"); }, cachePath });
  assert.equal(calls, 1);
  assert.equal(fresh.source, "models.dev");
  assert.equal(cached.source, "cache");
  assert.equal(cached.providers[0].modelCount, 1);
});

test("models.dev CDN redirects stay on the configured jsDelivr origin", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "culva-npm-catalog-redirect-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cachePath = join(root, "catalog.json");
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(String(url));
    if (requests.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "/gh/anomalyco/models.dev@dev/models.json?redirected=1" },
      });
    }
    return new Response(JSON.stringify({ data: [{ id: "anthropic/claude-test" }] }), { status: 200 });
  };
  const catalog = await getProviderCatalog({ fetchImpl, cachePath });
  assert.equal(catalog.providers[0].id, "anthropic");
  assert.equal(new URL(requests[1]).origin, new URL(MODELS_DEV_URL).origin);

  await assert.rejects(
    getProviderCatalog({
      cachePath: join(root, "cross-origin.json"),
      fetchImpl: async () => new Response(null, {
        status: 302,
        headers: { location: "https://example.invalid/models.json" },
      }),
    }),
    /trusted origin/,
  );
});

test("provider search is ranked and the Culva mark is present", () => {
  const items = [
    { id: "openrouter", name: "OpenRouter" },
    { id: "openai", name: "OpenAI" },
    { id: "anthropic", name: "Anthropic" },
  ];
  assert.equal(rankItems(items, "openai")[0].id, "openai");
  assert.deepEqual(rankItems(items, "open", ["id", "name"]).map((item) => item.id), ["openrouter", "openai"]);
  assert.equal(CULVA_ART.split("\n").at(-1), "  ████   ███   █████    █    █   █");
});
