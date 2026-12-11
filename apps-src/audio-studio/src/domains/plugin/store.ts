import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { renderPluginLane, type WamEvent } from './offline';

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).refine((s) => s !== '.' && s !== '..');
const resourceName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).refine((s) => s !== '.' && s !== '..');
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const allowedLicenses = ['MIT', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'ISC', 'Zlib', 'CC0-1.0'] as const;
const licenseSchema = z.enum(allowedLicenses);
const parameter = z.object({ id: identifier, name: z.string().min(1), unit: z.string().max(40).optional(), min: z.number().finite(), max: z.number().finite(), default: z.number().finite() }).strict().refine((p) => p.min <= p.default && p.default <= p.max);
export const descriptorSchema = z.object({
  id: identifier, version: identifier, name: z.string().min(1).max(200),
  kind: z.enum(['instrument', 'effect']), format: z.literal('wam2-single-processor'),
  processor: resourceName, processorName: identifier,
  parameters: z.array(parameter), state: z.record(z.string(), z.unknown()),
  determinism: z.enum(['deterministic', 'nondeterministic']).optional(),
  tailSec: z.number().finite().optional(),
  license: licenseSchema,
  componentLicenses: z.record(resourceName, z.array(licenseSchema).min(1)),
  files: z.record(resourceName, hash),
}).strict().superRefine((d, ctx) => {
  if (Object.hasOwn(d.files, 'descriptor.json')) ctx.addIssue({ code: 'custom', message: 'descriptor.json is reserved.' });
  if (!d.files[d.processor]) ctx.addIssue({ code: 'custom', message: 'Processor must be listed in files with a SHA-256.' });
  if (new Set(d.parameters.map((p) => p.id)).size !== d.parameters.length) ctx.addIssue({ code: 'custom', message: 'Parameter IDs must be unique.' });
  if (Object.keys(d.files).some((f) => f !== d.processor && !f.endsWith('.wasm') && !/^licen[cs]e(?:[._-].*)?$/i.test(f))) ctx.addIssue({ code: 'custom', message: 'Only one processor, optional WASM resources and license files are supported.' });
  for (const name of Object.keys(d.files)) if (!d.componentLicenses[name]) ctx.addIssue({ code: 'custom', message: `Missing component licenses for ${name}.` });
  for (const name of Object.keys(d.componentLicenses)) if (!d.files[name]) ctx.addIssue({ code: 'custom', message: `Component license references undeclared resource ${name}.` });
});
export type PluginDescriptor = z.infer<typeof descriptorSchema>;
export type PluginPin = { id: string; version: string; sha256: string };
const digest = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

// Pin all descriptor fields, including file hashes, with a stable key order.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
export function pinDescriptor(descriptor: PluginDescriptor): PluginPin {
  return { id: descriptor.id, version: descriptor.version, sha256: digest(canonical(descriptor)) };
}
function root(workspace: string) { return path.join(workspace, 'plugins'); }
function location(workspace: string, id: string, version: string) {
  identifier.parse(id); identifier.parse(version);
  return path.join(root(workspace), id, version);
}

