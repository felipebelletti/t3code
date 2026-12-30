// oxlint-disable effecttsgo/node-builtin-import -- temp filesystem fixtures for backdrop file listing and symlink safety tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { listBackdropFiles, readBackdropFile } from "./backdrops.ts";

describe("backdrops", () => {
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-backdrops-test-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists sorted valid image files and ignores non-images, directories, and symlinks", () => {
    const dir = makeTempDir();
    NodeFS.writeFileSync(NodePath.join(dir, "space.jpg"), Buffer.from([0xff, 0xd8, 0xff]));
    NodeFS.writeFileSync(NodePath.join(dir, "astro.PNG"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    NodeFS.writeFileSync(NodePath.join(dir, "notes.txt"), "ignore me");
    NodeFS.writeFileSync(NodePath.join(dir, "empty.webp"), Buffer.alloc(0));
    NodeFS.mkdirSync(NodePath.join(dir, "folder.jpg"));
    NodeFS.symlinkSync(NodePath.join(dir, "space.jpg"), NodePath.join(dir, "link.jpg"));

    expect(listBackdropFiles(dir)).toEqual(["astro.PNG", "space.jpg"]);
  });

  it("reads safe backdrop files and rejects path traversal or symlinks", () => {
    const dir = makeTempDir();
    const payload = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    NodeFS.writeFileSync(NodePath.join(dir, "voyage.jpg"), payload);
    NodeFS.symlinkSync(NodePath.join(dir, "voyage.jpg"), NodePath.join(dir, "symlink.jpg"));

    const loaded = readBackdropFile("voyage.jpg", dir);
    expect(loaded).not.toBeNull();
    expect(loaded?.mimeType).toBe("image/jpeg");
    expect(Buffer.from(loaded!.bytes)).toEqual(payload);

    expect(readBackdropFile("../voyage.jpg", dir)).toBeNull();
    expect(readBackdropFile("sub/voyage.jpg", dir)).toBeNull();
    expect(readBackdropFile("symlink.jpg", dir)).toBeNull();
    expect(readBackdropFile("missing.jpg", dir)).toBeNull();
  });
});
