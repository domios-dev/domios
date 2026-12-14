import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MIN_NODE_VERSION,
  PINNED_SDK_PACKAGE,
  PINNED_SDK_VERSION,
} from "./environment.mjs";

export const VENDOR_DIR_NAME = "vendor";
export const VENDOR_MANIFEST_FILE = "claude-agent-sdk.manifest.json";
export const VENDOR_BUNDLE_FILE = "claude-agent-sdk.mjs";

export const EXCLUDED_SDK_PLATFORM_PACKAGES = Object.freeze([
  "@anthropic-ai/claude-agent-sdk-darwin-arm64",
  "@anthropic-ai/claude-agent-sdk-darwin-x64",
  "@anthropic-ai/claude-agent-sdk-linux-arm64",
  "@anthropic-ai/claude-agent-sdk-linux-arm64-musl",
  "@anthropic-ai/claude-agent-sdk-linux-x64",
  "@anthropic-ai/claude-agent-sdk-linux-x64-musl",
  "@anthropic-ai/claude-agent-sdk-win32-arm64",
  "@anthropic-ai/claude-agent-sdk-win32-x64",
]);

const SHA256_RE = /^[a-f0-9]{64}$/;
const DEFAULT_SDK_HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
const RECOVERY_HINT =
  "Reinstall Domios or run `domios plugin update-system claude` to restore the verified bundle. Developer node_modules and runtime downloads are not used.";

export function normalizeLfBytes(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x0d) {
      out.push(0x0a);
      if (i + 1 < buf.length && buf[i + 1] === 0x0a) {
        i++;
      }
    } else {
      out.push(b);
    }
  }
  return Buffer.from(out);
}

export function sha256Normalized(raw) {
  return crypto.createHash("sha256").update(normalizeLfBytes(raw)).digest("hex");
}

function lstatSafe(fsPort, target) {
  try {
    return (fsPort.lstatSync || fsPort.statSync)(target);
  } catch {
    return null;
  }
}

function findForbiddenPlatformPackages(sdkHostDir, fsPort) {
  const found = [];
  const checkDir = (dir) => {
    let entries;
    try {
      entries = fsPort.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith("claude-agent-sdk-")) {
        found.push(path.join(dir, name));
      }
    }
  };
  checkDir(path.join(sdkHostDir, VENDOR_DIR_NAME));
  checkDir(path.join(path.dirname(sdkHostDir), "node_modules", "@anthropic-ai"));
  return found;
}

