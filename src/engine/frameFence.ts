type SyncContext = Pick<
  WebGL2RenderingContext,
  "fenceSync" | "clientWaitSync" | "deleteSync" | "SYNC_GPU_COMMANDS_COMPLETE" | "TIMEOUT_EXPIRED"
>;

// Allow for CPU work between a 30 Hz draw deadline and its GPU submission.
const MIN_OVERLAP_INTERVAL_MS = 26;

export function createFrameFence(context: WebGLRenderingContext | SyncContext, depth: 1 | 2 = 1) {
  const gl = "fenceSync" in context ? context : null;
  let submittedAt = 0;
  let previous: WebGLSync | null = null;
  let pending: WebGLSync | null = null;

  function clear() {
    if (gl && previous) gl.deleteSync(previous);
    if (gl && pending) gl.deleteSync(pending);
    previous = null;
    pending = null;
  }

  return {
    submitted(frameTime = 0) {
      if (!gl) return;
      submittedAt = frameTime;
      if (previous) gl.deleteSync(previous);
      previous = depth === 2 ? pending : null;
      if (depth === 1 && pending) gl.deleteSync(pending);
      pending = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    },
    busy(frameTime = 0) {
      const allowOverlap = depth === 2 && frameTime - submittedAt >= MIN_OVERLAP_INTERVAL_MS;
      const marker = allowOverlap ? previous : pending;
      return !!gl && !!marker && gl.clientWaitSync(marker, 0, 0) === gl.TIMEOUT_EXPIRED;
    },
    clear,
  };
}
