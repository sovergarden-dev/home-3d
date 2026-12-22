// Minimal "bun:test" surface used by pipeline/src/*.test.ts; only tsconfig.test.json includes it.
declare module "bun:test" {
  type ThrowExpectation = string | RegExp | Error | (new (...args: never[]) => Error);

  interface Matchers {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toMatchObject(expected: object): void;
    toContain(expected: unknown): void;
    toContainEqual(expected: unknown): void;
    toHaveLength(expected: number): void;
    toBeCloseTo(expected: number, numDigits?: number): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toThrow(expected?: ThrowExpectation): void;
  }

  type AsyncMatchers = {
    [Name in keyof Matchers]: (...args: Parameters<Matchers[Name]>) => Promise<void>;
  };

  interface Expectation extends Matchers {
    readonly not: Matchers;
    readonly resolves: AsyncMatchers;
    readonly rejects: AsyncMatchers;
  }

  interface Expect {
    (actual: unknown): Expectation;
    objectContaining(expected: object): unknown;
  }

  type TestBody = () => void | Promise<void>;
  type TestRegistrar = (name: string, body: TestBody, timeoutMs?: number) => void;

  interface Test extends TestRegistrar {
    skipIf(condition: boolean): TestRegistrar;
  }

  export const expect: Expect;
  export function onTestFinished(callback: TestBody): void;
  export const test: Test;
}

interface ImportMeta {
  readonly dir: string;
}
