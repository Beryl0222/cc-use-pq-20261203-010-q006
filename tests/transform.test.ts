
import assert from 'node:assert/strict';
import test from 'node:test';
import { canopy } from './scene.js';
import { plain, parseRaster, crop, fillValues, imageMask, maskGrid, overlap } from '../src/raster.js';
import { forwardLine, inverseLine, layout, stencil, transform } from '../src/transform/lifting.js';
import { cursors, partition, impact, summarize } from '../src/transform/blocks.js';
import { coverage } from '../src/review/coverage.js';
import { spectrum } from '../src/review/inspect.js';

test('the integer line transform uses neighboring even samples and symmetric endpoints',()=>{
  for(const [source,expected] of [
    [[0],[0]],[[3,11],[7,8]],[[10,12,18],[9,17,-2]],
    [[5,0,7,5,9],[2,5,8,-6,-3]],[[0,99,1,100,2,101],[50,51,52,99,99,99]],
  ]) {
    const a=Int32Array.from(source);
    const forward=new Int32Array(a.length);
    const inverse=new Int32Array(a.length);
    forwardLine(a,a.length,forward);
    assert.deepEqual(Array.from(forward),expected);
    inverseLine(forward,a.length,inverse);
    assert.deepEqual(inverse,a);
  }
});

test('all odd, even and degenerate strip sizes invert at every supported depth',()=>{
  for(let width=1;width<=17;width++) {
    for(let height=1;height<=13;height++) {
      const values=Int32Array.from({length:width*height},(_,i)=>((i*907+width*97+i*i*7)%32767)-16383);
      for(const level of [1,3,6]) {
        const plan=layout(width,height,level);
        const restored=transform(transform(values,plan),plan,true);
        assert.deepEqual(restored,values,`${width} x ${height} at ${level}`);
        assert.equal(plan.bands.reduce((n,b)=>n+b.width*b.height,0),values.length);
      }
    }
  }
});

test('constant images have no directional detail at any scale',()=>{
  const plan=layout(9,7,6);
  const pixels=new Int32Array(9*7).fill(73);
  const coefficient=transform(pixels,plan);
  const blocks=partition(plan,4);
  assert.equal(blocks[0].band.orientation,'LL');
  assert.equal(coefficient[0],73);
  for(const candidate of blocks.slice(1)) {
    assert.ok(cursors(candidate,9).every(i=>coefficient[i]===0));
    const energy=summarize(candidate,9,coefficient,[]);
    assert.equal(energy.peak,0);
    assert.equal(energy.energy,0);
  }
});

test('horizontal ramp energy is in horizontal-detail bands',()=>{
  const plan=layout(10,11,3);
  const source=Int32Array.from({length:110},(_,i)=>Math.floor(i%10)*8);
  const values=transform(source,plan);
  const blocks=partition(plan,4);
  const sums=blocks.map(block=>summarize(block,10,values,[]));
  assert.ok(blocks.some(block=>block.band.orientation==='HL' && sums[block.id].energy>0));
  assert.ok(blocks.filter(block=>block.band.orientation.endsWith('H')).every(block=>sums[block.id].energy===0));
  assert.equal(plan.bands[0].orientation,'LL');
  assert.equal(plan.bands[0].level,3);
});

test('blocks cover every coefficient once for irregular grid and every stencil stays in the image',()=>{
  const plan=layout(25,13,5);
  for(const edge of [4,7,16,64]) {
    const blocks=partition(plan,edge);
    const offsets=blocks.flatMap(block=>cursors(block,25));
    assert.equal(new Set(offsets).size,325);
    assert.deepEqual([...offsets].sort((a,b)=>a-b),Array.from({length:325},(_,i)=>i));
    for(const block of blocks) {
      const {x,y,width,height}=block.support;
      assert.ok(x>=0 && y>=0 && width>0 && height>0);
      assert.ok(x+width<=25 && y+height<=13);
      const last=stencil(block.band,block.x+block.width-1,block.y+block.height-1,25,13);
      assert.ok(last.x+last.width<=x+width);
      assert.ok(last.y+last.height<=y+height);
    }
  }
});

