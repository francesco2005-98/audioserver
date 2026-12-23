import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';

const uiRoot = path.join(__dirname, '..', 'ui');

/**
 * Load one module of a UI bundle on its own.
 *
 * The bundles have their own dependencies, which the root install does not bring, and their own `@/`.
 * So a file is transpiled here and run against stand-ins for whatever it imports: `stubs` by import
 * path as written, `globals` for the browser. An import with no stand-in is loaded the same way when
 * it is relative, and refused when it is a package.
 */
export function loadUi<T>(
  bundle: 'admin' | 'player',
  file: string,
  stubs: Record<string, unknown> = {},
  globals: Record<string, unknown> = {},
): T {
  const context = vm.createContext({ console, URL, URLSearchParams, setTimeout, clearTimeout, ...globals });
  const loaded = new Map<string, unknown>();

  const load = (absolute: string): unknown => {
    if (absolute.endsWith('.json')) {
      return JSON.parse(fs.readFileSync(absolute, 'utf8'));
    }
    const hit = loaded.get(absolute);
    if (hit) {
      return hit;
    }
    const { outputText } = ts.transpileModule(fs.readFileSync(absolute, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        esModuleInterop: true,
      },
    });
    const module = { exports: {} as unknown };
    loaded.set(absolute, module.exports);
    const requireFrom = (specifier: string): unknown => {
      if (specifier in stubs) {
        return stubs[specifier];
      }
      const base = specifier.startsWith('@/')
        ? path.join(uiRoot, bundle, 'src', specifier.slice(2))
        : specifier.startsWith('.')
          ? path.join(path.dirname(absolute), specifier)
          : null;
      const found = base && [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')].find(
        (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
      );
      if (!found) {
        throw new Error(`no stand-in for ${specifier}`);
      }
      return load(found);
    };
    const run = vm.runInContext(`(function (exports, module, require) {${outputText}\n})`, context, {
      filename: absolute,
    }) as (exports: unknown, module: unknown, require: unknown) => void;
    run(module.exports, module, requireFrom);
    return module.exports;
  };

  return load(path.join(uiRoot, bundle, 'src', file)) as T;
}

/** Values made inside the loaded module have that context's prototypes; compare them as plain data. */
export function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Just enough of React to run one hook: state survives between renders, an effect runs again when its
 * dependencies change. `render` calls the hook; state set outside of it shows on the next call.
 */
export function hookRunner(): { react: Record<string, unknown>; render: <R>(hook: () => R) => R; unmount: () => void } {
  type Effect = { deps: unknown[] | undefined; cleanup: unknown; run: () => unknown };
  const cells: unknown[] = [];
  const effects = new Map<number, Effect>();
  let queued: Array<[number, Effect]> = [];
  let at = 0;
  const same = (a: unknown[] | undefined, b: unknown[] | undefined): boolean =>
    a !== undefined && b !== undefined && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));

  const useEffect = (run: () => unknown, deps?: unknown[]): void => {
    const slot = at++;
    const held = effects.get(slot);
    if (!held || !same(held.deps, deps)) {
      queued.push([slot, { deps, cleanup: held?.cleanup, run }]);
    }
  };
  const react = {
    useState: (initial: unknown) => {
      const slot = at++;
      if (!(slot in cells)) {
        cells[slot] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
      }
      const set = (next: unknown): void => {
        cells[slot] = typeof next === 'function' ? (next as (was: unknown) => unknown)(cells[slot]) : next;
      };
      return [cells[slot], set];
    },
    useRef: (initial: unknown) => {
      const slot = at++;
      cells[slot] ??= { current: initial };
      return cells[slot];
    },
    useCallback: (fn: unknown) => fn,
    useMemo: (make: () => unknown) => make(),
    useEffect,
    useLayoutEffect: useEffect,
  };
  const render = <R>(hook: () => R): R => {
    at = 0;
    const result = hook();
    const due = queued;
    queued = [];
    for (const [slot, effect] of due) {
      if (typeof effect.cleanup === 'function') {
        effect.cleanup();
      }
      effect.cleanup = effect.run();
      effects.set(slot, effect);
    }
    return result;
  };
  const unmount = (): void => {
    for (const effect of effects.values()) {
      if (typeof effect.cleanup === 'function') {
        effect.cleanup();
      }
    }
    effects.clear();
  };
  return { react, render, unmount };
}
