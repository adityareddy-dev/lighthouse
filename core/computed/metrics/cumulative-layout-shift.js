/**
 * @license
 * Copyright 2019 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {makeComputedArtifact} from '../computed-artifact.js';
import {ProcessedTrace} from '../processed-trace.js';
import * as RectHelpers from '../../lib/rect-helpers.js';
import * as TraceEngine from '../../lib/trace-engine.js';
import {Sentry} from '../../lib/sentry.js';

/** @typedef {{ts: number, isMainFrame: boolean, weightedScore: number, impactedNodes?: LH.Artifacts.TraceImpactedNode[], event: LH.TraceEvent}} LayoutShiftEvent */

const RECENT_INPUT_WINDOW = 500;
// https://wicg.github.io/layout-instability/#sec-input-exclusion
const EXCLUDING_INPUTS = new Set(['keydown', 'mousedown', 'mouseup', 'pointerup']);

/**
 * A zoom changes the visual viewport without resizing the window. Resize
 * dispatches lack frame IDs, so don't pair a zoom with a later iframe resize.
 * @param {LH.Artifacts.ProcessedTrace} processedTrace
 */
function findTimespanResize({timeOriginEvt, mainThreadEvents, mainFrameInfo, frames}) {
  let viewportPid;
  let needsLayout = false;
  for (const event of mainThreadEvents) {
    if (event.ts < timeOriginEvt.ts) continue;
    if (event.ts > timeOriginEvt.ts + RECENT_INPUT_WINDOW * 1000) break;
    if (event.name === 'viewport' && event.args?.data?.frameID === mainFrameInfo.frameId) {
      viewportPid = event.pid;
      // With only one frame the dispatch already identifies the window.
      needsLayout = frames.length > 1;
    }
    if (event.pid !== viewportPid) continue;

    // A window resize lays out the main frame in the viewport update task.
    if (event.name === 'Layout' && event.args?.beginData?.frame === mainFrameInfo.frameId) {
      needsLayout = false;
    }
    if (event.name === 'PrePaint' || (needsLayout && event.name === 'RunTask')) {
      viewportPid = undefined;
    }
    if (!needsLayout && event.name === 'EventDispatch' && event.args?.data?.type === 'resize') {
      return event;
    }
  }
}

/** @param {unknown} id */
function isExactId(id) {
  if (typeof id === 'string') {
    if (!/^(?:-?\d+|0x[\da-f]+)$/i.test(id)) return false;
    return Number(id) !== 0 && Number(id) !== -1;
  }
  return Number.isSafeInteger(id) && id !== 0 && id !== -1;
}

/**
 * Chrome's 64-bit latency IDs can round to the same Number. Follow the
 * browser's touch dispatch through the compositor to the main thread.
 * @param {LH.TraceEvent} release
 * @param {LH.TraceEvent[]} events
 * @param {number} until
 * @return {Set<LH.TraceEvent>}
 */
function followTouchFlow(release, events, until) {
  const reached = new Set();
  const id = release.args?.chrome_latency_info?.trace_id;
  if (!Number.isInteger(id) || Number.isSafeInteger(id) || !isExactId(release.id)) return reached;

  const touches = events.filter(e => e.name === release.name && e.pid === release.pid &&
    e.tid === release.tid && e.ts <= until).sort((a, b) => a.ts - b.ts);
  const end = touches.find(e => e.ph === 'e' && e.id === release.id && e.ts >= release.ts);
  if (!end) return reached;
  // A release already in flight at the marker can have the same rounded ID.
  const pending = new Set();
  for (const other of touches) {
    if (other.ts > end.ts) break;
    if (other.ph === 'e' && other.ts < release.ts) pending.delete(other.id);
    if (other.ph !== 'b' || other === release) continue;
    if (other.ts >= release.ts || pending.has(other.id)) return reached;
    pending.add(other.id);
  }
  if (pending.size) return reached;

  // Perfetto records a step and its arrows separately. Never guess which
  // arrow belongs to a step if two share a microsecond on the same thread.
  /** @type {Map<string, LH.TraceEvent[]>} */
  const groups = new Map();
  const starts = new Map();
  for (const event of events) {
    if (event.name !== 'LatencyInfo.Flow' || event.ts < release.ts || event.ts > until) continue;
    if (event.ph === 's') {
      starts.set(event.id, (starts.get(event.id) || 0) + 1);
    }
    const key = `${event.pid}:${event.tid}:${event.ts}`;
    const group = groups.get(key) || [];
    group.push(event);
    groups.set(key, group);
  }
  const arrows = new Map();
  for (const group of [...groups.values()].sort((a, b) => a[0].ts - b[0].ts)) {
    const steps = group.filter(e => e.ph !== 's' && e.ph !== 'f');
    if (steps.length !== 1) continue;
    const step = steps[0];
    const info = step.args?.chrome_latency_info;
    if (!info || info.trace_id !== id) continue;
    // Arrows often omit latency data, but explicit values must agree.
    if (group.some(event => {
      const data = event.args?.chrome_latency_info;
      return (data?.input_type !== undefined && data.input_type !== 'TOUCH_END_EVENT') ||
        (data?.trace_id !== undefined && data.trace_id !== id);
    })) continue;
    if (step.pid === release.pid && step.tid === release.tid) {
      if (step.ts > end.ts || info.input_type !== 'TOUCH_END_EVENT') continue;
    } else {
      const incoming = group.filter(e => e.ph === 'f');
      if (incoming.length !== 1) continue;
      // Equal timestamps across threads have no reliable processing order.
      const startTs = arrows.get(incoming[0].id);
      if (startTs === undefined || startTs >= step.ts) continue;
      reached.add(step);
    }
    const outgoing = group.filter(e => e.ph === 's');
    if (outgoing.length !== 1 || !isExactId(outgoing[0].id)) continue;
    if (starts.get(outgoing[0].id) === 1) arrows.set(outgoing[0].id, step.ts);
  }
  return reached;
}

