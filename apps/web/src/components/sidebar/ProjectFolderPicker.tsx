import { ChevronLeftIcon, FolderIcon, HouseIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { EnvironmentId } from "@t3tools/contracts";

import { projectBrowseDirectoriesQueryOptions } from "../../lib/projectReactQuery";

interface ProjectFolderPickerProps {
  readonly environmentId: EnvironmentId | null;
  readonly disabled: boolean;
  readonly onPickDirectory: (cwd: string) => void | Promise<void>;
  readonly onUseManualPath: () => void;
}

export function ProjectFolderPicker(props: ProjectFolderPickerProps) {
  const [currentCwd, setCurrentCwd] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const previousEnvironmentIdRef = useRef(props.environmentId);
  const environmentChanged = previousEnvironmentIdRef.current !== props.environmentId;

  if (environmentChanged) {
    previousEnvironmentIdRef.current = props.environmentId;
  }

  const resolvedCurrentCwd = environmentChanged ? null : currentCwd;
  const resolvedFilterQuery = environmentChanged ? "" : filterQuery;

  useEffect(() => {
    if (!environmentChanged) {
      return;
    }
    setCurrentCwd(null);
    setFilterQuery("");
  }, [environmentChanged]);

  const browseQuery = useQuery(
    projectBrowseDirectoriesQueryOptions({
      environmentId: props.environmentId,
      cwd: resolvedCurrentCwd,
    }),
  );
  const isInitialBrowsePending = browseQuery.isLoading || browseQuery.isPlaceholderData === true;

  const filteredEntries = useMemo(() => {
    const normalizedQuery = resolvedFilterQuery.trim().toLowerCase();
    if (!normalizedQuery) {
      return browseQuery.data?.entries ?? [];
    }
    return (browseQuery.data?.entries ?? []).filter((entry) =>
      entry.name.toLowerCase().includes(normalizedQuery),
    );
  }, [browseQuery.data?.entries, resolvedFilterQuery]);

  const currentDirectory = browseQuery.data?.cwd ?? resolvedCurrentCwd ?? "";

  return (
    <div className="px-1 pb-1">
      <div className="flex items-center gap-1.5 pb-1.5">
        <button
          type="button"
          className="inline-flex h-7 items-center justify-center rounded-md border border-border px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          onClick={() => {
            const parentCwd = browseQuery.data?.parentCwd;
            if (parentCwd) {
              setCurrentCwd(parentCwd);
              setFilterQuery("");
            }
          }}
          disabled={props.disabled || !browseQuery.data?.parentCwd || browseQuery.isFetching}
          aria-label="Go up one folder"
        >
          <ChevronLeftIcon className="size-3.5" />
        </button>
        <button
          type="button"
          className="inline-flex h-7 items-center justify-center rounded-md border border-border px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          onClick={() => {
            setCurrentCwd(browseQuery.data?.homeCwd ?? null);
            setFilterQuery("");
          }}
          disabled={props.disabled || browseQuery.isFetching}
          aria-label="Go to home folder"
        >
          <HouseIcon className="size-3.5" />
        </button>
        <button
          type="button"
          className="min-w-0 flex-1 rounded-md border border-border px-2 py-1.5 text-left text-[11px] text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          onClick={() => {
            if (currentDirectory) {
              void props.onPickDirectory(currentDirectory);
            }
          }}
          disabled={
            props.disabled ||
            isInitialBrowsePending ||
            browseQuery.isFetching ||
            currentDirectory.length === 0
          }
          aria-label="Select current folder"
        >
          <span className="block truncate font-mono">
            {currentDirectory || "Loading folders..."}
          </span>
        </button>
      </div>

      <input
        className="mb-1.5 w-full rounded-md border border-border bg-secondary px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/40 focus:border-ring focus:outline-none"
        placeholder="Filter folders"
        value={resolvedFilterQuery}
        onChange={(event) => setFilterQuery(event.target.value)}
        disabled={props.disabled || isInitialBrowsePending}
      />

      <div className="max-h-56 overflow-y-auto rounded-md border border-border bg-secondary/60">
        {browseQuery.isError ? (
          <div className="px-3 py-2 text-[11px] text-red-400">
            {browseQuery.error instanceof Error
              ? browseQuery.error.message
              : "Unable to browse folders."}
          </div>
        ) : isInitialBrowsePending ? (
          <div className="px-3 py-2 text-[11px] text-muted-foreground/70">Loading folders...</div>
        ) : filteredEntries.length === 0 ? (
          <div className="px-3 py-2 text-[11px] text-muted-foreground/70">
            {resolvedFilterQuery.trim().length > 0 ? "No matching folders." : "No folders here."}
          </div>
        ) : (
          <div className="py-1">
            {filteredEntries.map((entry) => (
              <button
                key={entry.cwd}
                type="button"
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                onClick={() => {
                  setCurrentCwd(entry.cwd);
                  setFilterQuery("");
                }}
                disabled={props.disabled || browseQuery.isFetching}
              >
                <FolderIcon className="size-3.5 shrink-0 text-muted-foreground/70" />
                <span className="min-w-0 truncate">{entry.name}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between px-0.5 pt-1.5 text-[11px] text-muted-foreground/60">
        <span>{browseQuery.data?.truncated ? "Showing the first folders here." : ""}</span>
        <button
          type="button"
          className="text-[11px] text-muted-foreground/70 transition-colors hover:text-foreground"
          onClick={props.onUseManualPath}
        >
          Enter path manually
        </button>
      </div>
    </div>
  );
}
