export interface ThreeRuntime {
  THREE: typeof import("three");
  OrbitControls: typeof import("three/examples/jsm/controls/OrbitControls.js").OrbitControls;
  GLTFLoader: typeof import("three/examples/jsm/loaders/GLTFLoader.js").GLTFLoader;
  RoomEnvironment: typeof import("three/examples/jsm/environments/RoomEnvironment.js").RoomEnvironment;
}

export type ThreeRuntimeLoader = () => Promise<ThreeRuntime>;

let testLoaderOverride: ThreeRuntimeLoader | null = null;
let cachedRuntimePromise: Promise<ThreeRuntime> | null = null;

export function setThreeRuntimeLoaderForTest(loader: ThreeRuntimeLoader | null): void {
  testLoaderOverride = loader;
  cachedRuntimePromise = null;
}

export function loadThreeRuntime(): Promise<ThreeRuntime> {
  if (testLoaderOverride) return testLoaderOverride();
  if (!cachedRuntimePromise) {
    cachedRuntimePromise = Promise.all([
      import("three"),
      import("three/examples/jsm/controls/OrbitControls.js"),
      import("three/examples/jsm/loaders/GLTFLoader.js"),
      import("three/examples/jsm/environments/RoomEnvironment.js"),
    ]).then(([THREE, controls, loader, env]) => ({
      THREE,
      OrbitControls: controls.OrbitControls,
      GLTFLoader: loader.GLTFLoader,
      RoomEnvironment: env.RoomEnvironment,
    })).catch((error) => {
      cachedRuntimePromise = null;
      throw error;
    });
  }
  return cachedRuntimePromise;
}
