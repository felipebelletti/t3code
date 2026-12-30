import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { use, useEffect, useEffectEvent, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { backgroundVoiceInput, hasPresentedActiveVoiceInput } from "~/speech/voiceInputSession";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { isElementOfAnyWindow, useOwnerWindow } from "../../lib/ownerWindow";
import { isPreviewFocused } from "../../lib/previewFocus";
import { getTerminalFocusOwner } from "../../lib/terminalFocus";
import type { TimelineEntry } from "../../session-logic";
import { useUiStateStore } from "../../uiStateStore";
import { HiddenThreadContext } from "./backgroundThread";
import { ESCAPE_LAYER_SELECTOR, TYPE_TO_FOCUS_EDITABLE_SELECTOR } from "./composerFocusRedirect";
import {
  EMPTY_MESSAGE_ID_SET,
  buildRunCompletedAtMsMap,
  clearAllUnreadMessages,
  computeOrderedUnreadAssistantMessageIds,
  createUnreadVisitState,
  dismissUnreadThroughMessage,
  freezeUnreadWatermarkOnBlur,
  reconcileUnreadVisitState,
  scanTimelineMessages,
} from "./unreadAssistantMessages";

const INTERACTIVE_CLICK_SELECTOR = [
  "a",
  "button",
  "input",
  "textarea",
  "select",
  "summary",
  "label",
  "audio",
  "video",
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="tab"]',
].join(",");

export function shouldDismissUnreadOnClick(event: {
  readonly defaultPrevented: boolean;
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly target: EventTarget | null;
  readonly currentTarget: HTMLElement;
}): boolean {
  if (event.defaultPrevented || event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  const view = event.currentTarget.ownerDocument.defaultView;
  const selection = view?.getSelection();
  if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
    return false;
  }
  const { target } = event;
  if (isElementOfAnyWindow(target) && target.closest(INTERACTIVE_CLICK_SELECTOR) !== null) {
    return false;
  }
  return true;
}

export function shouldDismissUnreadOnEscape(
  event: KeyboardEvent,
  context: {
    readonly viewportElement: HTMLElement | null;
    readonly findOpen: boolean;
    readonly canInterrupt: boolean;
    readonly hiddenThread: boolean;
  },
): boolean {
  if (event.key !== "Escape" || event.repeat || event.defaultPrevented) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  if (context.hiddenThread || context.findOpen || context.canInterrupt) return false;
  const viewport = context.viewportElement;
  if (!viewport || viewport.closest("[inert]") !== null || viewport.getClientRects().length === 0) {
    return false;
  }
  const doc = viewport.ownerDocument;
  if (doc.querySelector(ESCAPE_LAYER_SELECTOR) !== null) return false;
  if (getTerminalFocusOwner(doc) !== null || isPreviewFocused(doc)) return false;
  if (hasPresentedActiveVoiceInput() || backgroundVoiceInput() !== null) return false;
  const column = viewport.closest("[data-chat-column]");
  if (column?.getAttribute("data-chat-column-maximized-away") === "true") return false;
  if (column?.querySelector("[data-thread-find-bar]") !== null) return false;
  const target = event.target;
  if (isElementOfAnyWindow(target)) {
    const pane = viewport.closest("[data-side-chat-pane]");
    if (target.closest("[data-side-chat-pane]") !== pane) return false;
    if (target.closest(TYPE_TO_FOCUS_EDITABLE_SELECTOR) !== null) return false;
  }
  return true;
}

function createStableMessageIdSetCache(): (
  orderedIds: ReadonlyArray<MessageId>,
) => ReadonlySet<MessageId> {
  let prevIds: ReadonlyArray<MessageId> = [];
  let prevSet: ReadonlySet<MessageId> = EMPTY_MESSAGE_ID_SET;
  return (orderedIds) => {
    if (orderedIds.length === 0) {
      prevIds = [];
      prevSet = EMPTY_MESSAGE_ID_SET;
      return EMPTY_MESSAGE_ID_SET;
    }
    if (
      orderedIds.length === prevIds.length &&
      orderedIds.every((id, index) => id === prevIds[index])
    ) {
      return prevSet;
    }
    prevIds = orderedIds;
    prevSet = new Set(orderedIds);
    return prevSet;
  };
}

function isWindowViewing(view: Window): boolean {
  const activity = getDocumentActivity(view);
  return activity.visible && activity.focused;
}

