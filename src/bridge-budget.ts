import type { PluginContext } from "emdash/plugin";

export const BRIDGE_CALL_LIMIT = 30;

const BUDGET_EXHAUSTED_BRAND = Symbol.for("@dinkuskit/bridge-budget/exhausted");

const NAMESPACE_METHODS: Record<string, ReadonlySet<string>> = {
  kv: new Set(["get", "set", "getVersioned", "compareAndSet", "compareAndDelete", "delete", "list"]),
  settings: new Set(["get", "set", "getVersioned", "compareAndSet", "compareAndDelete", "delete", "list"]),
  schema: new Set(["listCollections", "getCollection"]),
  http: new Set(["fetch"]),
  email: new Set(["send"]),
  cron: new Set(["schedule", "cancel", "list"]),
  log: new Set(["debug", "info", "warn", "error"]),
  users: new Set(["get", "getByEmail", "list"]),
  media: new Set(["get", "list", "readBytes", "updateMetadata", "getUploadUrl", "upload", "delete"]),
  content: new Set([
    "get", "list", "getTranslations", "getPublicUrl", "listRevisions", "getRevision",
    "create", "update", "delete", "getVersioned", "publish", "unpublish",
    "schedule", "unschedule", "getTrashedVersioned", "restore",
  ]),
  taxonomies: new Set(["getAll", "getTerms", "getEntryTerms", "createTerm", "addEntryTerms", "removeEntryTerms"]),
  bylines: new Set(["get", "list", "getEntriesBylines"]),
  redirects: new Set(["list", "get", "create", "update", "delete"]),
  comments: new Set(["get", "list", "count", "setStatus"]),
};

const STORAGE_COLLECTION_METHODS = new Set([
  "get", "put", "delete", "exists", "getVersioned", "compareAndSet",
  "compareAndDelete", "getMany", "putMany", "deleteMany", "query", "count", "updateIf",
]);

function assertSafeNonNegativeInt(value: number, label: string, max?: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || (max !== undefined && value > max)) {
    throw new RangeError(`${label} must be a safe integer in [0, ${max ?? "MAX_SAFE_INTEGER"}]`);
  }
}

export class BridgeBudgetExhaustedError extends Error {
  readonly [BUDGET_EXHAUSTED_BRAND] = true;
  readonly spent: number;
  readonly limit: number;
  readonly reserved: number;
  readonly scope: string;

  constructor(message: string, details: { spent: number; limit: number; reserved: number; scope: string }) {
    super(message);
    this.name = "BridgeBudgetExhaustedError";
    this.spent = details.spent;
    this.limit = details.limit;
    this.reserved = details.reserved;
    this.scope = details.scope;
  }
}

export function isBridgeBudgetExhaustedError(error: unknown): error is BridgeBudgetExhaustedError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<symbol, unknown>)[BUDGET_EXHAUSTED_BRAND] === true
  );
}

export function rethrowIfBudgetExhausted(error: unknown): void {
  if (isBridgeBudgetExhaustedError(error)) throw error;
}

export function catchNonBudget<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return promise.catch(error => {
    rethrowIfBudgetExhausted(error);
    return fallback;
  });
}

export interface BudgetScope {
  readonly ctx: PluginContext;
  readonly limit: number;
  spent(): number;
  reserved(): number;
  available(): number;
  hasRoom(calls?: number): boolean;
  reserve(calls: number, scopeName?: string): BudgetReservation;
  tryReserve(calls: number, scopeName?: string): BudgetReservation | null;
}

export interface BudgetReservation extends BudgetScope {
  readonly scopeName: string;
  remaining(): number;
  release(): void;
  run<T>(fn: (scope: BudgetReservation) => Promise<T> | T): Promise<T>;
}

/**
 * Creates a single invocation-wide EmDash bridge budget gate.
 * Meters all EmDash bridge namespaces synchronously before dispatch, counts
 * failed calls, never refunds or resets, and enforces `spent + reserved <= limit`.
 */
