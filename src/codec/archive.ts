
import { ByteReader, Bytes, crc32 } from './bits.js';
import { dimensions, guard, imageMask, integer, maskGrid, object, parseRegions, tag, type Priority, type Raster } from '../raster.js';
import { maxPlane } from './planes.js';

export interface Profile {
  levels:number;
  block:number;
}

export interface CalibrationBinding {
  id:string;
  version:string;
  sha256:string;
}

export interface Header extends Profile {
  width:number;
  height:number;
  depth:number;
  regions:Priority[];
  calibration?:CalibrationBinding;
}

export interface Packet {
  block:number;
  plane:number;
  data:Uint8Array;
}

export interface Archive {
  header:Header;
  mask:Uint8Array;
  packets:Packet[];
  length:number;
  prefixBytes:number;
}

const magic=Uint8Array.of(67,87,86,49);
const encoder=new TextEncoder();
const decoder=new TextDecoder('utf-8',{fatal:true});
export const maxArchiveBytes=64*1024*1024;
const maxHeaderBytes=8192;
const largestBlock=200_000;
export const maxPackets=1_000_000;

export function readProfile(value:unknown):Profile {
  const row=object(value,'配置');
  return {levels:integer(row.levels,1,6,'levels'),block:integer(row.block,4,64,'block')};
}

export function readBinding(value:unknown):CalibrationBinding {
  const row=object(value,'标定绑定');
  const sha256=row.sha256;
  guard(typeof sha256==='string' && /^[a-f0-9]{64}$/.test(sha256),'标定摘要格式无效');
  return {id:tag(row.id,'标定'),version:tag(row.version,'标定版本'),sha256};
}

function readHeader(raw:Uint8Array):Header {
  let value:unknown;
  try {
    value=JSON.parse(decoder.decode(raw));
  } catch {
    guard(false,'无法读取封装头');
  }
  const row=object(value,'封装头');
  const size=dimensions(row.width,row.height,row.depth);
  const profile=readProfile(row);
  const calibration=row.calibration===undefined?undefined:readBinding(row.calibration);
  return {...size,...profile,regions:parseRegions(row.regions,size.width,size.height),calibration};
}

export function prefix(raster:Raster,settings:Profile,binding?:CalibrationBinding):Uint8Array {
  const {width,height,depth,regions}=raster;
  const fields:Header={width,height,depth,...settings,regions};
  if(binding) {
    fields.calibration=readBinding(binding);
  }
  const header=encoder.encode(JSON.stringify(fields));
  const mask=imageMask(raster);
  const body=new Bytes();
  body.u32(header.length);
  body.append(header);
  body.u32(mask.length);
  body.append(mask);
  const allBody=body.join();
  const blob=new Bytes();
  blob.append(magic);
  blob.append(allBody);
  blob.u32(crc32(allBody));
  return blob.join();
}

function readPrefix(source:ByteReader):{header:Header;mask:Uint8Array;used:number} {
  const label=source.take(magic.length);
  guard(magic.every((value,index)=>value===label[index]),'无法识别图像封装格式');
  const size=source.u32();
  guard(size>0 && size<=maxHeaderBytes,'封装头超出大小限制');
  const raw=source.take(size);
  const header=readHeader(raw);
  const maskSize=source.u32();
  const cells=header.width*header.height;
  guard(maskSize===Math.ceil(cells/8),'有效像素位图长度错误');
  const packed=source.take(maskSize);
  const check=source.u32();
  const body=new Bytes();
  body.u32(size);
  body.append(raw);
  body.u32(maskSize);
  body.append(packed);
  guard(crc32(body.join())===check,'封装头或有效位图校验失败');
  return {header,mask:maskGrid(packed,cells),used:16+size+maskSize};
}

export function wire(packet:Packet):Uint8Array {
  integer(packet.block,0,largestBlock,'block ID');
  integer(packet.plane,0,maxPlane,'plane');
  guard(packet.data.length>=1 && packet.data.length<=8193,'块位流长度无效');
  const body=new Bytes();
  body.variable(packet.block);
  body.u8(packet.plane);
  body.append(packet.data);
  const content=body.join();
  const result=new Bytes();
  result.u32(content.length);
  result.append(content);
  result.u32(crc32(content));
  return result.join();
}

function onePacket(reader:ByteReader):Packet {
  const length=reader.u32();
  guard(length>=3 && length<=8200,'编码段长度无效');
  const body=reader.take(length);
  guard(reader.u32()===crc32(body),'编码段校验失败');
  const data=new ByteReader(body);
  const block=data.variable(largestBlock);
  const plane=integer(data.u8(),0,maxPlane,'plane');
  return {block,plane,data:data.take(data.remaining)};
}

export function unpack(bytes:Uint8Array):Archive {
  guard(bytes.length<=maxArchiveBytes,'封装超过读取上限');
  const reader=new ByteReader(bytes);
  const {header,mask,used}=readPrefix(reader);
  const packets:Packet[]=[];
  while(reader.remaining) {
    guard(packets.length<maxPackets,'编码段过多');
    packets.push(onePacket(reader));
  }
  return {header,mask,packets,length:bytes.length,prefixBytes:used};
}

export function layerOffsets(bytes:Uint8Array):number[] {
  const archive=unpack(bytes);
  const offsets=[archive.prefixBytes];
  for(const packet of archive.packets) {
    offsets.push(offsets.at(-1)!+wire(packet).length);
  }
  guard(offsets.at(-1)===bytes.length,'封装索引与字节长度不符');
  return offsets;
}
