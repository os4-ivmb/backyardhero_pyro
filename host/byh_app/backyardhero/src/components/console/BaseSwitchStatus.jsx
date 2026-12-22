import useAppMode from "@/design/useAppMode";
import useStateFields from "@/store/useStateFields";

const SWITCHES = [
  ["switch", "Show start"],
  ["arm", "Arm"],
  ["manfire", "Manual fire"],
];

// The daemon owns the effective values, including any Settings override.
// This panel has no command path.
export default function BaseSwitchStatus() {
  const { switchlessBase } = useAppMode();
  const { fw_state: fw } = useStateFields(["fw_state.gpio"]);
  if (!switchlessBase) return null;
  return (
    <section aria-label="Switchless USB base" className="mb-3 space-y-2 border-b border-border-subtle pb-3">
      <div>
        <h3 className="text-sm font-semibold text-fg-primary">Switchless USB base</h3>
        <p className="text-xs text-fg-secondary">No physical switch inputs · Read only</p>
      </div>
      {switchlessBase.hint !== "grounded" ? (
        <p role="status" className="text-xs text-warn-fg">
          Ground is no longer confirmed. The base keeps its boot mode until restart.
        </p>
      ) : null}
      <dl className="space-y-1.5 text-sm">
        {SWITCHES.map(([key, label]) => {
          const value = fw?.gpio?.effective?.[key];
          const overridden = fw?.gpio?.overrides?.[key]?.active === true;
          return (
            <div key={key} className="flex flex-wrap items-center justify-between gap-x-3">
              <dt className="text-fg-secondary">{label}</dt>
              <dd className="flex items-center gap-2">
                {overridden && <span className="text-xs text-armed-fg">Settings override</span>}
                <span className="font-medium">{value === true ? "On" : value === false ? "Off" : "Unknown"}</span>
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
