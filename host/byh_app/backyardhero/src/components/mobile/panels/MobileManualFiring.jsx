import React from "react";
import ManualFirePanel from "../../manualFire/ManualFirePanel";

// Phone layout stacks the selected receiver's fire grid above the
// receiver list. The same switch and connection checks apply on both layouts.
export default function MobileManualFiring() {
  return (
    <div className="w-full px-3 py-4">
      <ManualFirePanel />
    </div>
  );
}
