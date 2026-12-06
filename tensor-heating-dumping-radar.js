'use strict';
const WebSocket = require('ws');
const crypto = require('node:crypto');

const PROGRAMS = [
  { name:'Tensor Marketplace', id:'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp' },
  { name:'Tensor AMM', id:'TAMM6ub33ij1mbetoMyVBLeKY5iP41i4UPUJQGkhfsg' }
];
const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const WS_URL = process.env.SOLANA_WS_URL || 'wss://api.mainnet-beta.solana.com/';
const MAX_EVENTS = 2500;
const windows = [5,15,60,360,1440];
const events = new Map();
const seen = new Set();
const seenOrder = [];
let socket = null, started = false, reconnectTimer = null, lastRpcAt = 0, rpcQueue = Promise.resolve();
let state = { connected:false, subscriptions:0, lastEventAt:null, lastError:null, startedAt:null, received:0, decoded:0, ignored:0 };

function sleep(ms){return new Promise(r=>setTimeout(r,ms));}
function decode58(value){
 const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';let n=0n;
 for(const c of value){const d=alphabet.indexOf(c);if(d<0)throw new Error('invalid base58');n=n*58n+BigInt(d);}
 const bytes=[];while(n>0n){bytes.unshift(Number(n&255n));n>>=8n;}
 let z=0;while(z<value.length&&value[z]==='1')z++;return Buffer.from([...Array(z).fill(0),...bytes]);
}
function encode58(buf){
 let n=0n;for(const b of buf)n=(n<<8n)+BigInt(b);let s='';const a='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
 while(n){s=a[Number(n%58n)]+s;n/=58n;}let z=0;while(z<buf.length&&buf[z]===0)z++;return '1'.repeat(z)+s;
}
function eventPayload(ix, method){
 if(!ix?.data || typeof ix.data!=='string')return null;
 try{
  const raw=decode58(ix.data),disc=crypto.createHash('sha256').update('global:'+method).digest().subarray(0,8);
  return raw.length>=9&&raw.subarray(0,8).equals(disc)?raw:null;
 }catch{return null;}
}
function decodeMarketplace(ix){
 const raw=eventPayload(ix,'tcomp_noop');if(!raw)return null;
 try{
  const variant=raw.readUInt8(8);if(variant!==1)return null;let o=9;
  const taker=encode58(raw.subarray(o,o+32));o+=32;
  const bidTag=raw.readUInt8(o++);let bidId=null;if(bidTag===1){bidId=encode58(raw.subarray(o,o+32));o+=32;}else if(bidTag!==0)return null;
  const targetVariant=raw.readUInt8(o++),targetId=encode58(raw.subarray(o,o+32));o+=32;
  const fieldTag=raw.readUInt8(o++);let fieldVariant=null;if(fieldTag===1)fieldVariant=raw.readUInt8(o++);else if(fieldTag!==0)return null;
  const fieldIdTag=raw.readUInt8(o++);let fieldId=null;if(fieldIdTag===1){fieldId=encode58(raw.subarray(o,o+32));o+=32;}else if(fieldIdTag!==0)return null;
  if(raw.length<o+8+4+8*4+1)return null;
  const amount=Number(raw.readBigUInt64LE(o));o+=8;const quantity=raw.readUInt32LE(o);o+=4;
  const tcompFee=Number(raw.readBigUInt64LE(o));o+=8;const takerBrokerFee=Number(raw.readBigUInt64LE(o));o+=8;
  const makerBrokerFee=Number(raw.readBigUInt64LE(o));o+=8;const creatorFee=Number(raw.readBigUInt64LE(o));o+=8;
  const currencyTag=raw.readUInt8(o++);let currency=null;if(currencyTag===1){currency=encode58(raw.subarray(o,o+32));o+=32;}else if(currencyTag!==0)return null;
  const assetTag=raw.readUInt8(o++);let assetId=null;if(assetTag===1){assetId=encode58(raw.subarray(o,o+32));o+=32;}else if(assetTag!==0)return null;
  return {taker,bidId,targetVariant,targetId,fieldVariant,fieldId,amountLamports:amount,quantity,
   tcompFeeLamports:tcompFee,takerBrokerFeeLamports:takerBrokerFee,makerBrokerFeeLamports:makerBrokerFee,
   creatorFeeLamports:creatorFee,currency,assetId:assetId||targetId};
 }catch{return null;}
}
function decodeAmm(ix){
 const raw=eventPayload(ix,'tamm_noop');if(!raw||raw.length<41||raw.readUInt8(8)!==0)return null;
 return {amountLamports:Number(raw.readBigUInt64LE(9)),takerFeeLamports:Number(raw.readBigUInt64LE(17)),
  marketMakerFeeLamports:Number(raw.readBigUInt64LE(25)),creatorFeeLamports:Number(raw.readBigUInt64LE(33))};
}
async function rpc(method,params){
 const task=rpcQueue.then(async()=>{
  const wait=Math.max(0,850-(Date.now()-lastRpcAt));if(wait)await sleep(wait);lastRpcAt=Date.now();
  let last;
  for(let i=0;i<3;i++)try{
   const res=await fetch(RPC_URL,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:method,method,params}),signal:AbortSignal.timeout(12000)});
   const body=await res.json();if(res.status===429||/rate.?limit|too many requests/i.test(body.error?.message||''))throw Object.assign(new Error('Public RPC rate limited'),{retry:true});
   if(!res.ok||body.error)throw new Error(body.error?.message||'RPC request failed');return body.result;
  }catch(e){last=e;if(!e.retry||i===2)break;await sleep(1200*2**i);}throw last;
 });
 rpcQueue=task.catch(()=>{});return task;
}
function getKeys(tx){
 const m=tx.transaction?.message||{},staticKeys=(m.accountKeys||[]).map(x=>typeof x==='string'?x:x.pubkey);
 const loaded=[...(tx.meta?.loadedAddresses?.writable||[]),...(tx.meta?.loadedAddresses?.readonly||[])];
 return [...staticKeys,...loaded];
}
function tokenChanges(tx,keys){
 const map=new Map();
 for(const b of tx.meta?.preTokenBalances||[])map.set(b.accountIndex+':'+b.mint,{mint:b.mint,owner:b.owner||null,before:Number(b.uiTokenAmount?.uiAmountString||0),after:0});
 for(const b of tx.meta?.postTokenBalances||[]){const k=b.accountIndex+':'+b.mint,x=map.get(k)||{mint:b.mint,owner:b.owner||null,before:0,after:0};x.after=Number(b.uiTokenAmount?.uiAmountString||0);x.owner=x.owner||b.owner||null;map.set(k,x);}
 return [...map.values()].map(x=>({...x,delta:Number((x.after-x.before).toFixed(9))})).filter(x=>x.delta!==0);
}
function decodeTrade(tx,signature,slot){
 if(!tx||tx.meta?.err)return null;
 const message=tx.transaction?.message||{},keys=getKeys(tx);
 const ixs=[...(message.instructions||[]),...(tx.meta?.innerInstructions||[]).flatMap(x=>x.instructions||[])];
 const named=(tx.meta?.logMessages||[]).map(x=>x.match(/Program log: Instruction: ([A-Za-z0-9_]+)/)?.[1]).filter(Boolean);
 const changes=tokenChanges(tx,keys);
 const mintChange=changes.find(x=>Math.abs(x.delta)===1);
 const marketplace=ixs.filter(ix=>(ix.programId||keys[ix.programIdIndex])===PROGRAMS[0].id).map(decodeMarketplace).filter(Boolean);
 const amm=ixs.filter(ix=>(ix.programId||keys[ix.programIdIndex])===PROGRAMS[1].id).map(decodeAmm).filter(Boolean);
 let trade=null;
 const buyName=n=>/^buy(Nft|Spl|T22|Wns|Core)?/i.test(n);
 const sellName=n=>/^(takeBid|sellNftTokenPool|sellNftTradePool)/i.test(n);
 if(marketplace.length){
  const ev=marketplace[0],method=named.find(n=>buyName(n)||sellName(n));
  if(!method)return null;
  trade={direction:sellName(method)?'sell':'buy',priceSol:ev.amountLamports/1e9,mint:ev.assetId||ev.targetId,
   trader:ev.taker,quantity:Math.max(1,ev.quantity||1),feesLamports:ev.tcompFeeLamports+ev.takerBrokerFeeLamports+ev.makerBrokerFeeLamports+ev.creatorFeeLamports,marketplace:'Tensor'};
 }else if(amm.length){
  const method=named.find(n=>/^buyNft|^sellNft(TokenPool|TradePool)/i.test(n));
  if(!method||!mintChange)return null;
  trade={direction:/^sell/i.test(method)?'sell':'buy',priceSol:amm[0].amountLamports/1e9,mint:mintChange.mint,
   trader:mintChange.owner,quantity:Math.max(1,Math.abs(mintChange.delta)),feesLamports:amm[0].takerFeeLamports+amm[0].marketMakerFeeLamports+amm[0].creatorFeeLamports,marketplace:'Tensor'};
 }else return null;
 if(!trade.mint||!Number.isFinite(trade.priceSol)||trade.priceSol<=0)return null;
 return {id:signature,signature,slot,time:tx.blockTime?new Date(tx.blockTime*1000).toISOString():new Date().toISOString(),
  ...trade,name:null,symbol:null,collectionSymbol:null,collectionName:null,source:'Tensor'};
}
const metadataCache = new Map();
const metadataPending = new Map();
const METADATA_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function unwrapToken(payload){
 if(!payload||typeof payload!=='object')return {};
 return payload.token||payload.nft||payload.item||payload.asset||payload.data||payload;
}
function normalizeMetadata(payload,mint){
 const t=unwrapToken(payload),metadata=t.metadata||t.content?.metadata||t.content?.json?.metadata||{};
 const collection=t.collection||t.onChainCollection||t.collectionData||{};
 const rawName=t.name||t.title||metadata.name||t.content?.name||null;
 const name=rawName&&String(rawName).trim()&&String(rawName).trim()!==mint?String(rawName).trim():null;
 const rawSymbol=t.symbol||metadata.symbol||t.content?.symbol||null;
 const symbol=rawSymbol&&String(rawSymbol).trim()!==mint?String(rawSymbol).trim():null;
 const image=t.image||t.imageUrl||t.content?.links?.image||t.content?.files?.find?.(x=>/image/i.test(x.mime||''))?.uri||null;
 return {name,symbol,image,
  collectionSymbol:t.collectionSymbol||t.collection_symbol||collection.symbol||collection.slug||null,
  collectionName:t.collectionName||t.collection_name||collection.name||collection.title||null};
}
async function fetchDasMetadata(mint){
 if(!process.env.QUICKNODE_RPC_URL)return null;
 const response=await fetch(process.env.QUICKNODE_RPC_URL,{method:'POST',
  headers:{'content-type':'application/json','accept':'application/json'},
  body:JSON.stringify({jsonrpc:'2.0',id:'tensor-nft-metadata',method:'getAsset',params:{id:mint,options:{showCollectionMetadata:true}}}),
  signal:AbortSignal.timeout(7000)});
 if(!response.ok)return null;
 const payload=await response.json();if(payload.error||!payload.result)return null;
 const asset=payload.result,metadata=asset.content?.metadata||{};
 const grouping=(asset.grouping||[]).find(x=>x.group_key==='collection');
 const collection=grouping?.collection_metadata||{};
 const files=asset.content?.files||[];
 return {name:metadata.name||asset.content?.name||null,symbol:metadata.symbol||asset.content?.symbol||null,
  image:files.find(x=>/image/i.test(x.mime||''))?.uri||asset.content?.links?.image||null,
  collectionSymbol:null,collectionName:collection.name||grouping?.name||null};
}
async function enrichCollection(row){
 if(!row?.mint)return row;
 const cached=metadataCache.get(row.mint);
 if(cached&&Date.now()-cached.at<METADATA_CACHE_TTL_MS)return Object.assign(row,cached.data);
 if(metadataPending.has(row.mint))return Object.assign(row,await metadataPending.get(row.mint));
 const pending=(async()=>{
  let data={name:null,symbol:null,image:null,collectionSymbol:null,collectionName:null};
  try{
   const r=await fetch('https://api-mainnet.magiceden.dev/v2/tokens/'+encodeURIComponent(row.mint),
    {headers:{accept:'application/json'},signal:AbortSignal.timeout(6000)});
   if(r.ok)data=normalizeMetadata(await r.json(),row.mint);
  }catch{}
  if(!data.name||!data.collectionName){
   try{
    const das=await fetchDasMetadata(row.mint);
    if(das)data={...data,name:data.name||das.name,symbol:data.symbol||das.symbol,image:data.image||das.image,
     collectionName:data.collectionName||das.collectionName};
   }catch{}
  }
  metadataCache.set(row.mint,{at:Date.now(),data});
  while(metadataCache.size>2000)metadataCache.delete(metadataCache.keys().next().value);
  return data;
 })();
 metadataPending.set(row.mint,pending);
 try{return Object.assign(row,await pending);}finally{metadataPending.delete(row.mint);}
}
async function processNotification(value,slot){
 if(!value?.signature||value.err||seen.has(value.signature))return;
 seen.add(value.signature);seenOrder.push(value.signature);if(seenOrder.length>5000)seen.delete(seenOrder.shift());state.received++;state.lastEventAt=new Date().toISOString();
 try{
  const tx=await rpc('getTransaction',[value.signature,{commitment:'confirmed',encoding:'jsonParsed',maxSupportedTransactionVersion:1}]);
  const row=decodeTrade(tx,value.signature,slot);
  if(!row){state.ignored++;return;}
  await enrichCollection(row);events.set(row.id,row);state.decoded++;
  while(events.size>MAX_EVENTS)events.delete(events.keys().next().value);
 }catch(e){state.lastError=e.message;state.ignored++;}
}
function connect(){
 if(!started)return;
 try{
  socket=new WebSocket(WS_URL);const subscriptions=new Map();
  socket.on('open',()=>{
   state.connected=true;state.lastError=null;
   for(const p of PROGRAMS)socket.send(JSON.stringify({jsonrpc:'2.0',id:p.name,method:'logsSubscribe',params:[{mentions:[p.id]},{commitment:'confirmed'}]}));
  });
  socket.on('message',raw=>{
   let m;try{m=JSON.parse(raw.toString())}catch{return;}
   if(m.id&&typeof m.result==='number'){subscriptions.set(m.result,String(m.id));state.subscriptions=subscriptions.size;return;}
   if(m.method!=='logsNotification')return;
   const result=m.params?.result?.value,slot=m.params?.result?.context?.slot;
   processNotification(result,slot).catch(e=>{state.lastError=e.message;});
  });
  socket.on('error',e=>{state.lastError=e.message;});
  socket.on('close',()=>{state.connected=false;state.subscriptions=0;if(started){clearTimeout(reconnectTimer);reconnectTimer=setTimeout(connect,5000);}});
 }catch(e){state.connected=false;state.lastError=e.message;reconnectTimer=setTimeout(connect,5000);}
}
function start(){
 if(started)return;started=true;state.startedAt=new Date().toISOString();connect();
}
function getSalesSnapshot(minutes=15){
 const n=windows.includes(Number(minutes))?Number(minutes):15,cutoff=Date.now()-n*60000;
 return [...events.values()].filter(x=>Date.parse(x.time)>=cutoff)
  .sort((a,b)=>Date.parse(b.time)-Date.parse(a.time))
  .map(x=>({
   id:x.id,signature:x.signature,mint:x.mint,time:x.time,
   name:x.name||x.collectionName||'Unknown NFT',
   symbol:x.symbol||x.collectionSymbol||x.collectionName||null,
   collectionSymbol:x.collectionSymbol||null,collectionName:x.collectionName||null,
   price:Number(x.priceSol),priceCurrency:'SOL',nftAmount:Number(x.quantity||1),
   quantity:Number(x.quantity||1),marketplace:'Tensor',source:'Tensor',
   url:'https://www.tensor.trade/item/'+encodeURIComponent(x.mint)
  }));
}
function getSnapshot(minutes=15){
 const n=windows.includes(Number(minutes))?Number(minutes):15,cutoff=Date.now()-n*60000;
 const rows=[...events.values()].filter(x=>Date.parse(x.time)>=cutoff);
 const groups=new Map();
 for(const x of rows){
  const key=x.collectionSymbol?'symbol:'+x.collectionSymbol.toLowerCase():'mint:'+x.mint;
  const g=groups.get(key)||{id:key,symbol:x.collectionSymbol,name:x.collectionName||x.collectionSymbol||('NFT '+x.mint.slice(0,6)),mint:x.mint,
   buys:0,sells:0,buyVolumeSol:0,sellVolumeSol:0,volumeSol:0,lastTradeAt:null,marketplaces:new Set(),items:[]};
  if(x.direction==='buy'){g.buys+=x.quantity;g.buyVolumeSol+=x.priceSol*x.quantity;}else{g.sells+=x.quantity;g.sellVolumeSol+=x.priceSol*x.quantity;}
  g.volumeSol+=x.priceSol*x.quantity;g.marketplaces.add(x.marketplace);g.items.push(x);
  if(!g.lastTradeAt||Date.parse(x.time)>Date.parse(g.lastTradeAt))g.lastTradeAt=x.time;groups.set(key,g);
 }
 const output=[...groups.values()].map(g=>{
  const activity=g.buys+g.sells, buyPressure=activity?g.buys/activity:0, sellPressure=activity?g.sells/activity:0;
  const heat=Math.min(100,Math.round(Math.min(55,activity*12)+Math.min(25,g.volumeSol*8)+Math.min(20,buyPressure*20)));
  const dump=Math.min(100,Math.round(Math.min(55,g.sells*15)+Math.min(25,g.sellVolumeSol*10)+Math.min(20,sellPressure*20)));
  return {...g,marketplaces:[...g.marketplaces],items:g.items.sort((a,b)=>Date.parse(b.time)-Date.parse(a.time)).slice(0,8),heatingScore:heat,dumpingScore:dump};
 }).sort((a,b)=>Math.max(b.heatingScore,b.dumpingScore)-Math.max(a.heatingScore,a.dumpingScore));
 return {success:true,source:'Tensor Marketplace + AMM · Solana public RPC',minutes:n,scannedAt:new Date().toISOString(),
  status:{...state},summary:{collections:output.length,buys:rows.filter(x=>x.direction==='buy').length,sells:rows.filter(x=>x.direction==='sell').length,volumeSol:rows.reduce((a,x)=>a+x.priceSol*x.quantity,0)},
  items:output.slice(0,100),note:'Scores are activity indicators from decoded completed Tensor trades, not price predictions. Public RPC can be rate-limited; collection grouping falls back to individual NFT mint when metadata is unavailable.'};
}
module.exports={start,getSnapshot,getSalesSnapshot,normalizeMetadata};
