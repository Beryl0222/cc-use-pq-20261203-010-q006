
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { guard, InputError, integer, object, parseRaster, plain, rect, tag } from './raster.js';
import { layerOffsets, maxArchiveBytes, readProfile, unpack } from './codec/archive.js';
import { decode } from './codec/decode.js';
import { encode } from './codec/schedule.js';
import { atomic, Catalog, smallFile } from './review/catalog.js';
import { choose } from './review/profile.js';
import { inspect, preview, progression, spectrum } from './review/inspect.js';
import { coverage } from './review/coverage.js';
import { atlas } from './review/atlas.js';
import { applyMask, emitPgm, importPgm } from './review/pgm.js';
import { errorZones } from './review/residual.js';
import { compare } from './review/quality.js';
import { distribute,readShots } from './review/contact.js';

const maxJson=40*1024*1024;
const commands={
  pack:'--image FILE --out FILE [--levels N --block N --budget BYTES]',
  decode:'--archive FILE [--packets N --out FILE]',
  inspect:'--archive FILE [--rect X,Y,W,H]',
  preview:'--archive FILE --rect X,Y,W,H [--packets N --out FILE]',
  quality:'--image FILE --archive FILE [--packets N]',
  progress:'--image FILE --archive FILE --stages N,N',
  spectrum:'--image FILE [--levels N --block N]',
  profiles:'--image FILE --config FILE --budget BYTES',
  distribute:'--shots FILE --out FILE --budget BYTES [--levels N --block N]',
  extract:'--bundle FILE --offset N --length N --out FILE',
  trim:'--archive FILE --packets N --out FILE',
  save:'--catalog DIR --archive FILE --id ID --caption TEXT',
  catalog:'--catalog DIR',
  load:'--catalog DIR --id ID --out FILE',
  audit:'--catalog DIR',
  recover:'--catalog DIR',
  'import-pgm':'--input FILE [--mask FILE --out FILE]',
  'export-pgm':'--archive FILE --out FILE --mask FILE [--packets N]',
  residual:'--image FILE --archive FILE [--threshold N --minimum N --limit N --diagonal 0|1]',
  atlas:'--image FILE --archive FILE --out FILE --mask FILE [--edge N]',
  coverage:'--archive FILE',
};

class Args {
  readonly command:string;
  private readonly options=new Map<string,string>();

  constructor(raw:string[]) {
    this.command=raw[0]??'--help';
    for(let i=1;i<raw.length;i+=2) {
      const label=raw[i];
      const value=raw[i+1];
      guard(/^--[a-z]+$/.test(label) && typeof value==='string' && value.length>0 &&
        !value.startsWith('--') && !this.options.has(label),'选项缺少值或重复 '+label);
      this.options.set(label,value);
    }
  }

  take(flag:string,otherwise?:string):string {
    const value=this.options.get(flag)??otherwise;
    guard(value!==undefined,'缺少参数 '+flag);
    this.options.delete(flag);
    return value;
  }

  number(flag:string,otherwise?:number):number|undefined {
    const value=this.take(flag,'');
    if(!value) {
      return otherwise;
    }
    guard(/^\d+$/.test(value),'需要非负整数 '+flag);
    return integer(Number(value),0,Number.MAX_SAFE_INTEGER,flag);
  }

  needed(flag:string):number {
    const value=this.number(flag);
    guard(value!==undefined,'缺少参数 '+flag);
    return value;
  }

  done():void {
    guard(this.options.size===0,'未知选项 '+[...this.options.keys()].join('、'));
  }
}

function json(path:string):unknown {
  try {
    return JSON.parse(smallFile(path,maxJson).toString('utf-8'));
  } catch(error) {
    if(error instanceof SyntaxError) {
      throw new InputError('JSON 文件内容无效 '+path);
    }
    throw error;
  }
}

function raster(args:Args) {
  return parseRaster(json(args.take('--image')));
}

