import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useAgentSaveState } from "../../features/agents/AgentSaveButton";
import {
  PresenceIndicator,
  usePresenceStatus,
} from "../../features/presence/react";
import type { RelayData } from "../../features/relay/service";
import { AgentInstructions } from "../../features/agents/AgentInstructions";
import { ModelFamilyMenu } from "../../features/agents/ModelFamilyMenu";
import type {
  AgentCreateProps,
  AgentType,
  AgentViewProps,
} from "../../features/agents/service";
import type {
  HostedSettings,
  HostedLaunchSettings,
  RegisteredHostModels,
  RegisteredHostRuntime,
  RegisteredHostStatus,
  nativeRegisteredHosts,
} from "../../features/agents/registered-hosts";
import { CpuIcon } from "../../shared/design-system/icons";
import { abbreviatedPublicKey } from "../../shared/identity/public-key";
import { LoadingRegion } from "../../shared/design-system/ui/LoadingRegion";
import { Button } from "../../shared/design-system/ui/Button";
import { PreferenceRow } from "../../shared/design-system/ui/PreferenceRow";
import { Select } from "../../shared/design-system/ui/Select";
import { SettingsGroup } from "../../shared/design-system/ui/SettingsGroup";

export const REGISTERED_HOST_TYPE_KEY = "buzz.agents/registered-host";
export type RegisteredHostsClient = ReturnType<typeof nativeRegisteredHosts>;
export type HostedAgentConfig = Readonly<{
  host: string;
  generation: string;
  hostLabel?: string;
  runtimeId: string;
  harnessId?: string;
  instructions: string;
  modelId: string;
  effort?: string;
  catalogRevision?: string;
  modelsExpireAt?: number;
}>;
export const EMPTY_HOSTED_CONFIG: HostedAgentConfig = {
  host: "",
  generation: "",
  runtimeId: "",
  instructions: "",
  modelId: "",
};

const scopeChanged =
  "The selected account or community changed. Reopen this agent to continue.";

const runtimeTitle = (
  rt: Pick<RegisteredHostRuntime, "runtimeId" | "harnessId">,
) => {
  const id = rt.harnessId ?? rt.runtimeId.split("/").pop() ?? rt.runtimeId;
  return id === "buzz-agent"
    ? "Buzz agent"
    : id[0]
      ? `${id[0].toUpperCase()}${id.slice(1)}`
      : id;
};
const errMsg = (r: unknown, fb: string) =>
  r instanceof Error ? r.message : fb;

function readinessMessage(obs: RegisteredHostModels | undefined): string {
  if (!obs) return "";
  if (obs.availability !== "available")
    return `Host runtime is currently ${obs.availability.replaceAll("_", " ")}.`;
  if (obs.readiness === "logged-out")
    return "Sign in to this harness on the host computer, then choose Refresh.";
  if (obs.readiness !== "logged-in" && obs.readiness !== "not-applicable")
    return "Could not verify host readiness. Check the host setup and choose Refresh.";
  switch (obs.models.state) {
    case "available":
      return "";
    case "empty":
      return "No models were reported on this host.";
    case "unsupported":
      return "This host harness does not support model discovery.";
    case "unavailable":
      return `Host models are unavailable (${obs.models.reason}).`;
  }
}

// Both the picker and the pre-create freshness check use the selected host model.
function thinkingLevels(
  obs: RegisteredHostModels | undefined,
  modelId: string,
) {
  if (
    !obs ||
    readinessMessage(obs) ||
    !Number.isFinite(obs.expiresAt) ||
    obs.expiresAt * 1000 <= Date.now() ||
    obs.models.state !== "available" ||
    obs.models.catalog.selectedModel !== modelId
  )
    return [];
  return obs.models.catalog.thinkingLevels ?? [];
}

const noConnection = () => undefined;
const noSubscription = () => () => {};