export function useUnreadAssistantMessages(input: {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "completedAt">>;
  readonly threadLastVisitedAt: string | null | undefined;
  readonly threadLastVisitedAtReady: boolean;
  readonly latestResultCompletedMs?: number | null | undefined;
  readonly syncing?: boolean | undefined;
  readonly detailBehindShell?: boolean | undefined;
  readonly detailLoading?: boolean | undefined;
  readonly findOpen: boolean;
  readonly canInterrupt?: boolean | undefined;
  readonly viewportElement: HTMLElement | null;
  readonly manualMarkReadNonce?: number | undefined;
  readonly onAllUnreadDismissed?: (() => void) | undefined;
}): {
  readonly unreadAssistantMessageIds: ReadonlySet<MessageId>;
  readonly markAssistantMessageRead: (messageId: MessageId) => void;
} {
  const ownerWindow = useOwnerWindow();
  const hiddenThread = use(HiddenThreadContext);
  const [windowViewing, setWindowViewing] = useState(() => isWindowViewing(ownerWindow));
  const isViewing = windowViewing && !hiddenThread;
  const localLastVisitedAt = useUiStateStore(
    (state) => state.threadLastVisitedAtById[input.threadKey],
  );
  const runCompletedAtMsByRunId = buildRunCompletedAtMsMap(input.runs);
  const scan = scanTimelineMessages(
    input.timelineEntries,
    runCompletedAtMsByRunId,
    input.latestResultCompletedMs,
  );
  const timelineReady =
    input.syncing !== true && input.detailBehindShell !== true && input.detailLoading !== true;

  const visitInputs = {
    threadKey: input.threadKey,
    lastVisitedReady: input.threadLastVisitedAtReady,
    serverLastVisitedAt: input.threadLastVisitedAt,
    localLastVisitedAt,
    latestResultCompletedMs: input.latestResultCompletedMs ?? null,
    isViewing,
    syncing: input.syncing === true,
    detailBehindShell: input.detailBehindShell === true,
    detailLoading: input.detailLoading === true,
    manualMarkReadNonce: input.manualMarkReadNonce ?? 0,
    timelineEntries: input.timelineEntries,
    runCompletedAtMsByRunId,
    scan,
  };

  const [visitState, setVisitState] = useState(() => createUnreadVisitState(visitInputs));
  const reconciledState = reconcileUnreadVisitState(visitState, visitInputs);
  if (reconciledState !== visitState) {
    setVisitState(reconciledState);
  }

  const orderedUnreadIds = computeOrderedUnreadAssistantMessageIds({
    timelineEntries: input.timelineEntries,
    runCompletedAtMsByRunId,
    latestResultCompletedMs: input.latestResultCompletedMs ?? null,
    unreadWatermarkMs: reconciledState.unreadWatermarkMs,
    dismissedMessageIds: reconciledState.dismissedMessageIds,
    scan,
  });

  // Keeps the Set reference stable while the ordered unread IDs are unchanged so TimelineRowCtx
  // and LegendList do not re-render every row on unrelated scrolls or stream ticks.
  const [stabilizeUnreadSet] = useState(createStableMessageIdSetCache);
  const unreadAssistantMessageIds = stabilizeUnreadSet(orderedUnreadIds);

  const freezeOnAway = useEffectEvent((threadKey: string) => {
    const nowServerMs = toServerClock(input.environmentId, Date.now());
    setVisitState((current) =>
      current.threadKey === threadKey
        ? freezeUnreadWatermarkOnBlur(current, scan.latestMessageMs, nowServerMs)
        : current,
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to ownerWindow focus/visibility changes so replies arriving while unfocused or hidden are marked unread
  useEffect(() => {
    const threadKey = input.threadKey;
    const syncActivity = () => {
      const nextWindowViewing = isWindowViewing(ownerWindow);
      setWindowViewing(nextWindowViewing);
      if (!nextWindowViewing || hiddenThread) {
        if (input.threadLastVisitedAtReady && timelineReady) {
          freezeOnAway(threadKey);
        }
      }
    };
    syncActivity();
    return subscribeDocumentActivity(syncActivity, ownerWindow);
  }, [ownerWindow, hiddenThread, input.threadLastVisitedAtReady, timelineReady, input.threadKey]);

  const handleClearAll = useEffectEvent(() => {
    setVisitState(clearAllUnreadMessages);
    input.onAllUnreadDismissed?.();
  });

  const hasUnread = orderedUnreadIds.length > 0;
  const canInterrupt = input.canInterrupt === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for Escape on ownerWindow to clear unread markers when no modal, input, find bar, or stop shortcut owns Escape
  useEffect(() => {
    if (!hasUnread || input.findOpen || hiddenThread) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !shouldDismissUnreadOnEscape(event, {
          viewportElement: input.viewportElement,
          findOpen: input.findOpen,
          canInterrupt,
          hiddenThread,
        })
      ) {
        return;
      }
      handleClearAll();
    };
    ownerWindow.addEventListener("keydown", onKeyDown);
    return () => ownerWindow.removeEventListener("keydown", onKeyDown);
  }, [ownerWindow, hasUnread, input.findOpen, hiddenThread, canInterrupt, input.viewportElement]);

  const markAssistantMessageRead = useStableCallback((messageId: MessageId) => {
    const clearsAll =
      orderedUnreadIds.length > 0 && orderedUnreadIds[orderedUnreadIds.length - 1] === messageId;
    setVisitState((current) => dismissUnreadThroughMessage(current, orderedUnreadIds, messageId));
    if (clearsAll) {
      input.onAllUnreadDismissed?.();
    }
  });

  return {
    unreadAssistantMessageIds,
    markAssistantMessageRead,
  };
}
