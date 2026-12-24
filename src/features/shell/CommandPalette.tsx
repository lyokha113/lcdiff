import { useEffect, useMemo, useState } from "react";
import { FileDiff, Search, Zap } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ACTION_DEFINITIONS, getActionState, type AppActionContext, type AppActionId } from "@/lib/actions";
import { formatShortcutTokens } from "@/lib/shortcut-display";
import type { PlatformName } from "@/lib/shortcuts";
import { statusPresentation } from "@/lib/status";
import type { ComparePair } from "@/lib/types";

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  context: AppActionContext;
  pairs: ComparePair[];
  platform: PlatformName;
  onRun: (id: AppActionId) => void;
  onOpenFile: (pair: ComparePair) => void;
}

export function CommandPalette({ open, onOpenChange, context, pairs, platform, onRun, onOpenFile }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  useEffect(() => { if (open) { setQuery(""); setActive(0); } }, [open]);

  const { files, actions } = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (text: string) => words.every((word) => text.toLowerCase().includes(word));
    return {
      files: pairs.filter((pair) => hit(pair.path)).slice(0, words.length ? 8 : 4),
      actions: ACTION_DEFINITIONS.filter((action) => action.id !== "search.commandPalette" && hit(`${action.group} ${action.label}`))
        .map((action) => ({ action, state: getActionState(action.id, context) }))
        .sort((a, b) => Number(b.state.enabled) - Number(a.state.enabled)),
    };
  }, [context, pairs, query]);
  const total = files.length + actions.length;

  function run(index: number) {
    const file = files[index];
    const entry = actions[index - files.length];
    if (!file && !entry?.state.enabled) return;
    onOpenChange(false);
    if (file) onOpenFile(file);
    else if (entry) onRun(entry.action.id);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="command-palette" showCloseButton={false}>
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">Search files and commands</DialogDescription>
        <div className="command-palette__input">
          <Search aria-hidden="true" />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-list"
            aria-activedescendant={total ? `palette-${active}` : undefined}
            aria-label="Search files and commands"
            placeholder="Search files and commands"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setActive(0); }}
            onKeyDown={(event) => {
              const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
              if (step && total) {
                event.preventDefault();
                const next = (active + step + total) % total;
                setActive(next);
                document.getElementById(`palette-${next}`)?.scrollIntoView({ block: "nearest" });
              } else if (event.key === "Enter") {
                event.preventDefault();
                run(active);
              }
            }}
          />
          <kbd>esc</kbd>
        </div>
        <div className="command-palette__list" id="command-palette-list" role="listbox" aria-label="Results">
          {total === 0 && <p>No matching file or command.</p>}
          {files.length > 0 && <h3>Files</h3>}
          {files.map((pair, index) => (
            <div key={pair.path} id={`palette-${index}`} role="option" aria-selected={active === index} onMouseMove={() => setActive(index)} onClick={() => run(index)}>
              <FileDiff /><span>{pair.path.split("/").pop()}</span><small>{pair.path.split("/").slice(0, -1).join("/")}</small>
              {context.mode === "compare" && <i className={`status-chip ${statusPresentation(pair.status).className}`}>{statusPresentation(pair.status).glyph}</i>}
            </div>
          ))}
          {actions.length > 0 && <h3>Commands</h3>}
          {actions.map(({ action, state }, offset) => {
            const index = files.length + offset;
            return (
              <div key={action.id} id={`palette-${index}`} role="option" aria-selected={active === index} aria-disabled={!state.enabled} title={state.blockedReason} onMouseMove={() => setActive(index)} onClick={() => run(index)}>
                <Zap /><span>{action.label}</span><small>{action.group}</small>
                <kbd>{formatShortcutTokens(action.shortcut, platform).join(platform === "darwin" ? "" : "+")}</kbd>
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
