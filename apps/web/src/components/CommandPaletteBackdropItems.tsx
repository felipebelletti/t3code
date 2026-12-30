import { msg, T, useGT, useMessages } from "gt-react";
import { ImageIcon, ImageOffIcon, ShuffleIcon } from "lucide-react";

import type { MessageResolver } from "../i18n/messages";
import {
  refreshBackdropFiles,
  selectBackdropFile,
  selectNextBackdrop,
  selectPreviousBackdrop,
  selectRandomBackdrop,
  useBackdropStore,
} from "../backdropStore";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { toastManager } from "./ui/toast";

export function notifyBackdropChanged(m: MessageResolver, file: string | null): void {
  toastManager.add({
    id: "backdrop-change",
    title: file === null ? m(msg("Backdrop disabled")) : m(msg`Backdrop: ${{ file }}`),
    timeout: 1500,
  });
}

export function useCommandPaletteBackdropItems() {
  const files = useBackdropStore((state) => state.files);
  const activeFile = useBackdropStore((state) => state.activeFile);
  const gt = useGT();
  const messages = useMessages();

  const changeBackdropItem: CommandPaletteSubmenuItem = {
    kind: "submenu",
    value: "action:change-backdrop",
    searchTerms: ["change backdrop", "wallpaper", "background", "image", "wezterm"],
    title: gt`Change backdrop`,
    icon: <ImageIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <ImageIcon className={ADDON_ICON_CLASS} />,
    shortcutCommand: "backdrop.select",
    groups: [
      {
        value: "backdrops",
        label: gt`Select backdrop`,
        items: [
          {
            kind: "action",
            value: "backdrop:random",
            title: gt`Random backdrop`,
            searchTerms: ["random", "shuffle", "wallpaper", "backdrop"],
            icon: <ShuffleIcon className={ITEM_ICON_CLASS} />,
            run: async () => {
              if (useBackdropStore.getState().files.length === 0) {
                await refreshBackdropFiles();
              }
              const next = selectRandomBackdrop();
              if (next !== null) notifyBackdropChanged(messages, next);
            },
          },
          {
            kind: "action",
            value: "backdrop:off",
            title: gt`None (solid background)`,
            searchTerms: ["none", "off", "disable", "solid", "clear", "wallpaper", "backdrop"],
            icon: <ImageOffIcon className={ITEM_ICON_CLASS} />,
            titleTrailingContent:
              activeFile === null ? (
                <span className="text-xs text-muted-foreground/70">
                  <T context="the theme or mode in use now">Current</T>
                </span>
              ) : undefined,
            run: async () => {
              selectBackdropFile(null);
              notifyBackdropChanged(messages, null);
            },
          },
          ...files.map((file): CommandPaletteActionItem => ({
            kind: "action",
            value: `backdrop:file:${file}`,
            title: file,
            searchTerms: [file, "backdrop", "wallpaper", "background"],
            icon: <ImageIcon className={ITEM_ICON_CLASS} />,
            titleTrailingContent:
              activeFile === file ? (
                <span className="text-xs text-muted-foreground/70">
                  <T context="the theme or mode in use now">Current</T>
                </span>
              ) : undefined,
            run: async () => {
              selectBackdropFile(file);
              notifyBackdropChanged(messages, file);
            },
          })),
        ],
      },
    ],
  };

  const randomBackdropItem: CommandPaletteActionItem = {
    kind: "action",
    value: "action:random-backdrop",
    searchTerms: ["random backdrop", "shuffle wallpaper", "background"],
    title: gt`Random backdrop`,
    icon: <ShuffleIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "backdrop.random",
    run: async () => {
      if (useBackdropStore.getState().files.length === 0) {
        await refreshBackdropFiles();
      }
      const next = selectRandomBackdrop();
      if (next !== null) notifyBackdropChanged(messages, next);
    },
  };

  const nextBackdropItem: CommandPaletteActionItem = {
    kind: "action",
    value: "action:next-backdrop",
    searchTerms: ["next backdrop", "cycle wallpaper", "background"],
    title: gt`Next backdrop`,
    icon: <ImageIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "backdrop.next",
    run: async () => {
      if (useBackdropStore.getState().files.length === 0) {
        await refreshBackdropFiles();
      }
      const next = selectNextBackdrop();
      if (next !== null) notifyBackdropChanged(messages, next);
    },
  };

  const previousBackdropItem: CommandPaletteActionItem = {
    kind: "action",
    value: "action:previous-backdrop",
    searchTerms: ["previous backdrop", "cycle wallpaper", "background"],
    title: gt`Previous backdrop`,
    icon: <ImageIcon className={ITEM_ICON_CLASS} />,
    shortcutCommand: "backdrop.previous",
    run: async () => {
      if (useBackdropStore.getState().files.length === 0) {
        await refreshBackdropFiles();
      }
      const next = selectPreviousBackdrop();
      if (next !== null) notifyBackdropChanged(messages, next);
    },
  };

  return {
    changeBackdropItem,
    randomBackdropItem,
    nextBackdropItem,
    previousBackdropItem,
  };
}