export function createBridgeBudget(rawCtx: PluginContext, limit = BRIDGE_CALL_LIMIT): BudgetScope {
  assertSafeNonNegativeInt(limit, "limit", BRIDGE_CALL_LIMIT);
  let totalSpent = 0;
  let activeReserved = 0;

  function wrapMembers(
    target: object,
    label: string,
    allowedMethods: ReadonlySet<string>,
    charge: () => void,
  ): object {
    const wrappers = new Map<string, (...args: unknown[]) => unknown>();
    return new Proxy(target, {
      get(obj, prop) {
        if (typeof prop === "symbol" || prop === "then") {
          return prop === "then" ? undefined : Reflect.get(obj, prop, obj);
        }
        if (!allowedMethods.has(prop)) {
          throw new Error(`Unknown bridge method: ${label}.${prop}`);
        }
        const current = Reflect.get(obj, prop, obj);
        if (current === undefined) return undefined;
        if (typeof current !== "function") {
          throw new Error(`Invalid bridge member: ${label}.${prop}`);
        }
        let fn = wrappers.get(prop);
        if (!fn) {
          fn = (...args: unknown[]) => {
            charge();
            const live = Reflect.get(obj, prop, obj);
            if (typeof live !== "function") {
              throw new Error(`Invalid bridge member: ${label}.${prop}`);
            }
            return Reflect.apply(live, obj, args);
          };
          wrappers.set(prop, fn);
        }
        return fn;
      },
    });
  }

  function wrapStorage(storageObj: object, charge: () => void): object {
    const collections = new WeakMap<object, object>();
    let collectionFactory: ((name: string) => unknown) | undefined;
    const wrapCollection = (col: object, name: string) => {
      let wrapped = collections.get(col);
      if (!wrapped) {
        wrapped = wrapMembers(col, `storage.${name}`, STORAGE_COLLECTION_METHODS, charge);
        collections.set(col, wrapped);
      }
      return wrapped;
    };
    return new Proxy(storageObj, {
      get(obj, prop) {
        if (typeof prop === "symbol" || prop === "then") {
          return prop === "then" ? undefined : Reflect.get(obj, prop, obj);
        }
        if (prop === "collection") {
          const factory = Reflect.get(obj, prop, obj);
          if (factory === undefined) return undefined;
          if (typeof factory !== "function") {
            throw new Error("Invalid bridge member: storage.collection");
          }
          collectionFactory ??= (name: string) => {
            const col = Reflect.apply(factory, obj, [name]);
            if (!col || typeof col !== "object") {
              throw new Error(`Unknown storage collection: ${String(name)}`);
            }
            return wrapCollection(col, String(name));
          };
          return collectionFactory;
        }
        const col = Reflect.get(obj, prop, obj);
        if (col === undefined || col === null) return col;
        if (typeof col !== "object") {
          throw new Error(`Unknown storage surface: storage.${prop}`);
        }
        return wrapCollection(col, prop);
      },
    });
  }

  function wrapContext(charge: () => void): PluginContext {
    const wrappedNamespaces = new Map<string, { raw: object; proxy: object }>();
    let wrappedUrl: ((path: string) => string) | undefined;
    return new Proxy(rawCtx as unknown as Record<string, unknown>, {
      get(obj, prop) {
        if (typeof prop === "symbol" || prop === "then") {
          return prop === "then" ? undefined : Reflect.get(obj, prop, obj);
        }
        if (prop === "plugin" || prop === "site") {
          return Reflect.get(obj, prop, obj);
        }
        if (prop === "url") {
          const urlFn = Reflect.get(obj, prop, obj);
          if (urlFn === undefined) return undefined;
          if (typeof urlFn !== "function") throw new Error("Invalid PluginContext.url");
          wrappedUrl ??= (path: string) => Reflect.apply(urlFn, obj, [path]) as string;
          return wrappedUrl;
        }
        if (prop === "storage") {
          const rawStorage = Reflect.get(obj, prop, obj);
          if (rawStorage === undefined || rawStorage === null) return rawStorage;
          if (typeof rawStorage !== "object") throw new Error("Invalid PluginContext.storage");
          const cached = wrappedNamespaces.get("storage");
          if (cached?.raw === rawStorage) return cached.proxy;
          const proxy = wrapStorage(rawStorage, charge);
          wrappedNamespaces.set("storage", { raw: rawStorage, proxy });
          return proxy;
        }
        if (Object.hasOwn(NAMESPACE_METHODS, prop)) {
          const rawNs = Reflect.get(obj, prop, obj);
          if (rawNs === undefined || rawNs === null) return rawNs;
          if (typeof rawNs !== "object") throw new Error(`Invalid PluginContext.${prop}`);
          const cached = wrappedNamespaces.get(prop);
          if (cached?.raw === rawNs) return cached.proxy;
          const proxy = wrapMembers(rawNs, prop, NAMESPACE_METHODS[prop]!, charge);
          wrappedNamespaces.set(prop, { raw: rawNs, proxy });
          return proxy;
        }
        throw new Error(`Unknown PluginContext surface: ${prop}`);
      },
    }) as unknown as PluginContext;
  }

  interface InternalReservation extends BudgetReservation {
    isReleased(): boolean;
    deduct(n: number): void;
    credit(n: number): void;
  }

  function makeReservation(
    parent: InternalReservation | null,
    calls: number,
    scopeName: string,
  ): InternalReservation {
    assertSafeNonNegativeInt(calls, "reservation");
    if (parent === null) {
      const room = limit - totalSpent - activeReserved;
      if (room < calls) {
        throw new BridgeBudgetExhaustedError(
          `Cannot reserve ${calls} bridge calls for ${scopeName}; ${room} available`,
          { spent: totalSpent, limit, reserved: activeReserved, scope: scopeName },
        );
      }
      activeReserved += calls;
    } else {
      if (parent.isReleased()) {
        throw new Error(`Cannot reserve from released scope ${parent.scopeName}`);
      }
      if (parent.remaining() < calls) {
        throw new BridgeBudgetExhaustedError(
          `Cannot reserve ${calls} bridge calls in ${scopeName}; ${parent.remaining()} remaining in ${parent.scopeName}`,
          { spent: totalSpent, limit, reserved: activeReserved, scope: scopeName },
        );
      }
      parent.deduct(calls);
    }

    let rem = calls;
    let released = false;

    const charge = () => {
      if (released) {
        throw new Error(`Bridge budget scope "${scopeName}" already released`);
      }
      if (rem < 1) {
        throw new BridgeBudgetExhaustedError(
          `Bridge budget exhausted in reserved scope "${scopeName}"`,
          { spent: totalSpent, limit, reserved: activeReserved, scope: scopeName },
        );
      }
      rem -= 1;
      activeReserved -= 1;
      totalSpent += 1;
    };

    const ctx = wrapContext(charge);

    const reservation: InternalReservation = {
      ctx,
      limit,
      scopeName,
      spent: () => totalSpent,
      reserved: () => activeReserved,
      remaining: () => (released ? 0 : rem),
      available: () => (released ? 0 : rem),
      hasRoom: (needed = 1) => {
        assertSafeNonNegativeInt(needed, "calls");
        return !released && rem >= needed;
      },
      isReleased: () => released,
      deduct: (n: number) => {
        rem -= n;
      },
      credit: (n: number) => {
        rem += n;
      },
      reserve: (childCalls: number, childName = `${scopeName}.child`) =>
        makeReservation(reservation, childCalls, childName),
      tryReserve: (childCalls: number, childName = `${scopeName}.child`) => {
        assertSafeNonNegativeInt(childCalls, "reservation");
        if (released || rem < childCalls) return null;
        return makeReservation(reservation, childCalls, childName);
      },
      release: () => {
        if (released) return;
        released = true;
        if (rem > 0) {
          if (parent && !parent.isReleased()) {
            parent.credit(rem);
          } else {
            activeReserved -= rem;
          }
          rem = 0;
        }
      },
      run: async <T>(fn: (scope: BudgetReservation) => Promise<T> | T): Promise<T> => {
        try {
          return await fn(reservation);
        } finally {
          reservation.release();
        }
      },
    };
    return reservation;
  }

  const rootCharge = () => {
    if (limit - totalSpent - activeReserved < 1) {
      throw new BridgeBudgetExhaustedError(
        `Bridge budget exhausted (${totalSpent} spent, ${activeReserved} reserved, limit ${limit})`,
        { spent: totalSpent, limit, reserved: activeReserved, scope: "root" },
      );
    }
    totalSpent += 1;
  };

  const rootCtx = wrapContext(rootCharge);

  return {
    ctx: rootCtx,
    limit,
    spent: () => totalSpent,
    reserved: () => activeReserved,
    available: () => limit - totalSpent - activeReserved,
    hasRoom: (calls = 1) => {
      assertSafeNonNegativeInt(calls, "calls");
      return limit - totalSpent - activeReserved >= calls;
    },
    reserve: (calls: number, scopeName = "reserved") => makeReservation(null, calls, scopeName),
    tryReserve: (calls: number, scopeName = "reserved") => {
      assertSafeNonNegativeInt(calls, "reservation");
      if (limit - totalSpent - activeReserved < calls) return null;
      return makeReservation(null, calls, scopeName);
    },
  };
}