export function verifyVendorSdkBundle({
  sdkHostDir = DEFAULT_SDK_HOST_DIR,
  expectedPackage = PINNED_SDK_PACKAGE,
  expectedVersion = PINNED_SDK_VERSION,
  minNodeVersion = MIN_NODE_VERSION,
  fsPort = fs,
} = {}) {
  const vendorDir = path.join(sdkHostDir, VENDOR_DIR_NAME);
  const vendorStat = lstatSafe(fsPort, vendorDir);
  if (!vendorStat || vendorStat.isSymbolicLink?.() || !vendorStat.isDirectory()) {
    return {
      ok: false,
      code: "vendor_missing",
      reason: `Packaged Claude SDK runtime directory is missing at ${vendorDir}. ${RECOVERY_HINT}`,
    };
  }

  const forbidden = findForbiddenPlatformPackages(sdkHostDir, fsPort);
  if (forbidden.length > 0) {
    return {
      ok: false,
      code: "forbidden_platform_package",
      reason: `Forbidden optional Claude SDK platform binary package detected (${forbidden[0]}); Domios requires the explicit installed claude CLI. ${RECOVERY_HINT}`,
    };
  }

  const manifestPath = path.join(vendorDir, VENDOR_MANIFEST_FILE);
  const manifestStat = lstatSafe(fsPort, manifestPath);
  if (!manifestStat || manifestStat.isSymbolicLink?.() || !manifestStat.isFile()) {
    return {
      ok: false,
      code: "manifest_missing",
      reason: `Packaged Claude SDK manifest is missing at ${manifestPath}. ${RECOVERY_HINT}`,
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(fsPort.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      code: "manifest_invalid",
      reason: `Packaged Claude SDK manifest at ${manifestPath} is unreadable JSON (${error instanceof Error ? error.message : String(error)}). ${RECOVERY_HINT}`,
    };
  }

  if (!manifest || typeof manifest !== "object" || manifest.schema !== 1) {
    return {
      ok: false,
      code: "manifest_invalid",
      reason: `Packaged Claude SDK manifest at ${manifestPath} has an unsupported schema. ${RECOVERY_HINT}`,
    };
  }
  if (manifest.package !== expectedPackage || manifest.version !== expectedVersion) {
    return {
      ok: false,
      code: "version_mismatch",
      reason: `Packaged Claude SDK mismatch: expected ${expectedPackage}@${expectedVersion}, found ${String(manifest.package)}@${String(manifest.version)}. ${RECOVERY_HINT}`,
    };
  }
  if (minNodeVersion && manifest.minHostRuntimeVersion !== minNodeVersion) {
    return {
      ok: false,
      code: "host_runtime_mismatch",
      reason: `Packaged Claude SDK minimum host runtime mismatch: expected ${minNodeVersion}, found ${String(manifest.minHostRuntimeVersion)}. ${RECOVERY_HINT}`,
    };
  }
  if (
    typeof manifest.entry !== "string"
    || !manifest.entry
    || manifest.entry.includes("/")
    || manifest.entry.includes("\\")
    || manifest.entry.includes("..")
    || manifest.entry.includes("\0")
  ) {
    return {
      ok: false,
      code: "manifest_invalid",
      reason: `Packaged Claude SDK manifest entry is invalid: ${String(manifest.entry)}. ${RECOVERY_HINT}`,
    };
  }
  if (typeof manifest.sha256 !== "string" || !SHA256_RE.test(manifest.sha256)) {
    return {
      ok: false,
      code: "manifest_invalid",
      reason: `Packaged Claude SDK manifest is missing a valid SHA-256 digest. ${RECOVERY_HINT}`,
    };
  }

  const entryPath = path.join(vendorDir, manifest.entry);
  const entryStat = lstatSafe(fsPort, entryPath);
  if (!entryStat || entryStat.isSymbolicLink?.() || !entryStat.isFile()) {
    return {
      ok: false,
      code: "bundle_missing",
      reason: `Packaged Claude SDK runtime module is missing at ${entryPath}. ${RECOVERY_HINT}`,
    };
  }

  const actualSha256 = sha256Normalized(fsPort.readFileSync(entryPath));
  if (actualSha256 !== manifest.sha256) {
    return {
      ok: false,
      code: "digest_mismatch",
      reason: `Packaged Claude SDK integrity check failed for ${entryPath}: expected sha256 ${manifest.sha256}, observed ${actualSha256}. ${RECOVERY_HINT}`,
    };
  }

  return {
    ok: true,
    entryPath,
    manifestPath,
    manifest,
  };
}

export function createPackagedSdkLoader({
  packageName = PINNED_SDK_PACKAGE,
  expectedVersion = PINNED_SDK_VERSION,
  minNodeVersion = MIN_NODE_VERSION,
  sdkHostDir = DEFAULT_SDK_HOST_DIR,
  fsPort = fs,
  importModule = (specifier) => import(specifier),
} = {}) {
  return async () => {
    const verified = verifyVendorSdkBundle({
      sdkHostDir,
      expectedPackage: packageName,
      expectedVersion,
      minNodeVersion,
      fsPort,
    });
    if (!verified.ok) {
      const error = new Error(verified.reason);
      error.sdkFailureCode = verified.code;
      throw error;
    }
    const mod = await importModule(pathToFileURL(verified.entryPath).href);
    return {
      module: mod,
      version: verified.manifest.version,
      digest: verified.manifest.sha256,
      entryPath: verified.entryPath,
    };
  };
}

export function defaultSdkLoader(
  packageName = PINNED_SDK_PACKAGE,
  options = {},
) {
  return createPackagedSdkLoader({
    packageName,
    expectedVersion: options.expectedVersion || PINNED_SDK_VERSION,
    minNodeVersion: options.minNodeVersion || MIN_NODE_VERSION,
    ...(options.sdkHostDir ? { sdkHostDir: options.sdkHostDir } : {}),
    ...(options.fsPort ? { fsPort: options.fsPort } : {}),
    ...(options.importModule ? { importModule: options.importModule } : {}),
  });
}
