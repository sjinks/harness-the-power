export function SettingsPanel({
    id,
    active,
    children,
}: {
    readonly id: string;
    readonly active: boolean;
    readonly children: React.ReactNode;
}): React.ReactNode {
    return (
        <div
            id={`${id}-panel`}
            className="htp-view__body"
            role="tabpanel"
            aria-labelledby={`${id}-tab`}
            hidden={!active}
            tabIndex={0}
        >
            {children}
        </div>
    );
}

export function Section({
    title,
    children,
}: {
    readonly title: string;
    readonly children: React.ReactNode;
}): React.ReactNode {
    return (
        <section className="htp-settings__section">
            <h3 className="htp-settings__title">{title}</h3>
            {children}
        </section>
    );
}

export function Row({
    label,
    children,
    hint,
}: {
    readonly label: string;
    readonly children: React.ReactNode;
    readonly hint?: string;
}): React.ReactNode {
    return (
        <div className="htp-settings__row">
            <div className="htp-settings__label">
                <div>{label}</div>
                {hint && <div className="htp-text-muted">{hint}</div>}
            </div>
            <div className="htp-settings__control">{children}</div>
        </div>
    );
}

export function NumberSetting({
    label,
    value,
    min,
    max,
    onSave,
}: {
    readonly label: string;
    readonly value: number;
    readonly min: number;
    readonly max: number;
    readonly onSave: (value: number) => void;
}): React.ReactNode {
    return (
        <input
            key={value}
            className="cyber-input cyber-input--sm htp-settings__number"
            aria-label={label}
            type="number"
            min={min}
            max={max}
            required
            defaultValue={value}
            onBlur={(event) => {
                const input = event.currentTarget;

                if (!input.validity.valid) {
                    input.value = String(value);
                } else if (input.valueAsNumber !== value) {
                    onSave(input.valueAsNumber);
                }
            }}
            onKeyDown={(event) => {
                if (event.key === 'Enter') {
                    event.currentTarget.blur();
                }
            }}
        />
    );
}
