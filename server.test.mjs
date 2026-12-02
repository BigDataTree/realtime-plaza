import test from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket} from 'ws';
import {createPlaza,ticket,createKingRound,encodeFrame} from './server.mjs';
const secret='test-secret-only-not-for-deployment-123456789';
const origin='https://classroom.example.test';
async function connect(url,sub){
  const ws=new WebSocket(url,{origin});
  let welcome,latest,states=0;
  ws.on('message',raw=>{const x=JSON.parse(raw);if(x.type==='welcome')welcome=x;if(x.type==='state'){latest=x;states++;}});
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  ws.send(JSON.stringify({type:'auth',ticket:ticket(secret,{sub,exp:Date.now()+15000})}));
  return {ws,get welcome(){return welcome},get state(){return latest},get states(){return states}};
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
test('binary full and delta frames, roster and renewal with legacy compatibility',async()=>{
 const service=createPlaza({secret,origin});const port=await service.listen(),url='ws://127.0.0.1:'+port+'/plaza';
 const ws=new WebSocket(url,{origin});const frames=[],messages=[];
 try{
  ws.on('message',(raw,binary)=>{if(binary)frames.push(raw);else messages.push(JSON.parse(raw));});
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  const auth=()=>ws.send(JSON.stringify({type:'auth',protocol:2,ticket:ticket(secret,{sub:'binary',exp:Date.now()+15000})}));
  auth();await sleep(250);
  assert.ok(messages.some(m=>m.type==='roster'&&m.players.length===1));
  assert.ok(frames.some(f=>f[1]===1&&f.length===17));
  assert.ok(frames.some(f=>f[1]===0&&f.length===10),'idle delta has no position records');
  auth();await sleep(100);assert.ok(messages.some(m=>m.type==='renewed'));
  ws.send(JSON.stringify({type:'input',dx:1,dy:0,seq:1}));await sleep(250);
  assert.ok(frames.some(f=>f[1]===0&&f.length===17),'moving player produces delta');
  const legacy=await connect(url,'legacy');await sleep(150);assert.equal(legacy.state.players.length,2);
  legacy.ws.close();await sleep(150);assert.ok(messages.some(m=>m.type==='roster'&&m.players.length===1));
  const rows=Array.from({length:25},(_,i)=>['id'+i,10,20,i,0,0,0,'801','01',0,false,false]);
  assert.equal(encodeFrame(rows,{phase:'playing',remainingMs:5000,number:2},0,true).length,185);
 }finally{ws.terminate();await service.close();}
});
test('10 second rounds, 3 second countdown, unique captures, freeze and reset',()=>{
 const game=createKingRound({random:()=>0}),players=[
  {key:'a',session:'a',x:0,y:0,score:0,dx:0,dy:0},
  {key:'b',session:'b',x:10,y:0,score:0,dx:1,dy:0},
  {key:'c',session:'c',x:100,y:0,score:0,dx:0,dy:0}];
 const recorded=[];const tick=ms=>game.step(ms,players,p=>{if(p.key==='a')recorded.push(p.score);});
 assert.deepEqual(tick(0),{phase:'countdown',number:1,remainingMs:3000,king:'a'});
 assert.ok(game.frozen(players[0]));assert.equal(tick(2999).phase,'countdown');
 assert.equal(tick(3000).remainingMs,10000);assert.equal(players[0].score,1);assert.ok(game.frozen(players[1]));
 tick(3500);assert.equal(players[0].score,1);
 players[2].x=18;tick(4000);assert.equal(players[0].score,2);
 assert.deepEqual(recorded,[1,2]);assert.equal(tick(12999).phase,'playing');
 assert.equal(tick(13000).phase,'countdown');assert.equal(tick(16000).phase,'playing');
 assert.equal(players[0].score,4,'previously frozen players can score again only in the next round');
});
test('survivors earn one evade point; capture steals entire balance exactly once',()=>{
 const game=createKingRound({random:()=>0}),players=[{key:'a',session:'a',score:0,evade:0,x:0,y:0},{key:'b',session:'b',score:0,evade:2,x:100,y:0},{key:'c',session:'c',score:0,evade:0,x:200,y:0}];
 const updates=[];const t=ms=>game.step(ms,players,p=>updates.push([p.key,p.score,p.evade]));
 t(0);t(3000);t(13000);assert.equal(players[1].evade,3);assert.equal(players[2].evade,1);assert.equal(players[0].evade,0);
 players[1].x=10;t(16000);assert.equal(players[0].score,4);assert.equal(players[1].evade,0);assert.ok(game.frozen(players[1]));
 t(17000);assert.equal(players[0].score,4);t(26000);assert.equal(players[1].evade,0);assert.equal(players[2].evade,2);
 assert.ok(updates.some(r=>r[0]==='b'&&r[2]===0));
});
test('late entrants and incomplete or abandoned rounds do not earn evade points',()=>{
 const game=createKingRound({random:()=>0}),a={key:'a',session:'a',score:0,evade:0,x:0,y:0},b={key:'b',session:'b',score:0,evade:0,x:100,y:0},c={key:'c',session:'c',score:0,evade:0,x:200,y:0},d={key:'d',session:'d',score:0,evade:0,x:400,y:0};
 const tick=(ms,players)=>game.step(ms,players,()=>{});
 tick(0,[a,b,c]);tick(3000,[a,b,c]);tick(4000,[a,c,d]);tick(13000,[a,b,c,d]);
 assert.equal(b.evade,0);assert.equal(d.evade,0);assert.equal(c.evade,1);
 tick(16000,[a,b,c,d]);tick(17000,[b,c,d]);assert.equal(c.evade,1);
});
test('80 binary sockets receive compact snapshots and idle deltas',async()=>{
 const service=createPlaza({secret,origin});const port=await service.listen(),url='ws://127.0.0.1:'+port+'/plaza';
 const clients=[];
 try{
  await Promise.all(Array.from({length:80},(_,i)=>new Promise((resolve,reject)=>{
   const ws=new WebSocket(url,{origin}),c={ws,frames:[],roster:0};clients.push(c);
   ws.on('message',(raw,binary)=>{if(binary)c.frames.push(raw);else{const m=JSON.parse(raw);if(m.type==='roster')c.roster=m.players.length;}});
   ws.once('error',reject);ws.once('open',()=>{ws.send(JSON.stringify({type:'auth',protocol:2,ticket:ticket(secret,{sub:'p0-'+i,exp:Date.now()+15000})}));resolve();});
  })));
  await sleep(500);
  for(const c of clients){assert.equal(c.roster,80);assert.ok(c.frames.some(f=>f[1]===1&&f.length===570));assert.ok(c.frames.some(f=>f[1]===0&&f.length===10));}
 }finally{await service.close();}
});
test('80 socket clients; distinct colors, movement, departure, capacity and authentication',async()=>{
  const service=createPlaza({secret,origin});const port=await service.listen(),url='ws://127.0.0.1:'+port+'/plaza';
  try{
    const clients=await Promise.all(Array.from({length:80},(_,i)=>connect(url,'student-'+i)));
    await sleep(300);
    assert.equal(clients[0].state.players.length,80);
    assert.equal(new Set(clients.map(c=>c.welcome.color)).size,80);
    const one=clients[0],two=clients[1],id=one.welcome.id;
    const before=two.state.players.find(p=>p[0]===id);
    const dx=before[1]>480?-1:1;one.ws.send(JSON.stringify({type:'input',dx,dy:0,seq:1}));
    const count=two.states;await sleep(550);
    const after=two.state.players.find(p=>p[0]===id);
    assert.ok((after[1]-before[1])*dx>70);
    assert.ok(two.states-count>=8);
    const extra=await connect(url,'extra');await new Promise(resolve=>extra.ws.once('close',resolve));
    one.ws.close();await sleep(150);assert.equal(two.state.players.length,79);
    const stranger=new WebSocket(url,{origin});await new Promise(r=>stranger.once('open',r));
    stranger.send(JSON.stringify({type:'auth',ticket:'invalid'}));await new Promise(r=>stranger.once('close',r));
    assert.equal(two.state.players.length,79);
  }finally{await service.close();}
});