async function readSource(source: string): Promise<{ descriptor: unknown; read: (name: string) => Promise<Uint8Array> }> {
  if (/^https?:\/\//i.test(source)) {
    const base = new URL(source);
    const get = async (url: URL) => {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`Plugin download failed (${response.status}): ${url}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > 16 * 1024 * 1024) throw new Error('Plugin resource exceeds 16 MiB.');
      return bytes;
    };
    const bytes = await get(base);
    return { descriptor: JSON.parse(new TextDecoder().decode(bytes)), read: async (name) => get(new URL(name, base)) };
  }
  const file = path.resolve(source);
  const directory = await fs.realpath(path.dirname(file));
  const read = async (name: string) => {
    const actual = await fs.realpath(path.join(directory, name));
    if (path.dirname(actual) !== directory) throw new Error('Plugin resources must be regular files next to the descriptor.');
    const stat = await fs.stat(actual);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Plugin resource must be a regular file no larger than 16 MiB.');
    return fs.readFile(actual);
  };
  return { descriptor: JSON.parse(await fs.readFile(file, 'utf8')), read };
}

/** Inspect textual notices even in binaries; declarations cannot prove stripped or undisclosed code is permissive. */
export function inspectLicenses(name: string, bytes: Uint8Array, declared: string[]) {
  const content = new TextDecoder().decode(bytes);
  const found = new Set<string>();
  for (const match of content.matchAll(/SPDX-License-Identifier\s*:\s*([^\r\n*]+)/gi)) {
    const value = match[1].trim().replace(/\s*-->\s*$/, '').trim();
    if (!(allowedLicenses as readonly string[]).includes(value)) throw new Error(`Disallowed or unknown SPDX license "${value}" in ${name}.`);
    found.add(value);
  }
  if (/Mozilla Public License|MPL[- ]2\.0|GNU (?:Affero |Lesser )?General Public License|\b(?:A?GPL|LGPL)[- ](?:2|3)/i.test(content)) {
    throw new Error(`Disallowed license notice in ${name}.`);
  }
  for (const value of found) if (!declared.includes(value)) throw new Error(`Undeclared SPDX license ${value} in ${name}.`);
  if (/^licen[cs]e(?:[._-].*)?$/i.test(name) && !found.size && !/permission is hereby granted, free of charge/i.test(content)) {
    throw new Error(`Unknown license text in ${name}; include an SPDX identifier.`);
  }
  if (/^licen[cs]e(?:[._-].*)?$/i.test(name) && /permission is hereby granted, free of charge/i.test(content) && !declared.includes('MIT')) throw new Error(`Undeclared MIT license in ${name}.`);
  return [...found];
}
function verifyResource(descriptor: PluginDescriptor, name: string, bytes: Uint8Array) {
  if (digest(bytes) !== descriptor.files[name]) throw new Error(`Plugin resource ${name} failed SHA-256 verification.`);
  inspectLicenses(name, bytes, descriptor.componentLicenses[name]);
}
export async function installPlugin(workspace: string, source: string) {
  const input = await readSource(source);
  const parsed = descriptorSchema.safeParse(input.descriptor);
  if (!parsed.success) throw new Error(`Plugin descriptor refused: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'descriptor'}: ${i.message}`).join('; ')}. Only the single-processor WAM subset and allowed SPDX licenses are supported.`);
  const candidate = parsed.data;
  const files = await Promise.all(Object.keys(candidate.files).map(async (name) => {
    const bytes = await input.read(name);
    verifyResource(candidate, name, bytes);
    return [name, bytes] as const;
  }));
  // Probe fresh processes with identical state and seed; mismatch is not a cacheable result.
  const resources = Object.fromEntries(files);
  const probeInput: [Float32Array, Float32Array] = [Float32Array.from({ length: 512 }, (_, i) => Math.sin(i * 0.1) * 0.25), new Float32Array(512).fill(0.1)];
  const events: WamEvent[] = candidate.kind === 'instrument' ? [{ frame: 0, type: 'wam-midi', data: { bytes: [0x90, 48, 100] } }, { frame: 384, type: 'wam-midi', data: { bytes: [0x80, 48, 0] } }] : [];
  const probe = () => renderPluginLane({ descriptor: candidate, resources, sampleRate: 48000, input: probeInput, events, state: candidate.state, seed: `install:${candidate.id}@${candidate.version}` }, 5000);
  const first = await probe(), second = await probe();
  const same = first.every((channel, i) => Buffer.from(channel.buffer, channel.byteOffset, channel.byteLength).equals(Buffer.from(second[i].buffer, second[i].byteOffset, second[i].byteLength)));
  const descriptor: PluginDescriptor = { ...candidate, determinism: same ? 'deterministic' : 'nondeterministic' };
  const pin = pinDescriptor(descriptor);
  const parent = path.join(root(workspace), descriptor.id);
  const target = location(workspace, descriptor.id, descriptor.version);
  await fs.mkdir(parent, { recursive: true });
  const temp = path.join(parent, `.install-${randomUUID()}`);
  await fs.mkdir(temp);
  try {
    await Promise.all(files.map(([name, bytes]) => fs.writeFile(path.join(temp, name), bytes, { flag: 'wx' })));
    await fs.writeFile(path.join(temp, 'descriptor.json'), `${JSON.stringify(descriptor, null, 2)}\n`, { flag: 'wx' });
    // Never replace an existing version: a pin must remain immutable.
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { recursive: true, force: true });
    throw error;
  }
  return { descriptor, pin };
}
export async function readPlugin(workspace: string, id: string, version: string) {
  const dir = location(workspace, id, version);
  const descriptor = descriptorSchema.parse(JSON.parse(await fs.readFile(path.join(dir, 'descriptor.json'), 'utf8')));
  if (descriptor.id !== id || descriptor.version !== version) throw new Error('Installed plugin identity mismatch.');
  for (const name of Object.keys(descriptor.files)) verifyResource(descriptor, name, await fs.readFile(path.join(dir, name)));
  return { descriptor, pin: pinDescriptor(descriptor) };
}
export async function loadPluginResources(workspace: string, pin: PluginPin) {
  const installed = await readPlugin(workspace, pin.id, pin.version);
  if (installed.pin.sha256 !== pin.sha256) throw new Error('Plugin pin does not match installed descriptor.');
  const dir = location(workspace, pin.id, pin.version);
  const resources: Record<string, Uint8Array> = {};
  for (const name of Object.keys(installed.descriptor.files)) {
    const bytes = await fs.readFile(path.join(dir, name));
    verifyResource(installed.descriptor, name, bytes);
    resources[name] = bytes;
  }
  return { ...installed, resources };
}
export function readPluginSync(workspace: string, pin: PluginPin) {
  const dir = location(workspace, pin.id, pin.version);
  const descriptor = descriptorSchema.parse(JSON.parse(readFileSync(path.join(dir, 'descriptor.json'), 'utf8')));
  const actual = pinDescriptor(descriptor);
  if (actual.id !== pin.id || actual.version !== pin.version || actual.sha256 !== pin.sha256) throw new Error('Plugin pin does not match installed descriptor.');
  for (const name of Object.keys(descriptor.files)) verifyResource(descriptor, name, readFileSync(path.join(dir, name)));
  return descriptor;
}
export async function listPlugins(workspace: string) {
  const ids = await fs.readdir(root(workspace), { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e; });
  const results = [];
  for (const id of ids.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))) {
    const versions = await fs.readdir(path.join(root(workspace), id.name), { withFileTypes: true });
    for (const version of versions.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))) results.push(await readPlugin(workspace, id.name, version.name));
  }
  return results.sort((a, b) => a.pin.id.localeCompare(b.pin.id) || a.pin.version.localeCompare(b.pin.version));
}
export async function removePlugin(workspace: string, id: string, version: string) {
  await readPlugin(workspace, id, version);
  await fs.rm(location(workspace, id, version), { recursive: true });
}
