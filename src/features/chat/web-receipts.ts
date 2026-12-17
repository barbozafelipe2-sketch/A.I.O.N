// Only receipt lookups belong here. The original submission stays in the composer.
export function watchWebReceipts(read:()=>Promise<void>,visible:()=>boolean,
  schedule:(run:()=>void,delay:number)=>()=>void){
  let stopped=false,attempt=0;
  let cancel:()=>void=()=>{};
  function arm(){
    if(stopped||attempt>=8)return;
    cancel=schedule(()=>{void tick();},Math.min(30000,3000*2**attempt));
  }
  async function tick(){
    if(stopped)return;
    if(visible()){
      attempt++;
      try{await read();}catch{/* A failed lookup never authorizes a new submission. */}
    }
    arm();
  }
  arm();
  return ()=>{stopped=true;cancel();};
}
