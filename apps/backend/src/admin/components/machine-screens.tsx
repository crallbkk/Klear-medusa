// Drawings of the bench machines' screens, showing what each should read or
// be set to (spec 6.3.2.2, 6.3.6). Pictures only: they record nothing and no
// machine sends the LMS anything. Laid out from the sellers' videos; to be
// checked against the real machines when they arrive.

import { Text } from "@medusajs/ui";
import type { AsCutPower } from "../../modules/lms/lens-sku";
import { meterReading, readingInWords, toleranceLines, type EyeLetter } from "../lib/station";

const MONO = "ui-monospace, Menlo, Consolas, monospace";

/** The LM-700's measuring screen for one eye. */
export const LensmeterPanel = ({
  eye,
  power,
  at,
}: {
  eye: EyeLetter;
  power: AsCutPower;
  at: "pick" | "edge" | "qc";
}) => {
  const r = meterReading(power, at);
  const rows: Array<[string, string, boolean]> = [
    ["S", r.S, r.match.S],
    ["C", r.C, r.match.C],
    ["A", r.A, r.match.A],
    ["H", "", false],
    ["V", "", false],
  ];
  return (
    <figure className="flex w-full max-w-md flex-col gap-2">
      <svg viewBox="0 0 400 270" role="img" aria-label={readingInWords(eye, r)} className="w-full rounded-md">
        <rect width="400" height="270" rx="10" fill="#0b3a8f" />
        <g stroke="#ffffff" strokeWidth="1.5" fill="none">
          <circle cx="110" cy="112" r="82" />
          <circle cx="110" cy="112" r="54" />
          <circle cx="110" cy="112" r="26" />
        </g>
        <path d="M110 22v180M20 112h180" stroke="#ffe14d" strokeWidth="2" />
        <text x="110" y="222" textAnchor="middle" fill="#7dff9b" fontSize="15" fontFamily={MONO}>
          MARKING OK
        </text>
        <text x="378" y="34" textAnchor="end" fill="#ffffff" fontSize="30" fontWeight="700">
          {eye}
        </text>
        {rows.map(([name, value, match], i) => (
          <g key={name} transform={`translate(214 ${44 + i * 36})`}>
            <text x="0" y="23" fill="#ffffff" fontSize="20" fontWeight="700">
              {name}
            </text>
            <rect
              x="24"
              width="142"
              height="31"
              rx="3"
              fill={match ? "#ffe14d" : "#082a68"}
              stroke={match ? "#ffe14d" : "#5f7fbf"}
            />
            <text
              x="156"
              y="24"
              textAnchor="end"
              fill={match ? "#000000" : "#a9bde6"}
              fontSize="24"
              fontWeight="700"
              fontFamily={MONO}
            >
              {value}
            </text>
          </g>
        ))}
        {[0, 1, 2, 3, 4].map((i) => (
          <rect key={i} x={16 + i * 75} y="236" width="67" height="24" rx="4" fill="#26509f" />
        ))}
      </svg>
      <figcaption className="flex flex-col gap-1">
        {toleranceLines(power, at).map((line) => (
          <Text key={line} size="small" leading="compact" className="text-ui-fg-subtle">
            {line}
          </Text>
        ))}
        <Text size="small" leading="compact" className="text-ui-fg-subtle">
          LM-700 set to minus cylinder, 0.25 steps.
        </Text>
      </figcaption>
    </figure>
  );
};

/** The ST-1200 PLUS in box mode, with the marking dots on the line. */
export const BlockerDrawing = ({ eye }: { eye: EyeLetter }) => (
  <svg
    viewBox="0 0 240 150"
    role="img"
    aria-label={`ST-1200 PLUS, ${eye === "R" ? "right" : "left"} lens: box mode, the three marking dots on the horizontal line`}
    className="w-full max-w-60 rounded-md"
  >
    <rect width="240" height="150" rx="8" fill="#111827" />
    <rect x="50" y="35" width="140" height="80" fill="none" stroke="#9ca3af" strokeDasharray="5 4" />
    <ellipse cx="120" cy="75" rx="70" ry="40" fill="none" stroke="#ffffff" strokeWidth="2" />
    <path d="M20 75h200M120 20v110" stroke="#34d399" />
    {[90, 120, 150].map((x) => (
      <circle key={x} cx={x} cy="75" r="5" fill="#ef4444" />
    ))}
    <text x="226" y="26" textAnchor="end" fill="#ffffff" fontSize="20" fontWeight="700">
      {eye}
    </text>
    <text x="14" y="140" fill="#d1d5db" fontSize="12">
      BOX
    </text>
  </svg>
);

/** The ALE-1200's job screen: what to recall and type in. */
export const EdgerPanel = ({
  slot,
  pd,
  plano,
}: {
  slot: number | null;
  pd: Record<EyeLetter, number | null>;
  plano: boolean;
}) => {
  const show = (v: number | null) => (v === null ? (plano ? "any" : "?") : v.toFixed(2));
  const row = (y: number, name: string, right: string, left: string) => (
    <g key={name}>
      <text x="20" y={y} fill="#d1d5db" fontSize="16">
        {name}
      </text>
      {[right, left].map((v, i) => (
        <g key={i} transform={`translate(${130 + i * 120} ${y - 22})`}>
          <rect width="104" height="32" rx="3" fill="#ffe14d" />
          <text x="94" y="24" textAnchor="end" fontSize="22" fontWeight="700" fontFamily={MONO}>
            {v}
          </text>
        </g>
      ))}
    </g>
  );
  return (
    <svg
      viewBox="0 0 380 180"
      role="img"
      aria-label={`ALE-1200: trace ${slot ?? "missing"}, PD right ${show(pd.R)}, left ${show(pd.L)}, height 0.00 for both`}
      className="w-full max-w-md rounded-md"
    >
      <rect width="380" height="180" rx="10" fill="#1f2937" />
      <text x="20" y="38" fill="#ffffff" fontSize="22" fontWeight="700">
        TRACE {slot ?? "?"}
      </text>
      <text x="182" y="72" textAnchor="middle" fill="#ffffff" fontSize="18" fontWeight="700">
        R
      </text>
      <text x="302" y="72" textAnchor="middle" fill="#ffffff" fontSize="18" fontWeight="700">
        L
      </text>
      {row(108, "PD", show(pd.R), show(pd.L))}
      {row(152, "HEIGHT", "0.00", "0.00")}
    </svg>
  );
};
