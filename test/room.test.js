const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { WebSocket } = require("ws");
const { once } = require("node:events");
const net = require("node:net");
async function port() {
  const s = net.createServer();
  await new Promise(resolve => s.listen(0,"127.0.0.1",resolve));
  const p=s.address().port;
  await new Promise(resolve=>s.close(resolve));return p;
}
test("real signaling server: 3 shares, HTTPS relay, room isolation and reconnect", {timeout:15000}, async t=>{
  const p=await port();
  const child=spawn(process.execPath,["server.js"],{env:{...process.env,PORT:String(p)},stdio:["ignore","pipe","pipe"]});
  t.after(()=>child.kill("SIGKILL"));
  const ready = await once(child.stdout,"data");
  assert.match(String(ready[0]),/ShareRoom online/);
  const response=await fetch("http://127.0.0.1:"+p+"/healthz");
  assert.deepEqual(await response.json(),{ok:true,maxSimultaneousShares:3,httpsRelay:true});
  async function join(room,role,id) {
    const ws=new WebSocket("ws://127.0.0.1:"+p+"/ws");
    const inbox=[];const subscribers=[];
    ws.on("message", raw=>{
      const data=JSON.parse(raw);inbox.push(data);
      for(const fn of [...subscribers])fn(data);
    });
    t.after(()=>ws.terminate());
    function next(type, predicate=()=>true){
      const previous=inbox.find(m=>m.type===type&&predicate(m));
      if(previous)return Promise.resolve(previous);
      return new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>{subscribers.splice(subscribers.indexOf(handler),1);reject(new Error("missing "+type))},3000);
        function handler(m){if(m.type!==type||!predicate(m))return;clearTimeout(timeout);subscribers.splice(subscribers.indexOf(handler),1);resolve(m);}
        subscribers.push(handler);
      });
    }
    await once(ws,"open");ws.send(JSON.stringify({type:"join",room,role,clientId:id,instanceId:id}));
    return {ws,inbox,next,send:(m)=>ws.send(JSON.stringify(m))};
  }
  const host=await join("room-one","host","host-id-000001");await host.next("joined");
  const host2=await join("room-one","host","host-id-000002");await host2.next("joined");
  const host3=await join("room-one","host","host-id-000003");await host3.next("joined");
  const v=await join("room-one","viewer","viewer-id-0001");await v.next("joined");
  const rejected=await join("room-one","host","host-id-000004");
  assert.equal((await rejected.next("error")).code,"SHARE_LIMIT");
  const foreign=await join("room-two","viewer","viewer-id-0002");await foreign.next("joined");
  foreign.send({type:"relay-subscribe",to:"host-id-000001"});
  v.send({type:"relay-subscribe",to:"host-id-000001"});
  await host.next("relay-demand",m=>m.active);
  const payload=Buffer.from("screen-sample").toString("base64");
  host.send({type:"relay-frame",payload});
  assert.equal((await v.next("relay-frame")).payload,payload);
  host.send({type:"relay-audio",payload});
  assert.equal((await v.next("relay-audio")).from,"host-id-000001");
  host2.send({type:"relay-subscribe",to:"host-id-000001"});
  await new Promise(r=>setTimeout(r,50));
  host.send({type:"relay-frame",payload});
  await host2.next("relay-frame");
  assert.equal(foreign.inbox.some(m=>m.type==="relay-frame"),false);
  assert.equal(host3.inbox.some(m=>m.type==="relay-frame"),false);
  // Same stable ID reconnecting can subscribe to ongoing media.
  const restored=await join("room-one","viewer","viewer-id-0001");await restored.next("joined");
  restored.send({type:"relay-subscribe",to:"host-id-000001"});
  await new Promise(r=>setTimeout(r,50));
  host.send({type:"relay-frame",payload});
  await restored.next("relay-frame");
});
