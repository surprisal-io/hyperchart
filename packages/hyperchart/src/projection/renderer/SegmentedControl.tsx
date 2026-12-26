/** The Inspector's switch between views, as its Execution / Structure one. */
export function SegmentedControl<Value extends string>({
	options,
	value,
	onChange,
}: {
	options: readonly (readonly [value: Value, label: string])[];
	value: Value;
	onChange: (value: Value) => void;
}) {
	return (
		<div className="inline-flex shrink-0 rounded-lg border border-[var(--border-secondary)] bg-[var(--bg-secondary)] p-0.5">
			{options.map(([option, label]) => (
				<button
					key={option}
					type="button"
					aria-pressed={option === value}
					onClick={() => onChange(option)}
					className={`rounded-md px-2.5 py-1 font-medium ${option === value ? "bg-[var(--bg-primary)] text-[var(--text-primary)] shadow-sm" : "text-[var(--text-muted)]"}`}
				>
					{label}
				</button>
			))}
		</div>
	);
}
