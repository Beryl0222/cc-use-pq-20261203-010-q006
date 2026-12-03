
import { createHash } from 'node:crypto';
import { openSync, mkdirSync, readFileSync, closeSync, fsyncSync, renameSync, unlinkSync, statSync, existsSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { guard, integer, object, tag } from '../raster.js';
import { inspect } from './inspect.js';
import { maxArchiveBytes } from '../codec/archive.js';

export interface Entry {
  id:string;
  caption:string;
  sha256:string;
  width:number;
  height:number;
  bytes:number;
  packets:number;
  storedAt:string;
}

interface Index {
  schema:1;
  entries:Entry[];
}

function hash(bytes:Uint8Array):string {
  return createHash('sha256').update(bytes).digest('hex');
}

function caption(value:unknown):string {
  guard(typeof value==='string' && value.length>=1 && value.length<=160 && !/[\u0000-\u001f\u007f]/.test(value),
    '需要一段不含换行的说明');
  return value;
}

function digest(value:unknown):string {
  guard(typeof value==='string' && /^[a-f0-9]{64}$/.test(value),'摘要格式无效');
  return value;
}

function entry(raw:unknown):Entry {
  const row=object(raw,'图集条目');
  const storedAt=row.storedAt;
  guard(typeof storedAt==='string' && Number.isFinite(Date.parse(storedAt)),'保存时间无效');
  return {id:tag(row.id,'图集条目'),caption:caption(row.caption),
    sha256:digest(row.sha256),width:integer(row.width,1,2048,'宽度'),height:integer(row.height,1,2048,'高度'),
    bytes:integer(row.bytes,1,maxArchiveBytes,'字节'),packets:integer(row.packets,0,1_000_000,'编码段'),storedAt};
}

function parse(value:unknown):Index {
  const row=object(value,'图集目录');
  guard(row.schema===1 && Array.isArray(row.entries) && row.entries.length<=10000,'不支持的图集目录');
  const records=row.entries.map(entry);
  guard(new Set(records.map(x=>x.id)).size===records.length,'图集目录存在重复编号');
  return {schema:1,entries:records};
}

export function atomic(path:string,contents:Uint8Array|string):void {
  const target=resolve(path);
  const temporary=target+'.'+randomUUID()+'.tmp';
  const handle=openSync(temporary,'wx',0o600);
  try {
    try {
      writeFileSync(handle,contents);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(temporary,target);
    const directory=openSync(dirname(target),'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    if(existsSync(temporary)) {
      unlinkSync(temporary);
    }
  }
}

export function smallFile(path:string,max:number):Buffer {
  guard(statSync(path).size<=max,'输入文件超过大小限制');
  const bytes=readFileSync(path);
  guard(bytes.length<=max,'读取期间文件超过大小限制');
  return bytes;
}

function missing(error:unknown):boolean {
  return (error as NodeJS.ErrnoException).code==='ENOENT';
}

export class Catalog {
  readonly directory:string;
  private readonly directoryFile:string;
  private readonly writerLock:string;

  constructor(directory:string) {
    this.directory=resolve(directory);
    this.directoryFile=join(this.directory,'index.json');
    this.writerLock=join(this.directory,'writer.lock');
  }

  private load():Index {
    try {
      return parse(JSON.parse(smallFile(this.directoryFile,4*1024*1024).toString('utf-8')));
    } catch(error) {
      if(missing(error)) {
        return {schema:1,entries:[]};
      }
      throw error;
    }
  }

  private payload(sha256:string):string {
    return join(this.directory,'images',digest(sha256)+'.cwv');
  }

  list():Entry[] {
    return this.load().entries;
  }

  add(id:string,note:string,bytes:Uint8Array,now=new Date()):Entry {
    tag(id,'图集条目');
    caption(note);
    const details=inspect(bytes);
    const sha256=hash(bytes);
    mkdirSync(join(this.directory,'images'),{recursive:true});
    let owner:number;
    try {
      owner=openSync(this.writerLock,'wx',0o600);
    } catch(error) {
      guard((error as NodeJS.ErrnoException).code!=='EEXIST','图集正在保存，请稍后重试');
      throw error;
    }
    try {
      writeFileSync(owner,String(process.pid)+'\n');
      const current=this.load();
      const prior=current.entries.find(item=>item.id===id);
      if(prior) {
        guard(prior.sha256===sha256 && prior.caption===note,'图集编号已保存其他内容');
        this.checkPayload(prior);
        return prior;
      }
      guard(current.entries.length<10000,'图集目录已满');
      const destination=this.payload(sha256);
      if(existsSync(destination)) {
        guard(hash(smallFile(destination,maxArchiveBytes))===sha256,'图集中的同摘要文件已损坏');
      } else {
        atomic(destination,bytes);
      }
      const written:Entry={id,caption:note,sha256,width:details.header.width,height:details.header.height,
        bytes:bytes.length,packets:details.packetCount,storedAt:now.toISOString()};
      current.entries.push(written);
      atomic(this.directoryFile,JSON.stringify(current,null,2)+'\n');
      return written;
    } finally {
      closeSync(owner);
      unlinkSync(this.writerLock);
    }
  }

  private checkPayload(entry:Entry):Uint8Array {
    const bytes=smallFile(this.payload(entry.sha256),maxArchiveBytes);
    guard(bytes.length===entry.bytes && hash(bytes)===entry.sha256,'图集内容与目录摘要不一致');
    return bytes;
  }

  get(id:string):{entry:Entry;bytes:Uint8Array} {
    const entry=this.load().entries.find(item=>item.id===id);
    guard(entry,'图集编号不存在');
    return {entry,bytes:this.checkPayload(entry)};
  }

  audit() {
    const current=this.load();
    const inspected=new Map<string,ReturnType<typeof inspect>>();
    let bytes=0;
    for(const member of current.entries) {
      let details=inspected.get(member.sha256);
      if(!details) {
        details=inspect(this.checkPayload(member));
        inspected.set(member.sha256,details);
        bytes+=details.bytes;
      }
      guard(details.bytes===member.bytes && details.packetCount===member.packets &&
        details.header.width===member.width && details.header.height===member.height,'图集条目与封装描述不相符');
    }
    return {entries:current.entries.length,unique:inspected.size,bytes};
  }

  recover():boolean {
    let pid:number;
    let lock:ReturnType<typeof statSync>;
    try {
      lock=statSync(this.writerLock);
      pid=Number(smallFile(this.writerLock,64).toString('ascii').trim());
    } catch(error) {
      if(missing(error)) {
        return false;
      }
      throw error;
    }
    guard(Number.isSafeInteger(pid) && pid>0,'锁记录异常，须核对原写入进程');
    try {
      process.kill(pid,0);
      guard(false,'图集持锁进程仍在运行');
    } catch(error) {
      if((error as NodeJS.ErrnoException).code!=='ESRCH') {
        throw error;
      }
    }
    this.audit();
    const current=statSync(this.writerLock);
    guard(current.ino===lock.ino && current.dev===lock.dev && current.mtimeMs===lock.mtimeMs
      && Number(smallFile(this.writerLock,64).toString('ascii').trim())===pid,'图集锁已经变化');
    unlinkSync(this.writerLock);
    return true;
  }
}
