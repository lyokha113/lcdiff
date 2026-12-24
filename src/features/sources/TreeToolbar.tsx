import { ChevronsDown, ChevronsUp, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ALL_STATUSES, statusPresentation } from "@/lib/status";
import type { PairStatus, StatusFilter } from "@/lib/types";

interface TreeToolbarProps {
  name: string;
  onNameChange: (name: string) => void;
  /** Omitted in View, where every entry has the same status. */
  counts?: Record<PairStatus, number>;
  statusFilter: StatusFilter;
  onStatusFilterChange: (filter: StatusFilter) => void;
  onExpand: () => void;
  onCollapse: () => void;
}

export function TreeToolbar({
  name, onNameChange, counts, statusFilter, onStatusFilterChange, onExpand, onCollapse,
}: TreeToolbarProps) {
  function toggle(status: PairStatus, only: boolean) {
    if (only) {
      onStatusFilterChange(new Set([status]));
      return;
    }
    const next = new Set(statusFilter);
    if (!next.delete(status)) next.add(status);
    onStatusFilterChange(next);
  }

  return (
    <div className="tree-toolbar">
      <label className="tree-toolbar__search">
        <Search aria-hidden="true" />
        <input
          value={name}
          placeholder="Filter files"
          aria-label="Filter files by name"
          onChange={(event) => onNameChange(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Escape") onNameChange(""); }}
        />
        {name && (
          <button type="button" aria-label="Clear file filter" onClick={() => onNameChange("")}><X /></button>
        )}
      </label>
      {counts && (
        <div className="tree-toolbar__statuses" role="group" aria-label="Filter by status">
          {ALL_STATUSES.map((status) => {
            const { glyph, label, className } = statusPresentation(status);
            return (
              <button
                key={status}
                type="button"
                className={`status-toggle ${className}`}
                aria-pressed={statusFilter.has(status)}
                aria-label={`Show ${label} files (${counts[status]})`}
                title={`${label}: ${counts[status]}. Alt-click to show only these.`}
                onClick={(event) => toggle(status, event.altKey)}
              >
                <span aria-hidden="true">{glyph}</span>{counts[status]}
              </button>
            );
          })}
        </div>
      )}
      <div className="tree-toolbar__expand" role="group" aria-label="Tree expansion">
        <Button variant="ghost" size="icon-sm" aria-label="Expand all folders" onClick={onExpand}><ChevronsDown /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Collapse all folders" onClick={onCollapse}><ChevronsUp /></Button>
      </div>
    </div>
  );
}
