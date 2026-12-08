import vm from 'node:vm';

// A non-contextified global avoids V8's named-property interceptor on DSP lookups.
export function createPluginContext({ AudioWorkletProcessor, webAudioModules, registerProcessor, sampleRate, getFrame }) {
  const context = vm.createContext(vm.constants.DONT_CONTEXTIFY);
  Object.assign(context, { AudioWorkletProcessor, webAudioModules, registerProcessor, sampleRate });
  Object.defineProperties(context, {
    currentFrame: { get: getFrame, enumerable: true, configurable: true },
    currentTime: { get: () => getFrame() / sampleRate, enumerable: true, configurable: true },
  });
  return context;
}