export function createRegisteredHostType(
  hosts: RegisteredHostsClient,
  relayData?: RelayData,
): AgentType<HostedAgentConfig> {
  async function currentChoice(value: unknown, signal: AbortSignal) {
    const cfg = value as HostedAgentConfig | undefined;
    if (!cfg?.modelId || !cfg.catalogRevision || !cfg.modelsExpireAt)
      throw new Error("Choose a model on the host before creating the agent.");
    if (
      !Number.isFinite(cfg.modelsExpireAt) ||
      cfg.modelsExpireAt * 1000 <= Date.now()
    ) {
      const { host, generation, runtimeId, catalogRevision } = cfg;
      const result = await hosts.models(
        {
          host,
          generation,
          runtimeId,
          catalogRevision,
          ...(cfg.effort ? { modelId: cfg.modelId } : {}),
        },
        signal,
        true,
      );
      const problem = readinessMessage(result);
      if (problem) throw new Error(problem);
      if (
        !Number.isFinite(result.expiresAt) ||
        result.expiresAt * 1000 <= Date.now() ||
        result.models.state !== "available" ||
        !result.models.catalog.models.some((m) => m.id === cfg.modelId)
      )
        throw new Error(
          "The selected model is no longer available. Refresh and choose a model.",
        );
      if (
        cfg.effort &&
        !thinkingLevels(result, cfg.modelId).some((l) => l.value === cfg.effort)
      )
        throw new Error(
          "The selected Thinking level is no longer available. Choose a level again.",
        );
    }
    signal.throwIfAborted();
    return cfg;
  }

  function CreateConfiguration({
    config,
    onChange,
    disabled,
    harnessControl,
    fixedRuntime = false,
    onReadyChange,
  }: AgentCreateProps<HostedAgentConfig> & {
    harnessControl: ReactNode;
    fixedRuntime?: boolean;
    onReadyChange?: (ready: boolean) => void;
  }) {
    const cfg = config ?? EMPTY_HOSTED_CONFIG;
    const [scope] = useState(hosts.currentScope);
    const [status, setStatus] = useState<RegisteredHostStatus>();
    const [observation, setObservation] = useState<RegisteredHostModels>();
    const [error, setError] = useState("");
    const refresh = useRef(false);
    const [inspecting, setInspecting] = useState(!fixedRuntime);
    const [revoked, setRevoked] = useState(false);
    useEffect(() => {
      if (!scope || hosts.currentScope() !== scope) return;
      const signal = hosts.registrationSignal({
        host: cfg.host,
        generation: cfg.generation,
      });
      const retire = () => setRevoked(true);
      signal.addEventListener("abort", retire);
      return () => signal.removeEventListener("abort", retire);
    }, [scope, cfg.host, cfg.generation]);
    const [clock, setClock] = useState(Date.now);
    useEffect(() => {
      if (
        !inspecting ||
        revoked ||
        status ||
        error ||
        hosts.currentScope() !== scope
      )
        return;
      const ctrl = new AbortController();
      if (cfg.host && cfg.generation) {
        void hosts
          .status(
            { host: cfg.host, generation: cfg.generation },
            ctrl.signal,
            refresh.current,
          )
          .then(
            (result) => {
              if (!ctrl.signal.aborted) {
                refresh.current = false;
                setStatus(result);
              }
            },
            (reason) => {
              if (!ctrl.signal.aborted)
                setError(errMsg(reason, "Could not load host harnesses."));
            },
          );
      }
      return () => ctrl.abort();
    }, [scope, cfg.host, cfg.generation, status, error, inspecting, revoked]);

    const runtimes = revoked ? [] : (status?.runtimes ?? []);
    const runtime = runtimes.find((r) => r.runtimeId === cfg.runtimeId);
    const revision =
      status?.availability === "current" &&
      runtime?.configSupported &&
      runtime.availability === "available"
        ? status.catalogRevision
        : null;
    useEffect(() => {
      const ctrl = new AbortController();
      setObservation(undefined);
      setError("");
      if (
        !revoked &&
        revision &&
        status &&
        status.expiresAt * 1000 > Date.now() &&
        hosts.currentScope() === scope
      ) {
        void hosts
          .models(
            {
              host: cfg.host,
              generation: cfg.generation,
              runtimeId: cfg.runtimeId,
              catalogRevision: revision,
            },
            ctrl.signal,
          )
          .then(
            (result) => {
              if (!ctrl.signal.aborted) setObservation(result);
            },
            (reason) => {
              if (!ctrl.signal.aborted)
                setError(errMsg(reason, "Could not load host models."));
            },
          );
      }
      return () => ctrl.abort();
    }, [
      scope,
      cfg.host,
      cfg.generation,
      cfg.runtimeId,
      revision,
      status,
      revoked,
    ]);

    const expiresAt = Math.min(
      status?.expiresAt ?? 0,
      observation?.expiresAt ?? Infinity,
    );
    useEffect(() => {
      if (!expiresAt) return;
      const timer = window.setTimeout(
        () => setClock(Date.now()),
        Math.max(0, expiresAt * 1000 - Date.now()),
      );
      return () => window.clearTimeout(timer);
    }, [expiresAt]);
    const expired = Boolean(
      expiresAt && expiresAt * 1000 <= Math.max(clock, Date.now()),
    );
    const readiness = readinessMessage(observation);
    const models =
      !revoked &&
      revision &&
      !error &&
      !readiness &&
      observation?.models.state === "available"
        ? observation.models.catalog.models
        : [];
    const chosenModel = models.find((m) => m.id === cfg.modelId);
    const supportsThinking =
      observation?.models.state === "available" &&
      observation.models.catalog.thinkingLevels !== undefined;
    const [detail, setDetail] = useState<RegisteredHostModels>();
    const [detailError, setDetailError] = useState("");
    const [detailRetry, setDetailRetry] = useState<{ modelId: string }>();
    const [inspectedModel, setInspectedModel] = useState("");
    const inspectThinking = !fixedRuntime || inspectedModel === cfg.modelId;
    useEffect(() => {
      setDetail(undefined);
      setDetailError("");
      if (
        !inspectThinking ||
        !supportsThinking ||
        !chosenModel ||
        !revision ||
        revoked ||
        hosts.currentScope() !== scope
      )
        return;
      const ctrl = new AbortController();
      void hosts
        .models(
          {
            host: cfg.host,
            generation: cfg.generation,
            runtimeId: cfg.runtimeId,
            catalogRevision: revision,
            modelId: chosenModel.id,
          },
          ctrl.signal,
          detailRetry?.modelId === chosenModel.id,
        )
        .then(
          (result) => {
            if (ctrl.signal.aborted) return;
            const problem = readinessMessage(result);
            if (
              problem ||
              result.models.state !== "available" ||
              result.models.catalog.selectedModel !== chosenModel.id ||
              !result.models.catalog.thinkingLevels ||
              !(result.expiresAt * 1000 > Date.now())
            ) {
              setDetailError(problem || "Thinking choices are unavailable.");
            } else {
              setDetail(result);
            }
          },
          () => {
            if (!ctrl.signal.aborted)
              setDetailError("Could not load thinking levels.");
          },
        );
      return () => ctrl.abort();
    }, [
      cfg.host,
      cfg.generation,
      cfg.runtimeId,
      chosenModel,
      revision,
      revoked,
      scope,
      supportsThinking,
      inspectThinking,
      detailRetry,
    ]);
    const effortLabel = cfg.effort
      ? cfg.effort.charAt(0).toUpperCase() + cfg.effort.slice(1)
      : "Automatic";
    const levels = thinkingLevels(detail, cfg.modelId);
    function chooseModel(modelId: string, effort = "", detailExpiry?: number) {
      if (revoked || hosts.currentScope() !== scope || !revision) return;
      const validUntil = Math.min(expiresAt, detailExpiry ?? Infinity);
      if (!Number.isFinite(validUntil) || validUntil * 1000 <= Date.now()) {
        setError("Host choices expired. Refresh to load current models.");
        return;
      }
      onChange({
        ...cfg,
        modelId,
        effort,
        catalogRevision: revision,
        modelsExpireAt: validUntil,
      });
    }

    const note =
      (revoked && "This host is no longer registered.") ||
      error ||
      (expired
        ? chosenModel
          ? ""
          : "Host information expired. Refresh to load current models."
        : !status
          ? inspecting
            ? "Loading host harnesses…"
            : ""
          : status.availability !== "current"
            ? `Host status is ${status.availability}.`
            : !status.runtimes.length
              ? "No harnesses were reported on this host."
              : revision && !observation
                ? "Loading host models…"
                : fixedRuntime && !revision
                  ? "This harness is unavailable on the host."
                  : readiness);
    const awaitingChoices =
      fixedRuntime &&
      !revoked &&
      !error &&
      (!status || (revision && !observation));
    useLayoutEffect(() => {
      onReadyChange?.(Boolean(chosenModel));
    }, [onReadyChange, chosenModel]);
    return (
      <div className="grid gap-3">
        <SettingsGroup>
          {harnessControl}
          {fixedRuntime ? (
            <PreferenceRow
              title="Harness"
              trailing={runtimeTitle(
                runtime ?? { runtimeId: cfg.runtimeId, harnessId: null },
              )}
            />
          ) : (
            <PreferenceRow
              title="Harness"
              trailing={
                <Select
                  key={revoked ? "revoked" : "registered"}
                  label="Harness"
                  variant="compact"
                  align="end"
                  value={revoked ? "" : cfg.runtimeId}
                  placeholder={
                    revoked
                      ? "Unavailable"
                      : !status
                        ? "Loading…"
                        : "Choose a harness"
                  }
                  disabled={disabled || !runtimes.length || expired}
                  groups={[
                    {
                      label: "Host",
                      options: runtimes.map((r) => ({
                        value: r.runtimeId,
                        label: runtimeTitle(r),
                        disabled:
                          r.availability !== "available" || !r.configSupported,
                      })),
                    },
                  ]}
                  onValueChange={(runtimeId) => {
                    const found = runtimes.find(
                      (r) => r.runtimeId === runtimeId,
                    );
                    if (
                      revoked ||
                      expired ||
                      hosts.currentScope() !== scope ||
                      !found?.configSupported ||
                      found.availability !== "available"
                    )
                      return;
                    const { harnessId: _, ...rest } = cfg;
                    setObservation(undefined);
                    onChange({
                      ...rest,
                      effort: "",
                      runtimeId,
                      ...(found?.harnessId
                        ? { harnessId: found.harnessId }
                        : {}),
                      modelId: "",
                    });
                  }}
                />
              }
            />
          )}
          {cfg.runtimeId && (
            <ModelFamilyMenu
              label="Model"
              align="end"
              selected={{
                id: chosenModel?.id ?? (fixedRuntime ? cfg.modelId : ""),
                label:
                  chosenModel?.name ??
                  chosenModel?.id ??
                  (fixedRuntime && cfg.modelId
                    ? cfg.modelId
                    : "Choose a model"),
              }}
              onOpen={() => setInspecting(true)}
              menuMessage={awaitingChoices ? "Loading host models…" : undefined}
              models={models.map((m) => ({
                id: m.id,
                label: m.name ?? m.id,
                ...(m.description ? { description: m.description } : {}),
              }))}
              disabled={
                disabled || expired || (!awaitingChoices && !models.length)
              }
              onChange={(id) => {
                setInspectedModel(id);
                if (id !== cfg.modelId) {
                  setDetailRetry(undefined);
                  chooseModel(id);
                }
              }}
            />
          )}
          {cfg.modelId &&
            !revoked &&
            (supportsThinking || (fixedRuntime && !observation)) && (
              <Select
                label="Thinking"
                variant="preference"
                value={cfg.effort || ""}
                valueLabel={effortLabel}
                onOpenChange={(open) => {
                  if (open) {
                    setInspecting(true);
                    setInspectedModel(cfg.modelId);
                  }
                }}
                description={
                  detailError ||
                  (inspecting &&
                  inspectThinking &&
                  !detail &&
                  !error &&
                  !expired
                    ? "Loading thinking levels…"
                    : undefined)
                }
                disabled={disabled || expired}
                groups={[
                  {
                    label: "",
                    options: [
                      { value: "", label: "Automatic" },
                      ...(cfg.effort &&
                      !levels.some((level) => level.value === cfg.effort)
                        ? [
                            {
                              value: cfg.effort,
                              label: effortLabel,
                              disabled: true,
                            },
                          ]
                        : []),
                      ...levels.map((level) => ({
                        value: level.value,
                        label: level.name,
                      })),
                    ],
                  },
                ]}
                onValueChange={(effort) => {
                  if (effort === (cfg.effort || "")) return;
                  if (
                    effort &&
                    (!detail ||
                      !thinkingLevels(detail, cfg.modelId).some(
                        (l) => l.value === effort,
                      ))
                  ) {
                    setDetailError(
                      "Thinking choices expired. Refresh to choose a level.",
                    );
                    return;
                  }
                  if (chosenModel)
                    chooseModel(
                      chosenModel.id,
                      effort,
                      effort ? detail?.expiresAt : undefined,
                    );
                }}
              />
            )}
        </SettingsGroup>
        {detailError && !expired && !revoked && (
          <Button
            disabled={disabled}
            onClick={() => setDetailRetry({ modelId: cfg.modelId })}
          >
            Retry Thinking
          </Button>
        )}
        {note && !awaitingChoices && (
          <p
            role={error ? "alert" : "status"}
            className={`m-0 text-body-sm ${error ? "text-danger" : "text-secondary"}`}
          >
            {note}
          </p>
        )}
        {!revoked &&
          (error ||
            expired ||
            (status && note && (!revision || observation))) && (
            <div>
              <Button
                disabled={disabled}
                onClick={() => {
                  refresh.current = true;
                  setStatus(undefined);
                  setObservation(undefined);
                  if (!fixedRuntime)
                    onChange({ ...cfg, modelId: "", effort: "" });
                  setError("");
                }}
              >
                Refresh
              </Button>
            </div>
          )}
      </div>
    );
  }

  function IdentitySettings({ agent }: Pick<AgentViewProps, "agent">) {
    const { owner, relay, pubkey } = agent;
    const [scope] = useState(hosts.currentScope);
    const [settings, setSettings] = useState<HostedSettings>();
    const [edit, setEdit] = useState<HostedAgentConfig>();
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [action, setAction] = useState<"save" | "start" | "stop">();
    const [waitingFor, setWaitingFor] = useState<"online" | "offline">();
    const active = useRef<AbortController | null>(null);
    const connection = useSyncExternalStore(
      relayData?.subscribe ?? noSubscription,
      relayData?.snapshot ?? noConnection,
    );
    const session =
      connection?.status === "ready" &&
      !connection.cached &&
      connection.viewer === owner &&
      scope &&
      connection.origin === scope.community &&
      scope === hosts.currentScope()
        ? connection.session
        : undefined;
    const presence = usePresenceStatus(session?.presence, pubkey, true);
    const reachable = presence === "online" || presence === "away";
    useEffect(() => {
      if (!waitingFor) return;
      if (
        (waitingFor === "online" && reachable) ||
        (waitingFor === "offline" && presence === "offline")
      ) {
        setWaitingFor(undefined);
      }
    }, [waitingFor, reachable, presence]);
    useEffect(() => {
      if (!waitingFor) return;
      const timer = window.setTimeout(() => {
        setWaitingFor(undefined);
        setNotice("The expected presence change has not been confirmed.");
      }, 60_000);
      return () => window.clearTimeout(timer);
    }, [waitingFor]);

    const launch = (view: HostedSettings): HostedLaunchSettings =>
      view.saved ?? {
        model: view.modelId ?? "",
        effort: view.effort,
        instructions: view.instructions,
      };
    useEffect(() => {
      const ctrl = new AbortController();
      active.current = ctrl;
      void hosts.settings({ owner, relay, pubkey }, ctrl.signal).then(
        (result) => {
          if (!ctrl.signal.aborted) setSettings(result);
        },
        (reason) => {
          if (!ctrl.signal.aborted)
            setError(errMsg(reason, "Could not load the saved host settings."));
        },
      );
      return () => ctrl.abort();
    }, [owner, relay, pubkey]);

    const baseline = settings && launch(settings);
    const config =
      edit ??
      (settings &&
        baseline && {
          host: settings.host,
          generation: settings.generation,
          runtimeId: settings.runtimeId,
          modelId: baseline.model,
          instructions: baseline.instructions ?? "",
          effort: baseline.effort ?? "",
        });
    const dirty = Boolean(
      config &&
        baseline &&
        (config.modelId !== baseline.model ||
          (config.effort || null) !== baseline.effort ||
          config.instructions !== (baseline.instructions ?? "")),
    );
    const busy = action !== undefined;
    useAgentSaveState(dirty, busy);
    async function apply(choice: "save" | "start" | "stop") {
      const ctrl = active.current;
      if (!settings || !config || busy || !ctrl || ctrl.signal.aborted) return;
      setError("");
      setNotice("");
      if (scope !== hosts.currentScope()) {
        setError(scopeChanged);
        return;
      }
      if (
        choice !== "save" &&
        (!session ||
          waitingFor ||
          connection !== relayData?.snapshot() ||
          (choice === "start"
            ? session.presence.status(pubkey) !== "offline" || dirty
            : !["online", "away"].includes(session.presence.status(pubkey))))
      )
        return;
      setAction(choice);
      try {
        if (choice === "save") {
          const result = await hosts.saveSettings(
            agent,
            settings,
            {
              model: config.modelId,
              effort: config.effort || null,
              instructions: config.instructions || null,
            },
            ctrl.signal,
          );
          if (!ctrl.signal.aborted) {
            setSettings(result);
            setEdit(undefined);
          }
        } else if (choice === "stop" && session && relayData) {
          const changed = new AbortController();
          const unsubscribe = relayData.subscribe(() => {
            const now = relayData.snapshot();
            if (
              hosts.currentScope() !== scope ||
              now.session !== session ||
              now.status !== "ready" ||
              now.cached
            )
              changed.abort();
          });
          try {
            await session.requestAgentShutdown(
              pubkey,
              AbortSignal.any([
                ctrl.signal,
                changed.signal,
                hosts.registrationSignal(settings),
              ]),
            );
            if (!ctrl.signal.aborted && !changed.signal.aborted) {
              setWaitingFor("offline");
              session.presence.refresh();
            }
          } finally {
            unsubscribe();
          }
        } else if (choice === "start") {
          const result = await hosts.start(agent, settings, ctrl.signal);
          if (!ctrl.signal.aborted) {
            setSettings(result.settings);
            setEdit(undefined);
            if (result.applied) {
              setWaitingFor("online");
              session?.presence.refresh();
              setNotice("The host confirmed Start.");
            } else
              setError(
                `Start was not confirmed (${result.state}). Check that the agent is stopped on the host, then retry.`,
              );
          }
        }
      } catch (reason) {
        if (!ctrl.signal.aborted)
          setError(errMsg(reason, "Host settings operation failed."));
      } finally {
        if (!ctrl.signal.aborted) setAction(undefined);
      }
    }

    if (hosts.currentScope() !== scope)
      return (
        <p role="alert" className="m-0 text-body-sm text-danger">
          {scopeChanged}
        </p>
      );

    return (
      <LoadingRegion
        pending={!settings && !error}
        label="Loading host settings…"
        statusVisibility="screen-reader"
      >
        {settings && config && (
          <div className="grid gap-3">
            <CreateConfiguration
              config={config}
              disabled={busy}
              onChange={setEdit}
              fixedRuntime
              harnessControl={
                <PreferenceRow
                  title="Runs on"
                  trailing={
                    settings.hostLabel ||
                    abbreviatedPublicKey(settings.host) ||
                    settings.host
                  }
                />
              }
            />
            <AgentInstructions
              value={config.instructions}
              disabled={busy}
              onChange={(instructions) => setEdit({ ...config, instructions })}
            />
            {settings.saved && (
              <details>
                <summary className="cursor-pointer text-body-sm text-secondary">
                  Saved for next Start
                </summary>
                <SettingsGroup>
                  <PreferenceRow
                    title="Last applied on host"
                    subtitle={settings.instructions || "No instructions saved."}
                    trailing={`${settings.modelId ?? "Harness default"} · ${settings.effort ?? "Automatic"}`}
                  />
                </SettingsGroup>
              </details>
            )}
            {(dirty || action === "save") && (
              <div>
                <Button
                  variant="primary"
                  disabled={!dirty || !config.modelId || busy}
                  loading={action === "save"}
                  onClick={() => void apply("save")}
                >
                  Save for next Start
                </Button>
              </div>
            )}
            <details>
              <summary className="cursor-pointer text-body-sm text-secondary">
                Host controls{" · "}
                {session && presence !== "unknown" ? (
                  <PresenceIndicator
                    presence={session.presence}
                    pubkey={pubkey}
                    profile
                  />
                ) : (
                  "Status unavailable"
                )}
              </summary>
              <div className="mt-2" aria-live="polite">
                {waitingFor
                  ? waitingFor === "offline"
                    ? "Stop requested. Waiting for Offline…"
                    : "Waiting for Online…"
                  : presence !== "unknown" && (
                      <Button
                        disabled={busy || (!reachable && dirty)}
                        loading={action === "start" || action === "stop"}
                        onClick={() => void apply(reachable ? "stop" : "start")}
                      >
                        {reachable ? "Stop" : "Start"}
                      </Button>
                    )}
              </div>
            </details>
          </div>
        )}
        {notice && (
          <p role="status" className="m-0 text-body-sm text-secondary">
            {notice}
          </p>
        )}
        {error && (
          <p role="alert" className="m-0 text-body-sm text-danger">
            {error}
          </p>
        )}
      </LoadingRegion>
    );
  }

  return {
    id: "registered-host",
    title: "Registered host",
    icon: CpuIcon,
    defaults: () => ({ config: EMPTY_HOSTED_CONFIG }),
    adopt: (carry, saved) => ({
      ...saved,
      instructions: carry.instructions ?? saved.instructions,
    }),
    carry: (saved) => ({ instructions: saved.instructions ?? "" }),
    summary: (agent) => {
      const cfg = agent.config;
      if (!cfg?.runtimeId) return cfg?.hostLabel || "Registered host";
      return `${runtimeTitle({ runtimeId: cfg.runtimeId, harnessId: cfg.harnessId ?? null })} · ${cfg.modelId || cfg.hostLabel || "Registered host"}`;
    },
    CreateConfiguration,
    Create: ({
      config,
      onChange,
      disabled,
    }: AgentCreateProps<HostedAgentConfig>) => {
      const cfg = config ?? EMPTY_HOSTED_CONFIG;
      return (
        <AgentInstructions
          creation
          value={cfg.instructions}
          disabled={disabled}
          onChange={(instructions) => onChange({ ...cfg, instructions })}
        />
      );
    },
    tabs: [
      {
        id: "settings",
        title: "Settings",
        role: "settings",
        splitSettings: true,
        component: ({
          agent,
          settingsSection,
          settingsContent,
        }: AgentViewProps<HostedAgentConfig>) => (
          <div className="grid gap-4">
            {settingsSection !== "runtime" && (
              <IdentitySettings
                key={JSON.stringify([agent.owner, agent.relay, agent.pubkey])}
                agent={agent}
              />
            )}
            {settingsSection !== "identity" && settingsContent}
          </div>
        ),
      },
    ],
    remote: {
      reportsPresence: true,
      async resumeProvision(saved, next, signal) {
        const retained = saved as HostedAgentConfig | undefined;
        const draft = await currentChoice(next, signal);
        if (
          !retained ||
          retained.host !== draft.host ||
          retained.generation !== draft.generation ||
          retained.runtimeId !== draft.runtimeId ||
          retained.instructions !== draft.instructions ||
          (retained.effort || "") !== (draft.effort || "") ||
          (retained.modelId && retained.modelId !== draft.modelId)
        )
          throw new Error(
            "This unfinished agent is bound to its original host, harness, model, Thinking and instructions.",
          );
      },
      async provision({ name, picture, config, signal }) {
        const cfg = await currentChoice(config, signal);
        return hosts.provision(
          {
            host: cfg.host,
            generation: cfg.generation,
            runtimeId: cfg.runtimeId,
            name,
            ...(picture ? { picture } : {}),
            ...(cfg.effort ? { effort: cfg.effort } : {}),
            ...(cfg.instructions ? { instructions: cfg.instructions } : {}),
          },
          signal,
        );
      },
      async activate({ pubkey, name, auth, config, signal }) {
        const cfg = config as HostedAgentConfig | undefined;
        if (!cfg?.host || !cfg.generation || !cfg.runtimeId)
          throw new Error(
            "The saved host placement is incomplete. Remove the unfinished agent before creating it again.",
          );
        await hosts.activate(
          {
            pubkey,
            name,
            nipOa: auth,
            host: cfg.host,
            generation: cfg.generation,
            runtimeId: cfg.runtimeId,
            modelId: cfg.modelId,
            ...(cfg.effort ? { effort: cfg.effort } : {}),
            ...(cfg.catalogRevision
              ? { catalogRevision: cfg.catalogRevision }
              : {}),
          },
          signal,
        );
      },
      profile: ({ pubkey, name, picture, signal }) =>
        hosts.profile(
          { pubkey, name, ...(picture ? { picture } : {}) },
          signal,
        ),
      remove: ({ pubkey, signal }) => hosts.remove({ pubkey }, signal),
    },
  };
}
