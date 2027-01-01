export function SettingsTabs<Id extends string>({
    pages,
    tabsId,
    activeTab,
    onSelect,
}: {
    readonly pages: readonly { readonly id: Id; readonly label: string }[];
    readonly tabsId: string;
    readonly activeTab: Id;
    readonly onSelect: (id: Id) => void;
}): React.ReactNode {
    return (
        <div
            className="cyber-tabs htp-sections htp-settings__tabs"
            role="tablist"
            aria-label="Settings sections"
            onKeyDown={(event) => {
                const current = pages.findIndex((tab) => tab.id === activeTab);
                const last = pages.length - 1;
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
                onSelect(pages[next].id);
                const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                tabs.at(next)?.focus();
            }}
        >
            {pages.map(({ id, label }) => (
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
