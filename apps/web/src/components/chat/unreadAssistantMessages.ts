import { MessageId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { TimelineEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";

export const EMPTY_MESSAGE_ID_SET: ReadonlySet<MessageId> = new Set();

export function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Uses server `lastVisitedAt` when supported (`null` = never visited -> not unread),
 * falling back to the local visit snapshot only when the server leaves it `undefined`.
 */
export function resolveEffectiveVisitWatermarkMs(
  serverLastVisitedAt: string | null | undefined,
  localLastVisitedAtMs: number | null,
): number | null {
  if (serverLastVisitedAt !== undefined) {
    return parseTimestampMs(serverLastVisitedAt);
  }
  return localLastVisitedAtMs;
}

export function isHumanUserMessage(
  message: Pick<
    ChatMessage,
    "role" | "idleCompaction" | "scheduledTaskId" | "senderThreadId" | "linkedSender"
  >,
): boolean {
  return (
    message.role === "user" &&
    message.idleCompaction === undefined &&
    message.scheduledTaskId === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined
  );
}

function isAssistantUnreadEntry(entry: TimelineEntry): boolean {
  if (entry.kind === "sent-message") return true;
  return entry.kind === "message" && entry.message.role === "assistant" && !entry.message.streaming;
}

function entryUnreadMessageId(entry: TimelineEntry): MessageId | null {
  if (entry.kind === "sent-message") return MessageId.make(entry.id);
  if (entry.kind === "message" && entry.message.role === "assistant") return entry.message.id;
  return null;
}

function entryRunId(entry: TimelineEntry): RunId | null {
  if (entry.kind === "sent-message") return entry.runId;
  if (entry.kind === "message") return entry.message.runId;
  return null;
}

function entryOwnCompletionMs(entry: TimelineEntry): number | null {
  if (entry.kind === "sent-message") {
    return parseTimestampMs(entry.createdAt);
  }
  if (entry.kind !== "message") return null;
  const createdMs = parseTimestampMs(entry.message.createdAt);
  const updatedMs = parseTimestampMs(entry.message.updatedAt);
  if (createdMs === null) return updatedMs;
  if (updatedMs === null) return createdMs;
  return Math.max(createdMs, updatedMs);
}

export function buildRunCompletedAtMsMap(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "completedAt">>,
): ReadonlyMap<RunId, number> {
  const map = new Map<RunId, number>();
  for (const run of runs) {
    if (run.completedAt !== null) {
      map.set(run.id, run.completedAt.epochMilliseconds);
    }
  }
  return map;
}

export interface TimelineMessageScan {
  readonly hasMessages: boolean;
  readonly lastUserIndex: number;
  readonly latestUserMessageId: MessageId | null;
  readonly latestUserMessageMs: number | null;
  readonly latestMessageMs: number | null;
  readonly lastCandidateIndex: number;
  readonly lastCandidateIndexByRunId: ReadonlyMap<RunId, number>;
}

export function scanTimelineMessages(
  timelineEntries: ReadonlyArray<TimelineEntry>,
  runCompletedAtMsByRunId?: ReadonlyMap<RunId, number>,
  latestResultCompletedMs?: number | null,
): TimelineMessageScan {
  let hasMessages = false;
  let lastUserIndex = -1;
  let latestUserMessageId: MessageId | null = null;
  let latestUserMessageMs: number | null = null;
  let latestMessageMs: number | null = null;
  let lastCandidateIndex = -1;
  const lastCandidateIndexByRunId = new Map<RunId, number>();

  for (let index = 0; index < timelineEntries.length; index += 1) {
    const entry = timelineEntries[index]!;
    if (isAssistantUnreadEntry(entry)) {
      hasMessages = true;
      lastCandidateIndex = index;
      const runId = entryRunId(entry);
      if (runId !== null) {
        lastCandidateIndexByRunId.set(runId, index);
      }
      const ownMs = entryOwnCompletionMs(entry);
      if (ownMs !== null && (latestMessageMs === null || ownMs > latestMessageMs)) {
        latestMessageMs = ownMs;
      }
      continue;
    }
    if (entry.kind !== "message") continue;
    hasMessages = true;
    const msg = entry.message;
    const msgMs = parseTimestampMs(msg.updatedAt) ?? parseTimestampMs(msg.createdAt);
    if (msgMs !== null && (latestMessageMs === null || msgMs > latestMessageMs)) {
      latestMessageMs = msgMs;
    }
    if (isHumanUserMessage(msg)) {
      lastUserIndex = index;
      latestUserMessageId = msg.id;
      latestUserMessageMs = msgMs;
    }
  }

  // Only the final completed assistant entry of a run inherits run.completedAt so earlier
  // already-read progress messages in a multi-message run never retroactively turn unread.
  if (lastCandidateIndex !== -1) {
    const finalEntry = timelineEntries[lastCandidateIndex]!;
    if (isAssistantUnreadEntry(finalEntry)) {
      const finalRunId = entryRunId(finalEntry);
      const runMs = finalRunId !== null ? (runCompletedAtMsByRunId?.get(finalRunId) ?? null) : null;
      const boostedMs = Math.max(
        latestMessageMs ?? -Infinity,
        runMs ?? -Infinity,
        latestResultCompletedMs ?? -Infinity,
      );
      if (Number.isFinite(boostedMs)) {
        latestMessageMs = boostedMs;
      }
    }
  }

  return {
    hasMessages,
    lastUserIndex,
    latestUserMessageId,
    latestUserMessageMs,
    latestMessageMs,
    lastCandidateIndex,
    lastCandidateIndexByRunId,
  };
}

function candidateEffectiveCompletionMs(input: {
  readonly entry: TimelineEntry;
  readonly index: number;
  readonly scan: TimelineMessageScan;
  readonly runCompletedAtMsByRunId?: ReadonlyMap<RunId, number> | undefined;
  readonly latestResultCompletedMs?: number | null | undefined;
}): number | null {
  let best = entryOwnCompletionMs(input.entry);
  const runId = entryRunId(input.entry);
  if (runId !== null && input.scan.lastCandidateIndexByRunId.get(runId) === input.index) {
    const runCompletedMs = input.runCompletedAtMsByRunId?.get(runId) ?? null;
    if (runCompletedMs !== null && (best === null || runCompletedMs > best)) {
      best = runCompletedMs;
    }
  }
  if (input.index === input.scan.lastCandidateIndex) {
    const resultCompletedMs = input.latestResultCompletedMs ?? null;
    if (resultCompletedMs !== null && (best === null || resultCompletedMs > best)) {
      best = resultCompletedMs;
    }
  }
  return best;
}

export function computeOrderedUnreadAssistantMessageIds(input: {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly runCompletedAtMsByRunId?: ReadonlyMap<RunId, number>;
  readonly latestResultCompletedMs?: number | null;
  readonly unreadWatermarkMs: number | null;
  readonly dismissedMessageIds: ReadonlySet<MessageId>;
  readonly scan?: TimelineMessageScan;
}): ReadonlyArray<MessageId> {
  const {
    unreadWatermarkMs,
    dismissedMessageIds,
    timelineEntries,
    runCompletedAtMsByRunId,
    latestResultCompletedMs,
  } = input;
  if (unreadWatermarkMs === null) {
    return [];
  }
  const scan =
    input.scan ??
    scanTimelineMessages(timelineEntries, runCompletedAtMsByRunId, latestResultCompletedMs);
  const unread: MessageId[] = [];
  for (let index = scan.lastUserIndex + 1; index < timelineEntries.length; index += 1) {
    const entry = timelineEntries[index]!;
    if (!isAssistantUnreadEntry(entry)) continue;
    const messageId = entryUnreadMessageId(entry);
    if (messageId === null || dismissedMessageIds.has(messageId)) continue;
    const msgMs = candidateEffectiveCompletionMs({
      entry,
      index,
      scan,
      runCompletedAtMsByRunId,
      latestResultCompletedMs,
    });
    if (msgMs !== null && msgMs > unreadWatermarkMs) {
      unread.push(messageId);
    }
  }
  return unread;
}

export interface UnreadVisitState {
  readonly threadKey: string;
  readonly initialLocalVisitMs: number | null;
  readonly watermarkSettled: boolean;
  readonly unreadWatermarkMs: number | null;
  readonly lastSeenExternalVisitMs: number | null;
  readonly hasSeenSettledMessages: boolean;
  readonly lastSeenUserMessageId: MessageId | null;
  readonly lastSeenUserMessageMs: number | null;
  readonly lastSeenLatestMessageMs: number | null;
  readonly lastManualMarkReadNonce: number;
  readonly dismissedMessageIds: ReadonlySet<MessageId>;
}

export interface UnreadVisitInputs {
  readonly threadKey: string;
  readonly lastVisitedReady: boolean;
  readonly serverLastVisitedAt: string | null | undefined;
  readonly localLastVisitedAt: string | undefined;
  readonly latestResultCompletedMs?: number | null;
  readonly isViewing: boolean;
  readonly syncing?: boolean;
  readonly detailBehindShell?: boolean;
  readonly detailLoading?: boolean;
  readonly manualMarkReadNonce?: number;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly runCompletedAtMsByRunId?: ReadonlyMap<RunId, number>;
  readonly scan: TimelineMessageScan;
}

function createBaseUnreadVisitState(input: UnreadVisitInputs): UnreadVisitState {
  const initialLocalVisitMs = parseTimestampMs(input.localLastVisitedAt);
  const timelineReady =
    input.syncing !== true && input.detailBehindShell !== true && input.detailLoading !== true;
  const initialExternalVisitMs = input.lastVisitedReady
    ? resolveEffectiveVisitWatermarkMs(input.serverLastVisitedAt, initialLocalVisitMs)
    : null;
  return {
    threadKey: input.threadKey,
    initialLocalVisitMs,
    watermarkSettled: input.lastVisitedReady,
    unreadWatermarkMs: initialExternalVisitMs,
    lastSeenExternalVisitMs: initialExternalVisitMs,
    hasSeenSettledMessages: timelineReady && input.scan.hasMessages,
    lastSeenUserMessageId: timelineReady ? input.scan.latestUserMessageId : null,
    lastSeenUserMessageMs: timelineReady ? input.scan.latestUserMessageMs : null,
    lastSeenLatestMessageMs: timelineReady ? input.scan.latestMessageMs : null,
    lastManualMarkReadNonce: input.manualMarkReadNonce ?? 0,
    dismissedMessageIds: EMPTY_MESSAGE_ID_SET,
  };
}

function clearCaughtUpWatermarkIfViewing(
  state: UnreadVisitState,
  input: UnreadVisitInputs,
  timelineReady: boolean,
): UnreadVisitState {
  if (!state.watermarkSettled || state.unreadWatermarkMs === null) {
    return state;
  }
  if (!input.isViewing || !timelineReady) {
    return state;
  }
  const latestResultCompletedMs = input.latestResultCompletedMs ?? null;
  const awaitingShellCompletionHydration =
    !state.hasSeenSettledMessages &&
    latestResultCompletedMs !== null &&
    latestResultCompletedMs > state.unreadWatermarkMs;
  if (awaitingShellCompletionHydration) {
    return state;
  }
  const unread = computeOrderedUnreadAssistantMessageIds({
    timelineEntries: input.timelineEntries,
    ...(input.runCompletedAtMsByRunId !== undefined
      ? { runCompletedAtMsByRunId: input.runCompletedAtMsByRunId }
      : {}),
    ...(input.latestResultCompletedMs !== undefined
      ? { latestResultCompletedMs: input.latestResultCompletedMs }
      : {}),
    unreadWatermarkMs: state.unreadWatermarkMs,
    dismissedMessageIds: state.dismissedMessageIds,
    scan: input.scan,
  });
  if (unread.length > 0) {
    return state;
  }
  return clearAllUnreadMessages(state);
}

export function createUnreadVisitState(input: UnreadVisitInputs): UnreadVisitState {
  const base = createBaseUnreadVisitState(input);
  const timelineReady =
    input.syncing !== true && input.detailBehindShell !== true && input.detailLoading !== true;
  return clearCaughtUpWatermarkIfViewing(base, input, timelineReady);
}

export function reconcileUnreadVisitState(
  state: UnreadVisitState,
  input: UnreadVisitInputs,
): UnreadVisitState {
  if (state.threadKey !== input.threadKey) {
    return createUnreadVisitState(input);
  }

  let next = state;
  const manualMarkReadNonce = input.manualMarkReadNonce ?? 0;
  const timelineReady =
    input.syncing !== true && input.detailBehindShell !== true && input.detailLoading !== true;

  // 1. Honor explicit "Mark as read" toggles triggered from the active thread shortcut.
  if (manualMarkReadNonce !== next.lastManualMarkReadNonce) {
    next = {
      ...next,
      lastManualMarkReadNonce: manualMarkReadNonce,
      unreadWatermarkMs: null,
      dismissedMessageIds: EMPTY_MESSAGE_ID_SET,
    };
  }

  // 2. Capture the initial entry watermark once the shell arrives (before ThreadVisitWatermark
  //    advances it), and honor manual "Mark as unread" rewinds even while viewing the thread.
  if (input.lastVisitedReady) {
    const externalVisitMs = resolveEffectiveVisitWatermarkMs(
      input.serverLastVisitedAt,
      next.initialLocalVisitMs,
    );
    if (!next.watermarkSettled) {
      next = {
        ...next,
        watermarkSettled: true,
        unreadWatermarkMs: externalVisitMs,
        lastSeenExternalVisitMs: externalVisitMs,
      };
    } else if (externalVisitMs !== next.lastSeenExternalVisitMs) {
      const latestResultCompletedMs = input.latestResultCompletedMs ?? null;
      const markedUnreadSentinel =
        latestResultCompletedMs !== null && externalVisitMs === latestResultCompletedMs - 1;
      const rewound =
        externalVisitMs !== null &&
        ((next.lastSeenExternalVisitMs !== null &&
          externalVisitMs < next.lastSeenExternalVisitMs) ||
          markedUnreadSentinel);
      next = {
        ...next,
        lastSeenExternalVisitMs: externalVisitMs,
        ...(rewound
          ? {
              unreadWatermarkMs: externalVisitMs,
              dismissedMessageIds: EMPTY_MESSAGE_ID_SET,
            }
          : {}),
      };
    }
  }

  // 3. Track settled human user replies; sending a new reply while viewing clears unread bars
  //    without letting stale-cache swaps or "Load earlier turns" pagination wipe unread state.
  if (timelineReady) {
    if (!next.hasSeenSettledMessages) {
      if (input.scan.hasMessages) {
        next = {
          ...next,
          hasSeenSettledMessages: true,
          lastSeenUserMessageId: input.scan.latestUserMessageId,
          lastSeenUserMessageMs: input.scan.latestUserMessageMs,
          lastSeenLatestMessageMs: input.scan.latestMessageMs,
        };
      }
    } else {
      const userMessageChanged =
        input.scan.latestUserMessageId !== null &&
        input.scan.latestUserMessageId !== next.lastSeenUserMessageId;
      if (userMessageChanged) {
        const isNewerUserReply =
          next.lastSeenUserMessageMs !== null
            ? input.scan.latestUserMessageMs !== null &&
              input.scan.latestUserMessageMs >= next.lastSeenUserMessageMs
            : next.lastSeenLatestMessageMs === null ||
              (input.scan.latestUserMessageMs !== null &&
                input.scan.latestUserMessageMs >= next.lastSeenLatestMessageMs);
        const nextLatestMessageMs =
          input.scan.latestMessageMs !== null &&
          (next.lastSeenLatestMessageMs === null ||
            input.scan.latestMessageMs > next.lastSeenLatestMessageMs)
            ? input.scan.latestMessageMs
            : next.lastSeenLatestMessageMs;
        next = {
          ...next,
          lastSeenUserMessageId: input.scan.latestUserMessageId,
          lastSeenUserMessageMs: input.scan.latestUserMessageMs,
          lastSeenLatestMessageMs: nextLatestMessageMs,
          ...(isNewerUserReply && input.isViewing
            ? {
                unreadWatermarkMs: null,
                dismissedMessageIds: EMPTY_MESSAGE_ID_SET,
              }
            : {}),
        };
      } else if (
        input.scan.latestMessageMs !== null &&
        (next.lastSeenLatestMessageMs === null ||
          input.scan.latestMessageMs > next.lastSeenLatestMessageMs)
      ) {
        next = {
          ...next,
          lastSeenLatestMessageMs: input.scan.latestMessageMs,
        };
      }
    }
  }

  // 4. Clear any armed watermark once caught up while actively viewing so live replies arriving
  //    in focus (including draft promotions and return-from-blur with zero new messages) never
  //    falsely light up as unread.
  return clearCaughtUpWatermarkIfViewing(next, input, timelineReady);
}

/**
 * When the window blurs / becomes hidden while viewing a thread, freeze the watermark at the
 * latest message already present so any assistant reply arriving while away gets marked unread.
 */
export function freezeUnreadWatermarkOnBlur(
  state: UnreadVisitState,
  latestMessageMs: number | null,
  nowServerMs: number,
): UnreadVisitState {
  if (!state.watermarkSettled || state.unreadWatermarkMs !== null) {
    return state;
  }
  return {
    ...state,
    unreadWatermarkMs: latestMessageMs ?? nowServerMs,
    dismissedMessageIds: EMPTY_MESSAGE_ID_SET,
  };
}

/**
 * Slack-style click dismissal: marks the clicked unread assistant message (and any earlier
 * unread assistant messages above it) as read. If all currently unread messages are now read,
 * clears the active watermark.
 */
export function dismissUnreadThroughMessage(
  state: UnreadVisitState,
  orderedUnreadIds: ReadonlyArray<MessageId>,
  clickedMessageId: MessageId,
): UnreadVisitState {
  const clickedIndex = orderedUnreadIds.indexOf(clickedMessageId);
  if (clickedIndex === -1) {
    return state;
  }
  if (clickedIndex === orderedUnreadIds.length - 1) {
    return clearAllUnreadMessages(state);
  }
  const nextDismissed = new Set(state.dismissedMessageIds);
  for (let index = 0; index <= clickedIndex; index += 1) {
    nextDismissed.add(orderedUnreadIds[index]!);
  }
  return {
    ...state,
    dismissedMessageIds: nextDismissed,
  };
}

export function clearAllUnreadMessages(state: UnreadVisitState): UnreadVisitState {
  if (state.unreadWatermarkMs === null && state.dismissedMessageIds.size === 0) {
    return state;
  }
  return {
    ...state,
    unreadWatermarkMs: null,
    dismissedMessageIds: EMPTY_MESSAGE_ID_SET,
  };
}
