import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import type { TimelineEntry } from "../../session-logic";
import {
  buildRunCompletedAtMsMap,
  clearAllUnreadMessages,
  computeOrderedUnreadAssistantMessageIds,
  createUnreadVisitState,
  dismissUnreadThroughMessage,
  freezeUnreadWatermarkOnBlur,
  isHumanUserMessage,
  reconcileUnreadVisitState,
  scanTimelineMessages,
} from "./unreadAssistantMessages";

function makeMessageEntry(input: {
  id: string;
  role: "user" | "assistant";
  createdAt: string;
  updatedAt?: string;
  runId?: string | null;
  streaming?: boolean;
  scheduledTaskId?: string;
  senderThreadId?: string;
  idleCompaction?: { readonly kind: "idle_compaction"; readonly summary: string };
}): TimelineEntry {
  return {
    id: input.id,
    kind: "message",
    createdAt: input.createdAt,
    message: {
      id: MessageId.make(input.id),
      role: input.role,
      text: `${input.role}:${input.id}`,
      runId: input.runId ? RunId.make(input.runId) : null,
      streaming: input.streaming ?? false,
      ...(input.scheduledTaskId !== undefined
        ? { scheduledTaskId: ScheduledTaskId.make(input.scheduledTaskId) }
        : {}),
      ...(input.senderThreadId !== undefined
        ? { senderThreadId: ThreadId.make(input.senderThreadId) }
        : {}),
      createdAt: input.createdAt,
      updatedAt: input.updatedAt ?? input.createdAt,
    },
  };
}

function makeSentMessageEntry(input: {
  id: string;
  createdAt: string;
  runId?: string | null;
}): TimelineEntry {
  return {
    id: input.id,
    kind: "sent-message",
    createdAt: input.createdAt,
    runId: input.runId ? RunId.make(input.runId) : null,
    text: `sent:${input.id}`,
  };
}

