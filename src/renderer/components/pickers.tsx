import { useMemo, useState } from 'react';
import type { ModeInfo, ModelInfo, PermissionPreset } from '../../shared/protocol';
import type { ModelRouterDefinition } from '../../shared/model-router';
import { formatTokens, nonEmpty, providerOf, shortModelName } from '../lib/format';
import { Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Icon } from './ui';

const MODE_ICONS: Record<string, string> = { build: 'zap', ask: 'message', plan: 'file-text', review: 'git-pull' };

export function modeIcon(modeId: string | undefined, kind?: string): string {
    if (kind === 'custom-agent') {
        return 'users';
    }

    return MODE_ICONS[modeId ?? ''] ?? 'sliders';
}

interface ModePickerProps {
    readonly modes: ModeInfo[];
    readonly value?: string;
    readonly onSelect: (modeId: string) => Promise<void> | void;
    readonly disabled?: boolean;
}

/** Agent / mode picker: built-in modes and the workspace's custom agents. */
export function ModePicker({ modes, value, onSelect, disabled }: ModePickerProps): React.ReactNode {
    const active = modes.find((mode) => mode.id === value) ?? modes.find((mode) => mode.isDefault);

    return (
        <Dropdown
            disabled={Boolean(disabled) || modes.length === 0}
            align="start"
            triggerClass="htp-chip"
            triggerTitle={nonEmpty(active?.description) ?? 'Choose the agent'}
            label={
                <>
                    <Icon name={modeIcon(active?.id, active?.kind)} size={15} />
                    <span className="htp-truncate">{active?.name ?? 'Agent'}</span>
                </>
            }
        >
            {(close) => [
                <DropdownHeader key="built-in">Built-in</DropdownHeader>,
                ...modes
                    .filter((mode) => mode.kind === 'builtin')
                    .map((mode) => (
                        <DropdownItem
                            key={mode.id}
                            active={mode.id === active?.id}
                            icon={modeIcon(mode.id, mode.kind)}
                            detail={mode.description}
                            onSelect={() => {
                                close();
                                void onSelect(mode.id);
                            }}
                        >
                            {mode.name}
                        </DropdownItem>
                    )),
                ...(modes.some((mode) => mode.kind === 'custom-agent')
                    ? [
                          <DropdownHeader key="custom">Custom agents</DropdownHeader>,
                          ...modes
                              .filter((mode) => mode.kind === 'custom-agent')
                              .map((mode) => (
                                  <DropdownItem
                                      key={mode.id}
                                      active={mode.id === active?.id}
                                      icon={modeIcon(mode.id, mode.kind)}
                                      detail={mode.description}
                                      onSelect={() => {
                                          close();
                                          void onSelect(mode.id);
                                      }}
                                  >
                                      {mode.name}
                                  </DropdownItem>
                              )),
                      ]
                    : []),
            ]}
        </Dropdown>
    );
}

export function effortLabel(effort: string | null): string {
    if (effort === 'enabled' || effort === 'disabled') {
        return effort === 'enabled' ? 'On' : 'Off';
    }

    if (effort === 'xhigh') {
        return 'Extra high';
    }

    return effort ? effort.charAt(0).toUpperCase() + effort.slice(1) : 'Default';
}

export function ReasoningPicker({
    efforts,
    value,
    onSelect,
    disabled,
}: {
    readonly efforts: string[];
    readonly value: string | null;
    readonly onSelect: (effort: string | null) => void;
    readonly disabled?: boolean;
}): React.ReactNode {
    return (
        <Dropdown
            align="end"
            up
            triggerClass="htp-chip"
            triggerTitle="Reasoning effort"
            label={<>Reasoning · {effortLabel(value)}</>}
            disabled={disabled}
        >
            {(close) => [
                <DropdownHeader key="heading">Reasoning</DropdownHeader>,
                ...[null, ...efforts].map((effort) => (
                    <DropdownItem
                        key={effort ?? 'default'}
                        active={effort === value}
                        onSelect={() => {
                            close();

                            if (effort !== value) {
                                onSelect(effort);
                            }
                        }}
                    >
                        {effortLabel(effort)}
                    </DropdownItem>
                )),
            ]}
        </Dropdown>
    );
}

