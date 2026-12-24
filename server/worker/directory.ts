import {now, type Station} from "./station";
import html from "../web/index.html";

const escape=(s:string)=>s.replaceAll("&","&amp;").replaceAll("<","&lt;")
  .replaceAll(">","&gt;").replaceAll('"',"&quot;");

// Use the same authorized list and station clock as the JSON endpoints.
// Only display fields go into the page; the artwork endpoint checks access again.
export function listenerPage(stations:Station[],signIn:boolean,player=false) {
  const tick=now();
  const cards=stations.map(s=>{
    const {id,name,stream,brp}=s.info();
    const play=s.period && tick>=s.plan.epoch?s.describe(tick,s.at(tick),false):null;
    const track=play?.track;
    const title=track?.title??"Offline",artist=track?.artist??"";
    const label=track?.album || track?.title || name;
    const delay=play && s.health==="healthy" && !("peaks" in play.track && !play.track.artwork)
      ?Math.ceil((play.end-tick)/48)+100:0;
    let hash=0;
    for (const ch of label) hash=(hash*31+ch.codePointAt(0)!)>>>0;
    const image=track?.artwork?`<img alt=""${player?' loading="lazy"':""} src="${escape(track.artwork)}">`:
      `<img alt="" hidden><div class="print${label.length>24?" dense":""}"><strong>${escape(label)}</strong>`+
      `<small>${escape(track?artist:"Offline")}</small></div>`;
    return `<a href="/play/${escape(id)}" data-stream="${escape(stream)}"${brp?" data-brp":""} `+
      `data-refresh="${delay}" data-album="${escape(track?.album??"")}">`+
      `<div class="sleeve" data-tone="${hash%8}">${image}</div><b>${escape(name)}</b>`+
      `<span>${escape(title)}</span><small>${escape(artist)}</small></a>`;
  }).join("");
  return (player?html:html.replace("Bloodlet · Radio","Stations · Bloodlet"))
    .replace("<!--account-->",signIn?'<a href="/login">Sign in</a>':"")
    .replace("<!--directory-->",()=>`<section id="directory"${player?" hidden":""}><h1>Stations</h1><div id="stations">${
      cards || "No listed stations are available for this account."}</div></section>`);
}