/**
 * A popup can share the inspected renderer. A programmatic scroll in the
 * opener can even fire scrollend first. Use the frame inside the release's
 * own main-thread handler when Chrome omits pointerup on a touch scroll.
 * @param {LH.TraceEvent} release
 * @param {LH.TraceEvent[]} events
 * @param {LH.Artifacts.ProcessedTrace} processedTrace
 * @param {number} until
 */
function reachedFrameTree(release, events, {mainThreadEvents, frameTreeEvents}, until) {
  const id = release.args?.chrome_latency_info?.trace_id;
  const flow = isExactId(id) ? null : followTouchFlow(release, events, until);
  const handler = mainThreadEvents.find(e => {
    if (e.name !== 'LatencyInfo.Flow' || e.ph !== 'X' || e.ts < release.ts || e.ts > until) {
      return false;
    }
    const info = e.args?.chrome_latency_info;
    return info?.step === 'STEP_HANDLE_INPUT_EVENT_MAIN' &&
      (info.input_type === undefined || info.input_type === 'TOUCH_END_EVENT') &&
      (flow ? flow.has(e) : info.trace_id === id);
  });
  if (!handler || !Number.isFinite(handler.dur) || handler.dur <= 0) return false;

  const timing = mainThreadEvents.find(e => e.pid === handler.pid && e.tid === handler.tid &&
    e.ts === release.ts && e.name === 'EventTiming' &&
    (e.args?.data?.type === 'pointerup' || e.args?.data?.type === 'touchend'));
  if (timing) return frameTreeEvents.includes(timing);

  const owners = mainThreadEvents.filter(e => e.name === 'SetLayerTreeId' &&
    e.pid === handler.pid && e.tid === handler.tid &&
    e.ts >= handler.ts && e.ts < handler.ts + handler.dur);
  return owners.length > 0 && owners.every(e => frameTreeEvents.includes(e));
}

/**
 * A scroll in an iframe can exclude a parent shift without a pointerup.
 * Frame-relative timestamps can't be compared across documents. Match the
 * inspected pointerdown to its browser touch sequence on the trace clock.
 * @param {LH.Trace} trace
 * @param {LH.Artifacts.ProcessedTrace} processedTrace
 */
function getTouchEnds(trace, processedTrace) {
  const {timeOriginEvt} = processedTrace;
  const markerTs = timeOriginEvt.ts;
  const until = markerTs + RECENT_INPUT_WINDOW * 1000;
  // Browser events can be stored out of order.
  const touches = trace.traceEvents.filter(e => e.ts >= markerTs &&
    e.ts <= until && e.ph === 'b' &&
    (e.name === 'InputLatency::TouchStart' || e.name === 'InputLatency::TouchEnd' ||
      e.name === 'InputLatency::TouchCancel')).sort((a, b) => a.ts - b.ts);
  // Chrome can omit touch_id. Only pair adjacent start/end events in
  // the same browser thread. Popups share that thread, so verify the
  // release reached the inspected frame tree even when we saw a press.
  /** @type {Map<number, number>} */
  const ends = new Map();
  for (let i = 1; i < touches.length; i++) {
    const start = touches[i - 1];
    const end = touches[i];
    if (start.name === 'InputLatency::TouchStart' && end.name === 'InputLatency::TouchEnd' &&
        start.pid === end.pid && start.tid === end.tid &&
        reachedFrameTree(end, trace.traceEvents, processedTrace, until)) {
      ends.set(start.ts, end.ts);
    }
  }

  // A scroll already in progress has no recorded press. Only the first
  // boundary on the marker's browser thread can be its release.
  const first = touches.find(e => e.pid === timeOriginEvt.pid && e.tid === timeOriginEvt.tid);
  const initialEndTs = first?.name === 'InputLatency::TouchEnd' &&
    reachedFrameTree(first, trace.traceEvents, processedTrace, until) ?
    first.ts : Infinity;
  return {ends, initialEndTs};
}