interface ModelPickerProps {
    readonly models: ModelInfo[];
    readonly value?: string;
    readonly defaultModelId?: string;
    readonly onSelect: (modelId: string) => Promise<void> | void;
    readonly disabled?: boolean;
    readonly emptyLabel?: string;
    readonly onSelectDefault?: () => void;
    readonly defaultOptionLabel?: string;
    /** Router choices are omitted in concrete-model-only settings. */
    readonly routers?: ModelRouterDefinition[];
    readonly routerId?: string;
    readonly routerName?: string;
    readonly onSelectRouter?: (routerId: string) => Promise<void> | void;
}

/** Model picker with search. Only models whose provider has credentials, or that need none, are offered. */
export function ModelPicker({
    models,
    value,
    defaultModelId,
    onSelect,
    disabled,
    emptyLabel = 'Default model',
    onSelectDefault,
    defaultOptionLabel,
    routers,
    routerId,
    routerName,
    onSelectRouter,
}: ModelPickerProps): React.ReactNode {
    const [query, setQuery] = useState('');
    const available = useMemo(() => models.filter((model) => model.hasApiKey), [models]);
    const active = routerId ? undefined : available.find((model) => model.id === value);
    const activeRouterName = routerId
        ? (routerName ?? routers?.find((router) => router.id === routerId)?.displayName ?? routerId)
        : undefined;
    const shownRouters = (routers ?? []).filter((router) => {
        const needle = query.trim().toLowerCase();

        return (
            !needle ||
            [router.id, router.displayName, router.description].some((text) => text?.toLowerCase().includes(needle))
        );
    });
    const shown = useMemo(() => {
        const needle = query.trim().toLowerCase();
        const matching = needle
            ? available.filter(
                  (model) =>
                      model.id.toLowerCase().includes(needle) || model.displayName?.toLowerCase().includes(needle),
              )
            : available;

        return [...matching].sort((a, b) => {
            if (a.id === defaultModelId) {
                return -1;
            }

            if (b.id === defaultModelId) {
                return 1;
            }

            return (
                b.useCount - a.useCount ||
                providerOf(a.id).localeCompare(providerOf(b.id)) ||
                a.modelName.localeCompare(b.modelName)
            );
        });
    }, [available, query, defaultModelId]);

    let triggerTitle = 'Choose a model';

    if (activeRouterName) {
        triggerTitle = `Model router: ${activeRouterName}`;
    } else if (active) {
        triggerTitle = `${active.id} at ${providerOf(active.id)}`;
    }

    let modelHeader: React.ReactNode;

    if (available.length === 0) {
        modelHeader = (
            <DropdownHeader key="none">
                No model has credentials. Add an API key to the environment or start Ollama.
            </DropdownHeader>
        );
    } else if (shown.length === 0) {
        modelHeader = <DropdownHeader key="empty">No model matches "{query}"</DropdownHeader>;
    } else {
        modelHeader = (
            <DropdownHeader key="count">
                {query ? `${shown.length} matches` : `${available.length} available · most selected first`}
            </DropdownHeader>
        );
    }

    return (
        <Dropdown
            disabled={disabled}
            align="end"
            className="htp-model-picker"
            triggerClass="htp-chip"
            triggerTitle={triggerTitle}
            label={
                <>
                    <Icon name={routerId ? 'sliders' : 'chip'} size={15} />
                    <span className="htp-truncate">
                        {activeRouterName ?? (active ? (active.displayName ?? shortModelName(active.id)) : emptyLabel)}
                    </span>
                </>
            }
        >
            {(close) => [
                <li key="search" className="htp-menu__search">
                    <Icon name="search" size={14} />
                    <input
                        className="cyber-input cyber-input--sm"
                        type="search"
                        placeholder={`Search ${available.length} models${routers ? ' and routers' : ''}`}
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        onClick={(event) => event.stopPropagation()}
                        autoFocus
                    />
                </li>,
                ...(onSelectDefault && !query.trim()
                    ? [
                          <DropdownItem
                              key="default"
                              active={!value && !routerId}
                              icon="chip"
                              onSelect={() => {
                                  close();
                                  onSelectDefault();
                              }}
                          >
                              {defaultOptionLabel ?? emptyLabel}
                          </DropdownItem>,
                      ]
                    : []),
                ...(shownRouters.length && onSelectRouter
                    ? [
                          <DropdownHeader key="routers">Model Routers</DropdownHeader>,
                          ...shownRouters.map((router) => (
                              <DropdownItem
                                  key={`router-${router.id}`}
                                  icon="sliders"
                                  active={routerId === router.id}
                                  detail={router.description ?? `${router.routes.length} routes · fixed`}
                                  onSelect={() => {
                                      close();
                                      void onSelectRouter(router.id);
                                  }}
                              >
                                  {router.displayName}
                              </DropdownItem>
                          )),
                          <DropdownDivider key="routers-divider" />,
                      ]
                    : []),
                modelHeader,
                ...shown.map((model, index) => {
                    const provider = providerOf(model.id);
                    const startsProviderGroup = index === 0 || provider !== providerOf(shown[index - 1].id);

                    return [
                        startsProviderGroup && index > 0 && <DropdownDivider key={`divider-${model.id}`} />,
                        startsProviderGroup && (
                            <DropdownHeader key={`h-${model.id}`} className="htp-menu__provider">
                                {provider}
                            </DropdownHeader>
                        ),
                        <DropdownItem
                            key={model.id}
                            active={model.id === active?.id}
                            detail={
                                <>
                                    {model.useCount > 0 && (
                                        <span className="htp-menu__count">
                                            {formatTokens(model.useCount)} selections
                                        </span>
                                    )}
                                    {model.releaseDate && <span>{model.releaseDate}</span>}
                                </>
                            }
                            onSelect={() => {
                                close();
                                void onSelect(model.id);
                            }}
                        >
                            {model.displayName ?? model.modelName}
                        </DropdownItem>,
                    ];
                }),
            ]}
        </Dropdown>
    );
}

