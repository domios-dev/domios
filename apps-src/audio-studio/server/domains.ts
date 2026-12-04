import { Hono } from 'hono';
import type { DomainModule, OpHandler, ServerContext } from '../src/shared/contract';

import analysis from '../src/domains/analysis/server';
import arrange from '../src/domains/arrange/server';
import essence from '../src/domains/essence/server';
import library from '../src/domains/library/server';
import perception from '../src/domains/perception/server';
import plugin from '../src/domains/plugin/server';
import render from '../src/domains/render/server';
import review from '../src/domains/review/server';
import sequencer from '../src/domains/sequencer/server';
import synth from '../src/domains/synth/server';

// Keep server domain registration explicit so the same entry works under tsx and in the bundle.
const domainModules: DomainModule[] = [analysis, arrange, essence, library, perception, plugin, render, review, sequencer, synth];

export function discoverDomainModules(): DomainModule[] {
  return [...domainModules];
}

export async function mountDomains(
  api: Hono,
  ctx: ServerContext,
  modules: DomainModule[] = discoverDomainModules(),
): Promise<{ handlers: Map<string, OpHandler<any>>; loadedIds: string[] }> {
  const handlers = new Map<string, OpHandler<any>>();
  const ownerByOp = new Map<string, string>();
  const loadedIds: string[] = [];

  for (const mod of modules) {
    if (mod.ops) {
      for (const [opName, handler] of Object.entries(mod.ops)) {
        const existingOwner = ownerByOp.get(opName);
        if (existingOwner) {
          throw new Error(
            `Duplicate op "${opName}" registered by domain "${mod.id}" (already owned by "${existingOwner}").`,
          );
        }
        ownerByOp.set(opName, mod.id);
        handlers.set(opName, handler);
      }
    }
    loadedIds.push(mod.id);
  }

  for (const mod of modules) {
    if (mod.init) {
      await mod.init(ctx);
    }
  }

  for (const mod of modules) {
    if (mod.routes) {
      mod.routes(api, ctx);
    }
  }

  return { handlers, loadedIds };
}
