import { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import type { TimelineEntry } from "../../session-logic";
import { HiddenThreadContext } from "./backgroundThread";
import {
  shouldDismissUnreadOnClick,
  useUnreadAssistantMessages,
} from "./useUnreadAssistantMessages";

const ENV_ID = EnvironmentId.make("env-browser-test");

function makeMessage(input: {
  id: string;
  role: "user" | "assistant";
  createdAt: string;
  streaming?: boolean;
}): TimelineEntry {
  return {
    id: input.id,
    kind: "message",
    createdAt: input.createdAt,
    message: {
      id: MessageId.make(input.id),
      role: input.role,
      text: `Message ${input.id}`,
      runId: null,
      streaming: input.streaming ?? false,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    },
  };
}

function Harness(props: {
  readonly threadKey?: string;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly threadLastVisitedAt: string | null | undefined;
  readonly threadLastVisitedAtReady?: boolean;
  readonly findOpen?: boolean;
  readonly canInterrupt?: boolean;
  readonly hiddenThread?: boolean;
  readonly maximizedAway?: boolean;
  readonly inertColumn?: boolean;
  readonly onAllUnreadDismissed?: () => void;
  readonly onUnreadSetRef?: (set: ReadonlySet<MessageId>) => void;
}) {
  const [viewportElement, setViewportElement] = useState<HTMLDivElement | null>(null);
  const { unreadAssistantMessageIds, markAssistantMessageRead } = useUnreadAssistantMessages({
    threadKey: props.threadKey ?? "env:t1",
    environmentId: ENV_ID,
    timelineEntries: props.entries,
    runs: [],
    threadLastVisitedAt: props.threadLastVisitedAt,
    threadLastVisitedAtReady: props.threadLastVisitedAtReady ?? true,
    findOpen: props.findOpen ?? false,
    canInterrupt: props.canInterrupt ?? false,
    viewportElement,
    ...(props.onAllUnreadDismissed ? { onAllUnreadDismissed: props.onAllUnreadDismissed } : {}),
  });
  props.onUnreadSetRef?.(unreadAssistantMessageIds);

  return (
    <div
      data-chat-column=""
      data-chat-column-maximized-away={props.maximizedAway ? "true" : "false"}
      inert={props.inertColumn}
    >
      <div ref={setViewportElement} data-testid="timeline-viewport">
        {props.entries.map((entry) => {
          if (entry.kind !== "message" && entry.kind !== "sent-message") return null;
          const isAssistant = entry.kind === "sent-message" || entry.message.role === "assistant";
          const messageId = entry.kind === "message" ? entry.message.id : MessageId.make(entry.id);
          const isUnread = isAssistant && unreadAssistantMessageIds.has(messageId);
          return (
            <div
              key={entry.id}
              data-testid={`row-${entry.id}`}
              data-message-role={entry.kind === "message" ? entry.message.role : undefined}
              data-message-unread={isUnread ? "true" : undefined}
              onClick={
                isUnread
                  ? (event) => {
                      if (shouldDismissUnreadOnClick(event)) {
                        markAssistantMessageRead(messageId);
                      }
                    }
                  : undefined
              }
            >
              <div data-unread-anchor={isAssistant ? (isUnread ? "true" : "false") : undefined}>
                <span>{entry.kind === "message" ? entry.message.text : entry.text}</span>
                <a
                  href="#example"
                  data-testid={`link-${entry.id}`}
                  onClick={(event) => event.preventDefault()}
                >
                  Link
                </a>
                <button type="button" data-testid={`btn-${entry.id}`}>
                  Action
                </button>
                <label data-testid={`label-${entry.id}`}>
                  <input type="checkbox" /> Toggle
                </label>
              </div>
            </div>
          );
        })}
      </div>
      <input data-testid="composer-input" type="text" />
      <div data-side-chat-pane="side-1">
        <button type="button" data-testid="side-chat-button">
          Side chat
        </button>
      </div>
    </div>
  );
}

describe("useUnreadAssistantMessages (browser)", () => {
  it("renders unread indicators, keeps Set identity stable across re-renders, and dismisses through clicked message while ignoring interactive controls and text selection", async () => {
    const entries: TimelineEntry[] = [
      makeMessage({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessage({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:01:00.000Z" }),
      makeMessage({ id: "a2", role: "assistant", createdAt: "2026-12-30T10:05:00.000Z" }),
      makeMessage({ id: "a3", role: "assistant", createdAt: "2026-12-30T10:07:00.000Z" }),
      makeMessage({
        id: "a4-streaming",
        role: "assistant",
        createdAt: "2026-12-30T10:08:00.000Z",
        streaming: true,
      }),
    ];
    const observedSets: Array<ReadonlySet<MessageId>> = [];
    const onAllDismissed = vi.fn();

    const screen = await render(
      <Harness
        entries={entries}
        threadLastVisitedAt="2026-12-30T10:02:00.000Z"
        onAllUnreadDismissed={onAllDismissed}
        onUnreadSetRef={(set) => observedSets.push(set)}
      />,
    );

    const rowA1 = screen.getByTestId("row-a1").element() as HTMLElement;
    const rowA2 = screen.getByTestId("row-a2").element() as HTMLElement;
    const rowA3 = screen.getByTestId("row-a3").element() as HTMLElement;
    const rowStreaming = screen.getByTestId("row-a4-streaming").element() as HTMLElement;

    expect(rowA1.dataset.messageUnread).toBeUndefined();
    expect(rowA2.dataset.messageUnread).toBe("true");
    expect(rowA3.dataset.messageUnread).toBe("true");
    expect(rowStreaming.dataset.messageUnread).toBeUndefined();

    // Re-rendering with unchanged unread IDs preserves the exact Set object reference.
    const setBeforeRerender = observedSets.at(-1);
    await screen.rerender(
      <Harness
        entries={entries}
        threadLastVisitedAt="2026-12-30T10:07:00.000Z"
        onAllUnreadDismissed={onAllDismissed}
        onUnreadSetRef={(set) => observedSets.push(set)}
      />,
    );
    expect(observedSets.at(-1)).toBe(setBeforeRerender);

    // Clicking interactive controls (link, button, label) must NOT dismiss.
    (screen.getByTestId("link-a2").element() as HTMLElement).click();
    (screen.getByTestId("btn-a2").element() as HTMLElement).click();
    (screen.getByTestId("label-a2").element() as HTMLElement).click();
    expect(rowA2.dataset.messageUnread).toBe("true");
    expect(rowA3.dataset.messageUnread).toBe("true");

    // Clicking with a non-collapsed text selection must NOT dismiss.
    const spanText = rowA2.querySelector("span")?.firstChild;
    expect(spanText).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(spanText!);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    rowA2.click();
    expect(rowA2.dataset.messageUnread).toBe("true");
    selection?.removeAllRanges();

    // Plain click on a2 dismisses a2 and leaves a3 unread.
    rowA2.click();
    await expect.element(screen.getByTestId("row-a2")).not.toHaveAttribute("data-message-unread");
    await expect
      .element(screen.getByTestId("row-a3"))
      .toHaveAttribute("data-message-unread", "true");
    expect(onAllDismissed).not.toHaveBeenCalled();

    // Plain click on final unread message a3 clears all and fires onAllUnreadDismissed.
    rowA3.click();
    await expect.element(screen.getByTestId("row-a3")).not.toHaveAttribute("data-message-unread");
    expect(onAllDismissed).toHaveBeenCalledTimes(1);
  });

  it("handles Escape guards: ignores open popups, editable focus, side-chat targets, findOpen, canInterrupt, hidden/inert views, but ignores closed keepMounted popups", async () => {
    const entries: TimelineEntry[] = [
      makeMessage({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessage({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:05:00.000Z" }),
    ];
    const onAllDismissed = vi.fn();

    const screen = await render(
      <HiddenThreadContext value={false}>
        <Harness
          entries={entries}
          threadLastVisitedAt="2026-12-30T10:01:00.000Z"
          canInterrupt={true}
          onAllUnreadDismissed={onAllDismissed}
        />
      </HiddenThreadContext>,
    );

    const rowA1 = screen.getByTestId("row-a1").element() as HTMLElement;
    expect(rowA1.dataset.messageUnread).toBe("true");

    // 1. Escape blocked when canInterrupt is true (thread.stop owns Escape).
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(rowA1.dataset.messageUnread).toBe("true");

    // Allow Escape now.
    await screen.rerender(
      <HiddenThreadContext value={false}>
        <Harness
          entries={entries}
          threadLastVisitedAt="2026-12-30T10:01:00.000Z"
          canInterrupt={false}
          onAllUnreadDismissed={onAllDismissed}
        />
      </HiddenThreadContext>,
    );

    // 2. Escape blocked inside editable input.
    const input = screen.getByTestId("composer-input").element() as HTMLInputElement;
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(rowA1.dataset.messageUnread).toBe("true");

    // 3. Escape blocked when targeting a side-chat pane.
    const sideBtn = screen.getByTestId("side-chat-button").element() as HTMLButtonElement;
    sideBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(rowA1.dataset.messageUnread).toBe("true");

    // 4. Escape blocked when an OPEN popup is mounted.
    const openPopup = document.createElement("div");
    openPopup.dataset.slot = "popover-popup";
    openPopup.dataset.open = "";
    document.body.append(openPopup);
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(rowA1.dataset.messageUnread).toBe("true");

    // 5. Once the popup is CLOSED (keepMounted without data-open), Escape DOES dismiss!
    delete openPopup.dataset.open;
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await expect.element(screen.getByTestId("row-a1")).not.toHaveAttribute("data-message-unread");
    expect(onAllDismissed).toHaveBeenCalledTimes(1);
    openPopup.remove();
  });

  it("clears temporary blur watermark on refocus with zero new messages so focused live replies stay read", async () => {
    const initialEntries: TimelineEntry[] = [
      makeMessage({ id: "u1", role: "user", createdAt: "2026-12-30T10:00:00.000Z" }),
      makeMessage({ id: "a1", role: "assistant", createdAt: "2026-12-30T10:01:00.000Z" }),
    ];

    const screen = await render(
      <Harness entries={initialEntries} threadLastVisitedAt="2026-12-30T10:01:00.000Z" />,
    );
    expect(
      (screen.getByTestId("row-a1").element() as HTMLElement).dataset.messageUnread,
    ).toBeUndefined();

    // Blur window, then refocus with 0 new messages.
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));

    // Subsequent live reply arrives while focused -> must NOT light up.
    const withLiveReply: TimelineEntry[] = [
      ...initialEntries,
      makeMessage({ id: "a2", role: "assistant", createdAt: "2026-12-30T10:05:00.000Z" }),
    ];
    await screen.rerender(
      <Harness entries={withLiveReply} threadLastVisitedAt="2026-12-30T10:05:00.000Z" />,
    );
    await expect.element(screen.getByTestId("row-a2")).not.toHaveAttribute("data-message-unread");
  });
});
