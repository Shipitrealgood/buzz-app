import { invoke } from "@tauri-apps/api/core";
import { relayOrigin } from "../communities/destination";
import type { NipOaAuthorization } from "../host/service";

export type RegisteredHostScope = Readonly<{
  owner: string;
  community: string;
}>;

export type RegisteredHost = RegisteredHostScope &
  Readonly<{
    host: string;
    generation: string;
    label: string | null;
    registration:
      | "registered"
      | "unpair-pending"
      | "unpaired"
      | "pair-pending"
      | "pair-expired";
    /** Recovery verifies registration, never runtime liveness or readiness. */
    availability: "unavailable";
  }>;

export type RegisteredHostDirectory = RegisteredHostScope &
  Readonly<{
    registry: "available" | "unavailable" | "unsupported";
    hosts: readonly RegisteredHost[];
  }>;

/** Desktop Create reads the current directory once. No scope means no lookup. */
export type LoadRegisteredHosts = (
  signal: AbortSignal,
) => Promise<RegisteredHostDirectory | undefined>;

export type HostRuntimeAvailability =
  | "available"
  | "adapter_missing"
  | "adapter_outdated"
  | "cli_missing"
  | "not_installed";
export type HostReadiness =
  | "logged-in"
  | "logged-out"
  | "not-applicable"
  | "unknown"
  | "config-invalid"
  | "unsupported";
export type RegisteredHostRuntime = Readonly<{
  runtimeId: string;
  harnessId: string | null;
  availability: HostRuntimeAvailability | null;
  version: string | null;
  configSupported: boolean;
}>;
export type RegisteredHostStatus = Readonly<{
  availability: "unknown" | "current" | "stale" | "unavailable" | "revoked";
  catalogRevision: string | null;
  expiresAt: number;
  runtimes: readonly RegisteredHostRuntime[];
}>;
export type RegisteredHostModel = Readonly<{
  id: string;
  name: string | null;
  description: string | null;
}>;

type HostedAgent = Readonly<{ pubkey: string; relay: string; owner: string }>;
export type HostedLaunchSettings = Readonly<{
  model: string;
  effort: string | null;
  instructions: string | null;
}>;

export type HostedSettings = Readonly<{
  host: string;
  generation: string;
  hostLabel: string | null;
  runtimeId: string;
  operationId: string;
  saved: HostedLaunchSettings | null;
  modelId: string | null;
  effort: string | null;
  instructions: string | null;
}>;

export type RegisteredHostModels = Readonly<{
  expiresAt: number;
  readiness: HostReadiness;
  availability: HostRuntimeAvailability;
  models:
    | {
        state: "available";
        catalog: {
          models: readonly RegisteredHostModel[];
          selectedModel?: string | null;
          thinkingLevels?: readonly { value: string; name: string }[];
        };
      }
    | { state: "empty" | "unsupported" }
    | { state: "unavailable"; reason: string };
}>;

type HostPlacement = Readonly<{ host: string; generation: string }>;
type ModelQuery = HostPlacement &
  Readonly<{
    runtimeId: string;
    catalogRevision: string;
    modelId?: string;
  }>;

type ChoiceRead<T> = { value?: T; pending?: Promise<T> };

function fresh(value?: { expiresAt: number }) {
  return (
    value &&
    Number.isFinite(value.expiresAt) &&
    value.expiresAt * 1000 > Date.now()
  );
}

async function scopedInvoke<T>(
  currentScope: () => RegisteredHostScope | undefined,
  signal: AbortSignal,
  command: string,
  payload: (scope: RegisteredHostScope) => Record<string, unknown>,
  verify?: (result: T, scope: RegisteredHostScope) => void,
): Promise<T> {
  signal.throwIfAborted();
  const scope = currentScope();
  if (!scope) throw new Error("Select a community and identity first");
  const { owner, community } = scope;
  const check = () => {
    signal.throwIfAborted();
    if (
      currentScope() !== scope ||
      scope.owner !== owner ||
      scope.community !== community
    )
      throw new Error("Registered host recovery scope changed");
  };
  let result: T;
  try {
    result = await invoke<T>(command, payload(scope));
  } catch (error) {
    check();
    throw typeof error === "string" ? new Error(error) : error;
  }
  check();
  verify?.(result, scope);
  return result;
}

