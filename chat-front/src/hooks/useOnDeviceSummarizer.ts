/** Whether this browser can summarise text on the device (see privacy/onDeviceSummarizer.ts). */
import { useEffect, useState } from "react";
import { isOnDeviceSummarizerSupported, onDeviceSummarizerAvailability } from "../privacy/onDeviceSummarizer";

export function useOnDeviceSummarizer(): boolean {
  const [usable, setUsable] = useState(false);
  useEffect(() => {
    if (!isOnDeviceSummarizerSupported()) return;
    let alive = true;
    void onDeviceSummarizerAvailability().then((state) => {
      if (alive) setUsable(state !== "unavailable");
    });
    return () => {
      alive = false;
    };
  }, []);
  return usable;
}
