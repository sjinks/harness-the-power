// Fake only the strict request-scoped persistence boundary; callers inject storage failures independently.
export function strictSettingsFixture(session) {
    session.machinery = {
        buildRequestContext: async () => ({
            get: () => ({
                threadId: session.thread.getId(),
                resourceId: session.identity.getResourceId(),
                getThreadSetting: async (key) => {
                    const memory = await session.getMemory();

                    return (await memory.getThreadById({ threadId: session.thread.getId() })).metadata[key];
                },
                setThreadSetting: async ({ key, value }) => {
                    const memory = await session.getMemory();
                    await memory.updateThread({ id: session.thread.getId(), metadata: { [key]: value } });
                },
            }),
        }),
    };
}
