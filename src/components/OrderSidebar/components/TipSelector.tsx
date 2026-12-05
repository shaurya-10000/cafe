import { memo } from "react";

export type TipPreset = "none" | "10" | "15" | "20" | "custom";

interface TipSelectorProps {
  subtotal: number;
  preset: TipPreset;
  customTip: string;
  onPresetChange: (preset: TipPreset) => void;
  onCustomTipChange: (value: string) => void;
  formatPrice: (value: number) => string;
}

const PRESETS: ReadonlyArray<{ id: TipPreset; label: string; pct?: number }> = [
  { id: "none", label: "No Tip" },
  { id: "10", label: "10%", pct: 0.1 },
  { id: "15", label: "15%", pct: 0.15 },
  { id: "20", label: "20%", pct: 0.2 },
  { id: "custom", label: "Custom" },
];

export const TipSelector = memo(function TipSelector({
  subtotal,
  preset,
  customTip,
  onPresetChange,
  onCustomTipChange,
  formatPrice,
}: TipSelectorProps) {
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-black uppercase tracking-[0.25em] text-zinc-400">
          Add a Tip
        </span>
        <span className="text-[10px] font-bold uppercase tracking-widest text-zinc-400">
          100% goes to staff
        </span>
      </div>

      <div className="grid grid-cols-5 gap-2">
        {PRESETS.map((item) => {
          const active = preset === item.id;
          const amount =
            item.pct !== undefined
              ? Math.round(subtotal * item.pct * 100) / 100
              : null;

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onPresetChange(item.id)}
              aria-pressed={active}
              className={`flex flex-col items-center justify-center rounded-xl border px-2 py-2.5 text-center transition-all ${
                active
                  ? "border-[#C5A059] bg-[#C5A059]/15 text-[#C5A059]"
                  : "border-[#EAE9E4] bg-white/60 text-zinc-600 hover:border-[#C5A059]/50 dark:border-white/10 dark:bg-zinc-900/60 dark:text-zinc-300"
              }`}
            >
              <span className="text-[11px] font-black uppercase tracking-wider">
                {item.label}
              </span>
              {amount !== null && (
                <span className="mt-0.5 text-[10px] font-semibold opacity-75">
                  {formatPrice(amount)}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {preset === "custom" && (
        <div className="flex items-center gap-2">
          <input
            type="number"
            min="0"
            step="0.5"
            inputMode="decimal"
            value={customTip}
            onChange={(e) => onCustomTipChange(e.target.value)}
            placeholder="Enter tip amount (e.g. 3.00)"
            aria-label="Custom tip amount"
            className="w-full rounded-xl border border-[#EAE9E4] bg-white px-4 py-2.5 text-sm font-bold text-zinc-900 outline-none focus:border-[#C5A059] dark:border-white/10 dark:bg-zinc-900 dark:text-white"
          />
        </div>
      )}
    </div>
  );
});