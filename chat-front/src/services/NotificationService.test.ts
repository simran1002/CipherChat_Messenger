import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A stand-in for the browser Notification constructor. Records what it was
 * constructed with; `permission`/`requestPermission` are static like the real one.
 */
function installFakeNotification(permission: NotificationPermission) {
  const constructed: Array<{ title: string; options: Record<string, unknown> | undefined }> = [];
  class FakeNotification {
    static permission: NotificationPermission = permission;
    static requestPermission = vi.fn(async () => {
      FakeNotification.permission = "granted";
      return "granted" as NotificationPermission;
    });
    close = vi.fn();
    constructor(title: string, options?: Record<string, unknown>) {
      // Chromium behaviour that motivated the fix: `actions` is only legal on
      // service-worker notifications and throws here.
      if (options && "actions" in options) throw new TypeError("Actions are only supported for persistent notifications");
      constructed.push({ title, options });
    }
  }
  vi.stubGlobal("Notification", FakeNotification);
  return { FakeNotification, constructed };
}

async function loadService() {
  vi.resetModules();
  const mod = await import("./NotificationService");
  return mod.default;
}

describe("NotificationService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not request permission when the module is imported", async () => {
    const { FakeNotification } = installFakeNotification("default");
    const service = await loadService();
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    expect(service.getPermissionStatus()).toBe("default");
  });

  it("requestPermission() asks the browser and records the answer", async () => {
    const { FakeNotification } = installFakeNotification("default");
    const service = await loadService();
    await expect(service.requestPermission()).resolves.toBe("granted");
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
    expect(service.getPermissionStatus()).toBe("granted");
  });

  it("constructs a message notification without an `actions` option", async () => {
    const { constructed } = installFakeNotification("granted");
    const service = await loadService();
    service.setSoundEnabled(false);

    const n = await service.showMessageNotification("Alice", "hello there", "General");

    expect(n).toBeDefined();
    expect(constructed).toHaveLength(1);
    expect(constructed[0].title).toBe("New message from Alice");
    expect(constructed[0].options).not.toHaveProperty("actions");
    expect(constructed[0].options).toMatchObject({ body: "hello there", icon: "/logo192.png" });
  });

  it("shows nothing while permission is not granted", async () => {
    const { constructed } = installFakeNotification("denied");
    const service = await loadService();
    service.setSoundEnabled(false);
    await expect(service.showNotification("x")).resolves.toBeUndefined();
    expect(constructed).toHaveLength(0);
  });
});
