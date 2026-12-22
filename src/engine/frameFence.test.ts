import { describe, expect, it, vi } from "vitest";
import { createFrameFence } from "./frameFence";

function syncContext() {
  return {
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
    TIMEOUT_EXPIRED: 0x911b,
    fenceSync: vi.fn<() => WebGLSync | null>(() => ({})),
    clientWaitSync: vi.fn(() => 0x911c),
    deleteSync: vi.fn(),
  } as const;
}

describe("GPU frame queue", () => {
  it("polls without waiting and lets the newest frame through once the GPU catches up", () => {
    const gl = syncContext();
    const fence = createFrameFence(gl);
    expect(fence.busy()).toBe(false);
    const marker = { id: 1 };
    const next = { id: 2 };
    gl.fenceSync.mockReturnValueOnce(marker).mockReturnValueOnce(next);
    fence.submitted();
    expect(gl.fenceSync).toHaveBeenCalledWith(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);

    gl.clientWaitSync
      .mockReturnValueOnce(gl.TIMEOUT_EXPIRED)
      .mockReturnValueOnce(gl.TIMEOUT_EXPIRED);
    expect(fence.busy()).toBe(true);
    expect(fence.busy()).toBe(true);
    expect(gl.clientWaitSync).toHaveBeenCalledTimes(2);
    expect(gl.clientWaitSync).toHaveBeenCalledWith(marker, 0, 0);
    expect(gl.deleteSync).not.toHaveBeenCalled();
    expect(fence.busy()).toBe(false);
    expect(gl.deleteSync).not.toHaveBeenCalled();

    fence.submitted();
    expect(gl.deleteSync).toHaveBeenCalledTimes(1);
    expect(gl.deleteSync.mock.calls[0]?.[0]).toBe(marker);
    fence.clear();
    expect(gl.deleteSync).toHaveBeenCalledTimes(2);
    expect(gl.deleteSync.mock.calls[1]?.[0]).toBe(next);
    fence.clear();
    expect(gl.deleteSync).toHaveBeenCalledTimes(2);
    expect(fence.busy()).toBe(false);
  });

  it("spaces mobile draws while a second frame is in flight and releases both markers", () => {
    const gl = syncContext();
    const fence = createFrameFence(gl, 2);
    const first = { id: 1 };
    const second = { id: 2 };
    gl.fenceSync.mockReturnValueOnce(first).mockReturnValueOnce(second);
    gl.clientWaitSync.mockReturnValue(gl.TIMEOUT_EXPIRED);
    fence.submitted(100);
    expect(fence.busy(111)).toBe(true);
    expect(fence.busy(122)).toBe(true);
    expect(fence.busy(133)).toBe(false);
    fence.submitted(133);
    expect(fence.busy(166)).toBe(true);
    expect(gl.clientWaitSync).toHaveBeenLastCalledWith(first, 0, 0);
    gl.clientWaitSync.mockReturnValue(0x911c);
    expect(fence.busy(177)).toBe(false);
    fence.clear();
    expect(gl.deleteSync.mock.calls).toEqual([[first], [second]]);
    expect(fence.busy(188)).toBe(false);
  });

  it("allows drawing after a failed wait, a lost context or an unavailable fence", () => {
    const gl = syncContext();
    const fence = createFrameFence(gl);
    fence.submitted();
    gl.clientWaitSync.mockReturnValueOnce(0x911d);
    expect(fence.busy()).toBe(false);
    fence.clear();
    expect(fence.busy()).toBe(false);
    gl.fenceSync.mockReturnValueOnce(null);
    fence.submitted();
    expect(fence.busy()).toBe(false);
    expect(gl.clientWaitSync).toHaveBeenCalledTimes(1);
  });
});
