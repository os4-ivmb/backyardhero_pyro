import useAppStore from "@/store/useAppStore";

export default function SimulationSettings() {
  const enabled = useAppStore((s) => s.simulationDefault);
  const setEnabled = useAppStore((s) => s.setSimulationDefault);
  return (
    <div className="space-y-1">
      <label className="flex items-center gap-2 text-sm text-fg-primary cursor-pointer">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Enable 3D previews in this browser
      </label>
      <p className="text-xs text-fg-secondary">
        Edit effects in Inventory and preview timeline shows in the editor and console.
        Override this default in Show Details.
      </p>
    </div>
  );
}
