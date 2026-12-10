export interface UsageReading<T> {
  scope: string;
  value: T;
}

/** A capsule mounted again on a tab switch starts from its scope's last reading,
 *  and an equal read keeps the held reading, so React renders nothing for it. */
export function createUsageReadings<T>(same: (left: T, right: T) => boolean) {
  const last = new Map<string, T>();
  return {
    initial: (scope: string): UsageReading<T> | null => last.has(scope) ? { scope, value: last.get(scope) as T } : null,
    remember: (scope: string, value: T) => {
      last.set(scope, value);
      return (held: UsageReading<T> | null): UsageReading<T> | null =>
        held?.scope === scope && same(held.value, value) ? held : { scope, value };
    },
    forget: (scope: string) => { last.delete(scope); },
  };
}

export const sameJson = (left: unknown, right: unknown) => left === right || JSON.stringify(left) === JSON.stringify(right);