const defined = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

/** Native-only, finite read/control adapter for registered hosts. The caller
 * supplies a session scope object whose identity changes on account/community
 * transitions, including A → B → A. No secret key or raw signing crosses IPC. */
export function nativeRegisteredHosts(
  currentScope: () => RegisteredHostScope | undefined,
) {
  const run = <T>(
    signal: AbortSignal,
    cmd: string,
    payload: (scope: RegisteredHostScope) => Record<string, unknown>,
    verify?: (result: T, scope: RegisteredHostScope) => void,
  ) => scopedInvoke<T>(currentScope, signal, cmd, payload, verify);
  const inputRun = <T>(
    signal: AbortSignal,
    cmd: string,
    extra: Record<string, unknown>,
  ) => run<T>(signal, cmd, (s) => ({ input: defined({ ...s, ...extra }) }));
  const agentScope = (agent: HostedAgent, scope: RegisteredHostScope) => {
    if (
      agent.owner !== scope.owner ||
      relayOrigin(agent.relay) !== scope.community
    )
      throw new Error(
        "Select this agent’s community and owner to manage its host settings.",
      );
    return { ...scope, pubkey: agent.pubkey };
  };
  // Only discovery is reusable. Native settings reads and every write retain
  // their normal session, registration and reservation checks.
  type Choices = {
    registration: AbortController;
    lifetime: AbortController;
    status: ChoiceRead<RegisteredHostStatus>;
    models: Map<string, ChoiceRead<RegisteredHostModels>>;
  };
  async function readChoice<T extends { expiresAt: number }>(
    slot: ChoiceRead<T>,
    signal: AbortSignal,
    load: () => Promise<T>,
    usable: (value: T) => boolean,
  ): Promise<T> {
    signal.throwIfAborted();
    const scope = currentScope();
    if (slot.value && fresh(slot.value)) return slot.value;
    if (!slot.pending) {
      // Tauri invokes cannot be cancelled. A second view can join the same
      // native read after the first view closes. Each checks its own signal.
      slot.pending = load()
        .then((value) => {
          if (fresh(value) && usable(value)) slot.value = value;
          return value;
        })
        .finally(() => {
          delete slot.pending;
        });
    }
    const result = await slot.pending;
    signal.throwIfAborted();
    if (currentScope() !== scope)
      throw new Error("Registered host recovery scope changed");
    return result;
  }
  const sessions = new WeakMap<RegisteredHostScope, Map<string, Choices>>();
  function choices(placement: HostPlacement, refresh = false) {
    const session = currentScope();
    if (!session) throw new Error("Select a community and identity first");
    let hosts = sessions.get(session);
    if (!hosts) {
      hosts = new Map();
      sessions.set(session, hosts);
    }
    const key = JSON.stringify([placement.host, placement.generation]);
    let entry = hosts.get(key);
    if (!entry || refresh) {
      // Refresh also retires the results of pending IPC in other pickers.
      entry?.lifetime.abort();
      entry = {
        registration: entry?.registration ?? new AbortController(),
        lifetime: new AbortController(),
        status: {},
        models: new Map(),
      };
      hosts.set(key, entry);
    }
    return entry;
  }
  return {
    currentScope,
    registrationSignal: (input: HostPlacement) =>
      choices(input).registration.signal,
    recover(signal: AbortSignal): Promise<RegisteredHostDirectory> {
      return run<RegisteredHostDirectory>(
        signal,
        "registered_host_recover",
        ({ owner, community }) => ({ owner, community }),
        (r, scope) => {
          const { owner, community } = scope;
          if (
            r.owner !== owner ||
            r.community !== community ||
            r.hosts.some((h) => h.owner !== owner || h.community !== community)
          )
            throw new Error("Registered host recovery returned another scope");
          const cached = sessions.get(scope);
          if (!cached) return;
          const registrations = new Map(
            r.hosts.map((h) => [
              JSON.stringify([h.host, h.generation]),
              h.registration,
            ]),
          );
          for (const [key, entry] of cached) {
            const state = registrations.get(key);
            if (
              state === "registered" ||
              (!state && r.registry !== "available")
            )
              continue;
            entry.registration.abort();
            entry.lifetime.abort();
            cached.delete(key);
          }
        },
      );
    },
    async status(
      input: HostPlacement,
      signal: AbortSignal,
      refresh = false,
    ): Promise<RegisteredHostStatus> {
      signal.throwIfAborted();
      const entry = choices(input, refresh);
      return readChoice(
        entry.status,
        signal,
        () =>
          run<RegisteredHostStatus>(
            entry.lifetime.signal,
            "registered_host_status",
            (s) => ({ ...s, ...input }),
          ),
        (result) => result.availability === "current",
      );
    },
    settings: (
      agent: HostedAgent,
      signal: AbortSignal,
    ): Promise<HostedSettings> =>
      run(signal, "registered_host_settings", (s) => agentScope(agent, s)),
    saveSettings: (
      agent: HostedAgent,
      viewed: HostedSettings,
      settings: HostedLaunchSettings,
      signal: AbortSignal,
    ): Promise<HostedSettings> =>
      run(signal, "registered_host_save_settings", (s) => ({
        input: {
          ...agentScope(agent, s),
          operationId: viewed.operationId,
          saved: viewed.saved,
          settings,
        },
      })),
    start: (
      agent: HostedAgent,
      viewed: HostedSettings,
      signal: AbortSignal,
    ): Promise<{ settings: HostedSettings; applied: boolean; state: string }> =>
      run(signal, "registered_host_start", (s) => ({
        input: {
          ...agentScope(agent, s),
          operationId: viewed.operationId,
          saved: viewed.saved,
        },
      })),
    async models(
      input: ModelQuery,
      signal: AbortSignal,
      refresh = false,
    ): Promise<RegisteredHostModels> {
      signal.throwIfAborted();
      const entry = choices(input);
      const key = JSON.stringify([
        input.runtimeId,
        input.catalogRevision,
        input.modelId ?? null,
      ]);
      for (const [query, result] of entry.models) {
        if (!result.pending && !fresh(result.value)) entry.models.delete(query);
      }
      let slot = entry.models.get(key);
      if (!slot || (refresh && !slot.pending)) {
        slot = {};
        entry.models.set(key, slot);
      }
      return readChoice(
        slot,
        signal,
        () =>
          inputRun<RegisteredHostModels>(
            entry.lifetime.signal,
            "registered_host_models",
            input,
          ),
        (result) =>
          result.availability === "available" &&
          (result.readiness === "logged-in" ||
            result.readiness === "not-applicable") &&
          result.models.state === "available" &&
          (!input.modelId ||
            result.models.catalog.selectedModel === input.modelId),
      );
    },
    async provision(
      input: Readonly<{
        host: string;
        generation: string;
        runtimeId: string;
        name: string;
        picture?: string;
        instructions?: string;
        effort?: string;
      }>,
      signal: AbortSignal,
    ): Promise<Readonly<{ pubkey: string; picture?: string }>> {
      const r = await inputRun<
        Readonly<{ pubkey: string; picture?: string | null }>
      >(signal, "registered_host_provision", input);
      return {
        pubkey: r.pubkey,
        ...(r.picture != null ? { picture: r.picture } : {}),
      };
    },
    activate: (
      input: Readonly<{
        pubkey: string;
        name: string;
        nipOa: NipOaAuthorization;
        host?: string;
        generation?: string;
        runtimeId?: string;
        modelId?: string;
        catalogRevision?: string;
        effort?: string;
      }>,
      signal: AbortSignal,
    ): Promise<void> => inputRun(signal, "registered_host_activate", input),
    profile: (
      input: Readonly<{ pubkey: string; name: string; picture?: string }>,
      signal: AbortSignal,
    ): Promise<void> => inputRun(signal, "registered_host_profile", input),
    remove: (
      input: Readonly<{ pubkey: string }>,
      signal: AbortSignal,
    ): Promise<void> =>
      run(signal, "registered_host_remove", (s) => ({ ...s, ...input })),
  };
}
