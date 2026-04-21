import { EnvironmentId } from "@t3tools/contracts";
import "../../index.css";

import { page } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { ProjectFolderPicker } from "./ProjectFolderPicker";

const useQueryMock = vi.fn();

vi.mock("@tanstack/react-query", () => ({
  useQuery: (input: unknown) => useQueryMock(input),
}));

vi.mock("../../lib/projectReactQuery", () => ({
  projectBrowseDirectoriesQueryOptions: (input: unknown) => input,
}));

const ENVIRONMENT_A = EnvironmentId.make("environment-a");
const ENVIRONMENT_B = EnvironmentId.make("environment-b");

function createBrowseResult(input: {
  readonly cwd: string;
  readonly homeCwd: string;
  readonly parentCwd?: string;
  readonly isFetching?: boolean;
  readonly isPlaceholderData?: boolean;
  readonly isLoading?: boolean;
  readonly entries?: ReadonlyArray<{
    readonly name: string;
    readonly cwd: string;
  }>;
}) {
  return {
    data: {
      cwd: input.cwd,
      homeCwd: input.homeCwd,
      ...(input.parentCwd ? { parentCwd: input.parentCwd } : {}),
      entries: input.entries ?? [],
      truncated: false,
    },
    error: null,
    isError: false,
    isFetching: input.isFetching ?? false,
    isLoading: input.isLoading ?? false,
    isPlaceholderData: input.isPlaceholderData ?? false,
  };
}

async function mountPicker(environmentId: EnvironmentId) {
  const host = document.createElement("div");
  document.body.append(host);
  const onPickDirectory = vi.fn();
  const onUseManualPath = vi.fn();
  const screen = await render(
    <ProjectFolderPicker
      environmentId={environmentId}
      disabled={false}
      onPickDirectory={onPickDirectory}
      onUseManualPath={onUseManualPath}
    />,
    { container: host },
  );

  return {
    onPickDirectory,
    rerender: (nextEnvironmentId: EnvironmentId) =>
      screen.rerender(
        <ProjectFolderPicker
          environmentId={nextEnvironmentId}
          disabled={false}
          onPickDirectory={onPickDirectory}
          onUseManualPath={onUseManualPath}
        />,
      ),
    [Symbol.asyncDispose]: async () => {
      await screen.unmount();
      host.remove();
    },
  };
}

describe("ProjectFolderPicker", () => {
  afterEach(() => {
    useQueryMock.mockReset();
    document.body.innerHTML = "";
  });

  it("disables selecting the current folder while a browse refetch is in flight", async () => {
    useQueryMock.mockReturnValue(
      createBrowseResult({
        cwd: "/repo",
        homeCwd: "/Users/cbusillo",
        isFetching: true,
      }),
    );

    await using _mounted = await mountPicker(ENVIRONMENT_A);

    await expect.element(page.getByLabelText("Select current folder")).toBeDisabled();
  });

  it("keeps showing the loading state while the initial browse result is placeholder data", async () => {
    useQueryMock.mockReturnValue(
      createBrowseResult({
        cwd: "",
        homeCwd: "",
        isPlaceholderData: true,
      }),
    );

    await using _mounted = await mountPicker(ENVIRONMENT_A);

    await expect.element(page.getByText("Loading folders...").nth(1)).toBeInTheDocument();
    await expect.element(page.getByText("No folders here.")).not.toBeInTheDocument();
    await expect.element(page.getByLabelText("Select current folder")).toBeDisabled();
  });

  it("resets the browse location when the active environment changes", async () => {
    useQueryMock.mockImplementation(
      (input: { readonly environmentId: EnvironmentId | null; readonly cwd: string | null }) => {
        if (input.environmentId === ENVIRONMENT_A && input.cwd === null) {
          return createBrowseResult({
            cwd: "/env-a",
            homeCwd: "/env-a",
            entries: [{ name: "Projects", cwd: "/env-a/projects" }],
          });
        }

        if (input.environmentId === ENVIRONMENT_A && input.cwd === "/env-a/projects") {
          return createBrowseResult({
            cwd: "/env-a/projects",
            homeCwd: "/env-a",
            parentCwd: "/env-a",
          });
        }

        if (input.environmentId === ENVIRONMENT_B && input.cwd === null) {
          return createBrowseResult({
            cwd: "/env-b",
            homeCwd: "/env-b",
          });
        }

        throw new Error(`Unexpected browse query: ${JSON.stringify(input)}`);
      },
    );

    await using mounted = await mountPicker(ENVIRONMENT_A);

    await page.getByRole("button", { name: "Projects" }).click();
    await vi.waitFor(() => {
      expect(useQueryMock).toHaveBeenLastCalledWith({
        cwd: "/env-a/projects",
        environmentId: ENVIRONMENT_A,
      });
    });

    await mounted.rerender(ENVIRONMENT_B);

    await vi.waitFor(() => {
      expect(useQueryMock).toHaveBeenLastCalledWith({
        cwd: null,
        environmentId: ENVIRONMENT_B,
      });
    });
    await expect.element(page.getByLabelText("Select current folder")).toHaveTextContent("/env-b");
  });
});
