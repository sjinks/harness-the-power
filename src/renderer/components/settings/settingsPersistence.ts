import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppSettings } from '../../../shared/protocol';
import type { AppController } from '../../state/controller';

export type UpdateSettings = (patch: Partial<AppSettings>, expectedTemporaryDirectory?: string) => Promise<AppSettings>;

const tempDirectoryRequests = new WeakMap<AppController, { revision: number; writes: number; reading: number }>();

function tempRequestsFor(app: AppController) {
    const requests = tempDirectoryRequests.get(app) ?? { revision: 0, writes: 0, reading: 0 };
    tempDirectoryRequests.set(app, requests);

    return requests;
}

export type SaveSettings = (patch: Partial<AppSettings>) => void;

interface SaveOutcome {
    status: 'pending' | 'success' | 'failure';
    value?: unknown;
}

interface SaveTracker {
    versions: Map<keyof AppSettings, number>;
    outcomes: Map<keyof AppSettings, Map<number, SaveOutcome>>;
}

/** Reconcile only acknowledged values for keys affected by the settled write. */
function acknowledgedSettings(
    tracker: SaveTracker,
    versions: ReadonlyMap<keyof AppSettings, number>,
    failuresOnly = false,
): Partial<AppSettings> {
    const updates: Partial<AppSettings> = {};

    for (const key of versions.keys()) {
        const outcomes = tracker.outcomes.get(key)!;
        const latestVersion = tracker.versions.get(key)!;
        const latest = outcomes.get(latestVersion)!;

        // A pending newer version must win. After a failure, reconcile with the
        // most recent successfully acknowledged earlier version, not the oldest response.
        if (latest.status === 'pending' || (failuresOnly && latest.status !== 'failure')) {
            continue;
        }

        const acknowledged =
            latest.status === 'success'
                ? latest
                : [...outcomes.entries()]
                      .filter(([candidate, outcome]) => candidate < latestVersion && outcome.status === 'success')
                      .sort(([a], [b]) => b - a)
                      .at(0)?.[1];

        if (acknowledged) {
            Object.assign(updates, { [key]: acknowledged.value });
        }
    }

    return updates;
}

/**
 * One write coordinator per mounted settings view. The temporary-directory
 * request revisions are shared across views for the same controller so a
 * delayed read or write cannot overwrite the latest directory information.
 */
export function useSettingsPersistence(app: AppController): {
    readonly save: SaveSettings;
    readonly updateSettings: UpdateSettings;
} {
    const [saveTracker] = useState<SaveTracker>(() => ({
        versions: new Map(),
        outcomes: new Map(),
    }));

    const updateSettings: UpdateSettings = async (patch, expectedTemporaryDirectory) => {
        const requests = tempRequestsFor(app);
        const revision = ++requests.revision;
        ++requests.writes;

        try {
            const response = await app.api.updateSettings(patch, expectedTemporaryDirectory, AbortSignal.timeout(5000));

            if (requests.revision === revision) {
                app.set((current) => ({
                    settings: current.settings
                        ? {
                              ...current.settings,
                              temporaryDirectoryAvailable: response.temporaryDirectoryAvailable,
                              temporaryDirectoryPath: response.temporaryDirectoryPath,
                          }
                        : response,
                }));
            }

            return response;
        } finally {
            --requests.writes;
        }
    };

    const save = (patch: Partial<AppSettings>): void => {
        const versions = new Map<keyof AppSettings, number>();
        const keys = Object.keys(patch) as (keyof AppSettings)[];

        for (const key of keys) {
            const version = (saveTracker.versions.get(key) ?? 0) + 1;
            saveTracker.versions.set(key, version);

            let outcomes = saveTracker.outcomes.get(key);

            if (!outcomes) {
                outcomes = new Map();
                saveTracker.outcomes.set(key, outcomes);
            }

            outcomes.set(version, { status: 'pending' });
            versions.set(key, version);
        }

        void updateSettings(patch).then(
            (response) => {
                for (const [key, version] of versions) {
                    saveTracker.outcomes.get(key)?.set(version, { status: 'success', value: response[key] });
                }

                app.set((current) => {
                    const updates = acknowledgedSettings(saveTracker, versions);

                    return {
                        settings: current.settings ? { ...current.settings, ...updates } : response,
                    };
                });
            },
            (error: unknown) => {
                for (const [key, version] of versions) {
                    saveTracker.outcomes.get(key)?.set(version, { status: 'failure' });
                }

                app.set((current) => {
                    const updates = acknowledgedSettings(saveTracker, versions, true);

                    return current.settings && Object.keys(updates).length
                        ? { settings: { ...current.settings, ...updates } }
                        : {};
                });
                app.fail(error, 'Saving settings');
            },
        );
    };

    return { save, updateSettings };
}

