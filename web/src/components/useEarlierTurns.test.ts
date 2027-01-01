import { act, cleanup, renderHook } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getSessionEventsStreamUrl, getTaskEventsStreamUrl } from "../api";
import type { UnifiedEvent } from "../types";
import { useEarlierTurns } from "./useEarlierTurns";

const event = (seq: number): UnifiedEvent => ({
  type: "user_message",
  id: "m" + seq,
  ts: "2026-12-14T12:00:00Z",
  text: "question",
  seq,
});
const page = (...ids: number[]) =>
  new Response(JSON.stringify(ids.map(event)), { status: 200 });
function deferredPage() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(onError?: (id: string, err: unknown) => void) {
  return renderHook(
    (id: string | null) => {
      const [events, setEvents] = useState([event(3), event(4)]);
      const earlier = useEarlierTurns(id, events[0]?.seq, setEvents, onError);
      return {
        earlier,
        events,
        append: () => setEvents((old) => [...old, event(5)]),
      };
    },
    { initialProps: "codex:local" as string | null },
  );
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Podium turn paging", () => {
  it("resets a generation-bound request when a peer returns a legacy array", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(page(1, 2)));
    const reset = vi.fn(),
      commit = vi.fn();
    const { result } = renderHook(() => {
      const [events, set] = useState([event(3)]);
      const earlier = useEarlierTurns(
        "ep:p:codex:s",
        3,
        set,
        undefined,
        "g",
        commit,
        reset,
      );
      return { events, earlier };
    });
    await act(async () => result.current.earlier?.load());
    expect(reset).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    expect(result.current.events).toEqual([event(3)]);
  });

  it("rejects a mismatched page and ignores an old subscription on a delayed response", async () => {
    const late = deferredPage();
    const fetchPage = vi
      .fn()
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(
        Response.json({ generation: "old", events: [event(1)], outcomes: [] }),
      );
    vi.stubGlobal("fetch", fetchPage);
    const commit = vi.fn(),
      reset = vi.fn();
    const { result, rerender } = renderHook(
      (generation: string) => {
        const [events, setEvents] = useState([event(3)]);
        const earlier = useEarlierTurns(
          "codex:local",
          3,
          setEvents,
          undefined,
          generation,
          commit,
          reset,
        );
        return { events, earlier };
      },
      { initialProps: "old" },
    );
    let pending: Promise<void> | undefined;
    act(() => {
      pending = result.current.earlier?.load();
    });
    rerender("new");
    await act(async () => {
      late.resolve(
        Response.json({ generation: "old", events: [event(2)], outcomes: [] }),
      );
      await pending;
    });
    await act(async () => result.current.earlier?.load());
    expect(fetchPage.mock.calls[1][0]).toContain(
      "includeOutcomes=1&generation=new",
    );
    expect(result.current.events.map((e) => e.seq)).toEqual([3]);
    expect(commit).not.toHaveBeenCalled();
    expect(reset).toHaveBeenCalledOnce();
  });
  it("limits cold replays, extends for a saved anchor, and never clips reconnects", () => {
    const path = "/api/v1/sessions/codex%3Alocal/events?stream=1&afterSeq=";
    const optIn = "&includeNotices=1&includeSubagentInteractions=1";
    expect(getSessionEventsStreamUrl("codex:local", 0)).toBe(
      path + "0" + optIn + "&turnLimit=5",
    );
    expect(getSessionEventsStreamUrl("codex:local", 0, 29, "user:a&b")).toBe(
      path + "0" + optIn + "&turnLimit=5&includeSeq=29&anchorKey=user%3Aa%26b",
    );
    expect(getSessionEventsStreamUrl("codex:local", 0, 29, "tools:edit")).toBe(
      path + "0" + optIn + "&turnLimit=5&includeSeq=29&anchorKey=tool%3Aedit",
    );
    expect(getSessionEventsStreamUrl("codex:local", 0, 29)).toBe(
      path + "0" + optIn + "&turnLimit=5&includeSeq=29",
    );
    expect(getSessionEventsStreamUrl("codex:local", 80, 29)).toBe(
      path + "80" + optIn,
    );
  });
  it("claims the exclusive cursor once, keeps live arrivals and stops at the oldest event", async () => {
    const pending = deferredPage();
    const fetch = vi.fn().mockReturnValue(pending.promise);
    vi.stubGlobal("fetch", fetch);
    const { result } = fixture();
    let first: Promise<void> | undefined;
    act(() => {
      first = result.current.earlier?.load();
      result.current.earlier?.load();
      result.current.append();
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(
      "/api/v1/sessions/codex%3Alocal/events?turnLimit=10&beforeSeq=3&includeNotices=1",
    );
    expect(result.current.earlier?.state).toBe("loading");
    await act(async () => {
      pending.resolve(page(1, 2, 3));
      await first;
    });
    expect(result.current.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(result.current.earlier).toBeUndefined();
  });
  it.each(["ep:other123:codex:local", null])(
    "drops stale replies after switching or resetting to %s",
    async (next) => {
      const pending = deferredPage();
      const fetch = vi.fn().mockReturnValue(pending.promise);
      vi.stubGlobal("fetch", fetch);
      const { result, rerender } = fixture();
      let first: Promise<void> | undefined;
      act(() => {
        first = result.current.earlier?.load();
      });
      rerender(next);
      expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
      await act(async () => {
        pending.resolve(page(1, 2));
        await first;
      });
      expect(result.current.events.map((e) => e.seq)).toEqual([3, 4]);
    },
  );
  it.each([401, 404])(
    "passes a %i page failure to the active session handler",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("{}", { status })),
      );
      const onError = vi.fn();
      const { result } = fixture(onError);
      await act(async () => {
        await result.current.earlier?.load();
      });
      expect(onError).toHaveBeenCalledWith(
        "codex:local",
        expect.objectContaining({ status }),
      );
    },
  );

  it("offers a manual retry without replacing existing content", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(page(1, 2));
    vi.stubGlobal("fetch", fetch);
    const { result } = fixture();
    await act(async () => {
      await result.current.earlier?.load();
    });
    expect(result.current.earlier?.state).toBe("error");
    expect(result.current.events).toHaveLength(2);
    await act(async () => {
      await result.current.earlier?.load();
    });
    expect(result.current.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it("routes earlier turns to /tasks/{taskId}/events when taskTarget is set and omits includeSubagentInteractions on child stream URL", async () => {
    expect(getTaskEventsStreamUrl("codex:parent", "sub-child-1", 0)).toBe(
      "/api/v1/sessions/codex%3Aparent/tasks/sub-child-1/events?stream=1&afterSeq=0&includeNotices=1&turnLimit=5",
    );
    expect(
      getTaskEventsStreamUrl("codex:parent", "sub-child-1", 12),
    ).not.toContain("includeSubagentInteractions");

    const fetchMock = vi.fn().mockResolvedValue(page(1, 2));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => {
      const [events, setEvents] = useState([event(3), event(4)]);
      const earlier = useEarlierTurns(
        "codex:parent::task:codex:parent:sub-child-1:1",
        events[0]?.seq,
        setEvents,
        undefined,
        undefined,
        undefined,
        undefined,
        { ownerSessionId: "codex:parent", taskId: "sub-child-1" },
      );
      return { events, earlier };
    });

    await act(async () => {
      await result.current.earlier?.load();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "/api/v1/sessions/codex%3Aparent/tasks/sub-child-1/events?turnLimit=10&beforeSeq=3&includeNotices=1",
    );
    expect(result.current.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });
});
