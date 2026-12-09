// Think, at the right of the message box. Nanbeige's chat template only has thinking on or off
// (no effort levels), so it's a toggle: on, the brain reasons before it answers; off, it answers
// right away. It saves the same setting the old effort slider did: "instant" is off, anything else on.

import { useEffect, useState } from "react";
import { Lightbulb } from "lucide-react";
import { api } from "../api";
import { errorToast, useStore } from "../store";
import { cx } from "../util";

export function ThinkToggle() {
  const saved = useStore((s) => s.settings?.reasoningEffort) ?? "medium";
  const [pending, setPending] = useState<boolean | null>(null);
  // The saved setting comes back from the server; until then the button shows the new state.
  useEffect(() => {
    setPending(null);
  }, [saved]);
  const thinking = pending ?? saved !== "instant";

  function flip() {
    const next = !thinking;
    setPending(next);
    api("PATCH", "/api/settings", { reasoningEffort: next ? "medium" : "instant" }).catch((e) => {
      setPending(null);
      errorToast(e);
    });
  }

  return (
    <button
      type="button"
      className={cx("mode-btn think-btn", thinking && "on")}
      onClick={flip}
      aria-pressed={thinking}
      aria-label="Think before answering"
      title={thinking ? "Thinking is on: it reasons before it answers" : "Thinking is off: it answers right away"}
    >
      <Lightbulb size={16} strokeWidth={2} />
      <span>Think</span>
    </button>
  );
}
