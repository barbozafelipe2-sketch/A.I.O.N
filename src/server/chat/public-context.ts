const zones:Record<string,string>={
  miami:"America/New_York",aventura:"America/New_York","sunny isles":"America/New_York",
  "new york":"America/New_York","nova york":"America/New_York",orlando:"America/New_York",
  "los angeles":"America/Los_Angeles",chicago:"America/Chicago",denver:"America/Denver",
  "rio de janeiro":"America/Sao_Paulo","sao paulo":"America/Sao_Paulo",brasilia:"America/Sao_Paulo",
  lisboa:"Europe/Lisbon",londres:"Europe/London",madrid:"Europe/Madrid",paris:"Europe/Paris",
};
function fold(s:string){return s.normalize("NFKD").replace(/\p{M}/gu,"").toLowerCase();}
// Include IANA city names supplied by the host ICU data, preserving local aliases above.
const byCity=new Map<string,string>();
for(const zone of Intl.supportedValuesOf("timeZone")){
  const city=fold(zone.split("/").at(-1)!.replaceAll("_"," "));
  if(!/^[a-z -]{4,}$/.test(city)||city in zones)continue;
  byCity.set(city,byCity.has(city)?"":zone);
}
export function localClock(query:string,now=new Date()){
  const names=Object.keys(zones).filter(city=>new RegExp("\\b"+city+"\\b").test(fold(query)));
  const unique=new Set(names.map(city=>zones[city]!));
  if(!unique.size){
    const s=fold(query);
    for(const [city,zone] of byCity)if(zone&&new RegExp("\\b"+city+"\\b").test(s))unique.add(zone);
  }
  const timeZone=unique.size===1?[...unique][0]!:"UTC";
  const local=new Intl.DateTimeFormat("en-GB",{timeZone,weekday:"long",year:"numeric",month:"2-digit",day:"2-digit",
    hour:"2-digit",minute:"2-digit",hourCycle:"h23",timeZoneName:"longOffset"}).format(now);
  return timeZone+" "+local;
}
export function unsafeLookup(raw:string){
  return /["“”«»‘’\x60]|(?:^|\s)'[^']+'|^\s*>|\b(?:exemplo|example|ejemplo|traduza|translate|traduz|reescreva|simule|nao (?:pesquise|busque|abra|acesse)|do not|don't|sem pesquisar|endereco|address|rua|avenida|street|phone|telefone|cartao|conta|cliente|paciente|nome completo|dados pessoais|passaporte|placa|diagnostico|pacientes|celular|banco de dados|cartao de credito|gps|latitude|longitude|perto de mim|near me|minha localizacao)\b|[-+]?\d{1,3}\.\d+\s*[, ]\s*[-+]?\d{1,3}\.\d+/iu.test(fold(raw));
}
