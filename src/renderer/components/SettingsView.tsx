import { useEffect, useId, useState } from 'react';
import type { AppController } from '../state/controller';
import { useStore } from '../state/store';
import { settingsPageContent } from '../lib/settings-pages';
import { SettingsPanel } from './settings/SettingsLayout';
import { SettingsTabs } from './settings/SettingsTabs';
import { type SettingsTabId, createSettingsPages } from './settings/settingsPages';
import { useSettingsPersistence } from './settings/settingsPersistence';

export function SettingsView({ app }: { readonly app: AppController }): React.ReactNode {
    const state = useStore(app.store);
    const [activeTab, setActiveTab] = useState<SettingsTabId>('agent');
    const tabsId = useId();
    const { save, updateSettings } = useSettingsPersistence(app);
    const pages = createSettingsPages({ app, state, activeTab, save, updateSettings });

    useEffect(() => {
        if (activeTab === 'system-prompt') {
            void app.loadCustomizations();
        }
    }, [activeTab, app]);

    return (
        <div className="htp-view htp-settings">
            <header className="htp-view__header">
                <h2 className="htp-view__title">Settings</h2>
                <span className="htp-text-muted">Harness the Power {state.runtime?.version}</span>
            </header>
            <SettingsTabs pages={pages} tabsId={tabsId} activeTab={activeTab} onSelect={setActiveTab} />
            {pages.map((page) => (
                <SettingsPanel key={page.id} id={`${tabsId}-${page.id}`} active={activeTab === page.id}>
                    {settingsPageContent(page, activeTab === page.id)}
                </SettingsPanel>
            ))}
        </div>
    );
}
