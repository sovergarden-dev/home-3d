import * as React from "react";

export function useCompactHud() {
  const [compact, setCompact] = React.useState(false);

  React.useEffect(() => {
    const mql = window.matchMedia("(max-width: 900px), (max-height: 640px)");
    const onChange = () => setCompact(mql.matches);
    mql.addEventListener("change", onChange);
    onChange();
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return compact;
}