function archive(args:Args) {
  return smallFile(args.take('--archive'),maxArchiveBytes);
}

function profile(args:Args) {
  return readProfile({levels:args.number('--levels',3),block:args.number('--block',16)});
}

function figures(value:string):number[] {
  guard(/^\d+(?:,\d+)*$/.test(value),'参数需要用逗号分开的非负整数');
  return value.split(',').map(n=>integer(Number(n),0,Number.MAX_SAFE_INTEGER,'数字'));
}

function rectangle(raw:string,width:number,height:number) {
  const fields=figures(raw);
  guard(fields.length===4,'需要依次给出 x、y、宽、高');
  const [x,y,w,h]=fields;
  return rect({x,y,width:w,height:h},width,height);
}

function emitImage(out:string,result:ReturnType<typeof plain>) {
  if(out) {
    atomic(out,JSON.stringify(result)+'\n');
    return {output:out,width:result.width,height:result.height};
  }
  return result;
}

function profileConfig(path:string) {
  const current=object(json(path),'配置复核文件');
  const variants=current.profiles;
  guard(Array.isArray(variants) && variants.length<=12,'配置复核需要可用的 profiles 列表');
  const profiles=variants.map(item=>{
    const data=object(item,'配置');
    return {name:tag(data.name,'配置编号'),...readProfile(data)};
  });
  const limits=object(current.limits??{},'误差上限');
  const bounds:Record<string,number>={};
  for(const [key,value] of Object.entries(limits)) {
    guard(['meanAbsoluteError','maxRegionError','gradientError'].includes(key) &&
      typeof value==='number' && Number.isFinite(value) && value>=0,'未知的误差上限 '+key);
    bounds[key]=value;
  }
  return {profiles,bounds};
}

