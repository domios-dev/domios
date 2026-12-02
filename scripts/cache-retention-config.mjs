// Caller: scripts/cache-retention.mjs, scripts/cargo-build-gc.mjs, scripts/sccache-log.mjs, scripts/qa-residue-gc.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('./cache-retention.config.json', import.meta.url));

function readConfigFile(file, { required = false } = {}) {
  if (!fs.existsSync(file)) {
    if (required) throw new Error(`missing retention config: ${file}`);
    return null;
  }
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`unsafe symlinked retention config: ${file}`);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`invalid JSON in retention config ${file}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`invalid retention config object: ${file}`);
  }
  return parsed;
}

function validateNames(list, source) {
  if (!Array.isArray(list) || !list.every((name) => typeof name === 'string' && name.trim().length > 0)) {
    throw new Error(`invalid protectedDevInstances in ${source}`);
  }
  return list.map((name) => name.trim());
}

function positiveNumber(value, name) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) throw new Error(`invalid ${name}: ${value}`);
  return numeric;
}

function positiveInt(value, name) {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric < 1) throw new Error(`invalid ${name}: ${value}`);
  return numeric;
}

export function loadRetentionConfig({ configPath = DEFAULT_CONFIG_PATH, gateway = null, env = process.env } = {}) {
  const base = readConfigFile(configPath, { required: true });
  const names = new Set(validateNames(base.protectedDevInstances, configPath));
  let qaResidueTtlDays = positiveNumber(base.qaResidueTtlDays, 'qaResidueTtlDays');
  let incrementalIdleHours = positiveNumber(base.incrementalIdleHours, 'incrementalIdleHours');
  let incrementalMaxVariants = positiveInt(base.incrementalMaxVariants, 'incrementalMaxVariants');
  let sccacheLogMaxMb = positiveNumber(base.sccacheLogMaxMb, 'sccacheLogMaxMb');

  if (gateway) {
    const localPath = path.join(gateway, 'cache-retention.config.json');
    const local = readConfigFile(localPath, { required: false });
    if (local) {
      if (local.protectedDevInstances !== undefined) {
        for (const name of validateNames(local.protectedDevInstances, localPath)) names.add(name);
      }
      if (local.qaResidueTtlDays !== undefined) qaResidueTtlDays = positiveNumber(local.qaResidueTtlDays, 'qaResidueTtlDays');
      if (local.incrementalIdleHours !== undefined) incrementalIdleHours = positiveNumber(local.incrementalIdleHours, 'incrementalIdleHours');
      if (local.incrementalMaxVariants !== undefined) incrementalMaxVariants = positiveInt(local.incrementalMaxVariants, 'incrementalMaxVariants');
      if (local.sccacheLogMaxMb !== undefined) sccacheLogMaxMb = positiveNumber(local.sccacheLogMaxMb, 'sccacheLogMaxMb');
    }
  }

  if (env.CODETERM_PROTECTED_DEV_INSTANCES) {
    for (const part of env.CODETERM_PROTECTED_DEV_INSTANCES.split(',')) {
      const trimmed = part.trim();
      if (trimmed) names.add(trimmed);
    }
  }
  if (env.CODETERM_QA_RESIDUE_TTL_DAYS !== undefined && env.CODETERM_QA_RESIDUE_TTL_DAYS !== '') {
    qaResidueTtlDays = positiveNumber(env.CODETERM_QA_RESIDUE_TTL_DAYS, 'CODETERM_QA_RESIDUE_TTL_DAYS');
  }
  if (env.CODETERM_INCREMENTAL_IDLE_HOURS !== undefined && env.CODETERM_INCREMENTAL_IDLE_HOURS !== '') {
    incrementalIdleHours = positiveNumber(env.CODETERM_INCREMENTAL_IDLE_HOURS, 'CODETERM_INCREMENTAL_IDLE_HOURS');
  }
  if (env.CODETERM_INCREMENTAL_MAX_VARIANTS !== undefined && env.CODETERM_INCREMENTAL_MAX_VARIANTS !== '') {
    incrementalMaxVariants = positiveInt(env.CODETERM_INCREMENTAL_MAX_VARIANTS, 'CODETERM_INCREMENTAL_MAX_VARIANTS');
  }
  if (env.CODETERM_SCCACHE_LOG_MAX_MB !== undefined && env.CODETERM_SCCACHE_LOG_MAX_MB !== '') {
    sccacheLogMaxMb = positiveNumber(env.CODETERM_SCCACHE_LOG_MAX_MB, 'CODETERM_SCCACHE_LOG_MAX_MB');
  }

  return {
    protectedDevInstances: [...names],
    qaResidueTtlDays,
    incrementalIdleHours,
    incrementalMaxVariants,
    sccacheLogMaxMb,
  };
}
