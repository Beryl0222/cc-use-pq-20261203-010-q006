
import { guard, type Priority, type Raster, type Rect, rect } from '../raster.js';

type Region=Rect & {name:string};
class ErrorStats {
  paired=0;
  absent=0;
  unexpected=0;
  squared=0;
  absolute=0;
  sum=0;
  peak=0;
  equal=0;

  add(first:Raster,second:Raster,i:number):void {
    if(!first.valid[i] || !second.valid[i]) {
      this.absent+=Number(Boolean(first.valid[i]));
      this.unexpected+=Number(Boolean(second.valid[i]));
      return;
    }
    const delta=second.pixels[i]-first.pixels[i];
    const amount=Math.abs(delta);
    this.paired++;
    this.sum+=delta;
    this.equal+=Number(delta===0);
    this.absolute+=amount;
    this.squared+=delta*delta;
    this.peak=Math.max(this.peak,amount);
  }

  summary(max:number) {
    const rmse=this.paired?Math.sqrt(this.squared/this.paired):null;
    return {
      paired:this.paired,
      absent:this.absent,
      unexpected:this.unexpected,
      exact:this.equal,
      maxError:this.paired?this.peak:null,
      averageError:this.paired?this.sum/this.paired:null,
      meanAbsoluteError:this.paired?this.absolute/this.paired:null,
      rootMeanSquaredError:rmse,
      psnrDb:rmse===null || rmse===0?null:20*Math.log10(max/rmse),
    };
  }
}

class Edges {
  count=0;
  horizontal=0;
  vertical=0;
  sourceEnergy=0;
  observedEnergy=0;
  absError=0;
  reversed=0;

  add(first:Raster,second:Raster,i:number,neighbor:number,down:boolean):void {
    if(!(first.valid[i] && first.valid[neighbor] && second.valid[i] && second.valid[neighbor])) {
      return;
    }
    const source=first.pixels[neighbor]-first.pixels[i];
    const observed=second.pixels[neighbor]-second.pixels[i];
    this.count++;
    this.vertical+=Number(down);
    this.horizontal+=Number(!down);
    this.sourceEnergy+=source*source;
    this.observedEnergy+=observed*observed;
    this.absError+=Math.abs(source-observed);
    this.reversed+=Number(source*observed<0);
  }

  summary() {
    return {
      compared:this.count,
      horizontal:this.horizontal,
      vertical:this.vertical,
      meanGradientError:this.count?this.absError/this.count:null,
      gradientEnergyRatio:this.sourceEnergy?this.observedEnergy/this.sourceEnergy:null,
      reversed:this.reversed,
    };
  }
}

function counts(first:Raster,second:Raster,area:Region) {
  const stats=new ErrorStats();
  const edges=new Edges();
  const endX=area.x+area.width;
  const endY=area.y+area.height;
  for(let y=area.y;y<endY;y++) {
    for(let x=area.x;x<endX;x++) {
      const index=y*first.width+x;
      stats.add(first,second,index);
      if(x+1<endX) {
        edges.add(first,second,index,index+1,false);
      }
      if(y+1<endY) {
        edges.add(first,second,index,index+first.width,true);
      }
    }
  }
  return {name:area.name,area:{x:area.x,y:area.y,width:area.width,height:area.height},
    pixels:stats.summary((1<<first.depth)-1),edges:edges.summary()};
}

export function compare(first:Raster,second:Raster,regions:Priority[]=first.regions) {
  guard(first.width===second.width && first.height===second.height && first.depth===second.depth,
    '只能比较使用同样尺寸和精度的图像');
  const full=counts(first,second,{x:0,y:0,width:first.width,height:first.height,name:'frame'});
  const areas=regions.map(area=>counts(first,second,{...rect(area,first.width,first.height),name:area.id}));
  return {width:first.width,height:first.height,depth:first.depth,full,regions:areas};
}
