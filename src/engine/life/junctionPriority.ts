import { LIFE_DIMENSIONS, type LifeKind } from "./dimensions";
import { isWalkerKind, type RoutingNetwork, type TransitionLink } from "./routing";
import type { LifeAgent } from "./simulation";
import { connectorsConflict, type RoutingConnector } from "./turnConflicts";

export const PRIORITY_WAIT_TICKS = 75;

interface JunctionContext {
  readonly routing: RoutingNetwork;
  readonly agents: readonly LifeAgent[];
  readonly signalNode: Uint8Array;
  readonly slotWaitTicks: Uint16Array;
  readonly slotConnNode: Int32Array;
  readonly slotConnHeld: Uint8Array;
  otherStartSeg(id: number, connector: RoutingConnector, kind: LifeKind): number;
}

function takesPriority(id: number, ticks: number, owner: number, ownerTicks: number) {
  return owner < 0 || ticks > ownerTicks || (ticks === ownerTicks && id < owner);
}

export function createJunctionPriority(context: JunctionContext) {
  const { agents, signalNode, slotWaitTicks, slotConnNode, slotConnHeld, otherStartSeg } = context;
  const nodeCount = Math.max(1, signalNode.length);
  const dCount = context.routing.dCount;
  const laneCount = Math.max(1, dCount);
  const nodeBestWaiter = new Int32Array(nodeCount).fill(-1);
  const nodeBestWaitTicks = new Uint16Array(nodeCount);
  const nodeBestWaiterConn = new Int32Array(nodeCount).fill(-1);
  const dirtyNodeWaiters = new Int32Array(nodeCount);
  let dirtyNodeWaiterCount = 0;
  const exitLaneBestWaiter = new Int32Array(laneCount).fill(-1);
  const exitLaneBestWaitTicks = new Uint16Array(laneCount);
  const exitLaneDirtyMark = new Uint8Array(laneCount);
  const dirtyExitLanes = new Int32Array(laneCount);
  let dirtyExitLaneCount = 0;
  const readyWalkHead = new Int32Array(nodeCount).fill(-1);
  const readyWalkNext = new Int32Array(slotWaitTicks.length).fill(-1);
  const readyWalkConn = new Int32Array(slotWaitTicks.length).fill(-1);
  const readyWalkNarrow = new Uint8Array(slotWaitTicks.length);
  const dirtyReadyWalkNodes = new Int32Array(nodeCount);
  let dirtyReadyWalkNodeCount = 0;

  function beginStep() {
    for (let i = 0; i < dirtyReadyWalkNodeCount; i++) {
      readyWalkHead[dirtyReadyWalkNodes[i]!] = -1;
    }
    dirtyReadyWalkNodeCount = 0;
    for (let i = 0; i < dirtyNodeWaiterCount; i++) {
      const n = dirtyNodeWaiters[i]!;
      nodeBestWaiter[n] = -1;
      nodeBestWaitTicks[n] = 0;
      nodeBestWaiterConn[n] = -1;
    }
    dirtyNodeWaiterCount = 0;
    for (let i = 0; i < dirtyExitLaneCount; i++) {
      const d = dirtyExitLanes[i]!;
      exitLaneBestWaiter[d] = -1;
      exitLaneBestWaitTicks[d] = 0;
      exitLaneDirtyMark[d] = 0;
    }
    dirtyExitLaneCount = 0;
  }

  function markCrosswalkReady(id: number, node: number, connectorId: number, narrow: boolean) {
    readyWalkConn[id] = connectorId;
    readyWalkNarrow[id] = narrow ? 1 : 0;
    if (readyWalkHead[node] === -1) dirtyReadyWalkNodes[dirtyReadyWalkNodeCount++] = node;
    readyWalkNext[id] = readyWalkHead[node]!;
    readyWalkHead[node] = id;
  }

  const yieldsToReadyCrosswalk = (
    agent: LifeAgent,
    node: number,
    link: TransitionLink,
  ): boolean => {
    if (dirtyReadyWalkNodeCount === 0 || !signalNode[node] || readyWalkHead[node]! === -1) {
      return false;
    }
    const walker = isWalkerKind(agent.kind);
    const { routing } = context;
    const incoming = routing.connectors[link.connectorId]!;
    const wait = slotWaitTicks[agent.id]!;
    for (let w = readyWalkHead[node]!; w !== -1; w = readyWalkNext[w]!) {
      if (slotConnNode[w]! >= 0 && slotConnHeld[w] === 0) continue;
      const wConnId = readyWalkConn[w]!;
      if (wConnId < 0) continue;
      if (
        walker &&
        (slotConnHeld[w] !== 1 || slotConnNode[w] !== node || wConnId === link.connectorId)
      )
        continue;
      if (wait >= 150 && slotWaitTicks[w]! < PRIORITY_WAIT_TICKS && readyWalkNarrow[w] === 0)
        continue;
      const wConn = routing.connectors[wConnId]!;
      const otherKind = agents[w]!.kind;
      const start = walker ? otherStartSeg(w, wConn, otherKind) : 0;
      if (connectorsConflict(incoming, agent.kind, wConn, otherKind, start)) {
        return true;
      }
    }
    return false;
  };

  function isExitLaneReservedByOther(agent: LifeAgent, link: TransitionLink) {
    if (
      dirtyExitLaneCount === 0 ||
      isWalkerKind(agent.kind) ||
      link.toDId < 0 ||
      link.toDId >= dCount
    ) {
      return false;
    }
    const owner = exitLaneBestWaiter[link.toDId]!;
    return owner >= 0 && owner !== agent.id;
  }

  function claimExit(agent: LifeAgent, toDId: number) {
    if (toDId < 0 || toDId >= dCount) return;
    const { id, kind } = agent;
    const targetLane = context.routing.forKind(kind).lanes[toDId]!;
    if (!targetLane.isPerimeterExit && targetLane.length < LIFE_DIMENSIONS[kind].length + 0.5) {
      return;
    }
    const ticks = slotWaitTicks[id]!;
    if (!takesPriority(id, ticks, exitLaneBestWaiter[toDId]!, exitLaneBestWaitTicks[toDId]!)) {
      return;
    }
    // A released exit can be claimed again before the end of this step.
    if (exitLaneDirtyMark[toDId] === 0) {
      exitLaneDirtyMark[toDId] = 1;
      dirtyExitLanes[dirtyExitLaneCount++] = toDId;
    }
    exitLaneBestWaiter[toDId] = id;
    exitLaneBestWaitTicks[toDId] = ticks;
  }

  function claimTurn(id: number, node: number, connectorId: number) {
    const owner = nodeBestWaiter[node]!;
    const ticks = slotWaitTicks[id]!;
    if (!takesPriority(id, ticks, owner, nodeBestWaitTicks[node]!)) return;
    if (owner < 0) dirtyNodeWaiters[dirtyNodeWaiterCount++] = node;
    nodeBestWaiter[node] = id;
    nodeBestWaitTicks[node] = ticks;
    nodeBestWaiterConn[node] = connectorId;
  }

  function yieldsToNodeWaiter(agent: LifeAgent, node: number, link: TransitionLink) {
    if (isExitLaneReservedByOther(agent, link)) return true;
    if (dirtyNodeWaiterCount === 0) return false;
    const owner = nodeBestWaiter[node]!;
    if (owner < 0 || owner === agent.id) return false;
    const connectorId = nodeBestWaiterConn[node]!;
    if (connectorId < 0) return true;
    const { connectors } = context.routing;
    return connectorsConflict(
      connectors[link.connectorId]!,
      agent.kind,
      connectors[connectorId]!,
      agents[owner]!.kind,
    );
  }

  function holdsPriority(agent: LifeAgent, node: number, link: TransitionLink) {
    return (
      (!isWalkerKind(agent.kind) && exitLaneBestWaiter[link.toDId] === agent.id) ||
      (nodeBestWaiter[node] === agent.id && nodeBestWaiterConn[node] === link.connectorId)
    );
  }

  function changeTurn(
    agent: LifeAgent,
    node: number,
    previous: TransitionLink,
    next: TransitionLink,
    distance: number,
    controlled: boolean,
  ) {
    const { id, kind } = agent;
    if (nodeBestWaiter[node] === id) nodeBestWaiterConn[node] = next.connectorId;
    if (isWalkerKind(kind) || previous.toDId === next.toDId) return;
    if (exitLaneBestWaiter[previous.toDId] === id) {
      exitLaneBestWaiter[previous.toDId] = -1;
      exitLaneBestWaitTicks[previous.toDId] = 0;
    }
    const commitS = Math.max(0.1, next.fromS - LIFE_DIMENSIONS[kind].halfLength - 0.25);
    if (slotWaitTicks[id]! >= PRIORITY_WAIT_TICKS && controlled && distance >= commitS - 3.0) {
      claimExit(agent, next.toDId);
    }
  }

  return {
    beginStep,
    markCrosswalkReady,
    yieldsToReadyCrosswalk,
    isExitLaneReservedByOther,
    claimExit,
    claimTurn,
    yieldsToNodeWaiter,
    holdsPriority,
    changeTurn,
  };
}