export const PERMISSION_LABELS: Record<PermissionPreset, { label: string; detail: string }> = {
    manual: {
        label: 'Manual permissions',
        detail: 'Commands, MCP tools and external host file tools ask for approval. Workspace file access is allowed.',
    },
    'allow-all': {
        label: 'Allow all',
        detail: 'Tools may run without asking, including destructive operations on external host files.',
    },
};

interface PermissionPickerProps {
    readonly value: PermissionPreset;
    readonly externalHostFilesApproved?: boolean;
    readonly onSelect: (preset: PermissionPreset) => Promise<void> | void;
    readonly disabled?: boolean;
}

/** Permission level of the session: manual review or allow-all. */
export function PermissionPicker({
    value,
    externalHostFilesApproved = false,
    onSelect,
    disabled,
}: PermissionPickerProps): React.ReactNode {
    const legacy = value === 'allow-all' && !externalHostFilesApproved;
    const label = legacy ? 'Allow all (host files ask)' : PERMISSION_LABELS[value].label;
    const detail = legacy
        ? 'External host file tools still ask. Select Allow all again to approve that access explicitly.'
        : PERMISSION_LABELS[value].detail;

    return (
        <Dropdown
            disabled={disabled}
            align="end"
            up
            triggerClass="htp-chip"
            triggerTitle={detail}
            label={
                <>
                    <Icon name={value === 'allow-all' ? 'unlock' : 'shield'} size={15} />
                    <span>{label}</span>
                </>
            }
        >
            {(close) =>
                (['manual', 'allow-all'] as const).map((preset) => (
                    <DropdownItem
                        key={preset}
                        active={preset === value && !legacy}
                        icon={preset === 'allow-all' ? 'unlock' : 'shield'}
                        danger={preset === 'allow-all'}
                        detail={PERMISSION_LABELS[preset].detail}
                        onSelect={() => {
                            close();
                            void onSelect(preset);
                        }}
                    >
                        {PERMISSION_LABELS[preset].label}
                    </DropdownItem>
                ))
            }
        </Dropdown>
    );
}
