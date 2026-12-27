import { toast } from "@medusajs/ui";
import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { signalRefused } from "./refusal";
import { ScanBuffer, classifyScan, pathForJob, rememberedStation, type Scan } from "./station";

/** Is the key going into something a person types in? Then it is typing. */
function isTextBox(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  if (el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  return el.tagName === "INPUT" && !["button", "checkbox", "radio", "submit"].includes((el as HTMLInputElement).type);
}

/**
 * Listens for the barcode scanner, which types like a keyboard: a fast burst
 * of keys and Enter, anywhere on the page except in a text box (spec 5.3).
 *
 * Keys inside a burst reach nothing else: the admin has keyboard shortcuts
 * of its own, and the Enter must not press whichever button has the focus.
 */
export function useScanner(onScan: (scan: Scan) => void): void {
  const handler = useRef(onScan);
  handler.current = onScan;
  useEffect(() => {
    const buffer = new ScanBuffer();
    const listen = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey || isTextBox(e.target)) {
        buffer.reset();
        return;
      }
      const { inBurst, scan } = buffer.press(e);
      if (!inBurst) return;
      e.preventDefault();
      e.stopPropagation();
      if (scan !== null) handler.current(classifyScan(scan));
    };
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, []);
}

/** For the lab screens that are not a station: a job card opens the job, at
 *  this browser's station if it has one. `busy`: a form is open. */
export function useOpenJobByScan(busy = false): void {
  const navigate = useNavigate();
  useScanner((scan) => {
    if (busy) {
      signalRefused();
      toast.error("Close the open form first, then scan.");
    } else if (scan.kind === "job") {
      navigate(pathForJob(scan.id, rememberedStation()));
    } else {
      signalRefused();
      toast.error(scan.kind === "lens" ? "Lenses are scanned at the Pick station." : "That is not a job card.");
    }
  });
}
