import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CONFIG_VERSION = 1;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
// Mirrors the hosted data-plane contract (tenant principal validation):
// 1-128 chars, leading alphanumeric, then alphanumerics plus . _ : @ -
export const USER_PARTITION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

export function validateUserPartition(value, name = "culva.userPartition") {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (!USER_PARTITION_PATTERN.test(trimmed)) {
    throw new Error(
      `${name} must match ^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$ (use a stable opaque id, not a secret or display name)`,
    );
  }
  return trimmed;
}

export function configPath(env = process.env) {
  const root = env.CULVA_CONFIG_HOME
    || env.XDG_CONFIG_HOME && join(env.XDG_CONFIG_HOME, "culva")
    || join(homedir(), ".config", "culva");
  return join(root, "local-proxy.json");
}

export function newLocalToken() {
  return randomBytes(32).toString("base64url");
}

function requireString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function httpsUrl(value, name) {
  const parsed = new URL(requireString(value, name));
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error(`${name} must be an HTTPS URL without user info`);
  }
  return parsed.toString().replace(/\/$/, "");
}

export function validateConfig(input) {
  if (!input || typeof input !== "object") throw new Error("Configuration must be an object");
  const provider = input.provider || {};
  const proxy = input.proxy || {};
  const culva = input.culva || {};
  const host = requireString(proxy.host || "127.0.0.1", "proxy.host");
  if (!LOOPBACK.has(host)) throw new Error("Local Proxy may only bind to loopback");
  const port = Number(proxy.port ?? 8765);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("proxy.port is invalid");
  const apiStyle = provider.apiStyle || "openai_compatible";
  if (!["openai_compatible", "anthropic_messages"].includes(apiStyle)) {
    throw new Error("provider.apiStyle is unsupported");
  }
  const authScheme = provider.authScheme || (apiStyle === "anthropic_messages" ? "x-api-key" : "bearer");
  if (!["bearer", "x-api-key", "api-key"].includes(authScheme)) {
    throw new Error("provider.authScheme is unsupported");
  }
  const providerKey = requireString(provider.apiKey, "provider.apiKey");
  const culvaKey = requireString(culva.apiKey, "culva.apiKey");
  const userPartition = validateUserPartition(culva.userPartition);
  const localToken = requireString(proxy.localToken, "proxy.localToken");
  if (localToken.length < 16) throw new Error("proxy.localToken must contain at least 16 characters");
  if (localToken === providerKey || localToken === culvaKey) {
    throw new Error("proxy.localToken must be distinct from provider and Culva keys");
  }
  const customHeaders = provider.customHeaders && typeof provider.customHeaders === "object"
    ? Object.fromEntries(Object.entries(provider.customHeaders).map(([key, value]) => [String(key), String(value)]))
    : {};
  const queryParams = provider.queryParams && typeof provider.queryParams === "object"
    ? Object.fromEntries(Object.entries(provider.queryParams).map(([key, value]) => [String(key), String(value)]))
    : {};
  const inputBudgetTokens = Number(proxy.inputBudgetTokens || 8192);
  const maxRecalledTokens = Number(proxy.maxRecalledTokens || 512);
  if (!Number.isInteger(inputBudgetTokens) || inputBudgetTokens < 1) {
    throw new Error("proxy.inputBudgetTokens must be a positive integer");
  }
  if (!Number.isInteger(maxRecalledTokens) || maxRecalledTokens < 1) {
    throw new Error("proxy.maxRecalledTokens must be a positive integer");
  }
  const elisionKeepRounds = Number(proxy.elisionKeepRounds || 4);
  const elisionCaptureLimit = Number(proxy.elisionCaptureLimit || 8);
  if (!Number.isInteger(elisionKeepRounds) || elisionKeepRounds < 1) {
    throw new Error("proxy.elisionKeepRounds must be a positive integer");
  }
  if (!Number.isInteger(elisionCaptureLimit) || elisionCaptureLimit < 0) {
    throw new Error("proxy.elisionCaptureLimit must be a non-negative integer");
  }
  return {
    version: CONFIG_VERSION,
    culva: {
      apiKey: culvaKey,
      // culva.dev does not resolve yet; keep the live host until it does.
      baseUrl: httpsUrl(culva.baseUrl || "https://api.spmos.ai", "culva.baseUrl"),
      userPartition,
    },
    provider: {
      id: requireString(provider.id || "custom", "provider.id"),
      name: requireString(provider.name || provider.id || "Custom provider", "provider.name"),
      source: provider.source === "models.dev" ? "models.dev" : "byo",
      baseUrl: httpsUrl(provider.baseUrl, "provider.baseUrl"),
      apiStyle,
      authScheme,
      apiKey: providerKey,
      customHeaders,
      queryParams,
    },
    proxy: {
      host,
      port,
      localToken,
      inputBudgetTokens,
      maxRecalledTokens,
      memoryMode: ["off", "read", "write", "read-write"].includes(proxy.memoryMode)
        ? proxy.memoryMode : "read-write",
      compressionMode: ["passthrough", "shadow", "deterministic"].includes(proxy.compressionMode)
        ? proxy.compressionMode : "deterministic",
      elisionEnabled: proxy.elisionEnabled !== false,
      elisionKeepRounds,
      elisionCaptureLimit,
    },
  };
}

export async function saveConfig(config, path = configPath()) {
  const normalized = validateConfig(config);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700).catch(() => {});
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await chmod(temporary, 0o600).catch(() => {});
  await rename(temporary, path);
  await chmod(path, 0o600).catch(() => {});
  return normalized;
}

export async function loadConfig(path, env = process.env) {
  let text;
  try {
    text = await readFile(path ?? configPath(env), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT" || path !== undefined || env.CULVA_CONFIG_HOME) throw error;
    const legacy = join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "spm", "local-proxy.json");
    text = await readFile(legacy, "utf8");
  }
  const overridden = JSON.parse(text);
  if (overridden.culva === undefined) overridden.culva = overridden.spm || {};
  if (env.CULVA_API_KEY) overridden.culva.apiKey = env.CULVA_API_KEY;
  if (env.CULVA_USER_PARTITION) overridden.culva.userPartition = env.CULVA_USER_PARTITION;
  if (env.CULVA_LOCAL_PROVIDER_API_KEY) overridden.provider.apiKey = env.CULVA_LOCAL_PROVIDER_API_KEY;
  if (env.CULVA_LOCAL_PROXY_TOKEN) overridden.proxy.localToken = env.CULVA_LOCAL_PROXY_TOKEN;
  return validateConfig(overridden);
}

export function maskedConfig(config) {
  const copy = structuredClone(config);
  for (const target of [copy.culva, copy.provider, copy.proxy]) {
    const key = target === copy.proxy ? "localToken" : "apiKey";
    const value = target[key] || "";
    target[key] = value ? `${value.slice(0, 4)}…${value.slice(-4)}` : "";
  }
  copy.provider.customHeaders = Object.fromEntries(
    Object.keys(copy.provider.customHeaders || {}).map((key) => [key, "••••••••"]),
  );
  copy.provider.queryParams = Object.fromEntries(
    Object.keys(copy.provider.queryParams || {}).map((key) => [key, "••••••••"]),
  );
  return copy;
}
