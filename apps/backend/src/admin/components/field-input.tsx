import { Hint, Input, Label, Textarea } from "@medusajs/ui";
import { EYE_CHOICES, bahtToSatang, formatBaht, type ActionField } from "../lib/lab";

/** One field of a step's form, on the job page and at the stations. */
export const FieldInput = ({
  field,
  value,
  onChange,
  vendors = [],
}: {
  field: ActionField;
  value: string;
  onChange: (v: string) => void;
  vendors?: string[];
}) => {
  const id = `lab-field-${field.name}`;
  if (field.kind === "eyes") {
    return (
      <fieldset className="flex flex-col gap-2">
        <legend className="txt-compact-small-plus mb-2">{field.label}</legend>
        <div className="flex gap-2">
          {EYE_CHOICES.map((c) => (
            <label
              key={c.value}
              className={`txt-compact-medium-plus flex min-h-12 flex-1 cursor-pointer items-center justify-center gap-2 rounded-md border px-3 ${
                value === c.value ? "border-ui-border-interactive bg-ui-bg-highlight" : "border-ui-border-base"
              }`}
            >
              <input type="radio" name={id} value={c.value} checked={value === c.value} onChange={() => onChange(c.value)} />
              {c.label}
            </label>
          ))}
        </div>
        {field.help ? <Hint>{field.help}</Hint> : null}
      </fieldset>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id} size="small" weight="plus">
        {field.label}
        {field.required ? "" : " (optional)"}
      </Label>
      {field.kind === "text" ? (
        <Textarea id={id} value={value} onChange={(e) => onChange(e.target.value)} rows={3} />
      ) : (
        <Input
          id={id}
          size="small"
          type={field.kind === "date" ? "date" : "text"}
          inputMode={field.kind === "baht" ? "decimal" : undefined}
          autoComplete="off"
          list={field.kind === "vendor" ? `${id}-known` : undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      {field.kind === "vendor" ? (
        <datalist id={`${id}-known`}>
          {vendors.map((v) => (
            <option key={v} value={v} />
          ))}
        </datalist>
      ) : null}
      {field.kind === "baht" && value.trim() !== "" ? (
        // What will be recorded, read back before it is: an amount cannot
        // be corrected on these screens afterwards.
        <Hint>
          {bahtToSatang(value) === null
            ? "Not an amount. Type it like 450 or 1,250.50."
            : `Will be recorded as ${formatBaht(bahtToSatang(value))} baht.`}
        </Hint>
      ) : null}
      {field.help ? <Hint>{field.help}</Hint> : null}
    </div>
  );
};
