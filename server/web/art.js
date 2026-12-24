// Original screen-print landscapes for the generated recordings and missing covers.
const prints = [];
export function cover(track) {
  if (track.artwork) return track.artwork;
  const demo = ["Glass Tide","Red Shift","Slow Orbit","Sunbreak","First Light"].indexOf(track.title);
  const index = demo<0 ? track.index%3 : demo;
  if (prints[index]) return prints[index];
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 900;
  const c = canvas.getContext("2d");
  let seed = 77+index*110;
  const random = () => (seed=(1664525*seed+1013904223)>>>0)/4294967296;
  const [ink,shade,mist,paper,sun,glow] = [
    ["#101e2b","#244457","#67999a","#ffd7a3","#ff5137","#fa9a63"],
    ["#241728","#532945","#b75350","#f69970","#ffe9ac","#f75a3d"],
    ["#0f1a31","#29385b","#736699","#dfb6bf","#fff0d6","#b283af"],
    ["#142621","#245a4f","#75a797","#ffe6ad","#ffc346","#5faaa8"],
    ["#242134","#52455e","#b37873","#ffdcab","#ff7b55","#8999af"],
  ][index];
  const gradient = (a,b,top,bottom) => {
    const fill = c.createLinearGradient(0,a,0,b);
    fill.addColorStop(0,top); fill.addColorStop(1,bottom);
    return fill;
  };
  const disc = (x,y,r,color) => {
    c.beginPath(); c.arc(x,y,r,0,Math.PI*2); c.fillStyle=color; c.fill();
  };
  const x = [530,350,460,522,595][index], y = [355,426,258,379,310][index], r = [254,310,167,210,182][index];
  c.fillStyle=gradient(0,565,index===2?shade:glow,paper);
  c.fillRect(0,0,900,900);
  for(let i=0;i<240;i++) disc(random()*900,random()*400,random()*1.8,paper+"9a");
  for(let radius=r+12;radius<r+110;radius+=10){
    c.beginPath(); c.arc(x,y,radius,0,Math.PI*2); c.strokeStyle=paper+"60"; c.stroke();
  }
  disc(x,y,r,sun);
  for(let i=0;i<120;i++){
    const sx=random()*1140-120, sy=265+random()*260;
    c.fillStyle=paper+"55";
    c.fillRect(sx,sy,random()*210,.5+random()*2);
  }
  // Broken ridgelines: alternate two headlands and leave a channel for the light.
  const ridge = (profile,color,jagged) => {
    c.beginPath(); c.moveTo(0,900);
    let n=1, drift=0;
    for(let i=0;i<=900;i++){
      if(i>profile[n][0]) n++;
      const [x0,y0]=profile[n-1], [x1,y1]=profile[n];
      drift=.92*drift+(random()-.5)*jagged;
      c.lineTo(i,y0+(i-x0)/(x1-x0)*(y1-y0)+drift);
    }
    c.lineTo(900,900); c.fillStyle=color; c.fill();
  };
  ridge([[0,310],[115,400],[252,310],[412,460],[503,430],[610,490],[794,370],[900,390]],mist,3);
  ridge([[0,245],[130,310],[230,430],[330,453],[462,531],[590,555],[824,396],[900,350]],shade,3);
  ridge([[0,354],[135,404],[230,490],[294,495],[440,561],[565,574],[690,527],[800,506],[900,452]],ink,2);
  c.fillStyle=gradient(565,900,shade,ink); c.fillRect(0,565,900,335);
  for(let i=0;i<3000;i++){
    const h=random(), sx=random()*940-40, sy=565+335*h;
    const length=random()*(18+h*72)+2;
    const reflection=Math.abs(sx-x+length/2)<(random()+.25)*(80+h*110);
    c.fillStyle=reflection?(random()<.45?sun:paper):(random()<.7?ink:mist);
    c.globalAlpha=reflection?.8:.45;
    c.fillRect(sx,sy,length,.7+random()*(h*4+1));
  }
  c.globalAlpha=1;
  ridge([[0,580],[130,684],[195,738],[275,775],[360,900],[620,920],[818,744],[900,713]],ink,4);
  // Coastal pines in silhouette.
  const pine = (px,py,h) => {
    c.fillStyle=ink; c.fillRect(px-h*.013,py-h,h*.026,h);
    for(let j=0;j<90;j++){
      const v=random()*.86, ay=py-h+h*v, dx=(random()<.5?-1:1)*h*(v+.08)*(.07+random()*.15);
      c.beginPath(); c.moveTo(px,ay); c.lineTo(px+dx,ay+h*.1); c.lineTo(px,ay+h*.065); c.fill();
    }
  };
  for(let i=0;i<90;i++) {
    const px=random()*310;
    pine(px,628+px*.8,(1-px/330)*(40+random()*280));
    pine(900-px*.65,760+px*.6,(1-px/330)*(30+random()*175));
  }
  c.strokeStyle=ink; c.lineWidth=4;
  for (const [bx,by,w] of [[225,210,29],[294,182,20],[330,217,14],[175,172,11],[264,245,13]]) {
    c.beginPath(); c.moveTo(bx-w,by-w*.32);
    c.quadraticCurveTo(bx-w*.25,by-w*.35,bx,by+w*.27);
    c.quadraticCurveTo(bx+w*.21,by-w*.27,bx+w,by-w*.6); c.stroke();
  }
  const pixels=c.getImageData(0,0,900,900);
  for(let i=0;i<pixels.data.length;i+=4){
    const grain=(random()+random()-1)*31;
    for(let j=0;j<3;j++) pixels.data[i+j]+=grain;
  }
  c.putImageData(pixels,0,0);
  return prints[index]=canvas.toDataURL("image/jpeg",.92);
}