export function run(raw:string[]):unknown {
  const args=new Args(raw);
  switch(args.command) {
    case '--help':
    case 'help':
      args.done();
      return {usage:'canopy-wave <command> [--option value]',commands:Object.keys(commands),arguments:commands};
    case 'pack': {
      const image=raster(args);
      const configuration=profile(args);
      const out=args.take('--out');
      const budget=args.number('--budget');
      args.done();
      const result=encode(image,configuration,budget);
      atomic(out,result.bytes);
      return {output:out,bytes:result.bytes.length,packets:result.packetCount,
        headerBytes:result.headerBytes,untouchedBlocks:result.untouched,lossless:result.full};
    }
    case 'decode': {
      const data=archive(args);
      const packets=args.number('--packets');
      const out=args.take('--out','');
      args.done();
      return emitImage(out,plain(decode(data,packets).raster));
    }
    case 'inspect': {
      const data=archive(args);
      const rawArea=args.take('--rect','');
      args.done();
      const {header}=unpack(data);
      return inspect(data,rawArea?rectangle(rawArea,header.width,header.height):undefined);
    }
    case 'preview': {
      const data=archive(args);
      const rawArea=args.take('--rect');
      const packets=args.number('--packets');
      const out=args.take('--out','');
      args.done();
      const {width,height}=unpack(data).header;
      return emitImage(out,plain(preview(data,rectangle(rawArea,width,height),packets)));
    }
    case 'quality': {
      const image=raster(args);
      const data=archive(args);
      const count=args.number('--packets');
      args.done();
      return compare(image,decode(data,count).raster);
    }
    case 'progress': {
      const image=raster(args);
      const data=archive(args);
      const stages=figures(args.take('--stages'));
      args.done();
      return progression(data,image,stages);
    }
    case 'import-pgm': {
      const data=smallFile(args.take('--input'),maxJson);
      const mask=args.take('--mask','');
      const out=args.take('--out','');
      args.done();
      const image=importPgm(data);
      return emitImage(out,plain(mask?applyMask(image,importPgm(smallFile(mask,maxJson))):image));
    }
    case 'export-pgm': {
      const data=archive(args);
      const out=args.take('--out');
      const mask=args.take('--mask');
      const packets=args.number('--packets');
      args.done();
      guard(resolve(out)!==resolve(mask),'灰度输出和掩码输出需要不同路径');
      const image=decode(data,packets).raster;
      atomic(out,emitPgm(image,'image'));
      atomic(mask,emitPgm(image,'mask'));
      return {output:out,mask,width:image.width,height:image.height};
    }
    case 'residual': {
      const image=raster(args);
      const data=archive(args);
      const threshold=args.number('--threshold',8);
      const minimumSize=args.number('--minimum',1);
      const limit=args.number('--limit',50);
      const diagonal=integer(args.number('--diagonal',0),0,1,'diagonal')===1;
      args.done();
      return errorZones(image,decode(data).raster,{threshold,minimumSize,limit,diagonal});
    }
    case 'atlas': {
      const image=raster(args);
      const data=archive(args);
      const out=args.take('--out');
      const mask=args.take('--mask');
      const edge=args.number('--edge',16)!;
      args.done();
      guard(resolve(out)!==resolve(mask),'差异图和掩码需要不同路径');
      const {pgm,mask:valid,...report}=atlas(image,decode(data).raster,edge);
      atomic(out,pgm);
      atomic(mask,valid);
      return {output:out,mask,...report};
    }
    case 'coverage': {
      const data=archive(args);
      args.done();
      return coverage(decode(data,0).raster);
    }
    case 'spectrum': {
      const image=raster(args);
      const configuration=profile(args);
      args.done();
      return spectrum(image,configuration);
    }
    case 'profiles': {
      const image=raster(args);
      const options=profileConfig(args.take('--config'));
      const budget=args.needed('--budget');
      args.done();
      return choose(image,options.profiles,budget,options.bounds);
    }
    case 'distribute': {
      const shots=readShots(json(args.take('--shots')));
      const profileValue=profile(args);
      const budget=args.needed('--budget');
      const out=args.take('--out');
      args.done();
      const {bytes,...report}=distribute(shots,profileValue,budget);
      atomic(out,bytes);
      return {output:out,...report};
    }
    case 'extract': {
      const bundle=smallFile(args.take('--bundle'),maxArchiveBytes);
      const start=args.needed('--offset');
      const length=args.needed('--length');
      const out=args.take('--out');
      args.done();
      guard(length>0 && start<=bundle.length-length,'图集图像范围越界');
      const image=bundle.subarray(start,start+length);
      const metadata=inspect(image);
      atomic(out,image);
      return {output:out,bytes:image.length,packets:metadata.packetCount};
    }
    case 'trim': {
      const data=archive(args);
      const packets=args.needed('--packets');
      const out=args.take('--out');
      args.done();
      const offsets=layerOffsets(data);
      guard(packets<offsets.length,'细化层数量越界');
      const cut=data.subarray(0,offsets[packets]);
      inspect(cut);
      atomic(out,cut);
      return {output:out,bytes:cut.length,packets};
    }
    case 'save': {
      const directory=new Catalog(args.take('--catalog'));
      const data=archive(args);
      const id=args.take('--id');
      const caption=args.take('--caption');
      args.done();
      return directory.add(id,caption,data);
    }
    case 'load': {
      const directory=new Catalog(args.take('--catalog'));
      const id=args.take('--id');
      const out=args.take('--out');
      args.done();
      const item=directory.get(id);
      atomic(out,item.bytes);
      return {output:out,...item.entry};
    }
    case 'catalog':
    case 'audit':
    case 'recover': {
      const directory=new Catalog(args.take('--catalog'));
      args.done();
      if(args.command==='catalog') {
        return directory.list();
      }
      if(args.command==='recover') {
        return {recovered:directory.recover()};
      }
      return directory.audit();
    }
    default:
      throw new InputError('无法识别命令 '+args.command);
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(run(process.argv.slice(2)),null,2));
  } catch(error) {
    console.error(error instanceof Error?error.message:String(error));
    process.exitCode=2;
  }
}
