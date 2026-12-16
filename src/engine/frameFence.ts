type SyncContext = Pick<
  WebGL2RenderingContext,
  "fenceSync" | "clientWaitSync" | "deleteSync" | "SYNC_GPU_COMMANDS_COMPLETE" | "TIMEOUT_EXPIRED"
>;

export function createFrameFence(context: WebGLRenderingContext | SyncContext) {
  const gl = "fenceSync" in context ? context : null;
  let pending: WebGLSync | null = null;

  function clear() {
    if (gl && pending) gl.deleteSync(pending);
    pending = null;
  }

  return {
    submitted() {
      if (!gl) return;
      clear();
      pending = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    },
    busy() {
      return !!gl && !!pending && gl.clientWaitSync(pending, 0, 0) === gl.TIMEOUT_EXPIRED;
    },
    clear,
  };
}
