/**
 * @license
 * Copyright 2020 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'assert/strict';

import {CumulativeLayoutShift} from '../../../computed/metrics/cumulative-layout-shift.js';
import {ProcessedTrace} from '../../../computed/processed-trace.js';
import {TraceEngineResult} from '../../../computed/trace-engine-result.js';
import {TraceProcessor} from '../../../lib/tracehouse/trace-processor.js';
import {createTestTrace} from '../../create-test-trace.js';
import {readJson} from '../../test-utils.js';

const jumpyClsTrace = readJson('../../fixtures/traces/jumpy-cls-m90.json', import.meta);
const oldMetricsTrace = readJson('../../fixtures/traces/frame-metrics-m89.json', import.meta);
const allFramesMetricsTrace = readJson('../../fixtures/traces/frame-metrics-m90.json', import.meta);
const preClsTrace = readJson('../../fixtures/traces/progressive-app-m60.json', import.meta);

const childFrameId = 'CAF4634127666E186C9C8B35627DBF0B';

describe('Metrics: CLS', () => {
  const context = {
    computedCache: new Map(),
  };

  describe('real traces', () => {
    it('calculates (all main frame) CLS for a trace', async () => {
      const result = await CumulativeLayoutShift.request(jumpyClsTrace, context);
      expect(result).toEqual({
        cumulativeLayoutShift: expect.toBeApproximately(2.268816, 6),
        cumulativeLayoutShiftMainFrame: expect.toBeApproximately(2.268816, 6),
        impactByNodeId: new Map([
          [8, 4.809793674045139],
        ]),
        newEngineResult: {
          cumulativeLayoutShift: expect.toBeApproximately(2.268816, 6),
          cumulativeLayoutShiftMainFrame: expect.toBeApproximately(2.268816, 6),
        },
        newEngineResultDiffered: false,
      });
    });

    it('throws if layout shift events are found without weighted_score_delta', async () => {
      await expect(CumulativeLayoutShift.request(oldMetricsTrace, context)).rejects
          .toThrow('CLS missing weighted_score_delta');
    });

    it('calculates CLS values for a trace with CLS events over more than one frame', async () => {
      const result = await CumulativeLayoutShift.request(allFramesMetricsTrace, context);
      expect(result).toEqual({
        cumulativeLayoutShift: 0.026463014612806653,
        cumulativeLayoutShiftMainFrame: 0.0011656245471340055,
        impactByNodeId: new Map([
          [7, 0.026463014612806653],
          [8, 0.0011656245471340055],
        ]),
        newEngineResult: {
          cumulativeLayoutShift: 0.026463014612806653,
          cumulativeLayoutShiftMainFrame: 0.0011656245471340055,
        },
        newEngineResultDiffered: false,
      });
    });

    it('returns 0 for a trace with no CLS events', async () => {
      const result = await CumulativeLayoutShift.request(preClsTrace, context);
      expect(result).toEqual({
        cumulativeLayoutShift: 0,
        cumulativeLayoutShiftMainFrame: 0,
        impactByNodeId: new Map(),
        newEngineResult: {cumulativeLayoutShift: 0, cumulativeLayoutShiftMainFrame: 0},
        newEngineResultDiffered: false,
      });
    });
  });

  describe('constructed traces', () => {
    /**
     * @param {Array<{score: number, ts: number, had_recent_input?: boolean, last_input_timestamp?: number, is_main_frame?: boolean, weighted_score_delta?: number}>} shiftEventsData
     */
    function makeTrace(shiftEventsData) {
      // If there are non-is_main_frame events, create a child frame in trace to add those events to.
      const needsChildFrame = shiftEventsData.some(e => e.is_main_frame === false);
      const childFrames = needsChildFrame ? [{frame: childFrameId}] : [];

      const trace = createTestTrace({traceEnd: 30_000, childFrames});
      const navigationStartEvt = trace.traceEvents.find(e => e.name === 'navigationStart');
      assert.ok(navigationStartEvt);
      const mainFrameId = navigationStartEvt.args.frame;

      let mainCumulativeScore = 0;
      let childCumulativeScore = 0;

      /* eslint-disable camelcase */
      /** @type {LH.TraceEvent[]} */
      const shiftEvents = shiftEventsData.map(data => {
        const {
          score,
          ts,
          had_recent_input = false,
          is_main_frame = true,
          weighted_score_delta = score,
        } = data;

        if (!had_recent_input) {
          if (is_main_frame) mainCumulativeScore += score;
          else childCumulativeScore += score;
        }

        return {
          name: 'LayoutShift',
          cat: 'loading',
          ph: 'I',
          pid: 1111,
          tid: 222,
          ts: ts,
          dur: 0,
          args: {
            frame: is_main_frame ? mainFrameId : childFrameId,
            data: {
              is_main_frame,
              had_recent_input,
              last_input_timestamp: data.last_input_timestamp,
              score,
              cumulative_score: is_main_frame ? mainCumulativeScore : childCumulativeScore,
              weighted_score_delta,
            },
          },
        };
      });
      /* eslint-enable camelcase */

      trace.traceEvents.push(...shiftEvents);
      return trace;
    }

    describe('single frame traces', () => {
      it('should count initial shift events even if input is true', async () => {
        const context = {computedCache: new Map()};
        const trace = makeTrace([
          {score: 1, ts: 1, had_recent_input: true},
          {score: 1, ts: 2, had_recent_input: true},
          {score: 1, ts: 3, had_recent_input: false},
          {score: 1, ts: 4, had_recent_input: false},
        ]);
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toEqual({
          cumulativeLayoutShift: 4,
          cumulativeLayoutShiftMainFrame: 4,
          impactByNodeId: new Map(),
          newEngineResult: undefined,
          newEngineResultDiffered: false,
        });
      });

      it('should not count later shift events if input is true', async () => {
        const context = {computedCache: new Map()};
        const trace = makeTrace([
          {score: 1, ts: 1, had_recent_input: true},
          {score: 1, ts: 2, had_recent_input: false},
          {score: 1, ts: 3, had_recent_input: false},
          {score: 1, ts: 4, had_recent_input: true},
          {score: 1, ts: 5, had_recent_input: true},
        ]);
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toEqual({
          cumulativeLayoutShift: 3,
          cumulativeLayoutShiftMainFrame: 3,
          impactByNodeId: new Map(),
          newEngineResult: undefined,
          newEngineResultDiffered: false,
        });
      });

      it('calculates from a uniform distribution of layout shift events', async () => {
        const shiftEvents = [];
        for (let i = 0; i < 30; i++) {
          shiftEvents.push({
            score: 0.125,
            ts: (i + 0.5) * 1_000_000,
          });
        }
        const trace = makeTrace(shiftEvents);

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toEqual({
          cumulativeLayoutShift: 0.75,
          cumulativeLayoutShiftMainFrame: 0.75,
          impactByNodeId: new Map(),
          newEngineResult: {cumulativeLayoutShift: 0.75, cumulativeLayoutShiftMainFrame: 0.75},
          newEngineResultDiffered: false,
        });
      });

      it('calculates from three clusters of layout shift events', async () => {
        const shiftEvents = [
          {score: 0.0625, ts: 1_000_000},
          {score: 0.2500, ts: 1_200_000},
          {score: 0.0625, ts: 1_250_000}, // Still in 300ms sliding window.
          {score: 0.1250, ts: 2_200_000}, // Sliding windows excluding most of cluster.

          {score: 0.0625, ts: 3_000_000}, // 1.8s gap > 1s but < 5s.
          {score: 0.2500, ts: 3_400_000},
          {score: 0.2500, ts: 4_000_000},

          {score: 0.1250, ts: 10_000_000}, // > 5s gap
          {score: 0.1250, ts: 10_400_000},
          {score: 0.0625, ts: 10_680_000},
        ];
        const trace = makeTrace(shiftEvents);

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toEqual({
          cumulativeLayoutShift: 1.0625,
          cumulativeLayoutShiftMainFrame: 1.0625,
          impactByNodeId: new Map(),
          newEngineResult: {cumulativeLayoutShift: 1.0625, cumulativeLayoutShiftMainFrame: 1.0625},
          newEngineResultDiffered: false,
        });
      });

      it('calculates the same LS score from a tiny extra small cluster of events', async () => {
        const shiftEvents = [];
        for (let i = 0; i < 30; i++) {
          shiftEvents.push({
            score: 0.125,
            ts: 1_000_000 + i * 10_000,
          });
        }
        const trace = makeTrace(shiftEvents);

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toEqual({
          cumulativeLayoutShift: 3.75, // 30 * 0.125
          cumulativeLayoutShiftMainFrame: 3.75,
          impactByNodeId: new Map(),
          newEngineResult: {cumulativeLayoutShift: 3.75, cumulativeLayoutShiftMainFrame: 3.75},
          newEngineResultDiffered: false,
        });
      });

      it('includes events with recent input at start of trace, but ignores others', async () => {
        const shiftEvents = [
          {score: 1, ts: 250_000, had_recent_input: true},
          {score: 1, ts: 500_000, had_recent_input: true}, // These first two events will still be counted because they are within the 500ms window.
          {score: 1, ts: 750_000, had_recent_input: true},
          {score: 1, ts: 1_000_000, had_recent_input: true}, // These second two events will not be counted because they are outside the 500ms window.

          {score: 1, ts: 1_250_000, had_recent_input: false},

          {score: 1, ts: 1_500_000, had_recent_input: true}, // The last four will not.
          {score: 1, ts: 1_750_000, had_recent_input: true},
          {score: 1, ts: 2_000_000, had_recent_input: true},
          {score: 1, ts: 2_250_000, had_recent_input: true},
        ];
        const trace = makeTrace(shiftEvents);

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toEqual({
          cumulativeLayoutShift: 3,
          cumulativeLayoutShiftMainFrame: 3,
          impactByNodeId: new Map(),
          newEngineResult: undefined,
          newEngineResultDiffered: false,
        });
      });
    });

    describe('timespans', () => {
      /** @type {LH.TraceEvent} */
      const marker = {
        name: 'clock_sync', cat: '__metadata', ph: 'c', ts: 0, dur: 0, pid: 13725, tid: 222,
        args: {sync_id: TraceProcessor.TIMESPAN_MARKER_ID},
      };
      /** @type {LH.TraceEvent} */
      const viewport = {
        name: 'viewport', cat: 'loading', ph: 'I', ts: 1_000_000, dur: 0, pid: 1111, tid: 222,
        args: {data: {frameID: 'ROOT_FRAME'}},
      };
      /** @type {LH.TraceEvent} */
      const resize = {
        name: 'EventDispatch', cat: 'devtools.timeline', ph: 'X', ts: 100_100,
        dur: 1, pid: 1111, tid: 222, args: {data: {type: 'resize'}},
      };

      /**
       * @param {string} type
       * @param {number} ts
       * @param {number} interactionId
       * @param {string} [frame]
       * @return {LH.TraceEvent}
       */
      function input(type, ts, interactionId, frame = 'ROOT_FRAME') {
        return {
          name: 'EventTiming', cat: 'devtools.timeline', ph: 'b', ts, dur: 0, pid: 1111, tid: 222,
          args: {data: {frame, type, interactionId, timeStamp: 1000 + ts / 1000}},
        };
      }

      // The touch started before tracing, so there is no pointerdown or TouchStart.
      /** @type {LH.TraceEvent} */
      const release = {
        name: 'InputLatency::TouchEnd', cat: 'latencyInfo', ph: 'b', ts: 30_000,
        pid: marker.pid, tid: marker.tid, dur: 0, args: {},
      };
      // Perfetto emits separate async and flow IDs. The renderer can
      // receive the flow from either the dispatch or its acknowledgement.
      const touchId = '3456779174355438071';
      const mouseId = '3456779174355438079';
      /**
       * @param {number} pid
       * @param {boolean} viaAck
       * @return {LH.TraceEvent[]}
       */
      function touchFlow(pid, viaAck) {
        const args = {chrome_latency_info: {trace_id: Number(touchId)}};
        const flow = {...release, name: 'LatencyInfo.Flow', cat: 'input,benchmark,latencyInfo'};
        const dispatch = {...flow, args: {chrome_latency_info: {
          ...args.chrome_latency_info, input_type: 'TOUCH_END_EVENT',
        }}};
        return [
          {...release, args, id: '0x22'},
          {...release, ph: 'e', id: '0x22', ts: 32_000},
          {...dispatch, ph: 'X', ts: 31_000},
          {...dispatch, ph: 'X', ts: 31_500},
          {...flow, ph: 's', id: 1, ts: 31_000},
          {...flow, ph: 'f', id: 1, ts: 31_500, pid: viaAck ? marker.pid : pid},
          {...flow, ph: 's', id: 2, ts: 31_500, pid: viaAck ? marker.pid : pid},
          {...flow, ph: 'f', id: 2, ts: 33_000, pid: viaAck ? pid : marker.pid},
          {...flow, ph: 'X', ts: viaAck ? 33_000 : 31_500, pid, dur: 100,
            args: {chrome_latency_info: {...args.chrome_latency_info,
              step: 'STEP_HANDLE_INPUT_EVENT_MAIN'}}},
        ];
      }

      /**
       * @param {string} frame
       * @return {LH.TraceEvent[]}
       */
      function scrollEnd(frame) {
        return [
          {...resize, name: 'RunTask', ts: 34_000, dur: 1000, args: {}},
          {...resize, ts: 34_100, args: {data: {type: 'scrollend'}}},
          layer(frame, 34_200),
        ];
      }

      /**
       * @param {string} frame
       * @param {number} ts
       */
      function layer(frame, ts) {
        return {...resize, name: 'SetLayerTreeId', ts, args: {data: {frame}}};
      }

      for (const frame of ['main frame', 'iframe']) {
        for (const [action, expected] of /** @type {const} */ ([
          ['released', 0], ['canceled', 0.125], ['still scrolling', 0.125],
        ])) {
          it(`handles a ${action} ${frame} scroll that began before recording`, async () => {
            const trace = makeTrace([
              {ts: 220_000, score: 0.125, had_recent_input: true,
                last_input_timestamp: action === 'released' ? 1030 : 920},
              ...(frame === 'iframe' ?
                [{ts: 650_000, score: 1, is_main_frame: false, had_recent_input: true}] : []),
            ]);
            trace.traceEvents.push(marker);
            if (action === 'canceled') {
              trace.traceEvents.push({...release, name: 'InputLatency::TouchCancel'});
            } else {
              const owner = frame === 'iframe' ? childFrameId : 'ROOT_FRAME';
              const events = [...touchFlow(1111, frame === 'iframe'),
                layer(owner, frame === 'iframe' ? 33_010 : 31_510)];
              for (const event of events) {
                if (action === 'still scrolling') event.ts += 435_000;
                trace.traceEvents.push(event);
              }
            }
            const result = await CumulativeLayoutShift.request(trace, context);
            expect(result.cumulativeLayoutShift).toEqual(expected);
            expect(result.cumulativeLayoutShiftMainFrame).toEqual(expected);
            const {data} = await TraceEngineResult.request({
              trace, settings: {}, SourceMaps: [], HostDPR: 1,
            }, context);
            expect(data.LayoutShifts.sessionMaxScore).toEqual(expected);
          });
        }
      }

      /** @param {LH.TraceEvent[]} events */
      async function expectShiftKept(events) {
        const trace = makeTrace([
          {ts: 220_000, score: 0.125, had_recent_input: true},
          {ts: 650_000, score: 1, is_main_frame: false, had_recent_input: true},
        ]);
        trace.traceEvents.push(marker, ...events);
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
        expect(result.cumulativeLayoutShiftMainFrame).toEqual(0.125);
        const {data} = await TraceEngineResult.request({
          trace, settings: {}, SourceMaps: [], HostDPR: 1,
        }, context);
        expect(data.LayoutShifts.sessionMaxScore).toEqual(0.125);
      }

      for (const timing of [true, false]) {
        it(`keeps shifts after a same-renderer popup (EventTiming: ${timing})`, async () => {
          const events = touchFlow(1111, true);
          if (timing) {
            events.push(input('pointerup', release.ts, 0, 'POPUP'), layer('ROOT_FRAME', 33_010));
          }
          await expectShiftKept([...events, ...scrollEnd(timing ? 'ROOT_FRAME' : 'POPUP')]);
        });
      }

      for (const missing of ['release', 'dispatch', 'renderer']) {
        it(`keeps a shift when the ${missing} has no args`, async () => {
          const events = JSON.parse(JSON.stringify(touchFlow(1111, false)));
          if (missing === 'release') delete events[0].args;
          if (missing === 'dispatch') delete events[2].args;
          if (missing === 'renderer') {
            events[0].args.chrome_latency_info.trace_id = 42;
            delete events[8].args;
          }
          await expectShiftKept([...events, layer('ROOT_FRAME', 31_510)]);
        });
      }

      it('keeps the opener shift when its instant scroll ends first', async () => {
        const popup = scrollEnd('POPUP').map(e => ({...e, ts: e.ts + 10_000}));
        await expectShiftKept([...touchFlow(1111, true), layer('POPUP', 33_010),
          ...scrollEnd('ROOT_FRAME'), ...popup]);
      });

      for (const scenario of ['same task', 'other process', 'missing duration']) {
        it(`does not attribute a scrollend by proximity (${scenario})`, async () => {
          const trace = makeTrace([{ts: 220_000, score: 0.125, had_recent_input: true}]);
          trace.traceEvents.push(marker, ...touchFlow(1111, true));
          const processed = await ProcessedTrace.request(trace, context);
          const [task, scroll, owner] = scrollEnd('ROOT_FRAME');
          const events = [task, scroll, owner];
          if (scenario === 'other process') {
            owner.pid = 2222;
            events.splice(1, 0, {...task, pid: 2222, ts: task.ts + 1});
          }
          if (scenario === 'missing duration') Reflect.deleteProperty(task, 'dur');
          processed.mainThreadEvents.push(...events);
          processed.frameTreeEvents.unshift(owner);
          expect(CumulativeLayoutShift.getLayoutShiftEvents(processed, trace)).toHaveLength(1);
        });
      }

      for (const scenario of ['different pid', 'different tid', 'missing duration', 'at end']) {
        it(`rejects a layer outside the touch handler (${scenario})`, async () => {
          const trace = makeTrace([{ts: 220_000, score: 0.125, had_recent_input: true}]);
          const events = touchFlow(1111, true);
          if (scenario === 'missing duration') Reflect.deleteProperty(events[8], 'dur');
          trace.traceEvents.push(marker, ...events);
          const processed = await ProcessedTrace.request(trace, context);
          const owner = layer('ROOT_FRAME', scenario === 'at end' ? 33_100 : 33_010);
          if (scenario === 'different pid') owner.pid++;
          if (scenario === 'different tid') owner.tid++;
          processed.mainThreadEvents.push(owner);
          processed.frameTreeEvents.unshift(owner);
          expect(CumulativeLayoutShift.getLayoutShiftEvents(processed, trace)).toHaveLength(1);
        });
      }

      it('follows a compositor hop in an out-of-order trace', async () => {
        const trace = makeTrace([{ts: 220_000, score: 0.125, had_recent_input: true}]);
        const events = touchFlow(1111, true);
        const handler = events[8];
        events[7].tid = 333;
        events.push({...handler, tid: 333, dur: 3, args: {chrome_latency_info: {
          trace_id: Number(touchId), step: 'STEP_HANDLE_INPUT_EVENT_IMPL',
        }}},
          {...events[6], pid: 1111, tid: 333, ts: 33_000, id: 3},
          {...events[7], tid: 222, ts: 33_100, id: 3});
        handler.ts = 33_100;
        trace.traceEvents.push(marker, ...events.reverse(), layer('ROOT_FRAME', 33_110));
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0);
      });

      it('rejects an overlapping release that began before the marker', async () => {
        const events = touchFlow(1111, false);
        events.push({...events[0], id: '0x33', ts: -1}, {...events[1], id: '0x33', ts: 31_700});
        await expectShiftKept([...events, layer('ROOT_FRAME', 31_510)]);
      });

      it('keeps a parent shift when a popup releases during an iframe scroll', async () => {
        await expectShiftKept([
          input('pointerdown', 18_000, 0, childFrameId),
          {...release, name: 'InputLatency::TouchStart', ts: 18_000},
          ...touchFlow(1111, false), layer('POPUP', 31_510),
          {...release, name: 'InputLatency::TouchCancel', ts: 480_000},
        ]);
      });

      it('does not close two earlier releases with one async end', async () => {
        const events = touchFlow(1111, false);
        const begin = {...events[0], id: '0x99'};
        const end = {...events[1], id: '0x99'};
        await expectShiftKept([...events, layer('ROOT_FRAME', 31_510),
          {...begin, ts: -10_000}, {...begin, ts: -5000},
          {...end, ts: -2000}, {...end, ts: 35_000}]);
      });

      it('bounds dispatch by the earliest async end regardless of trace order', async () => {
        const events = touchFlow(1111, false);
        for (const event of events.slice(2)) event.ts += 4000;
        await expectShiftKept([{...events[1], ts: 39_000}, ...events, layer('ROOT_FRAME', 35_510)]);
      });

      it('does not depend on trace order for simultaneous cross-thread steps', async () => {
        const events = touchFlow(1111, false);
        events[5].ts = events[8].ts = 31_000;
        await expectShiftKept([...events, layer('ROOT_FRAME', 31_010)]);
        await expectShiftKept([...events.reverse(), layer('ROOT_FRAME', 31_010)]);
      });

      it('rejects an arrow shared with a different dispatch', async () => {
        const events = touchFlow(1111, false);
        await expectShiftKept([...events, layer('ROOT_FRAME', 31_510),
          {...events[4], ts: 31_200}, {...events[2], ts: 31_200, args: {chrome_latency_info: {
            input_type: 'MOUSE_MOVE_EVENT', trace_id: Number(mouseId),
          }}}]);
      });

      for (const mismatch of ['incoming type', 'incoming ID', 'handler type']) {
        it(`rejects a mismatched ${mismatch}`, async () => {
          const events = touchFlow(1111, false);
          const event = mismatch === 'handler type' ? events[8] : events[5];
          event.args = {chrome_latency_info: {
            ...event.args.chrome_latency_info,
            ...(mismatch === 'incoming ID' ? {trace_id: 42} : {input_type: 'MOUSE_MOVE_EVENT'}),
          }};
          await expectShiftKept([...events, layer('ROOT_FRAME', 31_510)]);
        });
      }

      it('rejects an unrelated flow arrow at the same microsecond', async () => {
        const events = touchFlow(2222, false);
        events.push({...events[2], args: {chrome_latency_info: {
          input_type: 'MOUSE_MOVE_EVENT', trace_id: Number(mouseId),
        }}}, {...events[4], id: 9}, {...events[5], id: 9, pid: 1111},
        {...events[8], pid: 1111});
        await expectShiftKept([...events, layer('ROOT_FRAME', 31_510)]);
      });

      for (const name of ['viewport', 'Layout', 'EventDispatch', 'EventTiming', 'LayoutShift']) {
        it(`skips ${name} without args`, async () => {
          const trace = makeTrace([{ts: 220_000, score: 0.125, had_recent_input: true}]);
          trace.traceEvents.push(marker);
          const processed = await ProcessedTrace.request(trace, context);
          const event = {...resize, name};
          Reflect.deleteProperty(event, 'args');
          processed.mainThreadEvents = [{...viewport, ts: 100_000}, event];
          processed.frameTreeEvents.unshift(event);
          expect(CumulativeLayoutShift.getLayoutShiftEvents(processed, trace)).toHaveLength(1);
        });
      }

      for (const id of [null, '', false, 1.5, 'abc', 0, -1, '0', '-1']) {
        for (const kind of ['latency', 'async', 'flow']) {
          it(`rejects matching ${kind} IDs of ${JSON.stringify(id)}`, async () => {
            const events = JSON.parse(JSON.stringify(touchFlow(1111, false)));
            for (const event of events) {
              if (kind === 'latency' && event.args.chrome_latency_info) {
                event.args.chrome_latency_info.trace_id = id;
              }
              if (kind === 'async' && event.name === release.name) event.id = id;
              if (kind === 'flow' && event.id === 1) event.id = id;
            }
            await expectShiftKept([...events, layer('ROOT_FRAME', 31_510)]);
          });
        }
      }

      for (const missing of [false, true]) {
        const reason = missing ? 'missing latency ID' : 'rounded latency ID collision';
        it(`counts a shift after another window's release (${reason})`, async () => {
          const trace = makeTrace([{ts: 220_000, score: 0.125, had_recent_input: true}]);
          const events = touchFlow(2222, true);
          if (missing) events[0].args = {chrome_latency_info: {}};
          assert.equal(Number(touchId), Number(mouseId));
          const mouse = {name: 'LatencyInfo.Flow', cat: 'input,benchmark,latencyInfo',
            args: {chrome_latency_info: {trace_id: Number(mouseId)}}, dur: 1, tid: marker.tid};
          trace.traceEvents.push(marker, ...scrollEnd('ROOT_FRAME'), ...events,
            {...mouse, ph: 's', id: 3, ts: 55_000, pid: marker.pid},
            {...mouse, ph: 'f', id: 3, ts: 56_000, pid: 1111},
            {...mouse, ph: 'X', ts: 56_000, pid: 1111});
          const saved = JSON.parse(JSON.stringify(trace));
          const result = await CumulativeLayoutShift.request(saved, context);
          expect(result.cumulativeLayoutShift).toEqual(0.125);
          expect(result.cumulativeLayoutShiftMainFrame).toEqual(0.125);
          const {data} = await TraceEngineResult.request({
            trace: saved, settings: {}, SourceMaps: [], HostDPR: 1,
          }, context);
          expect(data.LayoutShifts.sessionMaxScore).toEqual(0.125);
        });
      }

      it('keeps a shift when the only evidence is an unattributed release', async () => {
        const trace = makeTrace([{ts: 220_000, score: 0.125, had_recent_input: true}]);
        trace.traceEvents.push(marker, release);
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
      });

      for (const held of [true, false]) {
        it(`checks last input during a two-contact gesture (held: ${held})`, async () => {
          const trace = makeTrace([{ts: 220_000, score: 0.125, had_recent_input: true,
            last_input_timestamp: held ? 950 : 1070}]);
          const start = {...release, name: 'InputLatency::TouchStart'};
          trace.traceEvents.push(marker, input('pointerdown', 23_000, 0),
            input('pointerdown', 24_000, 0), {...start, ts: 23_000}, {...start, ts: 24_000},
            {...release, ts: held ? 470_000 : 70_000}, {...release, ts: 480_000});
          const result = await CumulativeLayoutShift.request(trace, context);
          expect(result.cumulativeLayoutShift).toEqual(held ? 0.125 : 0);
        });
      }

      it('counts only the later unflagged shift after successive scrolls', async () => {
        const trace = makeTrace([
          {ts: 220_000, score: 0.125, had_recent_input: true},
          {ts: 360_000, score: 0.125, had_recent_input: true},
          {ts: 860_000, score: 0.0625},
        ]);
        trace.traceEvents.push(marker, ...touchFlow(1111, true), layer('ROOT_FRAME', 33_010),
          input('pointerdown', 80_000, 0),
          {...release, name: 'InputLatency::TouchStart', ts: 80_000},
          {...release, ts: 145_000});
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.0625);
        const {data} = await TraceEngineResult.request({
          trace, settings: {}, SourceMaps: [], HostDPR: 1,
        }, context);
        expect(data.LayoutShifts.sessionMaxScore).toEqual(0.0625);
      });

      for (const [pid, expected] of [[1111, 0], [2222, 0.125]]) {
        it(`checks which renderer received the initial touch release (pid ${pid})`, async () => {
          const trace = makeTrace([{ts: 220_000, score: 0.125, had_recent_input: true}]);
          const args = {chrome_latency_info: {trace_id: 42, step: 'STEP_HANDLE_INPUT_EVENT_MAIN'}};
          trace.traceEvents.push(marker, layer('ROOT_FRAME', 31_001), {...release, args}, {
            name: 'LatencyInfo.Flow', cat: 'input,benchmark,latencyInfo', ph: 'X',
            pid, tid: 222, ts: 31_000, dur: 10, args,
          });
          const result = await CumulativeLayoutShift.request(trace, context);
          expect(result.cumulativeLayoutShift).toEqual(expected);
        });
      }

      it('ignores a shift buffered before the timespan started', async () => {
        const trace = makeTrace([{ts: 1_960_263, score: 0.125, had_recent_input: true}]);
        trace.traceEvents.push(
          {...marker, ts: 2_000_000},
          {...viewport, ts: 840_536},
          {...viewport, ts: 1_960_126}
        );
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0);
        expect(result.cumulativeLayoutShiftMainFrame).toEqual(0);
      });

      it('keeps buffered events out of both the emulation window and diagnostics', async () => {
        const trace = makeTrace([
          {ts: 1_950_000, score: 1},
          {ts: 2_050_000, score: 0.125, had_recent_input: true},
        ]);
        trace.traceEvents.push({...marker, ts: 2_000_000}, input('keydown', 1_980_000, 7));

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
        const {data} = await TraceEngineResult.request({
          trace, settings: {}, SourceMaps: [], HostDPR: 1,
        }, context);
        expect(data.LayoutShifts.sessionMaxScore).toEqual(0.125);
        expect(trace.traceEvents.filter(e => e.name === 'LayoutShift')
          .map(e => e.args.data?.had_recent_input)).toEqual([false, true]);
      });

      it('counts an emulation-flagged movement after a lone keyup', async () => {
        const trace = makeTrace([{ts: 248_000, score: 0.125, had_recent_input: true}]);
        trace.traceEvents.push(marker, input('keyup', 64_000, 7));
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
      });

      it('counts a shift after a click generated by releasing Space', async () => {
        const trace = makeTrace([{ts: 215_000, score: 0.125, had_recent_input: true}]);
        trace.traceEvents.push(marker, input('keyup', 22_000, 7), input('click', 22_000, 7));
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
      });

      it('counts a shift after a canceled touch', async () => {
        const trace = makeTrace([{ts: 215_000, score: 0.125, had_recent_input: true}]);
        trace.traceEvents.push(marker, input('pointerdown', 28_000, 0),
          input('pointercancel', 81_000, 0));
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
      });

      it('counts shifts during a scroll until Chrome records the touch release', async () => {
        const trace = makeTrace([
          {ts: 215_000, score: 0.125, had_recent_input: true, last_input_timestamp: 950},
          {ts: 350_000, score: 1, had_recent_input: true, last_input_timestamp: 1300},
        ]);
        trace.traceEvents.push(marker, input('pointerdown', 30_000, 0),
          input('pointercancel', 54_000, 0));
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
        const {data} = await TraceEngineResult.request({
          trace, settings: {}, SourceMaps: [], HostDPR: 1,
        }, context);
        expect(data.LayoutShifts.sessionMaxScore).toEqual(0.125);
      });

      for (const [action, expected] of /** @type {const} */ ([
        ['TouchEnd', 0], ['TouchCancel', 0.125], ['still scrolling', 0.125],
      ])) {
        it(`handles a parent shift after an iframe scroll (${action})`, async () => {
          const trace = makeTrace([
            {ts: 232_000, score: 0.125, had_recent_input: true,
              last_input_timestamp: action === 'TouchEnd' ? 1114 : 950},
            {ts: 650_000, score: 1, had_recent_input: true, is_main_frame: false},
          ]);
          const press = input('pointerdown', 48_000, 0, childFrameId);
          // The iframe was created later, so even stale parent input looks newer.
          assert.ok(press.args.data);
          press.args.data.timeStamp = 148;
          /** @type {LH.TraceEvent} */
          const start = {
            name: 'InputLatency::TouchStart', cat: 'latencyInfo', ph: 'b', ts: 48_000,
            pid: 13725, tid: 222, dur: 0, args: {},
          };
          trace.traceEvents.push(marker, press, input('pointercancel', 103_000, 0, childFrameId),
            start);
          if (action === 'TouchCancel') {
            trace.traceEvents.push({...start, name: 'InputLatency::TouchCancel', ts: 114_000});
          } else {
            const offset = (action === 'still scrolling' ? 300_000 : 114_000) - release.ts;
            for (const event of [...touchFlow(1111, false), layer(childFrameId, 31_510)]) {
              trace.traceEvents.push({...event, ts: event.ts + offset});
            }
          }

          const result = await CumulativeLayoutShift.request(trace, context);
          expect(result.cumulativeLayoutShift).toEqual(expected);
          expect(result.cumulativeLayoutShiftMainFrame).toEqual(expected);
          const {data} = await TraceEngineResult.request({
            trace, settings: {}, SourceMaps: [], HostDPR: 1,
          }, context);
          expect(data.LayoutShifts.sessionMaxScore).toEqual(expected);
        });
      }

      it('counts shifts after a scale-only viewport change', async () => {
        const trace = makeTrace([{ts: 248_000, score: 0.125, had_recent_input: true}]);
        // A delayed resize from setup can arrive before the visual viewport changes.
        trace.traceEvents.push(marker, {...resize, ts: 4_000}, {...viewport, ts: 64_000});
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
      });

      it('distinguishes an iframe resize after zoom from a later window resize', async () => {
        const trace = makeTrace([
          {ts: 215_000, score: 0.125, had_recent_input: true},
          {ts: 350_000, score: 1, had_recent_input: true, is_main_frame: false},
        ]);
        trace.traceEvents.push(marker, {...viewport, ts: 27_000}, {
          name: 'PrePaint', cat: 'devtools.timeline', ph: 'X', ts: 28_000,
          dur: 1, pid: 1111, tid: 222, args: {data: {frame: 'ROOT_FRAME'}},
        }, {
          name: 'Layout', cat: 'devtools.timeline', ph: 'X', ts: 64_000,
          dur: 1, pid: 1111, tid: 222, args: {beginData: {frame: childFrameId}},
        }, resize, {...viewport, ts: 300_000}, {
          name: 'Layout', cat: 'devtools.timeline', ph: 'X', ts: 300_050,
          dur: 1, pid: 1111, tid: 222, args: {beginData: {frame: 'ROOT_FRAME'}},
        }, {...resize, ts: 300_100});
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
      });

      for (const type of ['keydown', 'pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
        it(`respects recent input after ${type} in a timespan`, async () => {
          const trace = makeTrace([{ts: 248_000, score: 0.125, had_recent_input: true}]);
          trace.traceEvents.push(marker, input(type, 64_000, type.startsWith('mouse') ? 0 : 7));
          const result = await CumulativeLayoutShift.request(trace, context);
          expect(result.cumulativeLayoutShift).toEqual(0);
        });
      }

      it('does not extend the emulation window to the first resize', async () => {
        const trace = makeTrace([
          {ts: 750_000, score: 1, had_recent_input: true},
          {ts: 1_100_000, score: 2, had_recent_input: true},
          {ts: 1_700_000, score: 0.125},
        ]);
        trace.traceEvents.push(marker, viewport, {...resize, ts: 1_000_100});

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
        expect(result.cumulativeLayoutShiftMainFrame).toEqual(0.125);
      });

      it('respects recent input after a resize even in the first 500ms', async () => {
        const trace = makeTrace([
          {ts: 50_000, score: 0.125, had_recent_input: true},
          {ts: 150_000, score: 1, had_recent_input: true},
        ]);
        trace.traceEvents.push(marker, {...viewport, ts: 100_000}, resize);

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
      });

      it('ends the emulation window at the first interaction, ignoring hover', async () => {
        const trace = makeTrace([
          {ts: 50_000, score: 0.125, had_recent_input: true},
          {ts: 150_000, score: 1, had_recent_input: true, is_main_frame: false},
        ]);
        trace.traceEvents.push(marker, input('pointerover', 20_000, 0),
          input('keyup', 30_000, 7), input('click', 100_000, 7, childFrameId));

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result.cumulativeLayoutShift).toEqual(0.125);
        expect(result.cumulativeLayoutShiftMainFrame).toEqual(0.125);
      });
    });

    describe('multi-frame traces', () => {
      it('calculates layout shift events uniformly distributed across two frames', async () => {
        const shiftEvents = [];
        for (let i = 0; i < 30; i++) {
          shiftEvents.push({
            score: 0.125,
            ts: (i + 0.5) * 1_000_000,
            is_main_frame: Boolean(i % 2),
          });
        }
        const trace = makeTrace(shiftEvents);

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toEqual({
          cumulativeLayoutShift: 0.75, // Same value as single-frame uniformly distributed.
          cumulativeLayoutShiftMainFrame: 0.125, // All 1s gaps, so only one event per cluster.
          impactByNodeId: new Map(),
          newEngineResult: {cumulativeLayoutShift: 0.75, cumulativeLayoutShiftMainFrame: 0.125},
          newEngineResultDiffered: false,
        });
      });

      it('includes events with recent input at start of trace, but ignores others', async () => {
        const shiftEvents = [
          {score: 1, ts: 250_000, had_recent_input: true}, // This event will still be counted because it is within the 500ms window.
          {score: 1, ts: 750_000, had_recent_input: true}, // This event will not be counted because it is outside the 500ms window.

          {score: 1, ts: 1_250_000, had_recent_input: false},

          {score: 1, ts: 1_750_000, had_recent_input: true}, // The last two will not.
          {score: 1, ts: 2_000_000, had_recent_input: true},

          // Child frame
          {score: 1, ts: 500_000, had_recent_input: true, is_main_frame: false}, // This event will still be counted because it is within the 500ms window.
          {score: 1, ts: 1_000_000, had_recent_input: true, is_main_frame: false}, // This event will not be counted because it is outside the 500ms window.

          {score: 1, ts: 1_250_000, had_recent_input: false, is_main_frame: false},

          {score: 1, ts: 1_500_000, had_recent_input: true, is_main_frame: false}, // The last two will not.
          {score: 1, ts: 2_250_000, had_recent_input: true, is_main_frame: false},
        ];
        const trace = makeTrace(shiftEvents);

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toMatchObject({
          cumulativeLayoutShift: 4,
          cumulativeLayoutShiftMainFrame: 2,
          impactByNodeId: new Map(),
          newEngineResult: undefined,
          newEngineResultDiffered: false,
        });
      });

      it('includes recent input events near first viewport event, but ignores others', async () => {
        const shiftEvents = [
          {score: 1, ts: 250_000, had_recent_input: true}, // This event will still be counted because it is within the 500ms window of the first viewport event.
          // <<< Viewport event 1 is inserted here at ts 251_000 >>>
          {score: 1, ts: 750_000, had_recent_input: true}, // This event will still be counted because it is within the 500ms window of the first viewport event.

          {score: 1, ts: 1_250_000, had_recent_input: false},

          {score: 1, ts: 1_750_000, had_recent_input: true}, // The last two will not be counted because only the first viewport event matters.
          // <<< Viewport event 2 is inserted here at ts 1_751_000 >>>
          {score: 1, ts: 2_000_000, had_recent_input: true},

          // Child frame
          {score: 1, ts: 500_000, had_recent_input: true, is_main_frame: false}, // This event will still be counted because it is within the 500ms window.
          {score: 1, ts: 1_000_000, had_recent_input: true, is_main_frame: false}, // This event will not be counted because it is outside the 500ms window.

          {score: 1, ts: 1_250_000, had_recent_input: false, is_main_frame: false},

          {score: 1, ts: 1_500_000, had_recent_input: true, is_main_frame: false}, // The last two will not.
          {score: 1, ts: 2_250_000, had_recent_input: true, is_main_frame: false},
        ];
        const trace = makeTrace(shiftEvents);

        // Viewport event 1
        trace.traceEvents.push({
          name: 'viewport',
          ph: 'I',
          pid: 1111,
          tid: 222,
          ts: 251_000,
          dur: 0,
          cat: 'loading',
          args: {
            data: {
              frameID: 'ROOT_FRAME',
            },
          },
        });

        // Viewport event 2
        trace.traceEvents.push({
          name: 'viewport',
          ph: 'I',
          pid: 1111,
          tid: 222,
          ts: 1_751_000,
          dur: 0,
          cat: 'loading',
          args: {
            data: {
              frameID: 'ROOT_FRAME',
            },
          },
        });

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toMatchObject({
          cumulativeLayoutShift: 5,
          cumulativeLayoutShiftMainFrame: 3,
          newEngineResult: undefined,
          newEngineResultDiffered: false,
        });
      });

      it('uses layout shift score weighted by frame size', async () => {
        const shiftEvents = [
          {score: 2, weighted_score_delta: 2, ts: 250_000, is_main_frame: true},
          {score: 2, weighted_score_delta: 1, ts: 500_000, is_main_frame: false},
          {score: 2, weighted_score_delta: 1, ts: 750_000, is_main_frame: false},
        ];
        const trace = makeTrace(shiftEvents);

        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toMatchObject({
          cumulativeLayoutShift: 4,
          cumulativeLayoutShiftMainFrame: 2,
          impactByNodeId: new Map(),
        });
      });

      it('ignores layout shift data from other tabs', async () => {
        const trace = createTestTrace({timeOrigin: 0, traceEnd: 2000});
        const navigationStartEvt = trace.traceEvents.find(e => e.name === 'navigationStart');
        assert.ok(navigationStartEvt);
        const mainFrame = navigationStartEvt.args.frame;
        const childFrame = 'CHILDFRAME';
        const otherMainFrame = 'ANOTHERTABOPEN';
        const cat = 'loading,rail,devtools.timeline';
        const baseEvt = {ph: /** @type {'I'} */ ('I'), pid: 1111, tid: 222, ts: 100_000, dur: 0};
        /** @type {LH.TraceEvent[]} */
        const extraEvents = [
          /* eslint-disable max-len */
          {...baseEvt, name: 'FrameCommittedInBrowser', cat, args: {data: {frame: childFrame, parent: mainFrame, url: 'https://frame.com'}}},
          {...baseEvt, name: 'FrameCommittedInBrowser', cat, args: {data: {frame: otherMainFrame, url: 'https://example.com'}}},
          {...baseEvt, name: 'LayoutShift', cat, args: {frame: mainFrame, data: {had_recent_input: false, score: 1, weighted_score_delta: 1, is_main_frame: true}}},
          {...baseEvt, name: 'LayoutShift', cat, args: {frame: childFrame, data: {had_recent_input: false, score: 1, weighted_score_delta: 1, is_main_frame: false}}},
          {...baseEvt, name: 'LayoutShift', cat, args: {frame: childFrame, data: {had_recent_input: false, score: 1, weighted_score_delta: 1, is_main_frame: false}}},
          // Following two not used because of `had_recent_input: true`.
          {...baseEvt, name: 'LayoutShift', cat, args: {frame: mainFrame, data: {had_recent_input: true, score: 1, weighted_score_delta: 1, is_main_frame: true}}},
          {...baseEvt, name: 'LayoutShift', cat, args: {frame: childFrame, data: {had_recent_input: true, score: 1, weighted_score_delta: 1, is_main_frame: false}}},
          // Following two not used because part of another frame tree.
          {...baseEvt, name: 'LayoutShift', cat, args: {frame: otherMainFrame, data: {had_recent_input: false, score: 1, weighted_score_delta: 1, is_main_frame: true}}},
          {...baseEvt, name: 'LayoutShift', cat, args: {frame: otherMainFrame, data: {had_recent_input: false, score: 1, weighted_score_delta: 1, is_main_frame: true}}},
          /* eslint-enable max-len */
        ];
        trace.traceEvents.push(...extraEvents);
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toMatchObject({
          cumulativeLayoutShift: 3,
          cumulativeLayoutShiftMainFrame: 1,
          impactByNodeId: new Map(),
        });
      });
    });

    describe('layout shift session/cluster bounds', () => {
      it('counts gaps > 1s and limits cluster length to <= 5s (only main frame)', async () => {
        const shiftEvents = [
          {score: 1, ts: 1_000_000},
          {score: 1, ts: 2_000_000}, // All of these included since exactly 1s after the last.
          {score: 1, ts: 3_000_000},
          {score: 1, ts: 4_000_000},
          {score: 1, ts: 5_000_000},
          {score: 1, ts: 6_000_000}, // Included since exactly 5s after beginning of cluster.
        ];
        const trace = makeTrace(shiftEvents);
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toMatchObject({
          cumulativeLayoutShift: 6,
          cumulativeLayoutShiftMainFrame: 6,
          impactByNodeId: new Map(),
        });
      });

      it('counts gaps > 1s and limits cluster length to <= 5s (multiple frames)', async () => {
        const shiftEvents = [
          {score: 1, ts: 1_000_000},
          {score: 1, ts: 2_000_000, is_main_frame: false}, // All of these included since exactly 1s after the last.
          {score: 1, ts: 3_000_000},
          {score: 1, ts: 4_000_000, is_main_frame: false},
          {score: 1, ts: 5_000_000},
          {score: 1, ts: 6_000_000, is_main_frame: false}, // Included since exactly 5s after beginning of cluster.
          {score: 1, ts: 6_000_001}, // Not included since >5s after beginning of cluster.
        ];
        const trace = makeTrace(shiftEvents);
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toMatchObject({
          cumulativeLayoutShift: 6,
          cumulativeLayoutShiftMainFrame: 1,
          impactByNodeId: new Map(),
        });
      });

      it('only counts gaps > 1s', async () => {
        const shiftEvents = [
          {score: 1, ts: 1_000_000},
          {score: 1, ts: 2_000_000}, // Included since exactly 1s later.
        ];
        const trace = makeTrace(shiftEvents);
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toMatchObject({
          cumulativeLayoutShift: 2,
          cumulativeLayoutShiftMainFrame: 2,
          impactByNodeId: new Map(),
        });
      });

      it('only counts gaps > 1s (multiple frames)', async () => {
        const shiftEvents = [
          {score: 1, ts: 1_000_000},
          {score: 1, ts: 2_000_000, is_main_frame: false}, // Included since exactly 1s later.
        ];
        const trace = makeTrace(shiftEvents);
        const result = await CumulativeLayoutShift.request(trace, context);
        expect(result).toMatchObject({
          cumulativeLayoutShift: 2,
          cumulativeLayoutShiftMainFrame: 1,
          impactByNodeId: new Map(),
        });
      });
    });
  });

  describe('getImpactByNodeId', () => {
    /** @typedef {LH.Util.FirstParamType<typeof CumulativeLayoutShift.getImpactByNodeId>[number]} LayoutShiftEvent */
    /**
     * @param {Omit<LayoutShiftEvent, 'event'>} partial
     * @return {LayoutShiftEvent}
     */
    function mockShiftEvent(partial) {
      return {
        ...partial,
        event: {
          name: 'LayoutShift',
          cat: 'loading',
          ph: 'I',
          pid: 1111,
          tid: 222,
          ts: partial.ts,
          dur: 0,
          args: {},
        },
      };
    }

    it('combines scores for the same nodeId across multiple shift events', () => {
      const layoutShiftEvents = [
        mockShiftEvent({
          ts: 1_000_000,
          isMainFrame: true,
          weightedScore: 1,
          impactedNodes: [
            {
              new_rect: [0, 0, 200, 200],
              node_id: 60,
              old_rect: [0, 0, 200, 100],
            },
            {
              new_rect: [0, 300, 200, 200],
              node_id: 25,
              old_rect: [0, 100, 200, 100],
            },
          ],
        }),
        mockShiftEvent({
          ts: 2_000_000,
          isMainFrame: true,
          weightedScore: 0.3,
          impactedNodes: [
            {
              new_rect: [0, 100, 200, 200],
              node_id: 60,
              old_rect: [0, 0, 200, 200],
            },
          ],
        }),
      ];

      const impactByNodeId = CumulativeLayoutShift.getImpactByNodeId(layoutShiftEvents);
      expect(Array.from(impactByNodeId.entries())).toEqual([
        [60, 0.7],
        [25, 0.6],
      ]);
    });

    it('ignores events with no impacted nodes', () => {
      const layoutShiftEvents = [
        mockShiftEvent({
          ts: 1_000_000,
          isMainFrame: true,
          weightedScore: 1,
          impactedNodes: [
            {
              new_rect: [0, 0, 200, 200],
              node_id: 60,
              old_rect: [0, 0, 200, 100],
            },
            {
              new_rect: [0, 300, 200, 200],
              node_id: 25,
              old_rect: [0, 100, 200, 100],
            },
          ],
        }),
        mockShiftEvent({
          ts: 2_000_000,
          isMainFrame: true,
          weightedScore: 0.3,
        }),
      ];

      const impactByNodeId = CumulativeLayoutShift.getImpactByNodeId(layoutShiftEvents);
      expect(Array.from(impactByNodeId.entries())).toEqual([
        [60, 0.4],
        [25, 0.6],
      ]);
    });

    it('ignores malformed impacted nodes', () => {
      const layoutShiftEvents = [
        mockShiftEvent({
          ts: 1_000_000,
          isMainFrame: true,
          weightedScore: 1,
          impactedNodes: [
            {
              // Malformed, no old_rect
              // Entire weightedScore is therefore attributed to node_id 25
              new_rect: [0, 0, 200, 200],
              node_id: 60,
            },
            {
              new_rect: [0, 300, 200, 200],
              node_id: 25,
              old_rect: [0, 100, 200, 100],
            },
          ],
        }),
        mockShiftEvent({
          ts: 2_000_000,
          isMainFrame: true,
          weightedScore: 0.3,
          impactedNodes: [
            {
              new_rect: [0, 100, 200, 200],
              node_id: 60,
              old_rect: [0, 0, 200, 200],
            },
          ],
        }),
      ];

      const impactByNodeId = CumulativeLayoutShift.getImpactByNodeId(layoutShiftEvents);
      expect(Array.from(impactByNodeId.entries())).toEqual([
        [25, 1],
        [60, 0.3],
      ]);
    });
  });
});
