import { useCallback, useEffect, useRef, useState } from 'react';

import './SettingsView.css';


import {
  normalizeServerConfigToSettings,
  serializeSettingsToServerConfig,
  validateEngineManifest,
  createDefaultStudioConfig,
  normalizeEngineEntry,
  makeLocalId,
  projectsFolderFromResponse,
} from './settings-model';
import type {
  SettingsSectionId,
  ProjectSettingsConfig,
  LibrarySettingsItem,
  RenderNodeStatus,
  RenderNodeConfig,
  GateConfig,
  DestinationConfig,
  DeliveryTargetConfig,
  SequenceImportAdapterConfig,
  RunFolderImporterConfig,
  StudioSettingsConfig,
  EngineRecipe,
  EngineManifest,
  EngineValidationResult,
  EngineEntry,
  SettingsViewProps,
  ProjectsFolderState,
} from './settings-model';


import { SAMPLE_ENGINE_TEMPLATE } from './settings-view-helpers';


export function useSettingsView({
  onClose,
  initialSection = 'project',
  initialConfig,
  initialEngines,
  fetchImpl,
  onConfigSaved,
  onProjectsFolderChanged,
  className,
}: SettingsViewProps) {
  const fetcher = fetchImpl ?? (typeof fetch !== 'undefined' ? fetch : undefined);

  const [section, setSection] = useState<SettingsSectionId>(initialSection);
  const [config, setConfig] = useState<StudioSettingsConfig>(
    () => initialConfig ?? createDefaultStudioConfig(),
  );
  const [engines, setEngines] = useState<EngineEntry[]>(() =>
    initialEngines ? initialEngines.map(normalizeEngineEntry) : [],
  );

  // Selected row ids per list/detail section
  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(
    () => initialConfig?.libraries[0]?.id ?? null,
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    () => initialConfig?.nodes[0]?.id ?? null,
  );
  const [selectedEngineId, setSelectedEngineId] = useState<string | null>(
    () => (initialEngines && initialEngines[0] ? normalizeEngineEntry(initialEngines[0]).manifest.id : null),
  );
  const [selectedGateId, setSelectedGateId] = useState<string | null>(
    () => initialConfig?.gates[0]?.id ?? null,
  );
  const [selectedDestinationId, setSelectedDestinationId] = useState<string | null>(
    () => (initialConfig ?? createDefaultStudioConfig()).destinations[0]?.id ?? null,
  );
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<string | null>(
    () => initialConfig?.delivery[0]?.id ?? null,
  );
  const [selectedSeqAdapterId, setSelectedSeqAdapterId] = useState<string | null>(
    () => initialConfig?.import.sequenceAdapters[0]?.id ?? null,
  );
  const [selectedRunImporterId, setSelectedRunImporterId] = useState<string | null>(
    () => initialConfig?.import.runFolderImporters[0]?.id ?? null,
  );

  // Async states
  const [loading, setLoading] = useState(!initialConfig && !initialEngines);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [projectsFolder, setProjectsFolderState] = useState<ProjectsFolderState | null>(null);
  const projectsFolderRef = useRef<ProjectsFolderState | null>(null);
  const setProjectsFolder = useCallback((next: ProjectsFolderState | null) => {
    projectsFolderRef.current = next;
    setProjectsFolderState(next);
  }, []);
  const [testingNodeId, setTestingNodeId] = useState<string | null>(null);
  const [validatingEngineId, setValidatingEngineId] = useState<string | null>(null);

  // Add Engine manifest JSON editor state
  const [showAddEngine, setShowAddEngine] = useState(false);
  const [engineJsonDraft, setEngineJsonDraft] = useState(SAMPLE_ENGINE_TEMPLATE);
  const [addEngineValidation, setAddEngineValidation] = useState<EngineValidationResult | null>(null);

  // Load config & engines from relative ./api/config and ./api/engines
  useEffect(() => {
    if (!fetcher || (initialConfig && initialEngines)) {
      setLoading(false);
      return;
    }
    let cancelled = false;

    const loadAll = async () => {
      setLoading(true);
      try {
        const [configRes, enginesRes] = await Promise.all([
          initialConfig ? Promise.resolve(null) : fetcher('./api/config').catch(() => null),
          initialEngines ? Promise.resolve(null) : fetcher('./api/engines').catch(() => null),
        ]);

        if (!cancelled && configRes && configRes.ok) {
          const raw = (await configRes.json()) as Record<string, unknown>;
          const merged = normalizeServerConfigToSettings(raw);
          setConfig(merged);
          setProjectsFolder(projectsFolderFromResponse(raw));
          setSelectedLibraryId((cur) => cur ?? merged.libraries[0]?.id ?? null);
          setSelectedNodeId((cur) => cur ?? merged.nodes[0]?.id ?? null);
          setSelectedGateId((cur) => cur ?? merged.gates[0]?.id ?? null);
          setSelectedDestinationId((cur) => cur ?? merged.destinations[0]?.id ?? null);
          setSelectedDeliveryId((cur) => cur ?? merged.delivery[0]?.id ?? null);
          setSelectedSeqAdapterId((cur) => cur ?? merged.import.sequenceAdapters[0]?.id ?? null);
          setSelectedRunImporterId((cur) => cur ?? merged.import.runFolderImporters[0]?.id ?? null);
        }

        if (!cancelled && enginesRes && enginesRes.ok) {
          const raw = (await enginesRes.json()) as Record<string, unknown>;
          const list = Array.isArray(raw.engines)
            ? raw.engines
            : Array.isArray(raw)
              ? raw
              : [];
          const normalized = (list as Array<EngineManifest | EngineEntry>).map(normalizeEngineEntry);
          setEngines(normalized);
          setSelectedEngineId((cur) => cur ?? normalized[0]?.manifest.id ?? null);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void loadAll();
    return () => {
      cancelled = true;
    };
  }, [fetcher, initialConfig, initialEngines]);

  // Fetch recipes for selected engine when switching engine
  useEffect(() => {
    if (!fetcher || !selectedEngineId || initialEngines) return;
    let cancelled = false;
    const loadRecipes = async () => {
      try {
        const res = await fetcher(
          `./api/engines/${encodeURIComponent(selectedEngineId)}/recipes`,
        );
        if (!res.ok || cancelled) return;
        const raw = (await res.json()) as Record<string, unknown>;
        const list = Array.isArray(raw.recipes)
          ? (raw.recipes as EngineRecipe[])
          : Array.isArray(raw)
            ? (raw as EngineRecipe[])
            : null;
        if (list && !cancelled) {
          setEngines((prev) =>
            prev.map((entry) =>
              entry.manifest.id === selectedEngineId
                ? { ...entry, recipes: list }
                : entry,
            ),
          );
        }
      } catch {
        // Keep existing recipes if offline
      }
    };
    void loadRecipes();
    return () => {
      cancelled = true;
    };
  }, [fetcher, selectedEngineId, initialEngines]);

  // Esc closes nested add-engine drawer first, then closes Settings view
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (showAddEngine) {
          setShowAddEngine(false);
          setAddEngineValidation(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, showAddEngine]);

  const persistConfig = useCallback(
    async (nextConfig: StudioSettingsConfig) => {
      setConfig(nextConfig);
      if (!fetcher) {
        setSaveStatus('saved');
        onConfigSaved?.(nextConfig);
        return;
      }
      setSaveStatus('saving');
      setSaveError(null);
      try {
        const res = await fetcher('./api/config', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(serializeSettingsToServerConfig(nextConfig)),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => `HTTP ${res.status}`);
          setSaveStatus('error');
          setSaveError(text || `HTTP ${res.status}`);
          return;
        }
        setSaveStatus('saved');
        const saved = projectsFolderFromResponse(await res.json().catch(() => null));
        const previous = projectsFolderRef.current;
        if (saved) {
          setProjectsFolder(saved);
          if (previous && saved.path !== previous.path) onProjectsFolderChanged?.();
        }
        onConfigSaved?.(nextConfig);
      } catch (err) {
        setSaveStatus('error');
        setSaveError(err instanceof Error ? err.message : 'Network error');
      }
    },
    [fetcher, onConfigSaved, onProjectsFolderChanged, setProjectsFolder],
  );

  // --- Section Updaters ---

  const updateProject = (patch: Partial<ProjectSettingsConfig>) => {
    void persistConfig({
      ...config,
      project: { ...config.project, ...patch },
    });
  };

  const addLibrary = () => {
    const next: LibrarySettingsItem = {
      id: makeLocalId('lib'),
      name: `Library ${config.libraries.length + 1}`,
      root: './libraries/media',
      readOnly: true, // Read-only default on
      mode: 'copy',
    };
    setSelectedLibraryId(next.id);
    void persistConfig({ ...config, libraries: [...config.libraries, next] });
  };

  const updateLibrary = (id: string, patch: Partial<LibrarySettingsItem>) => {
    void persistConfig({
      ...config,
      libraries: config.libraries.map((lib) => (lib.id === id ? { ...lib, ...patch } : lib)),
    });
  };

  const deleteLibrary = (id: string) => {
    const next = config.libraries.filter((lib) => lib.id !== id);
    setSelectedLibraryId(next[0]?.id ?? null);
    void persistConfig({ ...config, libraries: next });
  };

  const addRenderNode = () => {
    const next: RenderNodeConfig = {
      id: makeLocalId('node'),
      name: `Render node ${config.nodes.length + 1}`,
      address: '',
      transportKind: 'http',
      engines: [],
      concurrency: 1,
      gpuLabel: '',
      status: 'not_tested',
    };
    setSelectedNodeId(next.id);
    void persistConfig({ ...config, nodes: [...config.nodes, next] });
  };

  const updateRenderNode = (id: string, patch: Partial<RenderNodeConfig>) => {
    void persistConfig({
      ...config,
      nodes: config.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)),
    });
  };

  const deleteRenderNode = (id: string) => {
    const next = config.nodes.filter((node) => node.id !== id);
    setSelectedNodeId(next[0]?.id ?? null);
    void persistConfig({ ...config, nodes: next });
  };

  const handleTestNodeConnection = async (node: RenderNodeConfig) => {
    setTestingNodeId(node.id);
    try {
      if (!fetcher) {
        updateRenderNode(node.id, {
          status: 'offline',
          lastTestMessage: 'Node connection could not be reached.',
        });
        return;
      }
      const res = await fetcher(
        `./api/config/nodes/${encodeURIComponent(node.id)}/test`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(node),
        },
      );
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const rawStatus = String(data.status ?? (res.ok && data.ok !== false ? 'online' : 'offline'));
      const status: RenderNodeStatus =
        rawStatus === 'online' || rawStatus === 'busy' || rawStatus === 'offline'
          ? rawStatus
          : 'offline';
      const message =
        typeof data.message === 'string' && data.message.trim()
          ? data.message.trim()
          : status === 'online'
            ? 'Render node responded and is ready for jobs.'
            : status === 'busy'
              ? 'Render node is reachable and currently busy.'
              : 'Render node did not respond.';
      const details =
        typeof data.details === 'string'
          ? data.details
          : data.error
            ? String(data.error)
            : undefined;
      setConfig((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === node.id
            ? { ...n, status, lastTestMessage: message, lastTestDetails: details }
            : n,
        ),
      }));
    } catch (err) {
      setConfig((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === node.id
            ? {
                ...n,
                status: 'offline',
                lastTestMessage: 'Render node could not be reached.',
                lastTestDetails: err instanceof Error ? err.message : String(err),
              }
            : n,
        ),
      }));
    } finally {
      setTestingNodeId(null);
    }
  };

  const runEngineValidation = async (
    manifest: unknown,
  ): Promise<EngineValidationResult> => {
    const localResult = validateEngineManifest(manifest);
    if (!fetcher) return localResult;
    try {
      const res = await fetcher('./api/engines/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(manifest),
      });
      if (!res.ok) return localResult;
      const raw = (await res.json()) as Record<string, unknown>;
      if (typeof raw.valid === 'boolean') {
        const errors = Array.isArray(raw.errors)
          ? (raw.errors as Array<Record<string, unknown>>).map((e) => ({
              pointer: typeof e.pointer === 'string' ? e.pointer : '/',
              message: typeof e.message === 'string' ? e.message : 'Invalid field.',
            }))
          : [];
        return {
          valid: raw.valid,
          summary:
            typeof raw.summary === 'string' && raw.summary.trim()
              ? raw.summary
              : raw.valid
                ? 'Engine manifest is valid.'
                : errors.length === 1
                  ? 'Engine manifest has 1 validation error.'
                  : errors.length > 1
                    ? `Engine manifest has ${errors.length} validation errors.`
                    : 'Engine manifest failed validation.',
          errors,
        };
      }
      return localResult;
    } catch {
      return localResult;
    }
  };

  const handleValidateSelectedEngine = async (entry: EngineEntry) => {
    setValidatingEngineId(entry.manifest.id);
    try {
      const result = await runEngineValidation(entry.manifest);
      setEngines((prev) =>
        prev.map((e) =>
          e.manifest.id === entry.manifest.id ? { ...e, validation: result } : e,
        ),
      );
    } finally {
      setValidatingEngineId(null);
    }
  };

  const handleValidateEngineDraft = async () => {
    try {
      const parsed = JSON.parse(engineJsonDraft) as unknown;
      const result = await runEngineValidation(parsed);
      setAddEngineValidation(result);
    } catch (err) {
      setAddEngineValidation({
        valid: false,
        summary: 'Manifest JSON could not be parsed.',
        errors: [
          {
            pointer: '/',
            message: err instanceof Error ? err.message : 'Syntax error in JSON.',
          },
        ],
      });
    }
  };

  const handleSaveNewEngine = async () => {
    let parsed: EngineManifest;
    try {
      parsed = JSON.parse(engineJsonDraft) as EngineManifest;
    } catch (err) {
      setAddEngineValidation({
        valid: false,
        summary: 'Manifest JSON could not be parsed.',
        errors: [
          {
            pointer: '/',
            message: err instanceof Error ? err.message : 'Syntax error in JSON.',
          },
        ],
      });
      return;
    }

    const result = await runEngineValidation(parsed);
    setAddEngineValidation(result);

    if (fetcher) {
      try {
        await fetcher('./api/engines', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(parsed),
        });
      } catch {
        // Keep local entry visible with its validation status
      }
    }

    const fallbackId =
      typeof parsed.id === 'string' && parsed.id.trim()
        ? parsed.id.trim()
        : makeLocalId('invalid-engine');
    const storedManifest: EngineManifest = {
      ...parsed,
      id: fallbackId,
      name: typeof parsed.name === 'string' ? parsed.name : '',
      version: typeof parsed.version === 'string' ? parsed.version : '',
    };

    const nextEntry: EngineEntry = {
      manifest: storedManifest,
      validation: result,
      recipes: Array.isArray(parsed.recipes) ? parsed.recipes : [],
    };
    setEngines((prev) => {
      const exists = prev.some((e) => e.manifest.id === fallbackId);
      return exists
        ? prev.map((e) => (e.manifest.id === fallbackId ? nextEntry : e))
        : [...prev, nextEntry];
    });
    setSelectedEngineId(fallbackId);
    setShowAddEngine(false);
    setAddEngineValidation(null);
  };

  const handleDuplicateRecipe = async (engineId: string, recipe: EngineRecipe) => {
    const duplicated: EngineRecipe = {
      ...recipe,
      id: makeLocalId('recipe'),
      name: `${recipe.name} copy`,
    };
    setEngines((prev) =>
      prev.map((e) =>
        e.manifest.id === engineId
          ? { ...e, recipes: [...(e.recipes ?? []), duplicated] }
          : e,
      ),
    );
    if (fetcher) {
      try {
        await fetcher(`./api/engines/${encodeURIComponent(engineId)}/recipes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(duplicated),
        });
      } catch {
        // Optimistic local state preserved
      }
    }
  };

  const handleRenameRecipe = async (
    engineId: string,
    recipeId: string,
    newName: string,
  ) => {
    setEngines((prev) =>
      prev.map((e) =>
        e.manifest.id === engineId
          ? {
              ...e,
              recipes: (e.recipes ?? []).map((r) =>
                r.id === recipeId ? { ...r, name: newName } : r,
              ),
            }
          : e,
      ),
    );
    if (fetcher) {
      try {
        await fetcher(
          `./api/engines/${encodeURIComponent(engineId)}/recipes`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: recipeId, name: newName }),
          },
        );
      } catch {
        // Optimistic local state preserved
      }
    }
  };

  const addGate = () => {
    const next: GateConfig = {
      id: makeLocalId('gate'),
      name: `Gate ${config.gates.length + 1}`,
      stage: 'pre-export',
      verdictWords: ['pass', 'revise', 'block'],
      blocks: 'export',
    };
    setSelectedGateId(next.id);
    void persistConfig({ ...config, gates: [...config.gates, next] });
  };

  const updateGate = (id: string, patch: Partial<GateConfig>) => {
    void persistConfig({
      ...config,
      gates: config.gates.map((g) => (g.id === id ? { ...g, ...patch } : g)),
    });
  };

  const deleteGate = (id: string) => {
    const next = config.gates.filter((g) => g.id !== id);
    setSelectedGateId(next[0]?.id ?? null);
    void persistConfig({ ...config, gates: next });
  };

  const duplicateDestination = (source: DestinationConfig) => {
    const { _rawTemplate: _ignored, ...rest } = source;
    const copy: DestinationConfig = {
      ...rest,
      id: makeLocalId('dest'),
      name: `${source.name} copy`,
      isTemplate: false,
      readOnly: false,
    };
    setSelectedDestinationId(copy.id);
    void persistConfig({
      ...config,
      destinations: [...config.destinations, copy],
    });
  };

  const updateDestination = (id: string, patch: Partial<DestinationConfig>) => {
    void persistConfig({
      ...config,
      destinations: config.destinations.map((d) =>
        d.id === id && !d.readOnly && !d.isTemplate ? { ...d, ...patch } : d,
      ),
    });
  };

  const deleteDestination = (id: string) => {
    const next = config.destinations.filter((d) => d.id !== id);
    setSelectedDestinationId(next[0]?.id ?? null);
    void persistConfig({ ...config, destinations: next });
  };

  const addDeliveryTarget = () => {
    const next: DeliveryTargetConfig = {
      id: makeLocalId('delivery'),
      name: `Target ${config.delivery.length + 1}`,
      pluginCapability: 'media.publish',
      verifyAudio: true,
      verifyLoudness: true,
      ready: true,
    };
    setSelectedDeliveryId(next.id);
    void persistConfig({ ...config, delivery: [...config.delivery, next] });
  };

  const updateDeliveryTarget = (id: string, patch: Partial<DeliveryTargetConfig>) => {
    void persistConfig({
      ...config,
      delivery: config.delivery.map((d) => (d.id === id ? { ...d, ...patch } : d)),
    });
  };

  const deleteDeliveryTarget = (id: string) => {
    const next = config.delivery.filter((d) => d.id !== id);
    setSelectedDeliveryId(next[0]?.id ?? null);
    void persistConfig({ ...config, delivery: next });
  };

  const addSequenceAdapter = () => {
    const next: SequenceImportAdapterConfig = {
      id: makeLocalId('seq'),
      name: `Sequence adapter ${config.import.sequenceAdapters.length + 1}`,
      patterns: ['frame_%04d.png'],
      passNames: ['beauty', 'depth'],
      numberingBase: 0,
      cameraFile: 'camera.json',
      beatGridFile: 'beats.json',
    };
    setSelectedSeqAdapterId(next.id);
    void persistConfig({
      ...config,
      import: {
        ...config.import,
        sequenceAdapters: [...config.import.sequenceAdapters, next],
      },
    });
  };

  const updateSequenceAdapter = (
    id: string,
    patch: Partial<SequenceImportAdapterConfig>,
  ) => {
    void persistConfig({
      ...config,
      import: {
        ...config.import,
        sequenceAdapters: config.import.sequenceAdapters.map((a) =>
          a.id === id ? { ...a, ...patch } : a,
        ),
      },
    });
  };

  const deleteSequenceAdapter = (id: string) => {
    const next = config.import.sequenceAdapters.filter((a) => a.id !== id);
    setSelectedSeqAdapterId(next[0]?.id ?? null);
    void persistConfig({
      ...config,
      import: { ...config.import, sequenceAdapters: next },
    });
  };

  const addRunFolderImporter = () => {
    const next: RunFolderImporterConfig = {
      id: makeLocalId('run'),
      name: `Run importer ${config.import.runFolderImporters.length + 1}`,
      folderPattern: 'runs/*',
      manifestFile: 'manifest.json',
      outputPattern: '*.mp4',
      importReferences: true,
    };
    setSelectedRunImporterId(next.id);
    void persistConfig({
      ...config,
      import: {
        ...config.import,
        runFolderImporters: [...config.import.runFolderImporters, next],
      },
    });
  };

  const updateRunFolderImporter = (
    id: string,
    patch: Partial<RunFolderImporterConfig>,
  ) => {
    void persistConfig({
      ...config,
      import: {
        ...config.import,
        runFolderImporters: config.import.runFolderImporters.map((r) =>
          r.id === id ? { ...r, ...patch } : r,
        ),
      },
    });
  };

  const deleteRunFolderImporter = (id: string) => {
    const next = config.import.runFolderImporters.filter((r) => r.id !== id);
    setSelectedRunImporterId(next[0]?.id ?? null);
    void persistConfig({
      ...config,
      import: { ...config.import, runFolderImporters: next },
    });
  };

  // --- Resolved Selected Items ---
  const selectedLibrary =
    config.libraries.find((l) => l.id === selectedLibraryId) ?? config.libraries[0] ?? null;
  const selectedNode =
    config.nodes.find((n) => n.id === selectedNodeId) ?? config.nodes[0] ?? null;
  const selectedEngine =
    engines.find((e) => e.manifest.id === selectedEngineId) ?? engines[0] ?? null;
  const selectedGate =
    config.gates.find((g) => g.id === selectedGateId) ?? config.gates[0] ?? null;
  const selectedDestination =
    config.destinations.find((d) => d.id === selectedDestinationId) ??
    config.destinations[0] ??
    null;
  const selectedDelivery =
    config.delivery.find((d) => d.id === selectedDeliveryId) ?? config.delivery[0] ?? null;
  const selectedSeqAdapter =
    config.import.sequenceAdapters.find((a) => a.id === selectedSeqAdapterId) ??
    config.import.sequenceAdapters[0] ??
    null;
  const selectedRunImporter =
    config.import.runFolderImporters.find((r) => r.id === selectedRunImporterId) ??
    config.import.runFolderImporters[0] ??
    null;

    return {
    className,
    loading,
    saveStatus,
    onClose,
    section,
    setSection,
    setShowAddEngine,
    saveError,
    config,
    updateProject,
    projectsFolder,
    addLibrary,
    selectedLibrary,
    setSelectedLibraryId,
    deleteLibrary,
    updateLibrary,
    addRenderNode,
    selectedNode,
    setSelectedNodeId,
    testingNodeId,
    handleTestNodeConnection,
    deleteRenderNode,
    updateRenderNode,
    engines,
    setAddEngineValidation,
    showAddEngine,
    engineJsonDraft,
    setEngineJsonDraft,
    addEngineValidation,
    handleValidateEngineDraft,
    handleSaveNewEngine,
    selectedEngine,
    setSelectedEngineId,
    validatingEngineId,
    handleValidateSelectedEngine,
    handleDuplicateRecipe,
    handleRenameRecipe,
    addGate,
    selectedGate,
    setSelectedGateId,
    deleteGate,
    updateGate,
    selectedDestination,
    setSelectedDestinationId,
    duplicateDestination,
    deleteDestination,
    updateDestination,
    addDeliveryTarget,
    selectedDelivery,
    setSelectedDeliveryId,
    deleteDeliveryTarget,
    updateDeliveryTarget,
    addSequenceAdapter,
    selectedSeqAdapter,
    setSelectedSeqAdapterId,
    deleteSequenceAdapter,
    updateSequenceAdapter,
    addRunFolderImporter,
    selectedRunImporter,
    setSelectedRunImporterId,
    deleteRunFolderImporter,
    updateRunFolderImporter,
  };
}
