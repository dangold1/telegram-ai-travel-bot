import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api/client";
import type { TravelSnapshot } from "../types/travel";
import { useTravel } from "./useTravel";

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getTravel: vi.fn(),
}));

const snapshot = (destination: string) =>
  ({ status: "ok", context: { origin: "Tel Aviv", destination }, outbound: [], inbound: [] }) as unknown as TravelSnapshot;

beforeEach(() => {
  vi.mocked(api.getTravel).mockReset().mockResolvedValue(null);
});

describe("useTravel", () => {
  it("loads the travel state when a conversation is opened", async () => {
    vi.mocked(api.getTravel).mockResolvedValue(snapshot("London"));
    const { result } = renderHook(() => useTravel("c1"));
    await waitFor(() => expect(result.current.travel?.context.destination).toBe("London"));
    expect(api.getTravel).toHaveBeenCalledWith("c1");
  });

  it("replaces the value when new results arrive", async () => {
    const { result } = renderHook(() => useTravel("c1"));
    await waitFor(() => expect(api.getTravel).toHaveBeenCalled());
    act(() => result.current.setTravel(snapshot("New York")));
    expect(result.current.travel?.context.destination).toBe("New York");
  });

  it("resets and reloads when the conversation changes", async () => {
    vi.mocked(api.getTravel).mockImplementation(async (id) => (id === "c1" ? snapshot("London") : null));
    const { result, rerender } = renderHook(({ id }) => useTravel(id), { initialProps: { id: "c1" as string | null } });
    await waitFor(() => expect(result.current.travel?.context.destination).toBe("London"));

    rerender({ id: "c2" });

    await waitFor(() => expect(result.current.travel).toBeNull());
    expect(api.getTravel).toHaveBeenLastCalledWith("c2");
  });

  it("does not load without a conversation", () => {
    renderHook(() => useTravel(null));
    expect(api.getTravel).not.toHaveBeenCalled();
  });
});
