import { guard, integer, tag, type Raster } from '../raster.js';
import { maxArchiveBytes, readProfile } from '../codec/archive.js';
import { decode } from '../codec/decode.js';
import { encode } from '../codec/schedule.js';
import { compare } from './quality.js';
import { evidenceTable, support, type Calibration, type CalibrationRef, type Support } from './calibration.js';

interface Limits {
  meanAbsoluteError:number;
  maxRegionError:number;
  gradientError:number;
}
interface NamedProfile {
  name:string;
  levels:number;
  block:number;
}

export interface Trial {
  name:string;
  actualBytes:number;
  packetCount:number;
  lossless:boolean;
  passes:boolean;
  reasons:string[];
  weightedLoss:number|null;
  comparison:ReturnType<typeof compare>;
  support?:{full:Support;regions:({id:string}&Support)[]};
}

const measure=['meanAbsoluteError','maxRegionError','gradientError'] as const;

function limits(raw:Partial<Limits>):Limits {
  const result={meanAbsoluteError:4,maxRegionError:12,gradientError:8,...raw};
  for(const field of measure) {
    const value=result[field];
    guard(typeof value==='number' && Number.isFinite(value) && value>=0,'误差上限无效 '+field);
  }
  return result;
}

function grade(raster:Raster,profile:NamedProfile,budget:number,bounds:Limits,
  calibration:Calibration|null):Trial {
  const content=encode(raster,profile,budget);
  const recovered=decode(content.bytes);
  const comparison=compare(raster,recovered.raster);
  const whole=comparison.full.pixels;
  const problems:string[]=[];
  if(whole.paired===0) {
    problems.push('没有可核对的观测');
  }
  if(whole.absent!==0 || whole.unexpected!==0) {
    problems.push('有效像素不一致');
  }
  if(whole.meanAbsoluteError!==null && whole.meanAbsoluteError>bounds.meanAbsoluteError) {
    problems.push('整幅平均误差超过约定');
  }
  if((comparison.full.edges.meanGradientError??0)>bounds.gradientError) {
    problems.push('相邻像素差超出容差');
  }
  let weighted=whole.meanAbsoluteError??0;
  let supportInfo:Trial['support'];
  if(calibration) {
    const table=evidenceTable(calibration);
    const full=support(recovered.raster,table);
    const regions=comparison.regions.map((area,i)=>{
      const space=raster.regions[i];
      return {id:space.id,...support(recovered.raster,table,space)};
    });
    supportInfo={full,regions};
  }
  for(const [i,area] of comparison.regions.entries()) {
    const space=raster.regions[i];
    if(area.pixels.paired===0) {
      problems.push('重点区域缺少原始观测 '+space.id);
      continue;
    }
    if(area.pixels.maxError!>bounds.maxRegionError) {
      problems.push('重点区域最大误差超限 '+space.id);
    }
    if(supportInfo) {
      const local=supportInfo.regions[i];
      const unsupported=local.pixels-local.measured;
      if(unsupported>0) {
        problems.push('重点区域标定支持不足 '+space.id+' '+local.measured+'/'+local.pixels);
      }
      // Unsupported pixels are charged at the agreed region tolerance, so a
      // trial can never look better by leaving difficult points unmeasured.
      const penalized=(area.pixels.meanAbsoluteError!*area.pixels.paired+
        unsupported*bounds.maxRegionError)/local.pixels;
      weighted+=space.weight*penalized;
    } else {
      weighted+=space.weight*area.pixels.meanAbsoluteError!;
    }
  }
  return {name:profile.name,actualBytes:content.bytes.length,packetCount:content.packetCount,
    lossless:content.full,passes:!problems.length,reasons:problems,
    weightedLoss:whole.paired?weighted:null,comparison,
    ...(supportInfo?{support:supportInfo}:{})};
}

export function choose(raster:Raster,profiles:NamedProfile[],budget:number,maximum:Partial<Limits>={},
  calibration:Calibration|null=null) {
  guard(profiles.length>0 && profiles.length<=12,'需要一至十二个待复核的配置');
  integer(budget,1,maxArchiveBytes,'budget');
  if(calibration) {
    guard(calibration.depth===raster.depth,'标定位深与图像不一致');
  }
  const names=new Set<string>();
  for(const profile of profiles) {
    tag(profile.name,'配置');
    guard(!names.has(profile.name),'配置编号重复');
    names.add(profile.name);
    readProfile(profile);
  }
  const bounds=limits(maximum);
  const valid:Trial[]=[];
  const couldNotEncode:{name:string;reason:string}[]=[];
  for(const profile of profiles) {
    try {
      valid.push(grade(raster,profile,budget,bounds,calibration));
    } catch(error) {
      if(!(error instanceof Error) || !error.message.startsWith('字节额度无法容纳')) {
        throw error;
      }
      couldNotEncode.push({name:profile.name,reason:error.message});
    }
  }
  valid.sort((a,b)=>Number(b.passes)-Number(a.passes)
    || (a.weightedLoss??Infinity)-(b.weightedLoss??Infinity)
    || a.actualBytes-b.actualBytes || a.name.localeCompare(b.name,'en'));
  const ref:CalibrationRef|null=calibration?
    {id:calibration.id,version:calibration.version,sha256:calibration.sha256}:null;
  return {budget,limits:bounds,calibration:ref,recommended:valid.find(trial=>trial.passes)?.name??null,
    trials:valid,couldNotEncode};
}
