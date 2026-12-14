export const hiddenSectionsGuidance = (resultId: string): string =>
    `Read hidden sections with execute_typescript({"resultId":"${resultId}","offset":<section offset>}); do not rerun the source reads.`;
export const fullResultGuidance = (resultId: string): string =>
    `Read resultId ${resultId} with offset 0 to retrieve the complete JSON result.`;
export const nextPageGuidance = (resultId: string | undefined, offset: number): string =>
    `Read resultId ${resultId} with offset ${offset} for the next page.`;
