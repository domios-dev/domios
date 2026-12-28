import { msg, t } from "../../i18n";

const MESSAGES = {
  local: msg("Neighbors on this device isn’t ready yet."),
  hostedSignIn: msg("Sign in with a hosted account to use Neighbors"),
  signIn: msg("Sign in to use Neighbors."),
  off: msg("Neighbors is off."),
  hosted: msg("The hosted Neighbors service is temporarily unavailable."),
  load: msg("Couldn’t load Neighbors."),
  unavailable: msg("Neighbors unavailable"),
  request: msg("Neighbors request failed"),
} as const;

export class NeighborListFailure extends Error {
  // i18n-ignore: Error.message stays English; display() translates this source key at render time.
  constructor(readonly kind: keyof typeof MESSAGES) { super(MESSAGES[kind]); }
  display(): string { return t(MESSAGES[this.kind]); }
}

export function neighborFailureText(failure: Error | string | null): string | null {
  if (failure instanceof NeighborListFailure) return failure.display();
  const text = failure instanceof Error ? failure.message : failure;
  const known = Object.values(MESSAGES).find(message => message === text);
  return known ? t(known) : text;
}
