/** External host access is never inferred from an older or a partial permission preset. */
export function allToolCategoriesAllowed(value: unknown): boolean {
    if (!value || typeof value !== 'object' || !('categories' in value)) {
        return false;
    }

    const categories = value.categories;

    if (!categories || typeof categories !== 'object') {
        return false;
    }

    return ['read', 'edit', 'other', 'execute', 'mcp'].every((name) => Reflect.get(categories, name) === 'allow');
}
