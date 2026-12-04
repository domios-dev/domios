export function warnNondeterministic(api, descriptor) {
  if (descriptor.determinism !== 'deterministic') api.stderr.write('Warning: plugin failed the determinism probe; affected lanes are not cached.\n');
}