/** Poll directory availability only while the Workspace & data tab is active. */
export function useTemporaryDirectoryAccess(
    app: AppController,
    active: boolean,
    settings: AppSettings | null,
    updateSettings: UpdateSettings,
) {
    const tempView = useRef<AbortSignal>(undefined);
    const [tempSaving, setTempSaving] = useState(false);
    const [tempUnknown, setTempUnknown] = useState(true);

    const refreshTemporaryDirectory = useCallback(
        async (reconcile = false, signal?: AbortSignal) => {
            const requests = tempRequestsFor(app);

            if (!reconcile && (requests.writes || requests.reading)) {
                return;
            }

            if (signal?.aborted) {
                return;
            }

            const revision = ++requests.revision;
            requests.reading = revision;

            try {
                const timeout = AbortSignal.timeout(5000);
                const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
                const response = await app.api.getSettings(requestSignal);

                if (requests.revision === revision && !requestSignal.aborted) {
                    app.set((current) => ({
                        settings: current.settings
                            ? {
                                  ...current.settings,
                                  allowTemporaryDirectoryAccess: response.allowTemporaryDirectoryAccess,
                                  temporaryDirectoryAvailable: response.temporaryDirectoryAvailable,
                                  temporaryDirectoryPath: response.temporaryDirectoryPath,
                              }
                            : response,
                    }));
                    setTempUnknown(false);
                }
            } catch {
                // Poll again while this section is open. An ambiguous toggle remains unknown until a read succeeds.
            } finally {
                if (requests.reading === revision) {
                    requests.reading = 0;
                }
            }
        },
        [app],
    );

    useEffect(() => {
        if (!active) {
            return undefined;
        }

        const abort = new AbortController();
        tempView.current = abort.signal;

        const refresh = () => {
            void refreshTemporaryDirectory(false, abort.signal);
        };
        const initial = setTimeout(refresh, 0);
        const timer = setInterval(refresh, 2000);

        return () => {
            abort.abort();
            tempView.current = undefined;
            clearTimeout(initial);
            clearInterval(timer);
        };
    }, [active, refreshTemporaryDirectory]);

    const saveTemporaryDirectory = async (enabled: boolean): Promise<void> => {
        const view = tempView.current;
        setTempSaving(true);

        try {
            const response = await updateSettings(
                { allowTemporaryDirectoryAccess: enabled },
                enabled ? settings?.temporaryDirectoryPath : undefined,
            );

            app.set((current) => ({
                settings: current.settings
                    ? { ...current.settings, allowTemporaryDirectoryAccess: response.allowTemporaryDirectoryAccess }
                    : response,
            }));
        } catch (error) {
            setTempUnknown(true);
            await refreshTemporaryDirectory(true, view);
            app.fail(error, 'Saving temporary directory access');
        } finally {
            setTempSaving(false);
        }
    };

    const temporaryDirectoryAccess = settings?.allowTemporaryDirectoryAccess === true;
    let temporaryDirectoryAccessLabel = temporaryDirectoryAccess ? 'On' : 'Off';

    if (tempUnknown) {
        temporaryDirectoryAccessLabel = 'Access unknown';
    } else if (settings?.temporaryDirectoryAvailable === false) {
        temporaryDirectoryAccessLabel = temporaryDirectoryAccess
            ? 'Host access suspended'
            : 'Host directory unavailable';
    }

    return {
        tempSaving,
        tempUnknown,
        temporaryDirectoryAccess,
        temporaryDirectoryAccessLabel,
        saveTemporaryDirectory,
    };
}
