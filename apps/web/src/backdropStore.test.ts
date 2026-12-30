import { describe, expect, it } from "vite-plus/test";
import { cycleBackdropBackward, cycleBackdropForward, pickRandomBackdrop } from "./backdropStore";

describe("backdropStore helpers", () => {
  const files = ["astro-jelly.jpg", "sisyphus.jpg", "space.jpg", "voyage.jpg"];

  it("picks a random backdrop different from the current one when multiple exist", () => {
    expect(pickRandomBackdrop([], null)).toBeNull();
    expect(pickRandomBackdrop(["only.jpg"], "only.jpg")).toBe("only.jpg");
    const picked = pickRandomBackdrop(files, "sisyphus.jpg", () => 0.5);
    expect(picked).toBe("space.jpg");
    expect(picked).not.toBe("sisyphus.jpg");
  });

  it("cycles forward and backward with wrap-around", () => {
    expect(cycleBackdropForward([], null)).toBeNull();
    expect(cycleBackdropForward(files, null)).toBe("astro-jelly.jpg");
    expect(cycleBackdropForward(files, "space.jpg")).toBe("voyage.jpg");
    expect(cycleBackdropForward(files, "voyage.jpg")).toBe("astro-jelly.jpg");

    expect(cycleBackdropBackward([], null)).toBeNull();
    expect(cycleBackdropBackward(files, null)).toBe("voyage.jpg");
    expect(cycleBackdropBackward(files, "astro-jelly.jpg")).toBe("voyage.jpg");
    expect(cycleBackdropBackward(files, "space.jpg")).toBe("sisyphus.jpg");
  });
});