/**
 * Find the first input that ends the emulation exception in the inspected frame tree.
 * @param {LH.Artifacts.ProcessedTrace} processedTrace
 * @param {LH.Trace} trace
 */
function findTimespanInput(processedTrace, trace) {
  const {timeOriginEvt, frameTreeEvents, frames} = processedTrace;
  const keyReleases = new Set();
  /** @type {Map<string, number>} */
  const pendingTouches = new Map();
  let touchEnds;
  let touchEndTs = Infinity;
  for (const event of frameTreeEvents) {
    if (event.ts < timeOriginEvt.ts) continue;
    if (event.ts > timeOriginEvt.ts + RECENT_INPUT_WINDOW * 1000) break;
    const data = event.args?.data;
    if (!data) continue;

    // A scroll can end without a pointerup. Check whether Chrome advanced
    // last input. Both timestamps are in ms relative to the same frame.
    if (event.name === 'LayoutShift' && event.args.frame && data.had_recent_input) {
      touchEnds ??= getTouchEnds(trace, processedTrace);
      if (event.ts >= Math.min(touchEndTs, touchEnds.initialEndTs)) return event;
      const touch = pendingTouches.get(event.args.frame);
      if (touch !== undefined && data.last_input_timestamp !== undefined &&
          data.last_input_timestamp >= touch) return event;
    }
    if (event.name !== 'EventTiming' || !data.type) continue;
    const {type, interactionId, frame, timeStamp} = data;
    if (EXCLUDING_INPUTS.has(type)) return event;

    // Releasing Space on a focused button also fires a click with the same ID.
    const key = `${frame}:${interactionId}`;
    if (type === 'keyup' && interactionId) keyReleases.add(key);
    if (type === 'click' && !keyReleases.has(key)) return event;

    // A zero-ID pointerdown may be canceled or start a scroll. A mouse
    // press also has a mousedown, which excludes shifts even with ID zero.
    if (type === 'pointerdown') {
      if (interactionId) return event;
      if (frame && timeStamp !== undefined && !pendingTouches.has(frame)) {
        pendingTouches.set(frame, timeStamp);
      }
      if (frames.length > 1) {
        touchEnds ??= getTouchEnds(trace, processedTrace);
        touchEndTs = Math.min(touchEndTs, touchEnds.ends.get(event.ts) ?? Infinity);
      }
    }
  }
}

