import { useEffect, useState } from "react";

/** A number field that can be cleared while typing. It reports each usable
 *  number, held to its limits, and shows the real value again on leaving. */
export default function DecimalInput({ value, onChange, min, max, step = "any", ...rest }) {
  const [text, setText] = useState(null);
  useEffect(() => { setText(null); }, [min, max]);
  return (
    <input type="number" min={min} max={max} step={step} value={text ?? value} {...rest}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value !== "" && Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
      }}
      onBlur={() => setText(null)} />
  );
}
