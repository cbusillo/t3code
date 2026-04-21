import { EnvironmentId } from "@t3tools/contracts";
import "../../index.css";

import { page } from "vitest/browser";
import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { MessagesTimeline } from "./MessagesTimeline";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");

describe("MessagesTimeline", () => {
  it("keeps all tool-only command rows visible for auditing", async () => {
    const host = document.createElement("div");
    host.style.height = "640px";
    document.body.append(host);

    const timelineEntries = Array.from({ length: 7 }, (_, index) => ({
      id: `work-${index + 1}`,
      kind: "work" as const,
      createdAt: `2026-04-17T23:45:0${index}.000Z`,
      entry: {
        id: `entry-${index + 1}`,
        createdAt: `2026-04-17T23:45:0${index}.000Z`,
        label: "shell progress",
        tone: "tool" as const,
        toolTitle: "Ran command",
        itemType: "command_execution" as const,
        command: `ssh root@host-${index + 1} hostnamectl --static`,
        rawCommand: `bash -lc 'ssh root@host-${index + 1} hostnamectl --static'`,
      },
    }));

    const mounted = await render(
      <MessagesTimeline
        isWorking={false}
        activeTurnInProgress={false}
        activeTurnId={null}
        activeTurnStartedAt={null}
        listRef={{ current: null }}
        timelineEntries={timelineEntries}
        completionDividerBeforeEntryId={null}
        completionSummary={null}
        turnDiffSummaryByAssistantMessageId={new Map()}
        routeThreadKey="environment-local:thread-1"
        onOpenTurnDiff={() => undefined}
        revertTurnCountByUserMessageId={new Map()}
        onRevertUserMessage={() => undefined}
        isRevertingCheckpoint={false}
        isReadOnly={false}
        providerSupportsRollback={false}
        onImageExpand={() => undefined}
        activeThreadEnvironmentId={ENVIRONMENT_ID}
        markdownCwd={undefined}
        resolvedTheme="dark"
        timestampFormat="locale"
        workspaceRoot={undefined}
        onIsAtEndChange={() => undefined}
      />,
      { container: host },
    );

    await expect
      .element(page.getByText("ssh root@host-1 hostnamectl --static").first())
      .toBeInTheDocument();
    await expect
      .element(page.getByText("ssh root@host-7 hostnamectl --static").first())
      .toBeInTheDocument();
    await expect.element(page.getByText(/Show \d+ more/)).not.toBeInTheDocument();

    await mounted.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
});
