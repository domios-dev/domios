export class CliExitError extends Error {
  constructor(message, exitCode = 1) {
    super(oneSentence(message));
    this.exitCode = exitCode;
  }
}

export function oneSentence(message) {
  const cleaned = String(message ?? 'Command failed.')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Command failed.';
  return cleaned;
}