class CumulativeLayoutShift {
  /**
   * Returns all LayoutShift events that had no recent input.
   * Only a `weightedScore` per event is returned. For non-main-frame events, this is
   * the only score that matters. For main-frame events, `weighted_score_delta === score`.
   * @see https://source.chromium.org/chromium/chromium/src/+/main:third_party/blink/renderer/core/layout/layout_shift_tracker.cc;l=492-495;drc=de3b3a8a8839269c6b44403fa38a13a1ed12fed5
   * @param {LH.Artifacts.ProcessedTrace} processedTrace
   * @param {LH.Trace} trace
   * @return {Array<LayoutShiftEvent>}
   */
  static getLayoutShiftEvents(processedTrace, trace) {
    const layoutShiftEvents = [];

    // Chromium will set `had_recent_input` if there was recent user input, which
    // skips shift events from contributing to CLS. This flag is also set when
    // Lighthouse changes the emulation size. This results in the first few shift
    // events having `had_recent_input` set, so ignore it for those events.
    // See https://bugs.chromium.org/p/chromium/issues/detail?id=1094974.
    let mustRespectHadRecentInput = false;

    // Chrome issues a viewport change after navigation starts even when emulation
    // was set up before navigating. In a timespan, emulation is already applied
    // before the clock sync marker. A later resize must not restart the 500ms window.
    // See https://bugs.chromium.org/p/chromium/issues/detail?id=1302667
    const {timeOriginEvt, frameEvents} = processedTrace;
    const isTimespan = timeOriginEvt.name === 'clock_sync';
    const viewport = !isTimespan && frameEvents.find(e => e.name === 'viewport');
    const viewportChangeTs = viewport ? viewport.ts : timeOriginEvt.ts;
    const inputTs = isTimespan ? Math.min(
      findTimespanResize(processedTrace)?.ts ?? Infinity,
      findTimespanInput(processedTrace, trace)?.ts ?? Infinity
    ) : Infinity;

    for (const event of processedTrace.frameTreeEvents) {
      // Chrome can buffer shifts and input events from before the recording.
      if (isTimespan && event.ts < timeOriginEvt.ts) continue;

      if (event.name !== 'LayoutShift' ||
          !event.args?.data ||
          event.args.data.is_main_frame === undefined) {
        continue;
      }

      // For all-frames CLS calculation, we rely on `weighted_score_delta`
      // All layout shift events should have this since M90: https://crbug.com/1173139
      if (event.args.data.weighted_score_delta === undefined) {
        throw new Error('CLS missing weighted_score_delta');
      }

      if (event.args.data.had_recent_input) {
        const timing = (event.ts - viewportChangeTs) / 1000;
        if (timing > RECENT_INPUT_WINDOW || mustRespectHadRecentInput || event.ts >= inputTs) {
          continue;
        }
      } else {
        mustRespectHadRecentInput = true;
      }

      layoutShiftEvents.push({
        ts: event.ts,
        isMainFrame: event.args.data.is_main_frame,
        weightedScore: event.args.data.weighted_score_delta,
        impactedNodes: event.args.data.impacted_nodes,
        event,
      });
    }

    return layoutShiftEvents;
  }

  /**
   * Each layout shift event has a 'score' which is the amount added to the CLS as a result of the given shift(s).
   * We calculate the score per element by taking the 'score' of each layout shift event and
   * distributing it between all the nodes that were shifted, proportianal to the impact region of
   * each shifted element.
   *
   * @param {LayoutShiftEvent[]} layoutShiftEvents
   * @return {Map<number, number>}
   */
  static getImpactByNodeId(layoutShiftEvents) {
    /** @type {Map<number, number>} */
    const impactByNodeId = new Map();

    for (const event of layoutShiftEvents) {
      if (!event.impactedNodes) continue;

      let totalAreaOfImpact = 0;
      /** @type {Map<number, number>} */
      const pixelsMovedPerNode = new Map();

      for (const node of event.impactedNodes) {
        if (!node.node_id || !node.old_rect || !node.new_rect) continue;

        const oldRect = RectHelpers.traceRectToLHRect(node.old_rect);
        const newRect = RectHelpers.traceRectToLHRect(node.new_rect);
        const areaOfImpact = RectHelpers.getRectArea(oldRect) +
          RectHelpers.getRectArea(newRect) -
          RectHelpers.getRectOverlapArea(oldRect, newRect);

        pixelsMovedPerNode.set(node.node_id, areaOfImpact);
        totalAreaOfImpact += areaOfImpact;
      }

      for (const [nodeId, pixelsMoved] of pixelsMovedPerNode.entries()) {
        let clsContribution = impactByNodeId.get(nodeId) || 0;
        clsContribution += (pixelsMoved / totalAreaOfImpact) * event.weightedScore;
        impactByNodeId.set(nodeId, clsContribution);
      }
    }

    return impactByNodeId;
  }

  /**
   * Calculates cumulative layout shifts per cluster (session) of LayoutShift
   * events -- where a new cluster is created when there's a gap of more than
   * 1000ms since the last LayoutShift event or the cluster is greater than
   * 5000ms long -- and returns the max LayoutShift score found.
   * @param {Array<LayoutShiftEvent>} layoutShiftEvents
   * @return {number}
   */
  static calculate(layoutShiftEvents) {
    const gapMicroseconds = 1_000_000;
    const limitMicroseconds = 5_000_000;
    let maxScore = 0;
    let currentClusterScore = 0;
    let firstTs = Number.NEGATIVE_INFINITY;
    let prevTs = Number.NEGATIVE_INFINITY;

    for (const event of layoutShiftEvents) {
      if (event.ts - firstTs > limitMicroseconds || event.ts - prevTs > gapMicroseconds) {
        firstTs = event.ts;
        currentClusterScore = 0;
      }
      prevTs = event.ts;
      currentClusterScore += event.weightedScore;
      maxScore = Math.max(maxScore, currentClusterScore);
    }

    return maxScore;
  }

