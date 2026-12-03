
import { parseRaster } from '../src/raster.js';

export function canopy(width=23,height=17,depth=10,strip=true) {
  const max=(1<<depth)-1;
  const pixels=Array.from({length:width*height},(_,i)=>{
    const x=i%width;
    const y=Math.floor(i/width);
    if(strip && (y===7 && x>=3 && x<width-1 || (x===2 && y%3===1))) {
      return null;
    }
    const branch=Math.abs(y-2-Math.floor(x/3))<=1 ? max*.32 : 0;
    const detail=(x*13+y*7+x*y*11)%97;
    return Math.max(0,Math.min(max,Math.round(max*.17+branch+detail)));
  });
  return parseRaster({width,height,depth,pixels,regions:[
    {id:'edge',x:1,y:1,width:Math.min(width-1,7),height:Math.min(height-1,7),weight:6},
    {id:'canopy',x:width-2,y:height-2,width:2,height:2,weight:2},
  ]});
}