test('region priorities combine by maximum weight and exact edge intersection',()=>{
  const raster=canopy(49,37);
  const blocks=partition(layout(49,37,3),4);
  const nearby={id:'adjacent',...blocks[0].support,weight:15};
  const marked=impact(blocks[0],[...raster.regions,nearby]);
  assert.equal(marked.multiplier,15);
  assert.ok(marked.protectedBy.includes('adjacent'));
  const last=blocks.at(-1)!;
  assert.equal(overlap(last.support,{x:last.support.x-1,y:last.support.y,width:1,height:1}),null);
  assert.equal(impact(last,[]).multiplier,1);
});

test('missing raster cells remain distinct from valid zeros and neutral fill is deterministic',()=>{
  const raster=parseRaster({width:4,height:3,depth:9,pixels:[
    null,0,20,null, null,null,null,null, 3,7,10,100,
  ]});
  const filled=fillValues(raster);
  assert.deepEqual([...filled],[10,0,20,10,23,23,23,23,3,7,10,100]);
  assert.equal(plain(raster).pixels[0],null);
  assert.equal(plain(raster).pixels[1],0);
  assert.deepEqual([...imageMask(raster)],[6,15]);
  assert.deepEqual(maskGrid(imageMask(raster),12),raster.valid);
  assert.throws(()=>maskGrid(Uint8Array.of(6,143),12),/填充位/);
});

test('cropping clips region bounds and keeps local validity',()=>{
  const raster=canopy();
  const range={x:2,y:5,width:8,height:5};
  const area=crop(raster,range);
  assert.equal(area.regions.length,1);
  assert.deepEqual(area.regions[0],{id:'edge',x:0,y:0,width:6,height:3,weight:6});
  for(let y=0;y<range.height;y++) {
    for(let x=0;x<range.width;x++) {
      assert.equal(area.valid[y*range.width+x],raster.valid[(y+range.y)*raster.width+x+range.x]);
    }
  }
});

test('coverage accounts for full and partial gaps, including the border of single-column regions',()=>{
  const raster=parseRaster({width:3,height:4,depth:8,pixels:[4,null,0, null,null,null, 10,null,8, 11,null,9],
    regions:[{id:'middle',x:1,y:0,width:1,height:4,weight:3}]});
  const result=coverage(raster);
  assert.equal(result.full.observed,6);
  assert.equal(result.full.emptyRows,1);
  assert.equal(result.full.emptyColumns,1);
  assert.equal(result.full.pattern,'band-missing');
  assert.deepEqual(result.full.longestHorizontal,{row:1,column:0,length:3});
  assert.deepEqual(result.full.longestVertical,{row:0,column:1,length:4});
  assert.equal(result.regions[0].pattern,'empty');
  assert.equal(result.regions[0].measuredBorder,0);
  assert.equal(result.regions[0].verticalGaps,1);
});

test('spectrum accounts exactly for band coefficients, while region evidence can overlap',()=>{
  const raster=canopy(19,21);
  const report=spectrum(raster,{levels:4,block:5});
  assert.equal(report.bands.reduce((n,band)=>n+band.coefficients,0),399);
  assert.equal(report.bands.reduce((n,band)=>n+band.blocks,0),report.blocks);
  assert.equal(report.regions.length,2);
  assert.ok(report.regions.every(row=>row.coefficients>0 && row.bands.some(band=>band.energy>0)));
  assert.ok(report.bands.some(band=>band.orientation==='HH' && band.nonzero>0));
});

test('raster parser rejects oversized allocation, repeated regions and precision mismatches',()=>{
  const valid=plain(canopy(4,5,8));
  assert.throws(()=>parseRaster({...valid,width:2048,height:2048}),/处理上限/);
  assert.throws(()=>parseRaster({...valid,depth:7}),/depth/);
  assert.throws(()=>parseRaster({...valid,pixels:valid.pixels.slice(1)}),/像素数量/);
  assert.throws(()=>parseRaster({...valid,pixels:[256,...valid.pixels.slice(1)]}),/pixel 0/);
  assert.throws(()=>parseRaster({...valid,regions:[valid.regions[0],valid.regions[0]]}),/编号重复/);
  assert.throws(()=>parseRaster({...valid,regions:[{...valid.regions[0],height:5}]}),/height/);
});
