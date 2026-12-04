import { createGenerationTransport } from './transport.mjs';

/**
 * Generic, model-agnostic HTTP Job Queue adapter.
 * Submits manifest-validated inputs & parameters through the unified
 * GenerationTransport interface (local | http | mesh | handle),
 * polls progress/ETA/thumbnails, cancels jobs, and maps unreachable nodes
 * to `waiting_for_node` (never `failed`).
 */

export function createHttpJobQueueAdapter({
  fetchImpl = globalThis.fetch,
  resolveMeshUrl = null,
  peerMap = null,
  transport: defaultTransport = null,
} = {}) {
  const resolveTransport = (node, transportOverride) =>
    transportOverride ||
    defaultTransport ||
    createGenerationTransport(node || {}, { fetchImpl, resolveMeshUrl, peerMap });

  return {
    kind: 'http-job-queue',

    async submit({ manifest, node, transport, inputs = {}, params = {}, metadata = {} }) {
      const activeTransport = resolveTransport(node, transport);

      const resolvedParams = {};
      for (const p of manifest?.parameters || []) {
        resolvedParams[p.id] = p.id in params ? params[p.id] : p.default;
      }
      for (const [k, v] of Object.entries(params)) {
        if (!(k in resolvedParams)) resolvedParams[k] = v;
      }

      const submitPath = manifest?.transport?.submitPath || '/jobs';
      return activeTransport.submit({
        submitPath,
        body: {
          engineId: manifest?.id,
          engineVersion: manifest?.version,
          inputs,
          parameters: resolvedParams,
          metadata,
        },
      });
    },

    async poll({ manifest, node, transport, remoteJobId }) {
      const activeTransport = resolveTransport(node, transport);
      const statusPath = manifest?.transport?.statusPath || '/jobs/{id}';
      return activeTransport.poll(remoteJobId, {
        statusPath,
        responseFormat: 'job-queue',
      });
    },

    async cancel({ manifest, node, transport, remoteJobId }) {
      const activeTransport = resolveTransport(node, transport);
      const cancelPath = manifest?.transport?.cancelPath || '/jobs/{id}/cancel';
      return activeTransport.cancel(remoteJobId, { cancelPath });
    },
  };
}
