import {expect,it} from 'vitest';
import {projectLocalWallTime} from '../../src/server/routines/local-wall-time';
import {nextUtcRoutineOccurrence} from '../../src/server/routines/schedule-calculator';
import {sameScheduledSlot} from '../../src/server/routines/scheduled-slot-identity';

it('finds an overlapping UTC and civil projection after a schedule revision',()=>{
 const civil=projectLocalWallTime({
  intendedLocalTime:'2028-02-29T09:00',timezone:'America/New_York',
  dstGapPolicy:'SKIP',dstFoldPolicy:'EARLIEST',
 });
 const utc=nextUtcRoutineOccurrence({schemaVersion:1,kind:'ONCE',timezone:'UTC',startAt:'2028-02-29T14:00:00.000Z'},null);
 expect(civil).not.toBeNull();
 expect(utc).not.toBeNull();
 if(!civil||!utc) throw Error('fixture did not project');
 expect(civil.timeIdentity).not.toBe(utc.timeIdentity);
 expect(sameScheduledSlot(civil,utc)).toBe(true);
 expect(sameScheduledSlot(utc,civil)).toBe(true);
});

it('preserves the intended civil identity independently of UTC offsets',()=>{
 const identity='civil:America/New_York:2026-11-01T01:30';
 const first={scheduledFor:'2026-11-01T05:30:00.000Z',timeIdentity:identity};
 expect(sameScheduledSlot(first,{scheduledFor:'2026-11-01T06:30:00.000Z',timeIdentity:identity})).toBe(true);
 expect(sameScheduledSlot(first,{scheduledFor:'2026-11-02T06:30:00.000Z',timeIdentity:'civil:America/New_York:2026-11-02T01:30'})).toBe(false);
 expect(()=>sameScheduledSlot(first,{...first,timeIdentity:'legacy'})).toThrow('INVALID_SCHEDULED_SLOT_IDENTITY');
 expect(()=>sameScheduledSlot(first,{...first,scheduledFor:'2026-02-30T06:30:00.000Z'})).toThrow('INVALID_SCHEDULED_SLOT_INSTANT');
});
