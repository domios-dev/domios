#!/usr/bin/env node
import { RELEASE_REF } from './release-version.mjs';
import {bashInterpreter} from './bash-interpreter.mjs';
import { writeLegacyRefusals } from './legacy-updater-refusal.mjs';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEADLESS_TARGETS, headlessAssetNames } from './headless-release-package.mjs';
import { verifyHeadlessAssets, verifyHeadlessMetadata } from './release-headless-assets.mjs';
import { promotionPlan, verifyAssetDigests } from './release-asset-inventory.mjs';
import { sourceRepository } from './source-repository.mjs';
import { loadPublicKey, verifyManifestMetadata } from './verify-updater-manifest.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PLATFORMS = Object.keys(HEADLESS_TARGETS).sort();
function identity(tag, platform, sourceSha) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || !PLATFORMS.includes(platform) || !/^[a-f0-9]{40}$/.test(sourceSha)) {
    throw new Error('invalid dry-run evidence identity');
  }
}
async function regularSize(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || !info.size) throw new Error('missing regular evidence file: ' + file);
  return info.size;
}
async function regular(file) {
  await regularSize(file);
  return readFile(file);
}
async function fingerprint(file) {
  const size = await regularSize(file);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return { size, sha256: hash.digest('hex') };
}
function evidenceNames(tag, platform) {
  const version = tag.slice(1);
  const arm = platform.endsWith('aarch64');
  const updater = platform.startsWith('darwin-')
    ? [{ source: `Domios_${version}_${arm ? 'aarch64' : 'x64'}.app.tar.gz`, name: `Domios_${arm ? 'aarch64' : 'x64'}.app.tar.gz` }]
    : platform.startsWith('windows-') ? [`Domios_${version}_${arm ? 'arm64' : 'x64'}-setup.exe`]
      : [`Domios_${version}_${arm ? 'aarch64' : 'amd64'}.AppImage`, `Domios_${version}_${arm ? 'arm64' : 'amd64'}.deb`];
  const payloads = updater.map(entry => typeof entry === 'string' ? { source: entry, name: entry } : entry);
  const fragments = payloads.map((_, index) => `updater-${platform}${index ? '-deb' : ''}.json`);
  const headless = headlessAssetNames(tag, platform);
  const installers = platform.startsWith('darwin-') ? [`Domios_${version}_${arm ? 'aarch64' : 'x64'}.dmg`] : [];
  return { payloads, fragments, installers, headless: [headless.archive, headless.checksum, headless.manifest] };
}
function single(all, name, platform) {
  const matches = all.filter(file => path.basename(file) === name);
  if (matches.length !== 1) throw new Error(`expected one ${platform} artifact ${name}; found ${matches.length}`);
  return matches[0];
}
async function files(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await files(full));
    else if (entry.isFile()) result.push(full);
  }
  return result;
}
function invoke(script, args) {
  execFileSync(process.execPath, [path.join(root, 'scripts', script), ...args], { cwd: root, stdio: 'inherit' });
}
const STORE_BASE_MS = 20 * 60_000;
const STORE_FLOOR_BYTES_PER_SECOND = 128 * 1024;
const PLATFORM_EVIDENCE_BYTES = 256 * 1024 * 1024;
export function storeTimeoutMs(bytes = 0) {
  return STORE_BASE_MS + Math.ceil(bytes / STORE_FLOOR_BYTES_PER_SECOND) * 1000;
}
const execAsync = promisify(execFile);
async function runStoreAsync(verb, key, destination, timeout) {
  let result;
  try { result = await execAsync(bashInterpreter(), ['scripts/ci-artifact.sh', verb, key, destination.replaceAll('\\', '/')],
    { cwd: root, timeout, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) {
    if (error.killed && error.signal === 'SIGTERM') error.code = 'ETIMEDOUT';
    throw error;
  }
  const { stdout, stderr } = result;
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
}
export async function storeAsync(verb, key, destination, { bytes = 0, run = runStoreAsync, log = console.warn } = {}) {
  const timeout = storeTimeoutMs(bytes);
  for (let attempt = 1; ; attempt++) {
    try { return await run(verb, key, destination, timeout); } catch (error) {
      if (error?.code !== 'ETIMEDOUT' || attempt > 1) throw error;
      log(`::warning::ci-artifact ${verb} ${key} timed out; retrying once`);
    }
  }
}
function runStore(verb, key, destination, timeout) {
  const bash = bashInterpreter();
  execFileSync(bash, ['scripts/ci-artifact.sh', verb, key, destination.replaceAll('\\', '/')],
    { cwd: root, stdio: 'inherit', timeout });
}
// Only a transfer deadline is retried, once; a store error the transport reports fails at once.
export function store(verb, key, destination, { bytes = 0, run = runStore, now = Date.now, log = console.warn } = {}) {
  const timeout = storeTimeoutMs(bytes);
  for (let attempt = 1; ; attempt++) {
    const started = now();
    try { return run(verb, key, destination, timeout); } catch (error) {
      if (error?.code !== 'ETIMEDOUT' || attempt > 1) throw error;
      log(`::warning::ci-artifact ${verb} ${key} (${bytes} bytes) timed out after ${Math.round((now() - started) / 1000)}s; retrying once`);
    }
  }
}
function verify(manifest, directory, version, platforms, pubkey) {
  invoke('verify-updater-manifest.mjs', ['--manifest', manifest, '--local', directory,
    '--require-version', version, ...platforms.flatMap(platform => ['--require-platform', platform]),
    ...(pubkey ? ['--pubkey', pubkey] : [])]);
}

export async function capture({ tag, platform, sourceSha, artifactDirectory, headlessDirectory, outputDirectory, pubkey }) {
  identity(tag, platform, sourceSha);
  const version = tag.slice(1);
  const all = await files(artifactDirectory);
  const expected = evidenceNames(tag, platform);
  const sources = [
    ...expected.installers.map(name => ({ name, source: single(all, name, platform) })),
    ...expected.headless.map(name => ({ name, source: path.join(headlessDirectory, name) })),
  ];
  await mkdir(outputDirectory, { recursive: true });
  if ((await readdir(outputDirectory)).length) throw new Error('dry-run capture output must be empty');
  const names = [];
  for (const [index, { source: pattern, name }] of expected.payloads.entries()) {
    const source = single(all, pattern, platform);
    await regularSize(source);
    const signature = (await regular(source + '.sig')).toString('utf8').trim();
    await copyFile(source, path.join(outputDirectory, name));
    const fragment = expected.fragments[index];
    await writeFile(path.join(outputDirectory, fragment), JSON.stringify({ version, notes: `Domios ${version}`,
      pub_date: new Date().toISOString(), platforms: { [platform]: {
        url: `https://github.com/domios-dev/domios/releases/download/${tag}/${name}`, signature, ...await fingerprint(source),
      } } }));
    verify(path.join(outputDirectory, fragment), outputDirectory, version, [platform], pubkey);
    names.push(name, fragment);
  }
  for (const { name, source } of sources) {
    await regularSize(source);
    await copyFile(source, path.join(outputDirectory, name));
    names.push(name);
  }
  await verifyHeadlessAssets({ tag, platform, directory: outputDirectory, sourceSha });
  const inventory = [];
  for (const name of names.sort()) inventory.push({ name, ...await fingerprint(path.join(outputDirectory, name)) });
  const receipt = { schema: 1, tag, platform, source_sha: sourceSha, files: inventory };
  await writeFile(path.join(outputDirectory, 'dry-run-evidence.json'), JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

export function parseSources(text, runId) {
  const prefix = platformEvidencePrefix(runId);
  const locations = new Map();
  for (const line of text.split('\n').filter(Boolean)) {
    const [key, location] = line.split('\t');
    if (key.startsWith(prefix) && location) locations.set(key.slice(prefix.length), location);
  }
  return locations;
}

export function retention(locations, platform, files) {
  const rows = files.map(file => ({ ...file, location: locations.get(`${platform}/${file.name}`) ?? null }));
  const viaArtifact = rows.some(row => row.location?.startsWith('run-artifact:'));
  return { retained_via: viaArtifact ? 'ci-artifact' : 'private-store', files: rows };
}

export async function aggregate({ tag, sourceSha, inputDirectory, outputDirectory, pubkey, locations = new Map() }) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'domios-local-manifest-'));
  try {
    const main = path.join(scratch, 'main');
    const deb = path.join(scratch, 'deb');
    const payloads = path.join(scratch, 'payloads');
    await Promise.all([mkdir(main), mkdir(deb), mkdir(payloads)]);
    const evidence = [];
    const artifactNames = new Set();
    for (const platform of PLATFORMS) {
      identity(tag, platform, sourceSha);
      const directory = path.join(inputDirectory, platform);
      const receipt = JSON.parse((await regular(path.join(directory, 'dry-run-evidence.json'))).toString('utf8'));
      if (receipt.schema !== 1 || receipt.tag !== tag || receipt.platform !== platform || receipt.source_sha !== sourceSha ||
          !Array.isArray(receipt.files)) throw new Error('foreign dry-run platform receipt: ' + platform);
      const expected = evidenceNames(tag, platform);
      const payloadNames = new Set(expected.payloads.map(entry => entry.name));
      const seen = new Set();
      for (const file of receipt.files) {
        if (!/^[A-Za-z0-9_.-]+$/.test(file.name) || file.name.includes('..') || seen.has(file.name)) throw new Error('unsafe/duplicate evidence path');
        seen.add(file.name);
        const actual = await fingerprint(path.join(directory, file.name));
        if (file.size !== actual.size || file.sha256 !== actual.sha256) throw new Error('dry-run evidence digest mismatch: ' + file.name);
        if (expected.fragments.includes(file.name)) {
          const bytes = await regular(path.join(directory, file.name));
          const fragment = JSON.parse(bytes.toString('utf8'));
          if (fragment.version !== tag.slice(1) || JSON.stringify(Object.keys(fragment.platforms ?? {})) !== JSON.stringify([platform])) {
            throw new Error('foreign updater fragment: ' + file.name);
          }
          await writeFile(path.join(file.name.endsWith('-deb.json') ? deb : main, file.name), bytes);
        } else {
          if (artifactNames.has(file.name)) throw new Error('duplicate cross-platform artifact basename');
          artifactNames.add(file.name);
          if (payloadNames.has(file.name)) await copyFile(path.join(directory, file.name), path.join(payloads, file.name));
        }
      }
      const required = [...payloadNames, ...expected.fragments, ...expected.installers, ...expected.headless].sort();
      if (JSON.stringify([...seen].sort()) !== JSON.stringify(required)) throw new Error('incomplete platform evidence: ' + platform);
      const actualNames = (await readdir(directory)).sort();
      if (JSON.stringify(actualNames) !== JSON.stringify(['dry-run-evidence.json', ...seen].sort())) throw new Error('unlisted dry-run evidence files');
      await verifyHeadlessAssets({ tag, platform, directory, sourceSha });
      evidence.push({ ...receipt, ...retention(locations, platform, [...receipt.files, { name: 'dry-run-evidence.json' }]) });
    }
    const latest = path.join(scratch, 'domios-latest.json');
    const latestDeb = path.join(scratch, 'domios-latest-deb.json');
    invoke('merge-latest-json.js', ['--in', main, '--out', latest]);
    invoke('merge-latest-json.js', ['--in', deb, '--out', latestDeb]);
    verify(latest, payloads, tag.slice(1), PLATFORMS, pubkey);
    verify(latestDeb, payloads, tag.slice(1), ['linux-aarch64', 'linux-x86_64'], pubkey);
    await mkdir(outputDirectory, { recursive: true });
    await copyFile(latest, path.join(outputDirectory, 'domios-latest.json'));
    await copyFile(latestDeb, path.join(outputDirectory, 'domios-latest-deb.json'));
    writeLegacyRefusals(outputDirectory);
    const retainedVia = evidence.some(entry => entry.retained_via === 'ci-artifact') ? 'ci-artifact' : 'private-store';
    const manifests = Object.fromEntries(await Promise.all(['domios-latest.json', 'domios-latest-deb.json'].map(async name =>
      [name, JSON.parse(await readFile(path.join(outputDirectory, name), 'utf8'))])));
    const result = { manifests, schema: 1, mode: 'local_dry_run', tag, source_sha: sourceSha, platforms: PLATFORMS, retained_via: retainedVia, evidence };
    await writeFile(path.join(outputDirectory, 'manifest-local-verification.json'), JSON.stringify(result, null, 2) + '\n');
    return result;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

function platformEvidencePrefix(runId) {
  return `${runId}/release-dry-run/`;
}

export async function fetchPlatformEvidence(runId, inputDirectory, fetch = storeAsync) {
  await Promise.all(PLATFORMS.map(platform =>
    fetch('get-prefix', `${platformEvidencePrefix(runId)}${platform}/`, path.join(inputDirectory, platform), { bytes: PLATFORM_EVIDENCE_BYTES })));
}

export async function fetchAndAggregate({ tag, sourceSha, runId, inputDirectory, outputDirectory, fetch = storeAsync }) {
  if (!/^[1-9]\d*$/.test(String(runId))) throw new Error('invalid CI evidence run ID');
  const sources = path.join(await mkdtemp(path.join(os.tmpdir(), 'dry-run-sources-')), 'sources.tsv');
  await writeFile(sources, '');
  process.env.CI_ARTIFACT_SOURCES = sources;
  await fetchPlatformEvidence(runId, inputDirectory, fetch);
  return aggregate({ tag, sourceSha, inputDirectory, outputDirectory, locations: parseSources(await readFile(sources, 'utf8'), runId) });
}

function sha256Buffer(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function downloadDraftAsset({ repository, assetId, env }) {
  const { stdout } = await execAsync('gh', [
    'api', '-H', 'Accept: application/octet-stream', `repos/${repository}/releases/assets/${assetId}`,
  ], { env, encoding: 'buffer', timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

async function listDraftAssets(repository, draftId, env, run) {
  const raw = await run(['api', '--paginate', '--jq', '.[] | tojson',
    `repos/${repository}/releases/${draftId}/assets?per_page=100`], env);
  const assets = raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const byName = new Map();
  for (const asset of assets) {
    if (byName.has(asset.name)) throw new Error(`${repository} draft has duplicate asset ${asset.name}`);
    byName.set(asset.name, asset);
  }
  return { assets, byName };
}

function assertVerifiedAssetDigest(asset, bytes, repository) {
  if (!asset || asset.state !== 'uploaded' || !/^sha256:[a-f0-9]{64}$/.test(asset.digest ?? '')) {
    throw new Error(`${repository} metadata asset ${asset?.name ?? '<missing>'} has no uploaded sha256 digest`);
  }
  const actual = sha256Buffer(bytes);
  if (bytes.length !== asset.size || asset.digest !== `sha256:${actual}`) {
    throw new Error(`${repository} metadata asset ${asset.name} digest or size mismatch on download`);
  }
  return actual;
}

// Assembles and verifies consolidated updater manifests directly from the hidden qualification
// draft's tiny metadata assets and GitHub server-computed API digests, without downloading payloads.
export async function aggregateFromDraft({
  tag,
  sourceSha,
  runId,
  outputDirectory,
  pubkey,
  repository = sourceRepository(),
  mirrorRepository = null,
  env = process.env,
  run,
  download = downloadDraftAsset,
}) {
  if (!/^[1-9]\d*$/.test(String(runId))) throw new Error('invalid CI evidence run ID');
  identity(tag, PLATFORMS[0], sourceSha);
  const { admitDraft, gh, qualificationTag, readDraft } = await import('./release-qualification-draft.mjs');
  const execGh = run ?? gh;
  const sourceEnv = env;
  const draft = await readDraft(qualificationTag(tag, runId), repository, sourceEnv, execGh)
    ?? await readDraft(tag, repository, sourceEnv, execGh);
  const draftId = admitDraft(draft, tag, sourceSha, runId, repository);
  const { assets: sourceAssets, byName: sourceByName } = await listDraftAssets(repository, draftId, sourceEnv, execGh);
  const fetchMeta = async name => {
    const asset = sourceByName.get(name);
    if (!asset) throw new Error(`${repository} draft is missing required metadata asset ${name}`);
    const bytes = await download({ repository, assetId: asset.id, name, env: sourceEnv });
    assertVerifiedAssetDigest(asset, bytes, repository);
    return { asset, bytes };
  };

  let mirrorAssets = null;
  let mirrorByName = null;
  if (mirrorRepository) {
    const mirrorToken = env.MIRROR_TOKEN;
    if (!mirrorToken) throw new Error(`missing MIRROR_TOKEN for ${mirrorRepository}`);
    const mirrorEnv = { ...env, GH_TOKEN: mirrorToken };
    const mirrorDraft = await readDraft(qualificationTag(tag, runId), mirrorRepository, mirrorEnv, execGh)
      ?? await readDraft(tag, mirrorRepository, mirrorEnv, execGh);
    const mirrorDraftId = admitDraft(mirrorDraft, tag, sourceSha, runId, mirrorRepository);
    const listed = await listDraftAssets(mirrorRepository, mirrorDraftId, mirrorEnv, execGh);
    mirrorAssets = listed.assets;
    mirrorByName = listed.byName;
  }

  const version = tag.slice(1);
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'domios-draft-manifest-'));
  try {
    const main = path.join(scratch, 'main');
    const deb = path.join(scratch, 'deb');
    await Promise.all([mkdir(main), mkdir(deb)]);

    const receiptRows = await Promise.all(PLATFORMS.map(async platform => {
      identity(tag, platform, sourceSha);
      const qualName = `qualification-${platform}.json`;
      const { asset: qualAsset, bytes } = await fetchMeta(qualName);
      const receipt = JSON.parse(bytes.toString('utf8'));
      if (receipt.schema !== 1 || receipt.tag !== tag || receipt.platform !== platform ||
          receipt.source_sha !== sourceSha || !Array.isArray(receipt.files)) {
        throw new Error('foreign dry-run platform receipt: ' + platform);
      }
      return { platform, qualName, qualAsset, receipt };
    }));

    const expectedSourceAssets = new Set();
    const artifactNames = new Set();
    const payloadReceipts = new Map();
    const evidence = [];

    for (const { platform, qualName, qualAsset, receipt } of receiptRows) {
      expectedSourceAssets.add(qualName);
      const expected = evidenceNames(tag, platform);
      const payloadNames = new Set(expected.payloads.map(entry => entry.name));
      const seen = new Set();
      const byFileName = new Map();
      for (const file of receipt.files) {
        if (!/^[A-Za-z0-9_.-]+$/.test(file.name) || file.name.includes('..') || seen.has(file.name)) {
          throw new Error('unsafe/duplicate evidence path');
        }
        seen.add(file.name);
        byFileName.set(file.name, file);
        expectedSourceAssets.add(file.name);
        if (!expected.fragments.includes(file.name)) {
          if (artifactNames.has(file.name)) throw new Error('duplicate cross-platform artifact basename');
          artifactNames.add(file.name);
        }
      }
      const required = [...payloadNames, ...expected.fragments, ...expected.installers, ...expected.headless].sort();
      if (JSON.stringify([...seen].sort()) !== JSON.stringify(required)) {
        throw new Error('incomplete platform evidence: ' + platform);
      }

      // Prove every uploaded payload, installer, headless archive and metadata file matches its receipt digest.
      verifyAssetDigests(receipt.files, sourceAssets, repository);

      if (mirrorAssets) {
        const mirrorNames = new Set(promotionPlan(receipt).mirror);
        verifyAssetDigests(receipt.files.filter(file => mirrorNames.has(file.name)), mirrorAssets, mirrorRepository);
        const mirrorQual = mirrorByName.get(qualName);
        if (!mirrorQual || mirrorQual.state !== 'uploaded' || mirrorQual.digest !== qualAsset.digest || mirrorQual.size !== qualAsset.size) {
          throw new Error(`${mirrorRepository} draft qualification receipt mismatch: ${qualName}`);
        }
      }

      const [archiveName, checksumName, manifestName] = expected.headless;
      const [checksumMeta, manifestMeta, ...fragmentMetas] = await Promise.all([
        fetchMeta(checksumName),
        fetchMeta(manifestName),
        ...expected.fragments.map(name => fetchMeta(name)),
      ]);
      verifyHeadlessMetadata({
        tag,
        platform,
        sourceSha,
        archiveSha256: byFileName.get(archiveName).sha256,
        checksum: checksumMeta.bytes.toString('utf8'),
        manifestBytes: manifestMeta.bytes,
      });

      for (const [index, fragmentName] of expected.fragments.entries()) {
        const { bytes } = fragmentMetas[index];
        const fragment = JSON.parse(bytes.toString('utf8'));
        if (fragment.version !== version || JSON.stringify(Object.keys(fragment.platforms ?? {})) !== JSON.stringify([platform])) {
          throw new Error('foreign updater fragment: ' + fragmentName);
        }
        const entry = fragment.platforms[platform];
        const payloadName = expected.payloads[index].name;
        const payloadFile = byFileName.get(payloadName);
        const expectedUrl = `https://github.com/domios-dev/domios/releases/download/${tag}/${payloadName}`;
        if (entry?.url !== expectedUrl || entry?.sha256 !== payloadFile.sha256 || entry?.size !== payloadFile.size) {
          throw new Error(`updater fragment digest/url mismatch: ${fragmentName}`);
        }
        payloadReceipts.set(payloadName, payloadFile);
        await writeFile(path.join(fragmentName.endsWith('-deb.json') ? deb : main, fragmentName), bytes);
      }

      evidence.push({
        ...receipt,
        retained_via: 'qualification-draft',
        files: [
          ...receipt.files.map(file => ({ ...file, location: `github-draft:${repository}#${draftId}/${file.name}` })),
          { name: 'dry-run-evidence.json', location: `github-draft:${repository}#${draftId}/${qualName}` },
        ],
      });
    }

    const retryPublicationAssets = new Set([
      'domios-latest.json', 'domios-latest-deb.json',
      'latest.json', 'latest-deb.json', 'latest-rpm.json',
      'SHA256SUMS.txt', 'release-admission.json',
      'manifest-verification.json', 'deb-manifest-verification.json', 'issue-closure-boundary.json',
    ]);
    const unexpected = sourceAssets.map(asset => asset.name).filter(name =>
      !expectedSourceAssets.has(name) && !(draft.tagName === tag && retryPublicationAssets.has(name)));
    if (unexpected.length) throw new Error(`unlisted qualification draft assets: ${unexpected.sort().join(', ')}`);

    const latestPath = path.join(scratch, 'domios-latest.json');
    const latestDebPath = path.join(scratch, 'domios-latest-deb.json');
    invoke('merge-latest-json.js', ['--in', main, '--out', latestPath]);
    invoke('merge-latest-json.js', ['--in', deb, '--out', latestDebPath]);

    const key = await loadPublicKey({ pubkey });
    const latest = JSON.parse(await readFile(latestPath, 'utf8'));
    const latestDeb = JSON.parse(await readFile(latestDebPath, 'utf8'));
    verifyManifestMetadata({ manifest: latest, requiredPlatforms: PLATFORMS, requireVersion: version, key });
    verifyManifestMetadata({ manifest: latestDeb, requiredPlatforms: ['linux-aarch64', 'linux-x86_64'], requireVersion: version, key });
    for (const manifest of [latest, latestDeb]) {
      for (const entry of Object.values(manifest.platforms)) {
        const name = path.posix.basename(new URL(entry.url).pathname);
        const file = payloadReceipts.get(name);
        if (!file || entry.sha256 !== file.sha256 || entry.size !== file.size) {
          throw new Error(`consolidated manifest asset mismatch: ${name}`);
        }
      }
    }

    await mkdir(outputDirectory, { recursive: true });
    await copyFile(latestPath, path.join(outputDirectory, 'domios-latest.json'));
    await copyFile(latestDebPath, path.join(outputDirectory, 'domios-latest-deb.json'));
    writeLegacyRefusals(outputDirectory);
    const result = {
      manifests: { 'domios-latest.json': latest, 'domios-latest-deb.json': latestDeb },
      schema: 1,
      mode: 'local_dry_run',
      verification_mode: 'draft_metadata',
      tag,
      source_sha: sourceSha,
      run_id: String(runId),
      platforms: PLATFORMS,
      retained_via: 'qualification-draft',
      evidence,
    };
    await writeFile(path.join(outputDirectory, 'manifest-local-verification.json'), JSON.stringify(result, null, 2) + '\n');
    return result;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [verb, tag, sourceSha, runId, ...args] = process.argv.slice(2);
  try {
    if (!/^[1-9]\d*$/.test(runId)) throw new Error('invalid CI evidence run ID');
    if (verb === 'capture') {
      const [platform, artifactDirectory, headlessDirectory, outputDirectory] = args;
      const receipt = await capture({ tag, sourceSha, platform, artifactDirectory, headlessDirectory, outputDirectory });
      if (process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === RELEASE_REF) {
        const { uploadDraft, qualificationRepositories, requireQualificationPush } = await import('./release-qualification-draft.mjs');
        requireQualificationPush(tag, sourceSha, runId);
        await qualificationRepositories((repository, env) => uploadDraft({ tag, sourceSha, runId, directory: outputDirectory, receipt, repository, env }));
      } else {
        const stored = (await readdir(outputDirectory)).sort((left, right) =>
          Number(left === 'dry-run-evidence.json') - Number(right === 'dry-run-evidence.json'));
        for (const file of stored) {
          const local = path.join(outputDirectory, file);
          store('put', `${platformEvidencePrefix(runId)}${platform}/${file}`, local, { bytes: (await lstat(local)).size });
        }
      }
    } else if (verb === 'aggregate') {
      const [inputDirectory, outputDirectory] = args;
      await fetchAndAggregate({ tag, sourceSha, runId, inputDirectory, outputDirectory });
    } else if (verb === 'aggregate-draft') {
      const [outputDirectory] = args;
      const mirrorRepository = process.env.MIRROR_TOKEN ? 'rollacode/codeterm-releases' : null;
      await aggregateFromDraft({ tag, sourceSha, runId, outputDirectory, mirrorRepository });
    } else throw new Error('unknown dry-run manifest operation');
  } catch (error) { console.error('local dry-run manifest refused: ' + error.message); process.exitCode = 1; }
}
