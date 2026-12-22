// Three's lighting pass binds renderer.render at construction, before the scene is ready.
export function installRenderProbe() {
  const events = new EventTarget();
  window.__THREE_DEVTOOLS__ = events;
  events.addEventListener("observe", ({ detail: renderer }) => {
    if (!renderer.isWebGLRenderer) return;
    const render = renderer.render;
    renderer.render = function (scene, camera) {
      const draws = window.__desktopDraws;
      if (!draws || this.getRenderTarget()) return render.call(this, scene, camera);
      const start = performance.now();
      const result = render.call(this, scene, camera);
      draws.push({ start, end: performance.now() });
      return result;
    };
  });
}

export async function measureSceneTransitions() {
  const host = document.querySelector('[data-testid="demo-scene"]');
  const data = host.dataset;
  const canvas = host.querySelector("canvas");
  const gl = canvas.getContext("webgl2");
  const store = window.__desktopStore;
  const { isConfidenceVisible, setConfidenceVisible } = window.__desktopSelection;
  const samples = [];
  if (isConfidenceVisible() || !(Number(data.infillCount) > 0))
    throw Error("EXPECTED_NORMAL_HOME_PRESENTATION");

  async function measure(action, target, round) {
    await new Promise(requestAnimationFrame);
    const from = action === "confidence" ? isConfidenceVisible() : store.getState().viewMode;
    if (from === target) throw Error("TRANSITION_REQUIRES_CHANGE");
    const draws = [];
    const submissions = [];
    const stop = window.__desktopFrames((time) => submissions.push(time));
    const before = Number(data.renderFrameSeq);
    window.__desktopDraws = draws;
    const start = performance.now();
    let end;
    try {
      if (action === "confidence") setConfidenceVisible(target);
      else store.getState().setViewMode(target);
      end = performance.now();
    } finally {
      window.__desktopDraws = null;
      stop();
    }
    if (
      !draws.length ||
      draws.length !== submissions.length ||
      Number(data.renderFrameSeq) - before !== draws.length
    )
      throw Error("TRANSITION_RENDER_NOT_OBSERVED");
    if (action === "confidence") {
      if (
        isConfidenceVisible() !== target ||
        (target ? Number(data.infillCount) !== 0 : !(Number(data.infillCount) > 0))
      )
        throw Error("CONFIDENCE_PRESENTATION_MISMATCH");
    } else {
      const camera = target === "topdown" ? "OrthographicCamera" : "PerspectiveCamera";
      const pov = target === "walk" || target === "ride" ? target : "none";
      if (
        store.getState().viewMode !== target ||
        data.cameraType !== camera ||
        data.povMode !== pov
      )
        throw Error("VIEW_MODE_MISMATCH");
    }
    const sample = {
      action,
      from,
      target,
      round,
      renderTier: data.detailTier,
      lifeTier: data.lifeTier,
      lifeAgents: Number(data.lifeAgents),
      renderedAgents: Number(data.lifeRenderedAgents),
      drawCalls: Number(data.drawCalls),
      triangles: Number(data.triangles),
      submissions: submissions.length,
      preRenderMs: draws[0].start - start,
      renderCpuMs: draws.reduce((sum, draw) => sum + draw.end - draw.start, 0),
      firstSubmissionMs: submissions[0] - start,
      synchronousMs: end - start,
      fenceObservedMs: null,
    };
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) throw Error("TRANSITION_FENCE_UNAVAILABLE");
    try {
      gl.flush();
      for (;;) {
        await new Promise(requestAnimationFrame);
        const status = gl.clientWaitSync(fence, 0, 0);
        if (status === gl.WAIT_FAILED) throw Error("TRANSITION_FENCE_FAILED");
        if (status !== gl.TIMEOUT_EXPIRED) {
          sample.fenceObservedMs = performance.now() - start;
          break;
        }
        if (performance.now() - start > 10000) throw Error("TRANSITION_FENCE_TIMEOUT");
      }
    } finally {
      gl.deleteSync(fence);
    }
    samples.push(sample);
  }

  for (let round = 1; round <= 3; round++) {
    await measure("confidence", true, round);
    await measure("confidence", false, round);
  }
  for (let round = 1; round <= 3; round++) {
    for (const mode of ["topdown", "walk", "ride", "diorama"])
      await measure("viewMode", mode, round);
  }
  return samples;
}