  /**
   * @param {LayoutShiftEvent[]} allFrameShiftEvents
   * @param {LayoutShiftEvent[]} mainFrameShiftEvents
   */
  static async computeWithSharedTraceEngine(allFrameShiftEvents, mainFrameShiftEvents) {
    /** @param {LH.TraceEvent[]} events */
    const run = async (events) => {
      const processor = new TraceEngine.TraceProcessor({
        LayoutShifts: TraceEngine.TraceHandlers.LayoutShifts,
        Screenshots: TraceEngine.TraceHandlers.Screenshots,
      });
      await processor.parse(/** @type {import('@paulirish/trace_engine').Types.Events.Event[]} */ (
        events
      ), {});
      if (!processor.data) {
        throw new Error('null trace engine result');
      }
      return processor.data.LayoutShifts.sessionMaxScore;
    };
    const cumulativeLayoutShift = await run(allFrameShiftEvents.map(e => e.event));
    const cumulativeLayoutShiftMainFrame = await run(mainFrameShiftEvents.map(e => e.event));
    return {cumulativeLayoutShift, cumulativeLayoutShiftMainFrame};
  }

  /**
   * @param {LH.Trace} trace
   * @param {LH.Artifacts.ComputedContext} context
   * @return {Promise<{cumulativeLayoutShift: number, cumulativeLayoutShiftMainFrame: number, impactByNodeId: Map<number, number>, newEngineResult?: {cumulativeLayoutShift: number, cumulativeLayoutShiftMainFrame: number}, newEngineResultDiffered: boolean}>}
   */
  static async compute_(trace, context) {
    const processedTrace = await ProcessedTrace.request(trace, context);

    const allFrameShiftEvents =
        CumulativeLayoutShift.getLayoutShiftEvents(processedTrace, trace);
    const impactByNodeId = CumulativeLayoutShift.getImpactByNodeId(allFrameShiftEvents);
    const mainFrameShiftEvents = allFrameShiftEvents.filter(e => e.isMainFrame);
    const cumulativeLayoutShift = CumulativeLayoutShift.calculate(allFrameShiftEvents);
    const cumulativeLayoutShiftMainFrame = CumulativeLayoutShift.calculate(mainFrameShiftEvents);

    // Run with the new trace engine, and only throw an error if we are running our unit tests.
    // Otherwise, simply report any differences or errors to Sentry.
    // TODO: TraceEngine always drops `had_recent_input` events, but Lighthouse is more lenient.
    //       See comment in `getLayoutShiftEvents`. We need to upstream this.
    let newEngineResult;
    let newEngineResultDiffered = false;
    let tryNewTraceEngine = true;
    if (allFrameShiftEvents.some(e => e.event.args?.data?.had_recent_input)) {
      tryNewTraceEngine = false;
    }
    if (tryNewTraceEngine) {
      try {
        newEngineResult =
          await this.computeWithSharedTraceEngine(allFrameShiftEvents, mainFrameShiftEvents);
        newEngineResultDiffered =
          newEngineResult.cumulativeLayoutShift !== cumulativeLayoutShift ||
          newEngineResult.cumulativeLayoutShiftMainFrame !== cumulativeLayoutShiftMainFrame;
        if (newEngineResultDiffered) {
          newEngineResultDiffered = true;
          const expected = JSON.stringify({cumulativeLayoutShift, cumulativeLayoutShiftMainFrame});
          const got = JSON.stringify(newEngineResult);
          throw new Error(`new trace engine differed. expected: ${expected}, got: ${got}`);
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(err);
        newEngineResultDiffered = true;

        const error = new Error('Error when using new trace engine', {cause: err});
        // @ts-expect-error Check for running from tests.
        if (global.expect) {
          throw error;
        } else {
          Sentry.captureException(error, {
            tags: {computed: 'new-trace-engine'},
            level: 'error',
            extra: {
              // Not sure if Sentry handles `cause`, so just in case add the info in a second place.
              errorMsg: err.toString(),
            },
          });
        }
      }
    }

    return {
      cumulativeLayoutShift,
      cumulativeLayoutShiftMainFrame,
      impactByNodeId,
      newEngineResult,
      newEngineResultDiffered,
    };
  }
}

const CumulativeLayoutShiftComputed = makeComputedArtifact(CumulativeLayoutShift, null);
export {CumulativeLayoutShiftComputed as CumulativeLayoutShift};
