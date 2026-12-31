import { expect, it, vi } from "vitest";

import { ApiError } from "../api";
import { ReplyDrafts } from "./replyDrafts";

const a = "codex:one",
  b = "ep:12345678:codex:one";
it("preserves unsubmitted text by destination and copies only editable text on fork", () => {
  const store = new ReplyDrafts();
  store.edit(a, "  notes\n ", "idle");
  store.edit(b, "second");
  store.copy(a, "fork");
  store.edit(b, "   ");
  expect([...store.markers()]).toEqual([a, "fork"]);
  expect(store.read(b).text).toBe("   ");
  expect(store.read("fork")).toEqual({ text: "  notes\n " });
  store.dropWhere((id) => id.startsWith("ep:"));
  expect(store.read(a).route).toBe("idle");
  expect(store.read(b).text).toBe("");
});
it("prevents duplicate sends and ignores retired completions after remount", async () => {
  const store = new ReplyDrafts();
  store.edit(a, "one", "start");
  let done!: () => void;
  const send = vi.fn(
    () =>
      new Promise<void>((ok) => {
        done = ok;
      }),
  );
  const pending = store.submit(a, store.read(a), "start", send);
  expect(await store.submit(a, store.read(a), "start", send)).toBe(false);
  store.edit(a, "oops");
  expect(store.read(a).text).toBe("one");
  store.copy(a, "fork");
  expect(store.read("fork").text).toBe("");
  store.dropWhere(() => true);
  store.edit(a, "new");
  store.edit(b, "remote");
  done();
  expect(await pending).toBe(false);
  expect(store.read(a).text).toBe("new");
  expect(store.read(b).text).toBe("remote");
  expect(send).toHaveBeenCalledTimes(1);
});
it("keeps ambiguous delivery blocked through edits, then requires review before an explicit retry", async () => {
  const store = new ReplyDrafts();
  store.edit(a, "one", "start");
  const send = vi.fn(async () => {});
  expect(await store.submit(a, store.read(a), "steer", send)).toBe(false);
  await expect(
    store.submit(a, store.read(a), "start", async () => {
      throw new TypeError("offline");
    }),
  ).rejects.toThrow();
  store.copy(a, "before");
  expect(store.read("before").text).toBe("");
  store.edit(a, "fixed");
  store.copy(a, "after");
  expect(store.read("after").text).toBe("fixed");
  expect(store.read("after").uncertain).toBeUndefined();
  store.dropWhere((id) => id === "after");
  expect(await store.submit(a, store.read(a), "start", send)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  store.review(a, "steer");
  await expect(
    store.submit(a, store.read(a), "steer", async () => {
      throw new ApiError(409, "busy");
    }),
  ).rejects.toThrow();
  expect(store.read(a).text).toBe("fixed");
  expect(await store.submit(a, store.read(a), "steer", send)).toBe(true);
  expect(store.markers().size).toBe(0);
});

it("clears only retired destinations and sign-out, preserving unknown initial owners", () => {
  const drafts = new ReplyDrafts();
  const peer = {
    id: "12345678",
    enabled: true,
  } as import("../types").EndpointPublicView;
  drafts.reconcile(undefined, [peer]);
  drafts.edit(a, "local");
  drafts.edit(b, "remote");
  drafts.reconcile("primary", [{ ...peer, nodeId: "old" }]);
  expect(drafts.markers().size).toBe(2);
  drafts.reconcile("primary", [{ ...peer, nodeId: "new" }]);
  expect(drafts.read(b).text).toBe("");
  expect(drafts.read(a).text).toBe("local");
  drafts.edit(b, "peer");
  drafts.reconcile("primary", [
    { ...peer, id: "another", nodeId: "still-here" },
  ]);
  expect(drafts.read(b).text).toBe("");
  drafts.reconcile("next", []);
  expect(drafts.read(a).text).toBe("");
  drafts.edit(a, "before logout");
  drafts.clear();
  expect(drafts.markers().size).toBe(0);
});

it("a reset while sending invalidates only the preview, preserving the receipt or recovery text", async () => {
  const store = new ReplyDrafts();
  for (const succeeds of [true, false]) {
    store.edit(a, "message", "external");
    const result = store.submit(
      a,
      store.read(a),
      "external",
      async () => {
        if (!succeeds) throw new Error("Lost response");
      },
      { context: "client", clientRequestId: "example-id", previewAfterSeq: 42 },
    );
    store.resetPreview(a);
    expect(store.read(a).pending).toBeTruthy();
    if (succeeds) {
      await result;
      expect(store.read(a).submitted).toBe("client");
    } else {
      await expect(result).rejects.toThrow("Lost response");
      expect(store.read(a)).toMatchObject({ uncertain: true, text: "message" });
    }
    expect(store.read(a).preview).toBeUndefined();
    store.clear();
  }
});

it("keeps the first lookup without reviving a reset sequence after a refused retry", async () => {
  const store = new ReplyDrafts();
  store.edit(a, "continue", "external");
  const first = {
    context: "client",
    clientRequestId: "first-reply",
    previewAfterSeq: 9,
  };
  await expect(
    store.submit(
      a,
      store.read(a),
      "external",
      async () => {
        throw new Error("offline");
      },
      first,
    ),
  ).rejects.toThrow();
  const retry = store.submit(
    a,
    store.read(a),
    "external",
    async () => {
      throw new ApiError(409, "busy", "session_busy");
    },
    { ...first, clientRequestId: "second-reply" },
    true,
  );
  store.resetPreview(a);
  await expect(retry).rejects.toThrow();
  const draft = store.read(a);
  expect(draft.lookup?.clientRequestId).toBe(first.clientRequestId);
  store.resolveDelivery(a, draft, "queued");
  expect(store.read(a).preview).toBeUndefined();
});

it("shows upgrade guidance on 501 endpoint_feature_unsupported without marking drafts uncertain", async () => {
  const store = new ReplyDrafts();
  const unsupported = new ApiError(
    501,
    'Remote host "Older" (v3.0.0) does not support this feature.',
    "endpoint_feature_unsupported",
  );
  store.edit(b, "queued prompt", "queue");
  await expect(
    store.submit(b, store.read(b), "queue", async () => {
      throw unsupported;
    }),
  ).rejects.toThrow(/does not support this feature/);
  expect(store.read(b).uncertain).toBe(false);
  expect(store.read(b).failure?.message).toMatch(
    /does not support this feature/,
  );

  await store.submitRequest(b, "req-1", "sig-1", "accept", async () => {
    throw unsupported;
  });
  expect(store.readRequest(b, "req-1", "sig-1")).toMatchObject({
    uncertain: false,
    error: unsupported.message,
  });
});