describe("unreadAssistantMessages", () => {
  it("does not mark unvisited threads (lastVisitedAt === null) or null->timestamp imported threads as unread", () => {
    const entries: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessageEntry({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:01:00.000Z" }),
    ];
    const scan1 = scanTimelineMessages(entries);
    let state = createUnreadVisitState({
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: null,
      localLastVisitedAt: "2026-12-30T09:00:00.000Z",
      isViewing: true,
      timelineEntries: entries,
      scan: scan1,
    });
    expect(state.unreadWatermarkMs).toBeNull();

    // First visit on an imported thread transitions lastVisitedAt from null -> timestamp.
    // This must not arm an unread watermark that lights up subsequent focused live replies.
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:01:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: entries,
      scan: scan1,
    });
    expect(state.unreadWatermarkMs).toBeNull();

    const withLiveReply: TimelineEntry[] = [
      ...entries,
      makeMessageEntry({ id: "a2", role: "assistant", createdAt: "2026-12-30T10:02:00.000Z" }),
    ];
    const scan2 = scanTimelineMessages(withLiveReply);
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:02:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: withLiveReply,
      scan: scan2,
    });
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: withLiveReply,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan: scan2,
      }),
    ).toEqual([]);
  });

  it("does not mark live replies unread after focused draft promotion or on caught-up threads", () => {
    // Draft starts before shell is ready with u1 already dispatched.
    const u1Only: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
    ];
    const scan1 = scanTimelineMessages(u1Only);
    let state = createUnreadVisitState({
      threadKey: "env:draft-1",
      lastVisitedReady: false,
      serverLastVisitedAt: undefined,
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: u1Only,
      scan: scan1,
    });

    // Orchestrator promotes draft with lastVisitedAt = now - 1ms while focused.
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:draft-1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:00:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: u1Only,
      scan: scan1,
    });
    expect(state.unreadWatermarkMs).toBeNull();

    // Live assistant reply finishes while still focused -> must stay read.
    const withReply: TimelineEntry[] = [
      ...u1Only,
      makeMessageEntry({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:00:05.000Z" }),
    ];
    const scan2 = scanTimelineMessages(withReply);
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:draft-1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:00:05.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: withReply,
      scan: scan2,
    });
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: withReply,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan: scan2,
      }),
    ).toEqual([]);
  });

  it("marks assistant messages after the entry visit watermark unread and keeps them lit when server visit advances", () => {
    const entries: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessageEntry({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:01:00.000Z" }),
      makeMessageEntry({ id: "u2", role: "user", createdAt: "2026-12-30T10:02:00.000Z" }),
      makeMessageEntry({ id: "a2", role: "assistant", createdAt: "2026-12-30T10:03:00.000Z" }),
      makeMessageEntry({ id: "a3", role: "assistant", createdAt: "2026-12-30T10:06:00.000Z" }),
      makeMessageEntry({ id: "a4", role: "assistant", createdAt: "2026-12-30T10:08:00.000Z" }),
    ];
    const scan = scanTimelineMessages(entries);
    let state = createUnreadVisitState({
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:05:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: entries,
      scan,
    });

    // ThreadVisitWatermark immediately advances server lastVisitedAt to 10:08Z after opening.
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:08:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: entries,
      scan,
    });

    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: entries,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan,
      }),
    ).toEqual([MessageId.make("a3"), MessageId.make("a4")]);
  });

  it("clears all unread markers immediately when the user sends a new reply while viewing", () => {
    const entries: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessageEntry({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:06:00.000Z" }),
    ];
    const scan1 = scanTimelineMessages(entries);
    let state = createUnreadVisitState({
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:01:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: entries,
      scan: scan1,
    });

    const withReply: TimelineEntry[] = [
      ...entries,
      makeMessageEntry({ id: "u2", role: "user", createdAt: "2026-12-30T10:07:00.000Z" }),
    ];
    const scan2 = scanTimelineMessages(withReply);
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:07:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: withReply,
      scan: scan2,
    });

    expect(state.unreadWatermarkMs).toBeNull();
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: withReply,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan: scan2,
      }),
    ).toEqual([]);
  });

  it("preserves unread state across initial hydration, syncing stale-cache swaps, Load earlier turns, and non-human user messages", () => {
    const emptyScan = scanTimelineMessages([]);
    let state = createUnreadVisitState({
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:01:00.000Z",
      localLastVisitedAt: undefined,
      latestResultCompletedMs: Date.parse("2026-12-30T10:06:00.000Z"),
      isViewing: true,
      syncing: true,
      timelineEntries: [],
      scan: emptyScan,
    });

    // Stale remembered cache arrives while still syncing (has u1 + a1).
    const staleEntries: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessageEntry({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:00:30.000Z" }),
    ];
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:06:00.000Z",
      localLastVisitedAt: undefined,
      latestResultCompletedMs: Date.parse("2026-12-30T10:06:00.000Z"),
      isViewing: true,
      syncing: true,
      timelineEntries: staleEntries,
      scan: scanTimelineMessages(staleEntries),
    });
    expect(state.unreadWatermarkMs).toBe(Date.parse("2026-12-30T10:01:00.000Z"));

    // Fresh synced tail arrives with only assistant a2 (and a scheduled task user row).
    const syncedTail: TimelineEntry[] = [
      makeMessageEntry({
        id: "sched-1",
        role: "user",
        createdAt: "2026-12-30T10:04:00.000Z",
        scheduledTaskId: "task-1",
      }),
      makeMessageEntry({ id: "a2", role: "assistant", createdAt: "2026-12-30T10:06:00.000Z" }),
    ];
    expect(
      isHumanUserMessage(
        syncedTail[0]!.kind === "message" ? syncedTail[0]!.message : ({} as never),
      ),
    ).toBe(false);
    const tailScan = scanTimelineMessages(syncedTail);
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:06:00.000Z",
      localLastVisitedAt: undefined,
      latestResultCompletedMs: Date.parse("2026-12-30T10:06:00.000Z"),
      isViewing: true,
      syncing: false,
      timelineEntries: syncedTail,
      scan: tailScan,
    });
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: syncedTail,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan: tailScan,
      }),
    ).toEqual([MessageId.make("a2")]);

    // "Load earlier turns" prepends an older human user message u1 before a2 -> must NOT clear a2.
    const withEarlierTurns: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      ...syncedTail,
    ];
    const earlierScan = scanTimelineMessages(withEarlierTurns);
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:06:00.000Z",
      localLastVisitedAt: undefined,
      latestResultCompletedMs: Date.parse("2026-12-30T10:06:00.000Z"),
      isViewing: true,
      syncing: false,
      timelineEntries: withEarlierTurns,
      scan: earlierScan,
    });
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: withEarlierTurns,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan: earlierScan,
      }),
    ).toEqual([MessageId.make("a2")]);
  });

  it("snapshots legacy localLastVisitedAt before lastVisitedReady so cold-load writes cannot erase it", () => {
    const entries: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessageEntry({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:06:00.000Z" }),
    ];
    const scan = scanTimelineMessages(entries);
    // Initial render before shell arrives: snapshot captures 10:01Z.
    let state = createUnreadVisitState({
      threadKey: "env:legacy",
      lastVisitedReady: false,
      serverLastVisitedAt: undefined,
      localLastVisitedAt: "2026-12-30T10:01:00.000Z",
      isViewing: true,
      timelineEntries: entries,
      scan,
    });

    // ThreadVisitWatermark overwrites local store to 10:06Z before shell finishes loading.
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:legacy",
      lastVisitedReady: true,
      serverLastVisitedAt: undefined,
      localLastVisitedAt: "2026-12-30T10:06:00.000Z",
      isViewing: true,
      timelineEntries: entries,
      scan,
    });
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: entries,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan,
      }),
    ).toEqual([MessageId.make("a1")]);
  });

  it("clears blur watermark when refocusing with zero new messages, and marks replies arriving while unfocused unread", () => {
    const beforeBlur: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessageEntry({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:01:00.000Z" }),
    ];
    const scan1 = scanTimelineMessages(beforeBlur);
    let state = createUnreadVisitState({
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:01:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: beforeBlur,
      scan: scan1,
    });
    expect(state.unreadWatermarkMs).toBeNull();

    // Blur -> freezes watermark; refocus with zero new messages -> clears watermark immediately.
    state = freezeUnreadWatermarkOnBlur(
      state,
      scan1.latestMessageMs,
      Date.parse("2026-12-30T10:02:00.000Z"),
    );
    expect(state.unreadWatermarkMs).toBe(Date.parse("2026-12-30T10:01:00.000Z"));
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:01:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: beforeBlur,
      scan: scan1,
    });
    expect(state.unreadWatermarkMs).toBeNull();

    // Blur again -> a2 arrives while away -> refocus keeps a2 lit.
    state = freezeUnreadWatermarkOnBlur(
      state,
      scan1.latestMessageMs,
      Date.parse("2026-12-30T10:02:00.000Z"),
    );
    const afterArrival: TimelineEntry[] = [
      ...beforeBlur,
      makeMessageEntry({ id: "a2", role: "assistant", createdAt: "2026-12-30T10:03:00.000Z" }),
    ];
    const scan2 = scanTimelineMessages(afterArrival);
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:03:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: afterArrival,
      scan: scan2,
    });
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: afterArrival,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan: scan2,
      }),
    ).toEqual([MessageId.make("a2")]);
  });

  it("excludes streaming assistant messages and includes sent-message rows", () => {
    const entries: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeSentMessageEntry({ id: "sent-1", createdAt: "2026-12-30T10:05:00.000Z", runId: "r1" }),
      makeMessageEntry({
        id: "a-stream",
        role: "assistant",
        createdAt: "2026-12-30T10:06:00.000Z",
        streaming: true,
      }),
    ];
    const scan = scanTimelineMessages(entries);
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: entries,
        unreadWatermarkMs: Date.parse("2026-12-30T10:01:00.000Z"),
        dismissedMessageIds: new Set(),
        scan,
      }),
    ).toEqual([MessageId.make("sent-1")]);
  });

  it("applies run.completedAt only to the final message of a run (no retroactive unread), handles click dismissal, Mark as unread, and explicit Mark as read", () => {
    const runs = [
      {
        id: RunId.make("r1"),
        completedAt: DateTime.makeUnsafe("2026-12-30T10:06:00.050Z"),
      },
    ];
    const runMap = buildRunCompletedAtMsMap(runs);
    const latestResultCompletedMs = Date.parse("2026-12-30T10:06:00.050Z");
    const entries: TimelineEntry[] = [
      makeMessageEntry({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessageEntry({
        id: "a1",
        role: "assistant",
        createdAt: "2026-12-30T10:02:00.000Z",
        runId: "r1",
      }),
      makeMessageEntry({
        id: "a2",
        role: "assistant",
        createdAt: "2026-12-30T10:06:00.000Z",
        runId: "r1",
      }),
    ];
    const scan = scanTimelineMessages(entries, runMap, latestResultCompletedMs);

    // Visited at 10:04Z (after a1, before a2) -> only a2 is unread, NOT a1!
    let state = createUnreadVisitState({
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:04:00.000Z",
      localLastVisitedAt: undefined,
      latestResultCompletedMs,
      isViewing: true,
      timelineEntries: entries,
      runCompletedAtMsByRunId: runMap,
      scan,
    });
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: entries,
        runCompletedAtMsByRunId: runMap,
        latestResultCompletedMs,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan,
      }),
    ).toEqual([MessageId.make("a2")]);

    // Click through multiple unread messages when opened at 10:01Z.
    state = createUnreadVisitState({
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:01:00.000Z",
      localLastVisitedAt: undefined,
      latestResultCompletedMs,
      isViewing: true,
      timelineEntries: entries,
      runCompletedAtMsByRunId: runMap,
      scan,
    });
    const initialUnread = computeOrderedUnreadAssistantMessageIds({
      timelineEntries: entries,
      runCompletedAtMsByRunId: runMap,
      latestResultCompletedMs,
      unreadWatermarkMs: state.unreadWatermarkMs,
      dismissedMessageIds: state.dismissedMessageIds,
      scan,
    });
    expect(initialUnread).toEqual([MessageId.make("a1"), MessageId.make("a2")]);

    state = dismissUnreadThroughMessage(state, initialUnread, MessageId.make("a1"));
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: entries,
        runCompletedAtMsByRunId: runMap,
        latestResultCompletedMs,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan,
      }),
    ).toEqual([MessageId.make("a2")]);

    // Click final unread clears watermark.
    state = dismissUnreadThroughMessage(state, [MessageId.make("a2")], MessageId.make("a2"));
    expect(state.unreadWatermarkMs).toBeNull();

    // Mark as unread rewinds to latestResultCompletedMs - 1ms -> lights up ONLY a2 (final run msg).
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: new Date(latestResultCompletedMs - 1).toISOString(),
      localLastVisitedAt: undefined,
      latestResultCompletedMs,
      isViewing: true,
      timelineEntries: entries,
      runCompletedAtMsByRunId: runMap,
      scan,
    });
    expect(
      computeOrderedUnreadAssistantMessageIds({
        timelineEntries: entries,
        runCompletedAtMsByRunId: runMap,
        latestResultCompletedMs,
        unreadWatermarkMs: state.unreadWatermarkMs,
        dismissedMessageIds: state.dismissedMessageIds,
        scan,
      }),
    ).toEqual([MessageId.make("a2")]);

    // Explicit "Mark as read" via U shortcut clears local unread immediately.
    state = reconcileUnreadVisitState(state, {
      threadKey: "env:t1",
      lastVisitedReady: true,
      serverLastVisitedAt: new Date(latestResultCompletedMs).toISOString(),
      localLastVisitedAt: undefined,
      latestResultCompletedMs,
      isViewing: true,
      manualMarkReadNonce: 1,
      timelineEntries: entries,
      runCompletedAtMsByRunId: runMap,
      scan,
    });
    expect(state.unreadWatermarkMs).toBeNull();
  });

  it("resets cleanly when switching threads", () => {
    const entriesA: TimelineEntry[] = [
      makeMessageEntry({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:06:00.000Z" }),
    ];
    const scanA = scanTimelineMessages(entriesA);
    const stateA = createUnreadVisitState({
      threadKey: "env:tA",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:01:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: entriesA,
      scan: scanA,
    });

    const entriesB: TimelineEntry[] = [
      makeMessageEntry({ id: "b1", role: "assistant", createdAt: "2026-12-30T10:02:00.000Z" }),
    ];
    const scanB = scanTimelineMessages(entriesB);
    const stateB = reconcileUnreadVisitState(stateA, {
      threadKey: "env:tB",
      lastVisitedReady: true,
      serverLastVisitedAt: "2026-12-30T10:05:00.000Z",
      localLastVisitedAt: undefined,
      isViewing: true,
      timelineEntries: entriesB,
      scan: scanB,
    });

    expect(stateB.threadKey).toBe("env:tB");
    expect(stateB.unreadWatermarkMs).toBeNull();
    expect(clearAllUnreadMessages(stateB)).toBe(stateB);
  });
});
