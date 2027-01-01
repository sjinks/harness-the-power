import type { Customizations } from '../../../shared/protocol';
import { SECTIONS, type Section } from './catalog';

/** Roving tab focus follows the selected section, including keyboard wrap and endpoints. */
export function CustomizationTabs({
    section,
    setSection,
    tabsId,
    view,
}: {
    readonly section: Section;
    readonly setSection: (section: Section) => void;
    readonly tabsId: string;
    readonly view: Customizations | null;
}): React.ReactNode {
    return (
        <div
            className="cyber-tabs htp-sections"
            role="tablist"
            aria-label="Customization types"
            onKeyDown={(event) => {
                const current = SECTIONS.findIndex((entry) => entry.id === section);
                const last = SECTIONS.length - 1;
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
                setSection(SECTIONS[next].id);
                const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                tabs.at(next)?.focus();
            }}
        >
            {SECTIONS.map((entry) => (
                <button
                    key={entry.id}
                    id={`${tabsId}-${entry.id}-tab`}
                    type="button"
                    role="tab"
                    aria-selected={section === entry.id}
                    aria-controls={`${tabsId}-${entry.id}-panel`}
                    tabIndex={section === entry.id ? 0 : -1}
                    className={`cyber-tab ${section === entry.id ? 'cyber-tab--active' : ''}`}
                    onClick={() => setSection(entry.id)}
                >
                    {entry.label}
                    {view && <span className="cyber-tab__badge">{entry.count(view)}</span>}
                </button>
            ))}
        </div>
    );
}
