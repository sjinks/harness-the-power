const SETTINGS_TABS = [
    { id: 'agent', label: 'Agent' },
    { id: 'system-prompt', label: 'System Prompt' },
    { id: 'compaction', label: 'Compaction' },
    { id: 'models', label: 'Models' },
    { id: 'telegram', label: 'Telegram' },
    { id: 'a2a', label: 'A2A' },
    { id: 'mergery', label: 'Mergery' },
    { id: 'workspace', label: 'Workspace & data' },
    { id: 'sandboxes', label: 'Sandboxes' },
    { id: 'interface', label: 'Interface' },
] as const;

export type SettingsTabId = (typeof SETTINGS_TABS)[number]['id'];

export function SettingsTabs({
    tabsId,
    activeTab,
    onSelect,
}: {
    readonly tabsId: string;
    readonly activeTab: SettingsTabId;
    readonly onSelect: (id: SettingsTabId) => void;
}): React.ReactNode {
    return (
        <div
            className="cyber-tabs htp-sections htp-settings__tabs"
            role="tablist"
            aria-label="Settings sections"
            onKeyDown={(event) => {
                const current = SETTINGS_TABS.findIndex((tab) => tab.id === activeTab);
                const last = SETTINGS_TABS.length - 1;
                let next: number;

                switch (event.key) {
                    case 'ArrowLeft':
                        next = current === 0 ? last : current - 1;
                        break;
                    case 'ArrowRight':
                        next = current === last ? 0 : current + 1;
                        break;
                    case 'Home':
                        next = 0;
                        break;
                    case 'End':
                        next = last;
                        break;
                    default:
                        return;
                }

                event.preventDefault();
                onSelect(SETTINGS_TABS[next].id);
                const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                tabs.at(next)?.focus();
            }}
        >
            {SETTINGS_TABS.map(({ id, label }) => (
                <button
                    key={id}
                    id={`${tabsId}-${id}-tab`}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === id}
                    aria-controls={`${tabsId}-${id}-panel`}
                    tabIndex={activeTab === id ? 0 : -1}
                    className={`cyber-tab htp-section ${activeTab === id ? 'cyber-tab--active' : ''}`}
                    onClick={() => onSelect(id)}
                >
                    {label}
                </button>
            ))}
        </div>
    );
}
