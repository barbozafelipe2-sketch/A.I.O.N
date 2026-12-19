const paths={
 back:"M20 12H4m7-7-7 7 7 7",
 search:"M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6",
 down:"M7 10l5 5 5-5",plus:"M12 4v16M4 12h16",
 photo:"M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 17l6-6 5 5 3-3 4 4M15 8h.2",
 bolt:"M14 2 4 14h7l-1 8 10-12h-7z",
 chart:"M4 20v-4m5 4v-8m5 8V8m5 12V3",
 idea:"M9 18h6m-5 3h4M9 15c0-2-3-2-3-6a6 6 0 0 1 12 0c0 4-3 4-3 6M2 9h1m18 0h1M4 2l1 1m14 0 1-1",
 more:"M4 12h.4m7.4 0h.4m7.4 0h.4",
 download:"M12 3v12m-5-5 5 5 5-5M3 16v4h18v-4",
 done:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 12l3 3 6-7",
 chat:"M5 4h14q3 0 3 3v8q0 3-3 3H9l-5 4v-4q-2 0-2-3V7q0-3 3-3Z",
 missions:"M20 9a9 9 0 1 1-5-5M16 11a4.5 4.5 0 1 1-3-3M12 12l9-10m-4 4V2m0 4h5",
 routines:"M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM7 2v6m10-6v6M3 10h18M7 14h1m4 0h1m4 0h1M7 17h1m4 0h1",
 projects:"M2 7q0-2 2-2h5l2.5 2.5H20q2 0 2 2V18q0 2-2 2H4q-2 0-2-2Z",
 library:"M4 4v16M9 4v16M14 4l6 16",
 memory:"M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
 settings:"M9 4l1-2h4l1 2 2 1 3-1 2 4-2 2v4l2 2-2 4-3-1-2 1-1 2h-4l-1-2-2-1-3 1-2-4 2-2v-4L2 8l2-4 3 1zM16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
 help:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 5 2l-2 2v1m0 3v.2",
 alerts:"M3 18h18c-5-4 0-12-8-14V2h-2v2C3 6 8 14 3 18M10 21q2 3 4 0",
 mic:"M8 6a4 4 0 0 1 8 0v6a4 4 0 0 1-8 0zM4 11a8 8 0 0 0 16 0M12 19v4",
 clip:"M20 12l-8 8A6 6 0 0 1 3.5 11.5l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3L15 6",
 send:"M12 20V4m-7 7 7-7 7 7",menu:"M4 6h16M4 12h16M4 18h12",
 sound:"M3 9h4l5-5v16l-5-5H3zM16 8q4 4 0 8M19 4q7 8 0 16"
};
export function Icon({name}:{name:keyof typeof paths}){
 return <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name==="more"?4:1.65} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]}/></svg>
}
export function Mark(){
 return <svg aria-hidden="true" className="mark" viewBox="0 0 64 56"><defs><linearGradient id="ice" x2="0" y2="1"><stop stopColor="white"/><stop offset=".6" stopColor="#54ffff"/><stop offset="1" stopColor="#008aff"/></linearGradient></defs><path fill="url(#ice)" d="M1 54 29 4Q32 0 35 4L63 54H52L32 19 12 54ZM19 51 24 42H40L45 51Z"/></svg>
}
export function Avatar({name}:{name?:string}){
 return name?<span aria-hidden className="face">{name.slice(0,1).toUpperCase()}</span>:<span aria-hidden className="bot"><i/></span>
}
