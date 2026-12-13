import {describe,expect,it} from 'vitest';
import {classifyLateOccurrenceWindow,MAX_LATE_POLICY_WINDOW_SIZE} from '../../src/server/routines/late-occurrence-policy';

const instant=(suffix:string)=>'2026-12-13T15:'+suffix+'Z';
const occurrence=(suffix:string,timeIdentity=instant(suffix))=>({scheduledFor:instant(suffix),timeIdentity});
const after=instant('38:00.000'),now=instant('42:00.000');
const a=occurrence('40:59.999'),b=occurrence('41:00.000'),c=occurrence('41:01.000'),d=occurrence('42:00.000');

describe('late occurrence classifier',()=>{
  it('uses nominal UTC times and includes the exact lateness threshold and now',()=>{
    const result=classifyLateOccurrenceWindow({after,now,occurrences:[a,b,d],policy:{kind:'SKIP',maxLatenessSeconds:60}});
    expect(result).toEqual([
      {...a,disposition:'SKIPPED_LATE'},{...b,disposition:'ELIGIBLE'},{...d,disposition:'ELIGIBLE'},
    ]);
  });
  it('deterministically caps eligibility oldest first, separately recording late and excess slots',()=>{
    const input={after,now,occurrences:[a,b,c,d],policy:{kind:'CATCH_UP_BOUNDED',maxLatenessSeconds:60,maxCatchUp:2} as const};
    expect(classifyLateOccurrenceWindow(input)).toEqual([
      {...a,disposition:'SKIPPED_LATE'},{...b,disposition:'ELIGIBLE'},{...c,disposition:'ELIGIBLE'},{...d,disposition:'SKIPPED_LIMIT'},
    ]);
    expect(classifyLateOccurrenceWindow(input)).toEqual(classifyLateOccurrenceWindow(input));
  });
  it('fails closed on duplicate identities, unsorted or future instants, and exclusive lower boundary',()=>{
    const input={after,now,policy:{kind:'SKIP',maxLatenessSeconds:60} as const};
    for(const occurrences of [[b,{...c,timeIdentity:b.timeIdentity}],[c,b],[occurrence('42:00.001')],[occurrence('38:00.000')]]){
      expect(()=>classifyLateOccurrenceWindow({...input,occurrences})).toThrow(RangeError);
    }
  });
  it('rejects unsupported implicit limits or oversized input and handles an empty complete window',()=>{
    const input={after,now,occurrences:[]};
    expect(classifyLateOccurrenceWindow({...input,policy:{kind:'SKIP',maxLatenessSeconds:0}})).toEqual([]);
    expect(()=>classifyLateOccurrenceWindow({...input,policy:{kind:'SKIP',maxLatenessSeconds:-1}})).toThrow(RangeError);
    expect(()=>classifyLateOccurrenceWindow({...input,policy:{kind:'CATCH_UP_BOUNDED',maxLatenessSeconds:60,maxCatchUp:0}})).toThrow(RangeError);
    expect(()=>classifyLateOccurrenceWindow({...input,occurrences:Array(MAX_LATE_POLICY_WINDOW_SIZE+1).fill(a),
      policy:{kind:'SKIP',maxLatenessSeconds:60}})).toThrow(RangeError);
  });
});
