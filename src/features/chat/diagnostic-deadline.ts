/** A timed-out probe is not service failure proof. End the UI wait even
 * when a transport ignores its signal, and cancel it when possible. */
export function diagnosticDeadline<T>(run:(signal:AbortSignal)=>Promise<T>,parent:AbortSignal,timeoutMs=4000):Promise<T>{
  if(parent.aborted)return Promise.reject(Error("DIAGNOSTIC_CANCELLED"));
  const controller=new AbortController();
  return new Promise<T>((resolve,reject)=>{
    let done=false;
    const finish=(result:{ok:true;value:T}|{ok:false;error:unknown})=>{
      if(done)return;
      done=true;clearTimeout(timer);parent.removeEventListener("abort",cancel);
      if(result.ok)resolve(result.value);else reject(result.error);
    };
    const cancel=()=>{finish({ok:false,error:Error("DIAGNOSTIC_CANCELLED")});controller.abort();};
    const timer=setTimeout(()=>{finish({ok:false,error:Error("DIAGNOSTIC_TIMEOUT")});controller.abort();},timeoutMs);
    parent.addEventListener("abort",cancel,{once:true});
    void Promise.resolve().then(()=>{if(controller.signal.aborted)throw Error("DIAGNOSTIC_CANCELLED");return run(controller.signal);})
      .then(value=>finish({ok:true,value}),error=>finish({ok:false,error}));
  });
}
