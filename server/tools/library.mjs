import {readFile, readdir, realpath} from "node:fs/promises";
import {dirname, extname, resolve} from "node:path";

async function walk(dir, paths) {
  const entries = await readdir(dir,{withFileTypes:true});
  for (const entry of entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
    const path = resolve(dir,entry.name);
    if (entry.isDirectory()) await walk(path,paths);
    else if (entry.isFile() && /\.mp3$/i.test(entry.name)) paths.push(path);
  }
}

async function playlist(path) {
  const lines = (await readFile(path,"utf8")).split(/\r\n?|\n/).map(s=>s.trim()).filter(Boolean);
  let names;
  switch (extname(path).toLowerCase()) {
    case ".m3u": case ".m3u8":
      if (lines.some(s=>/^#EXT-X-/i.test(s))) throw Error(`${path}: HLS is unsupported`);
      names = lines.filter(s=>!s.startsWith("#"));
      break;
    case ".pls": {
      const entries = new Map();
      for (const line of lines) {
        const m = /^File(\d+)\s*=\s*(.+)$/i.exec(line);
        if (!m) continue;
        const index = Number(m[1]);
        if (!index || entries.has(index)) throw Error(`${path}: invalid PLS index`);
        entries.set(index,m[2]);
      }
      names = [...entries].sort(([a],[b])=>a-b).map(([,name])=>name);
      break;
    }
    default: throw Error(`${path}: expected M3U, M3U8 or PLS`);
  }
  return names.map(name=>{
    if (/^[a-z][\w+.-]*:|^[/\\]{2}/i.test(name) || !/\.mp3$/i.test(name))
      throw Error(`${path}: playlists accept only local MP3 paths`);
    return resolve(dirname(path),name);
  });
}

export async function pathsFor({files=[], directory, playlist:list}) {
  if ([files.length,directory,list].filter(Boolean).length>1) throw Error("Choose one source per station");
  const paths = list ? await playlist(list) : [...files];
  if (directory) await walk(directory,paths);
  const result = [];
  for (const path of paths) result.push(await realpath(path));
  return result;
}

export async function picture(path) {
  const type = {".jpeg":"image/jpeg",".jpg":"image/jpeg",".png":"image/png",".webp":"image/webp"}[extname(path).toLowerCase()];
  if (!type) throw Error(`${path}: unsupported artwork format`);
  return {format:type,data:await readFile(path)};
}

export async function adjacent(path) {
  for (const name of ["cover.jpg","folder.jpg","cover.png","folder.png","cover.webp"]) {
    try { return await picture(resolve(dirname(path),name)); }
    catch (e) { if (e.code!=="ENOENT") throw e; }
  }
}
