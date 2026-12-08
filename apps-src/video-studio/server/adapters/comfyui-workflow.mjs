import fsp from 'node:fs/promises';
import { HttpError, resolveContainedPath } from '../projects.mjs';
import { createGenerationTransport } from './transport.mjs';

/**
 * Generic, model-agnostic ComfyUI workflow adapter.
 * Translates declared EngineAdapterManifest inputs & parameters into a workflow
 * prompt graph via `transport.fieldMappings`, and delegates submit/poll/cancel
 * through the unified GenerationTransport interface (local | http | mesh | handle).
 */

/**
 * Applies `fieldMappings` (e.g. `{ "inputs.ref": ["12", "inputs", "image"], "params.steps": ["3", "inputs", "steps"] }`)
 * onto a cloned ComfyUI workflow template graph.
 */
export function buildComfyWorkflowPrompt(workflowTemplate, { inputs = {}, params = {}, fieldMappings = {} } = {}) {
  const prompt = structuredClone(workflowTemplate || {});

  const setNestedPath = (root, pathParts, value) => {
    if (!Array.isArray(pathParts) || pathParts.length === 0) return;
    let cursor = root;
    for (let i = 0; i < pathParts.length - 1; i++) {
      const seg = String(pathParts[i]);
      if (cursor[seg] === undefined || typeof cursor[seg] !== 'object' || cursor[seg] === null) {
        cursor[seg] = {};
      }
      cursor = cursor[seg];
    }
    cursor[String(pathParts[pathParts.length - 1])] = value;
  };

  for (const [sourceKey, targetPath] of Object.entries(fieldMappings || {})) {
    const parts = Array.isArray(targetPath)
      ? targetPath
      : typeof targetPath === 'string'
        ? targetPath.split('.')
        : null;
    if (!parts) continue;

    if (sourceKey.startsWith('inputs.')) {
      const slotId = sourceKey.slice('inputs.'.length);
      if (slotId in inputs && inputs[slotId] !== undefined) {
        setNestedPath(prompt, parts, inputs[slotId]);
      }
    } else if (sourceKey.startsWith('params.')) {
      const paramId = sourceKey.slice('params.'.length);
      if (paramId in params && params[paramId] !== undefined) {
        setNestedPath(prompt, parts, params[paramId]);
      }
    }
  }

  return prompt;
}

export function createComfyUiWorkflowAdapter({
  fetchImpl = globalThis.fetch,
  resolveMeshUrl = null,
  peerMap = null,
  workspaceDir = process.cwd(),
  transport: defaultTransport = null,
} = {}) {
  const resolveTransport = (node, transportOverride) =>
    transportOverride ||
    defaultTransport ||
    createGenerationTransport(node || {}, { fetchImpl, resolveMeshUrl, peerMap });

  return {
    kind: 'comfyui-workflow',

    async loadTemplate(manifest) {
      const rel = manifest?.transport?.workflowTemplatePath;
      if (!rel) return {};
      let abs;
      try {
        abs = await resolveContainedPath(workspaceDir, rel);
      } catch (err) {
        if (err instanceof HttpError) {
          throw new HttpError(
            403,
            `workflowTemplatePath '${rel}' escapes workspace root`,
            'path_outside_workspace',
          );
        }
        throw err;
      }
      const text = await fsp.readFile(abs, 'utf8');
      return JSON.parse(text);
    },

    async submit({
      manifest,
      node,
      transport,
      inputs = {},
      params = {},
      workflowTemplate = null,
      clientId = 'video-studio',
    }) {
      const activeTransport = resolveTransport(node, transport);

      // Apply parameter defaults from manifest
      const resolvedParams = {};
      for (const p of manifest?.parameters || []) {
        resolvedParams[p.id] = p.id in params ? params[p.id] : p.default;
      }
      for (const [k, v] of Object.entries(params)) {
        if (!(k in resolvedParams)) resolvedParams[k] = v;
      }

      let template = workflowTemplate;
      if (template === null || template === undefined) {
        try {
          template = await this.loadTemplate(manifest);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          template = {};
        }
      }
      const promptGraph = buildComfyWorkflowPrompt(template, {
        inputs,
        params: resolvedParams,
        fieldMappings: manifest?.transport?.fieldMappings || {},
      });

      const submitPath = manifest?.transport?.submitPath || '/prompt';
      const res = await activeTransport.submit({
        submitPath,
        body: { prompt: promptGraph, client_id: clientId },
      });

      if (!res.ok) return res;
      return {
        ...res,
        promptGraph,
      };
    },

    async poll({ manifest, node, transport, remoteJobId }) {
      const activeTransport = resolveTransport(node, transport);
      const statusPath = manifest?.transport?.statusPath || '/history/{id}';
      return activeTransport.poll(remoteJobId, {
        statusPath,
        responseFormat: 'comfyui',
      });
    },

    async cancel({ manifest, node, transport, remoteJobId }) {
      const activeTransport = resolveTransport(node, transport);
      const cancelPath = manifest?.transport?.cancelPath || '/interrupt';
      return activeTransport.cancel(remoteJobId, {
        cancelPath,
        body: { prompt_id: remoteJobId },
      });
    },
  };
}
