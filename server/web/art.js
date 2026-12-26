// The browser owns image decoding, Canvas rasterization and JPEG encoding.
// Blood supplies the palette, geometry, grain and fallback typography.
const prints=[];
export function withBytes(core,bytes,run) {
  const size=Math.max(1,bytes.length),p=core.blood_alloc(size,16);
  if (!p) throw Error("Image allocation failed");
  try {
    new Uint8Array(core.memory.buffer,p,size).set(bytes);
    return run(p,bytes.length);
  } finally {core.blood_free(p,size);}
}

function paint(c,words,index) {
  const colors=Array.from(words.subarray(0,6),n=>"#"+n.toString(16).padStart(6,"0"));
  const [ink,shade,,paper,,glow]=colors;
  function gradient(y,end,from,to) {
    const fill=c.createLinearGradient(0,y,0,end);
    fill.addColorStop(0,from);fill.addColorStop(1,to);
    return fill;
  }
  colors.push(gradient(0,565,index===2?shade:glow,paper),gradient(565,900,shade,ink),
    paper+"9a",paper+"60",paper+"55");
  for (let i=7;i<words.length;) {
    const shape=words[i++],color=colors[words[i++]];
    if (shape===3) {
      c.beginPath();c.moveTo(0,900);
      for (let x=0;x<=900;x++) c.lineTo(x,words[i++]);
      c.lineTo(900,900);c.fillStyle=color;c.fill();
      continue;
    }
    const x=words[i++],y=words[i++],r=words[i++];
    if (!shape) {
      const height=words[i++];
      c.globalAlpha=words[i++];c.fillStyle=color;c.fillRect(x,y,r,height);c.globalAlpha=1;
      continue;
    }
    c.beginPath();
    if (shape===4) {
      const h=words[i++];
      c.moveTo(x,y);c.lineTo(x+r,y+h*.1);c.lineTo(x,y+h*.065);
    } else if (shape===5) {
      c.lineWidth=4;c.moveTo(x-r,y-r*.32);
      c.quadraticCurveTo(x-r*.25,y-r*.35,x,y+r*.27);
      c.quadraticCurveTo(x+r*.21,y-r*.27,x+r,y-r*.6);
    } else c.arc(x,y,r,0,Math.PI*2);
    if (shape===2 || shape===5) {c.strokeStyle=color;c.stroke();}
    else {c.fillStyle=color;c.fill();}
  }
}

export function cover(core,track) {
  if (track.artwork) return track.artwork;
  const index=track.print;
  if (prints[index]) return prints[index];
  const canvas=document.createElement("canvas");
  canvas.width=canvas.height=900;
  const c=canvas.getContext("2d");
  const count=core.bl_print_size(),size=count*8,p=core.blood_alloc(size,16);
  if (!p) throw Error("Print allocation failed");
  try {
    if (core.bl_print(index,p,count)!==count) throw Error("Invalid print");
    const words=new Float64Array(core.memory.buffer,p,count);
    paint(c,words,index);
    // Reuse the display list buffer for scan lines instead of allocating
    // another multi-megabyte copy of the complete image in Wasm.
    const pixels=c.getImageData(0,0,900,900);
    let seed=words[6];
    for (let i=0;i<pixels.data.length;i+=size) {
      const chunk=pixels.data.subarray(i,i+size);
      new Uint8Array(core.memory.buffer,p,chunk.length).set(chunk);
      seed=core.bl_grain(seed,p,chunk.length);
      chunk.set(new Uint8Array(core.memory.buffer,p,chunk.length));
    }
    c.putImageData(pixels,0,0);
    return prints[index]=canvas.toDataURL("image/jpeg",.92);
  } finally {core.blood_free(p,size);}
}
