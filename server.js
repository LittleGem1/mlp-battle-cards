const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { normal, specials, artifacts, byId } = require('./cards');
const crypto = require('crypto');
const {createProfileStore,testerGiftForUsername} = require('./player_profiles');
const profileStore = createProfileStore(process.env.DATABASE_URL);
if(!profileStore) console.warn('[MLP] Kein DATABASE_URL: Rahmen/Items sind NICHT dauerhaft gespeichert. Bitte Datenbank verbinden!');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
// V18: bereits installierte Bandbreiten-Optimierung erhalten.
require('./asset_bandwidth_optimization')(app);
app.get('/assets/cards_new/095_Little_Gem_Magie9.svg',require('./little_gem_card_artwork'));
// Serve the approved Little Gem preview with its match controller attached.
app.get('/little_gem_live.html',(req,res)=>{
  const fs=require('fs');
  const html=fs.readFileSync(path.join(__dirname,'public/little_gem_match.html'),'utf8');
  res.type('html').send(html.replace('</body>','<script src="/little_gem_match_controller.js?v=gem-impact-20261014"></script></body>'));
});
// Container health endpoint. SQL migrations run before this process starts.
app.get('/healthz',(_req,res)=>res.status(200).type('text/plain').send('ok'));
app.use(express.static(path.join(__dirname, 'public')));

const accountAttemptLimits = new Map();
const rooms = new Map();
const CATEGORIES = ['strength','speed','energy','magic'];
const CATEGORY_LABEL = { strength:'Stärke', speed:'Schnelligkeit', energy:'Energie', magic:'Magie' };
const CATEGORY_ICON = { strength:'🏋️', speed:'⚡', energy:'🔋', magic:'⭐' };
const NORMAL_HAND_TARGET = 6;
const MAX_TOTAL_HAND = 7; // V5: Maximum inklusive aller Spezialkarten
const NORMAL_COPIES = 3;
const REWARD_SPECIAL_COPIES = 2;
const REWARD_ARTIFACT_COPIES = 7; // Hoehere Zufallschance auf Artefakte.
const ARTIFACT_PITY_ROUNDS = 7; // ARTIFAKT_PITY_V13: max. 7 Runden ohne Artefaktangebot (bei berechtigter Goldauswahl).
const ARTIFACT_REWARD_COOLDOWN = 1;
const RECONNECT_GRACE_MS = 120000; // Reserve a disconnected player's seat for two minutes.
const ROUND_WATCHDOG_PERIOD_MS = 2500;


// Test-Einstellung der Arena: Nur Host; nur die naechste Partie.
const ARENA_IDS = Object.freeze(['jade_palace','whispering_forest','steampunk_works','witchs_table']);
function arenaForNextMatch(r){
  return ARENA_IDS.includes(r.arenaSelection)
    ? r.arenaSelection
    : ARENA_IDS[Math.floor(Math.random()*ARENA_IDS.length)];
}


function code(){ const a='ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; return Array.from({length:5},()=>a[Math.floor(Math.random()*a.length)]).join(''); }
function shuffle(arr){ const a=[...arr]; for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]];} return a; }
function roomPlayers(r){ return [...r.players.values()]; }
function isBotCardTestRoom(r){return !!r?.botCardTester && r.players.size===2 && roomPlayers(r).some(p=>p.isBot);}
function getRoom(socket){ return socket.data.room ? rooms.get(socket.data.room) : null; }
function hasNormalCard(p){ return p.hand.some(id=>byId[id]?.type==='normal'); }
function activePlayers(r){ return roomPlayers(r).filter(p=>!p.surrendered); }

function clearBotTimers(r){
  for(const t of (r.botTimers||[]))clearTimeout(t);
  r.botTimers=[];
}
function botLater(r,fn,delay=650){
  if(!r)return null;
  const t=setTimeout(()=>{
    r.botTimers=(r.botTimers||[]).filter(x=>x!==t);
    if(rooms.has(r.code))fn();
  },delay);
  if(!Array.isArray(r.botTimers))r.botTimers=[];
  r.botTimers.push(t);
  return t;
}
// Autoritative server clock: during an animation the penalty countdown does not run.
function clearSelectionAnimationPause(r){
  if(r.selectionPauseTimer){clearTimeout(r.selectionPauseTimer);r.selectionPauseTimer=null;}
  r.selectionPauseLocks=null;
  r.selectionPausedRemainingMs=null;
  r.selectionPauseUntil=null;
}
function refreshSelectionAnimationPause(r){
  if(r.selectionPauseTimer){clearTimeout(r.selectionPauseTimer);r.selectionPauseTimer=null;}
  if(r.phase!=='select'){clearSelectionAnimationPause(r);return;}
  const locks=r.selectionPauseLocks;
  if(!locks || !Number.isFinite(r.selectionPausedRemainingMs))return;
  const now=Date.now();
  for(const [token,lock] of locks)if(lock.until<=now)locks.delete(token);
  if(!locks.size){
    const remaining=Math.max(0,r.selectionPausedRemainingMs);
    clearSelectionAnimationPause(r);
    r.selectionDeadline=Date.now()+remaining;
    const match=r.matchId,round=r.round;
    if(r.selectionTimer)clearTimeout(r.selectionTimer);
    r.selectionTimer=setTimeout(()=>{
      if(rooms.has(r.code)&&r.matchId===match&&r.round===round&&r.phase==='select')
        handleSelectionTimeout(r);
    },remaining+50);
    sendState(r);
    maybeEvaluate(r);
    return;
  }
  r.selectionPauseUntil=Math.max(...[...locks.values()].map(lock=>lock.until));
  const next=Math.min(...[...locks.values()].map(lock=>lock.until));
  if(Number.isFinite(next))r.selectionPauseTimer=setTimeout(()=>refreshSelectionAnimationPause(r),Math.max(1,next-now+10));
  sendState(r);
}
function pauseSelectionForAnimation(r,durationMs,{acknowledge=false}={}){
  if(!r||r.phase!=='select')return null;
  const now=Date.now();
  if(!Number.isFinite(r.selectionPausedRemainingMs)){
    if(!Number.isFinite(r.selectionDeadline))return null;
    r.selectionPausedRemainingMs=Math.max(0,r.selectionDeadline-now);
    r.selectionDeadline=null;
    if(r.selectionTimer){clearTimeout(r.selectionTimer);r.selectionTimer=null;}
  }
  if(!r.selectionPauseLocks)r.selectionPauseLocks=new Map();
  const token=crypto.randomUUID();
  const duration=Math.max(500,Math.min(40000,Number(durationMs)||2700));
  const waiting=acknowledge
    ?new Set(roomPlayers(r).filter(p=>!p.isBot&&!p.disconnectedAt).map(p=>p.id))
    :null;
  r.selectionPauseLocks.set(token,{until:now+duration,waiting});
  refreshSelectionAnimationPause(r);
  return acknowledge?token:null;
}
function pauseSelectionForChoice(r){
  const token=pauseSelectionForAnimation(r,40000,{acknowledge:true});
  const lock=r.selectionPauseLocks?.get(token);
  if(lock){lock.until=Infinity;lock.waiting=null;refreshSelectionAnimationPause(r)}
  return token;
}
function finishSelectionChoicePause(r,token){
  if(token&&r?.selectionPauseLocks?.delete(token))refreshSelectionAnimationPause(r);
}
function clearTimers(r){
  r.roundTransitionToken=(r.roundTransitionToken||0)+1;
  for(const key of ['roundTimer','selectionTimer','countdownTimer','readyTimer','rewardChoiceTimer','finalSpecialTimer','specialSequenceTimer','deferredGameOverTimer']){
    if(r[key]){clearTimeout(r[key]);r[key]=null;}
  }
  clearBotTimers(r);
  r.specialReadGate=null;
  r.specialSequence=null;
  r.deferredGameOver=null;
  r.finalSpecialWindowUntil=0;
  clearSelectionAnimationPause(r);
  r.selectionDeadline=null;
  r.countdownUntil=null;
  r.windchaosUntil=0; // Windchaos bei Match-Abbruch/Neustart beenden.
  r.windchaosCasterId=null;
}
function publicState(r){
  return {
    code:r.code,hostId:r.hostId,phase:r.phase,category:r.category,round:r.round,
    specialReadConfirm:!!r.specialReadConfirm,
    specialReadGate:r.specialReadGate?{
      token:r.specialReadGate.token,round:r.specialReadGate.round,
      name:r.specialReadGate.name,card:byId[r.specialReadGate.cardId],
      waiting:[...r.specialReadGate.waiting].map(id=>r.players.get(id)?.name||'Spieler')
    }:null,
    botCardTester:isBotCardTestRoom(r),
    countdownUntil:r.countdownUntil||null,selectionDeadline:r.selectionDeadline||null,
    selectionPausedRemainingMs:Number.isFinite(r.selectionPausedRemainingMs)?r.selectionPausedRemainingMs:null,
    roundIntroUntil:r.roundIntroUntil||null,
    arenaId:r.arenaId||null,arenaSelection:r.arenaSelection||'random',postGameReady:[...(r.postGameReady||new Set())],
    deckCounts:{normal:(r.normalDeck||[]).length,reward:(r.rewardDeck||[]).length},
    players:roomPlayers(r).map(p=>({
      id:p.id,name:p.name,accessory:p.accessory,frame:p.frame||'',title:p.title||'',handCount:p.hand.length,
      normalCount:p.hand.filter(id=>byId[id]?.type==='normal').length,
      specialCount:p.hand.filter(id=>byId[id]?.type==='special').length,
      artifacts:(p.artifacts||[]).map(id=>byId[id]).filter(Boolean),
      artifactCount:new Set(p.artifacts||[]).size,lossStreak:p.lossStreak||0,noWinStreak:p.noWinStreak||0,consecutiveLosses:p.consecutiveLosses||0,roundWins:p.roundWins||0,luckBoostActive:!!p.luckBoostActive,timeoutPenaltyCount:p.timeoutPenaltyCount||0,normalRefillTarget:Math.max(0,NORMAL_HAND_TARGET-(p.timeoutPenaltyCount||0)),
      selected:!!p.selected,ready:!!p.ready,surrendered:!!p.surrendered,isBot:!!p.isBot,connected:!!p.isBot||!p.disconnectedAt,
      eliminated:!!p.surrendered,lastPlayedCardId:p.lastPlayedCardId||null,
      skipped:fxHas(r,'skipped',p.id),hasPlayedCard:playedCardIds(r.played?.[p.id]).length>0
    }))
  };
}
function enforceHandLimit(r,p){
  if(!p || !Array.isArray(p.hand))return;
  while(p.hand.length>MAX_TOTAL_HAND){
    // Newly drawn normals are at the end, but special rewards must survive.
    let idx=-1;
    for(let i=p.hand.length-1;i>=0;i--){
      if(byId[p.hand[i]]?.type==='normal'){idx=i;break;}
    }
    if(idx<0)idx=p.hand.length-1;
    const [excess]=p.hand.splice(idx,1);
    if(byId[excess]?.type==='normal')r.normalDeck.unshift(excess);
    else if(byId[excess]?.type==='special')r.rewardDeck.unshift(excess);
  }
}
// Only NORMAL cards must be unique within a hand.
// Gold-deck SPECIAL cards may appear several times on the SAME player's hand.
function repairDuplicateHand(r,p){
  const seenNormal=new Set(),extraNormals=[],kept=[];
  for(const id of p.hand||[]){
    if(byId[id]?.type==='normal'){
      if(seenNormal.has(id)){extraNormals.push(id);continue}
      seenNormal.add(id);
    }
    kept.push(id);
  }
  if(!extraNormals.length)return;
  p.hand=kept;
  r.normalDeck.push(...extraNormals);
  for(const id of extraNormals){
    const replacement=drawNormal(r,1,p.hand)[0];
    if(replacement)p.hand.push(replacement);
  }
}
function sendState(r){
  for(const p of roomPlayers(r)){repairDuplicateHand(r,p);enforceHandLimit(r,p);}
  io.to(r.code).emit('roomState',publicState(r));
  for(const p of roomPlayers(r)){
    // Keep opponents' fresh Windchaos hands secret until the tornado finishes.
    // Public roomState is still broadcast, so reconnection/round sync works.
    if((r.windchaosUntil||0)>Date.now() && p.id!==r.windchaosCasterId)continue;
    if(!p.isBot)io.to(p.id).emit('hand',p.hand.map(id=>byId[id]).filter(Boolean));
  }
}
function buildNormalDeck(){
  const deck=[];
  for(let i=0;i<NORMAL_COPIES;i++)deck.push(...normal.map(c=>c.id));
  return shuffle(deck);
}
function buildRewardDeck(){
  const deck=[];
  // Glücksstern is exclusively earned after six actual losses, never randomly drawn.
  for(let i=0;i<REWARD_SPECIAL_COPIES;i++)deck.push(...specials.filter(c=>c.effect!=='luck').map(c=>c.id));

  // Jedes Artefakt ist exakt gleich selten. Die Reihenfolge ist komplett zufällig:
  // Elemente, Kristall Herz oder Star Swirls Tagebuch können jeweils zuerst kommen.
  for(let i=0;i<REWARD_ARTIFACT_COPIES;i++){
    deck.push(...shuffle(artifacts.map(c=>c.id)));
  }
  return shuffle(deck);
}
function initDecks(r){
  r.normalDeck=buildNormalDeck();
  r.normalDiscard=[];
  r.rewardDeck=buildRewardDeck();
  r.rewardDiscard=[];
}
function recycleNormalDeck(r){
  if(r.normalDeck.length)return;
  r.normalDeck=shuffle(r.normalDiscard.splice(0));
  if(!r.normalDeck.length)r.normalDeck=buildNormalDeck();
}
function recycleRewardDeck(r){
  if(r.rewardDeck.length)return;
  r.rewardDeck=shuffle(r.rewardDiscard.splice(0));
  if(!r.rewardDeck.length)r.rewardDeck=buildRewardDeck();
}
function drawNormal(r,count=1,exclude=[]){
  const out=[],excluded=new Set(exclude||[]);
  for(let i=0;i<count;i++){
    recycleNormalDeck(r);
    let idx=r.normalDeck.findLastIndex(id=>!excluded.has(id));
    if(idx<0&&r.normalDiscard.length){
      r.normalDeck=shuffle([...r.normalDeck,...r.normalDiscard.splice(0)]);
      idx=r.normalDeck.findLastIndex(id=>!excluded.has(id));
    }
    if(idx<0)break;
    const [id]=r.normalDeck.splice(idx,1);
    out.push(id);excluded.add(id);
  }
  return out;
}
function drawNormalForHand(r,p,count=1){
  const limit=Math.max(0,Math.min(count,MAX_TOTAL_HAND-p.hand.length));
  if(!p?.luckBoostActive)return drawNormal(r,limit,p.hand);
  const drawn=[],excluded=new Set(p.hand);
  for(let i=0;i<limit;i++){
    recycleNormalDeck(r);
    let id=null;
    // Exact bonus rule: every normal draw has a 50% chance to select
    // an all-round strong card (four-stat sum >= 27) instead of a random card.
    if(Math.random()<.5){
      const eligible=[];
      for(let j=0;j<r.normalDeck.length;j++){
        const candidate=r.normalDeck[j];
        const card=byId[candidate];
        const total=card?(card.strength+card.speed+card.energy+card.magic):0;
        if(!excluded.has(candidate)&&total>=27)eligible.push(j);
      }
      if(eligible.length){
        const idx=eligible[Math.floor(Math.random()*eligible.length)];
        id=r.normalDeck.splice(idx,1)[0];
      }
    }
    if(!id)id=drawNormal(r,1,[...excluded])[0];
    if(!id)break;
    drawn.push(id);excluded.add(id);
  }
  return drawn;
}
function drawSpecialOnly(r){
  // Specials are exempt from the duplicate-hand rule.
  recycleRewardDeck(r);
  let idx=r.rewardDeck.findLastIndex(id=>byId[id]?.type==='special');
  if(idx<0&&r.rewardDiscard.length){
    r.rewardDeck=shuffle([...r.rewardDeck,...r.rewardDiscard.splice(0)]);
    idx=r.rewardDeck.findLastIndex(id=>byId[id]?.type==='special');
  }
  if(idx<0)return null;
  return r.rewardDeck.splice(idx,1)[0];
}

function drawEquivalentReplacement(r,discardedCardId,p=null){
  const excluded=p?.hand||[];
  const discarded=byId[discardedCardId];
  if(discarded?.type==='special'){
    return drawSpecialOnly(r,excluded) || drawNormal(r,1,excluded)[0] || null;
  }
  return drawNormal(r,1,excluded)[0] || null;
}

function discardCard(r,id){
  const c=byId[id];
  if(!c)return;
  if(c.type==='normal')r.normalDiscard.push(id);
  else if(c.type==='special')r.rewardDiscard.push(id);
}

function playedCardIds(entry){
  if(!entry)return [];
  if(Array.isArray(entry.cardIds))return entry.cardIds.filter(Boolean);
  return entry.cardId?[entry.cardId]:[];
}
function resetRoundFX(r){
  r.roundFX={
    skipped:[],forcedLose:[],protected:[],autoWinner:[],hydra:[],stormKing:[],doubleNormal:[],
    debuff:{},strengthDebuff:{},sweetieHalved:[],artifactBlocked:false,sombraTributes:[],sunsetMirrors:[],discordReverse:false
  };
  r.specialHistory=[];
  r.revealCardSnapshot=null;
}
function fxHas(r,key,id){return !!r.roundFX?.[key]?.includes(id)}
function fxAdd(r,key,id){
  if(!r.roundFX)resetRoundFX(r);
  if(!Array.isArray(r.roundFX[key]))r.roundFX[key]=[];
  if(!r.roundFX[key].includes(id))r.roundFX[key].push(id);
}
function fxRemove(r,key,id){
  if(Array.isArray(r.roundFX?.[key]))r.roundFX[key]=r.roundFX[key].filter(x=>x!==id);
}
function isProtectedFrom(r,targetId,sourceId){
  return targetId!==sourceId && fxHas(r,'protected',targetId);
}
function emitImpact(r,effect,targetIds,text){
  if(effect==='cockatrice')pauseSelectionForAnimation(r,6800);
  io.to(r.code).emit('specialImpact',{effect,targetIds:Array.isArray(targetIds)?targetIds:[targetIds],text});
}
// Joker: play a server-validated normal card without taking a player's hand card.
function commitJokerNormal(r,p,cardId){
  const card=byId[cardId];
  if(!r||r.phase!=='select'||!p||p.surrendered||
      !r.roundPlayerIds.includes(p.id)||card?.type!=='normal')return false;
  // If the normal was already placed, Changeling Joker replaces it with the
  // chosen card. Return the original physical cards to the player's hand.
  const previous=r.played?.[p.id];
  if(previous){
    for(const id of playedCardIds(previous)){
      if(!(previous.jokerVirtual&&previous.cardId===id))p.hand.push(id);
    }
    delete r.played[p.id];
  }
  let borrowed=false;
  for(const deck of [r.normalDeck,r.normalDiscard]){
    const i=deck.indexOf(cardId);
    if(i>=0){deck.splice(i,1);borrowed=true;break;}
  }
  r.played[p.id]={cardIds:[cardId],cardId,jokerVirtual:!borrowed};
  p.selected=true;p.lastPlayedCardId=cardId;
  io.to(r.code).emit('cardCommitted',{playerId:p.id,name:p.name});
  io.to(r.code).emit('playerSelected',{playerId:p.id,name:p.name});
  if(!p.isBot)io.to(p.id).emit('cardAccepted',{cardId});
  sendState(r);maybeEvaluate(r);
  return true;
}
function jokerPlayedCardIds(r){
  return Object.values(r.played||{}).flatMap(e=>playedCardIds(e).filter(id=>!(e.jokerVirtual&&e.cardId===id)));
}
function discardJokerPlayedEntry(r,pid){
  const e=r.played?.[pid];
  if(!e)return;
  for(const id of playedCardIds(e))if(!(e.jokerVirtual&&e.cardId===id))discardCard(r,id);
}
function finishJokerChoicePause(r,pending){
  if(!pending?.jokerPauseToken||!r?.selectionPauseLocks)return;
  const lock=r.selectionPauseLocks.get(pending.jokerPauseToken);
  if(lock){r.selectionPauseLocks.delete(pending.jokerPauseToken);refreshSelectionAnimationPause(r);}
}
function discardPlayedEntry(r,pid){
  const entry=r.played?.[pid];
  if(!entry)return;
  discardJokerPlayedEntry(r,pid);
  delete r.played[pid];
  const p=r.players.get(pid);if(p)p.selected=null;
}
function skipPlayerThisRound(r,targetId,sourceId,sourceName,effectType='skip'){
  const target=r.players.get(targetId);
  if(!target||target.surrendered)return false;
  if(isProtectedFrom(r,targetId,sourceId)){
    io.to(r.code).emit('specialBlocked',{targetId,targetName:target.name,sourceName});
    return false;
  }
  // Preserve any already placed card. It remains visible when the cards are revealed,
  // even though its owner may not win this round. Never discard it a second time.
  const hadPlayedCard=playedCardIds(r.played?.[targetId]).length>0;
  fxAdd(r,'skipped',targetId);
  r.roundPlayerIds=(r.roundPlayerIds||[]).filter(id=>id!==targetId);
  io.to(r.code).emit('playerSkipped',{playerId:targetId,name:target.name,sourceName,hadPlayedCard,round:r.round});
  emitImpact(r,effectType,targetId,effectType==='cockatrice'?`${target.name}s Karte wurde versteinert und setzt diese Runde aus.`:`${target.name} setzt diese Runde aus.`);
  return true;
}
function markForcedLose(r,targetId,sourceId,sourceName,effect='shadow'){
  const target=r.players.get(targetId);
  if(!target||target.surrendered)return false;
  if(isProtectedFrom(r,targetId,sourceId)){
    io.to(r.code).emit('specialBlocked',{targetId,targetName:target.name,sourceName});
    return false;
  }
  fxAdd(r,'forcedLose',targetId);
  emitImpact(r,effect,targetId,`${target.name}s Karte zählt diese Runde nicht.`);
  return true;
}
function addDebuff(r,targetId,amount,sourceId,sourceName,kind='generic'){
  const target=r.players.get(targetId);
  if(!target||target.surrendered)return false;
  if(isProtectedFrom(r,targetId,sourceId)){
    io.to(r.code).emit('specialBlocked',{targetId,targetName:target.name,sourceName});
    return false;
  }
  const field=kind==='strength'?'strengthDebuff':'debuff';
  if(!r.roundFX)resetRoundFX(r);
  r.roundFX[field][targetId]=(r.roundFX[field][targetId]||0)+amount;
  emitImpact(r,'debuff',targetId,`${target.name}: ${amount} auf den Kartenwert.`);
  return true;
}

function swapPlayedNormals(r,caster,target){
  const own=r.played?.[caster.id],other=r.played?.[target.id];
  if(!own||!other||own.jokerVirtual||other.jokerVirtual||
     !playedCardIds(own).length||!playedCardIds(other).length)return false;
  if(isProtectedFrom(r,target.id,caster.id)){
    io.to(r.code).emit('specialBlocked',{targetId:target.id,targetName:target.name,sourceName:'Flim und Flam'});
    return false;
  }
  const a=own.cardIds[0],b=other.cardIds[0];
  own.cardIds[0]=b;other.cardIds[0]=a;
  own.cardId=own.cardIds[0];other.cardId=other.cardIds[0];
  emitImpact(r,'flimflam',[caster.id,target.id],`${caster.name} und ${target.name} tauschen ihre gelegten Karten!`);
  return true;
}
function diamondDogsThief(r,caster,target){
  if(isProtectedFrom(r,target.id,caster.id)){
    io.to(r.code).emit('specialBlocked',{targetId:target.id,targetName:target.name,sourceName:'Diamond Dogs'});
    return false;
  }
  const specialsInHand=target.hand.filter(id=>byId[id]?.type==='special');
  if(!specialsInHand.length){
    addDebuff(r,target.id,-2,caster.id,'Diamond Dogs');
    emitImpact(r,'diamonddogs',target.id,`${target.name} hat keine Spezialkarte: -2 Kategorienpunkte!`);
  }else{
    const stolen=specialsInHand[Math.floor(Math.random()*specialsInHand.length)];
    target.hand.splice(target.hand.indexOf(stolen),1);discardCard(r,stolen);
    emitImpact(r,'diamonddogs',target.id,`${target.name} verliert eine zufällige Spezialkarte: ${byId[stolen]?.name||'Spezialkarte'}.`);
  }
  return true;
}
function registerSombraTribute(r,caster,target){
  if(!playedCardIds(r.played?.[target.id]).length)return false;
  if(isProtectedFrom(r,target.id,caster.id)){
    io.to(r.code).emit('specialBlocked',{targetId:target.id,targetName:target.name,sourceName:'King Sombra'});return false;
  }
  r.roundFX.sombraTributes.push({casterId:caster.id,targetId:target.id});
  emitImpact(r,'sombra',[caster.id,target.id],`${caster.name} fordert 2 Kategorienpunkte von ${target.name}!`);
  return true;
}
function registerSunsetMirror(r,caster,target){
  if(!playedCardIds(r.played?.[caster.id]).length||
     !playedCardIds(r.played?.[target.id]).length)return false;
  if(isProtectedFrom(r,target.id,caster.id)){
    io.to(r.code).emit('specialBlocked',{targetId:target.id,targetName:target.name,sourceName:'Sunset Shimmer'});return false;
  }
  r.roundFX.sunsetMirrors.push({casterId:caster.id,targetId:target.id});
  emitImpact(r,'sunset',[caster.id,target.id],`${caster.name} spiegelt den Kategorienwert von ${target.name}, falls er höher ist!`);
  return true;
}
function clearNegativeEffects(r,pid){
  const wasSkipped=fxHas(r,'skipped',pid);
  fxRemove(r,'skipped',pid);fxRemove(r,'forcedLose',pid);
  if(r.roundFX){delete r.roundFX.debuff[pid];delete r.roundFX.strengthDebuff[pid];
    r.roundFX.sombraTributes=(r.roundFX.sombraTributes||[]).filter(e=>e.targetId!==pid);}
  const p=r.players.get(pid);
  if(wasSkipped&&p&&!p.surrendered&&hasNormalCard(p)&&!r.roundPlayerIds.includes(pid))r.roundPlayerIds.push(pid);
  if(p?.pendingForcedDiscard){
    clearTimeout(p.pendingForcedDiscard.timer);
    p.pendingForcedDiscard=null;
  }
}
function availableTargets(r,p,mode='any'){
  return roomPlayers(r).filter(t=>{
    if(t.id===p.id||t.surrendered)return false;
    if(mode==='played'&&!playedCardIds(r.played?.[t.id]).length)return false;
    if(mode==='played_trade'&&(!playedCardIds(r.played?.[t.id]).length||r.played?.[t.id]?.jokerVirtual))return false;
    if(mode==='played_unhalved'&&(!playedCardIds(r.played?.[t.id]).length||r.roundFX?.sweetieHalved?.includes(t.id)))return false;
    if(mode==='hand'&&!t.hand.length)return false;
    if(mode==='artifact'&&!(t.artifacts||[]).length)return false;
    // Kopieren/Stehlen: Nur Gegner mit einem Artefakt, das der Spieler noch nicht hat.
    if(mode==='artifact_new'&&!(t.artifacts||[]).some(id=>byId[id]?.type==='artifact'&&!(p.artifacts||[]).includes(id)))return false;
    return true;
  });
}
// SCHATTENGESTALT: Server entscheidet über den echten Artefaktverlust.
// Die Animation ist nur Darstellung: niemals vertrauliche Spielwerte im Browser ändern.
function applyShadowForm(r,caster,target){
  if(!r||!caster||!target||caster.id===target.id||target.surrendered)return false;
  const pool=(target.artifacts||[]).filter(id=>byId[id]?.type==='artifact');
  if(!pool.length)return false;
  const artifactId=pool[Math.floor(Math.random()*pool.length)];
  const index=target.artifacts.indexOf(artifactId);
  if(index<0)return false;
  target.artifacts.splice(index,1);
  // Verlorenes Artefakt bleibt Teil des Goldstapelsystems und kann neu gefunden werden.
  r.rewardDiscard.push(artifactId);
  const artifact=byId[artifactId];
  pauseSelectionForAnimation(r,6600);
  io.to(r.code).emit('shadowformAnimation',{
    casterId:caster.id,casterName:caster.name,targetId:target.id,
    targetName:target.name,artifact:{id:artifact.id,name:artifact.name,image:artifact.image},duration:3600
  });
  return true;
}


// Zauberkopierer / Zauberklau: Spielstand wird nur auf dem Server verändert.
// Copy: der Gegner behält sein Artefakt; Steal: ein echter Besitztransfer.
function artifactMagicOptions(caster,target){
  return (target?.artifacts||[]).filter(id=>byId[id]?.type==='artifact'&&!(caster?.artifacts||[]).includes(id));
}
function applyArtifactMagic(r,caster,target,artifactId,action){
  if(!r||!caster||!target||caster.id===target.id||target.surrendered)return false;
  if(action!=='artifactcopy'&&action!=='artifactsteal')return false;
  if(!artifactMagicOptions(caster,target).includes(artifactId))return false;
  if(action==='artifactsteal'){
    const index=target.artifacts.indexOf(artifactId);
    if(index<0)return false;
    target.artifacts.splice(index,1);
  }
  caster.artifacts.push(artifactId);
  const a=byId[artifactId];
  pauseSelectionForAnimation(r,5800);
  io.to(r.code).emit('artifactMagicAnimation',{
    action,casterId:caster.id,casterName:caster.name,targetId:target.id,
    targetName:target.name,artifact:{id:a.id,name:a.name,image:a.image},duration:2600
  });
  return true;
}


// Sweetie Bot and Helements: only the server decides round modifiers and artifact ownership.
function applySweetieBot(r,caster,target){
  if(!r||!caster||!target||caster.id===target.id||target.surrendered)return false;
  if(!playedCardIds(r.played?.[target.id]).length)return false;
  if(r.roundFX?.sweetieHalved?.includes(target.id))return false;
  if(isProtectedFrom(r,target.id,caster.id)){
    io.to(r.code).emit('specialBlocked',{targetId:target.id,targetName:target.name,sourceName:'Sweetie Bot'});
    return false;
  }
  if(!r.roundFX.sweetieHalved)r.roundFX.sweetieHalved=[];
  if(!r.roundFX.sweetieHalved.includes(target.id))r.roundFX.sweetieHalved.push(target.id);
  const played=playedCardIds(r.played[target.id]).map(id=>byId[id]).filter(x=>x?.type==='normal');
  const base=Math.max(0,...played.map(x=>Number(x[r.category]||0)));
  const current=Math.max(0,base+(r.roundBuff?.[target.id]?.[r.category]||0)+(r.roundFX?.debuff?.[target.id]||0)+(r.category==='strength'?(r.roundFX?.strengthDebuff?.[target.id]||0):0));
  const animationPauseToken=pauseSelectionForAnimation(r,25000,{acknowledge:true});
  io.to(r.code).emit('mlpSpecialActivated',{animationPauseToken,cardId:'sweetie_bot',casterId:caster.id,targetId:target.id,previousValue:current,newValue:Math.ceil(current/2),category:r.category});
  return true;
}
function grantHelements(r,caster){
  const missing=artifacts.filter(a=>!(caster.artifacts||[]).includes(a.id));
  if(!missing.length)return null;
  const card=missing[Math.floor(Math.random()*missing.length)];
  const countBefore=new Set(caster.artifacts||[]).size;
  caster.artifacts.push(card.id);
  // Attach the permanent reward to the consumed action for an exact undo
  // if the round is cancelled. This also works for Chrysalis copying Helements.
  const historyEntry=[...(r.specialHistory||[])].reverse().find(entry=>
    resolveResumedId(r,entry.playerId)===caster.id &&
    (entry.effect==='helements'||entry.effect==='chrysalis') &&
    !entry.grantedHelementsArtifactId);
  if(historyEntry)historyEntry.grantedHelementsArtifactId=card.id;
  const animationPauseToken=pauseSelectionForAnimation(r,35000,{acknowledge:true});
  io.to(r.code).emit('mlpSpecialActivated',{animationPauseToken,cardId:'helements_of_armory',casterId:caster.id,playerId:caster.id,grantedArtifactName:card.name,grantedArtifactImageUrl:card.image,deckCountBefore:countBefore,deckCountAfter:countBefore+1});
  io.to(r.code).emit('artifactFound',{playerId:caster.id,playerName:caster.name,card,artifacts:caster.artifacts.map(id=>byId[id]).filter(Boolean),collected:countBefore+1,total:artifacts.length});
  return card;
}

function requestTarget(socket,r,p,sourceCard,action,mode='any',title='Wähle einen Gegner'){
  const targets=availableTargets(r,p,mode);
  if(!targets.length){socket.emit('errorMsg','Für diesen Effekt gibt es gerade kein gültiges Ziel.');return false;}
  socket.data.pendingSpecial={room:r.code,round:r.round,action,sourceCardId:sourceCard.id};
  socket.emit('specialTargetRequest',{title,card:sourceCard,targets:targets.map(t=>({id:t.id,name:t.name,selected:!!t.selected,handCount:t.hand.length}))});
  return true;
}
function cozyGiveChoiceOptions(r,p){
  const cards=(p?.hand||[]).map(id=>byId[id]).filter(Boolean);
  const normals=cards.filter(c=>c.type==='normal');
  return normals.length?normals:cards;
}
// Chrysalis copies the RESOLVED effect, not Chrysalis again if her target
// previously copied something. Each round has a separate history.
function lastEnemySpecialEffect(r,p){
  for(const item of [...(r.specialHistory||[])].reverse()){
    if(item.playerId===p.id)continue;
    const card=byId[item.resolvedCardId||item.cardId];
    if(card?.type==='special'&&card.effect!=='chrysalis')return card;
  }
  return null;
}
// Selection dialogs are transient. They must never survive a new round,
// timeout, surrender, cancel, or disconnect and lock later turns.
function returnUnchosenSpecialCards(r,pending){
  if(!pending?.choices?.length)return;
  if(pending.action==='sunset')r.normalDeck.unshift(...pending.choices);
  else if(pending.action==='diamonddogs')r.normalDiscard.push(...pending.choices);
}
function clearSpecialChoice(socket,r,notify=false){
  if(!socket)return false;
  const pending=socket.data.pendingSpecial;
  if(pending?.room===r.code && pending.round===r.round){
    returnUnchosenSpecialCards(r,pending);
    finishJokerChoicePause(r,pending);
    finishSelectionChoicePause(r,pending.chandraChoicePauseToken);
  }
  const flutter=socket.data.pendingFlutter;
  if(flutter?.room===r.code && flutter.round===r.round){r.normalDeck.unshift(...flutter.choices);}
  const had=!!(socket.data.pendingSpecial||socket.data.pendingFlutter||socket.data.pendingRarity);
  socket.data.pendingSpecial=null;
  socket.data.pendingFlutter=null;
  socket.data.pendingRarity=null;
  if(had&&notify)socket.emit('specialChoicesCancelled');
  return had;
}
function clearRoomSpecialChoices(r){
  for(const p of roomPlayers(r)){
    if(p.isBot)continue;
    const socket=io.sockets.sockets.get(p.id);
    if(socket)clearSpecialChoice(socket,r,true);
  }
}
function pendingForCurrentSelection(socket,r){
  const q=socket.data.pendingSpecial;
  if(!q||!r||r.phase!=='select'||q.room!==r.code||q.round!==r.round){
    if(q)clearSpecialChoice(socket,r,true);
    return null;
  }
  return q;
}
// WINDCHAOS V2 – serverseitiger Handtausch ohne Änderungen an anderen Specials.
// Der Effekt wird beim Ausspielen auf dem Server durchgeführt; die Clients animieren nur.
function applyWindchaos(r,caster){
  if(!r||!caster||r.phase!=='select'||(r.windchaosUntil||0)>Date.now())return false;
  // Spezialkarte zuerst vollständig zeigen (2,5 s) und erst danach den Tornado.
  // Während BEIDER Phasen ist die Auswahl gesperrt; sonst würde die Runde mitten
  // in der sichtbaren Animation weiterlaufen.
  const introDelay=2800;
  const duration=4400; // Nur die Tornadoanimation.
  const totalDuration=introDelay+duration+200; // Kleiner Puffer für die Darstellung.
  const targets=activePlayers(r).filter(t=>t.id!==caster.id);
  const targetIds=targets.map(t=>t.id);
  const match=r.matchId,round=r.round;
  // Vor dem Tausch senden, damit jeder Browser die alten Karten animieren kann.
  r.windchaosUntil=Date.now()+totalDuration;
  r.windchaosCasterId=caster.id;
  io.to(r.code).emit('windchaosAnimation',{casterId:caster.id,casterName:caster.name,targetIds,duration,introDelay});
  // Bereits geplante Bot-Aktionen nicht während der Tornadoanimation ausführen.
  clearBotTimers(r);
  for(const t of targets){
    if(t.pendingForcedDiscard?.timer)clearTimeout(t.pendingForcedDiscard.timer);
    t.pendingForcedDiscard=null;
    if(!t.isBot){
      const targetSocket=io.sockets.sockets.get(t.id);
      if(targetSocket)clearSpecialChoice(targetSocket,r,true);
    }
    discardJokerPlayedEntry(r,t.id);
    if(r.played)delete r.played[t.id];
    for(const id of t.hand)discardCard(r,id);
    t.hand=[];
    t.selected=null;
    t.lastPlayedCardId=null;
    // Hand wird wie zu Spielbeginn neu ausgeteilt, inklusive Abbau der Zeitstrafe.
    t.timeoutPenaltyCount=0;
    t.hand.push(...drawNormalForHand(r,t,NORMAL_HAND_TARGET));
    const specialCard=drawSpecialOnly(r,t.hand);
    if(specialCard)t.hand.push(specialCard);
  }
  // The normal selection clock stays frozen during the card reveal and tornado.
  // It resumes with exactly the seconds that were left before Windchaos.
  pauseSelectionForAnimation(r,totalDuration);
  io.to(r.code).emit('notice',`${caster.name} entfesselt WINDCHAOS! ${targets.length} gegnerische Hand/Hände werden neu verteilt.`);
  sendState(r);
  setTimeout(()=>{
    if(!rooms.has(r.code)||r.matchId!==match||r.round!==round||r.phase!=='select')return;
    r.windchaosUntil=0;
    r.windchaosCasterId=null;
    sendState(r);
    scheduleBotsForSelect(r);
    maybeEvaluate(r);
  },totalDuration);
  return true;
}

// Host-controlled group read receipt, with the selection timer stopped on
// the server. Bots are automatically marked read; abandoned rooms recover.
function finishSpecialReadGate(r){
  const gate=r?.specialReadGate;if(!gate)return;
  r.specialReadGate=null;
  // First dismiss every reader's modal; only THEN broadcast the visual
  // animation and begin the effect. Keep the penalty timer paused throughout.
  io.to(r.code).emit('specialReadFinished',{token:gate.token});
  if(r.phase==='select'){
    const c=byId[gate.cardId],p=r.players.get(resolveResumedId(r,gate.casterId));
    if(c&&p){
      if(c.effect!=='changelingjoker'){
        pauseSelectionForAnimation(r,c.effect==='windchaos'?7600:c.effect==='queen_chandra'?11300:2700);
        io.to(r.code).emit('specialPlayed',{playerId:p.id,name:p.name,card:c});
      }else io.to(r.code).emit('notice',p.name+' spielt Changeling Joker.');
    }
    if(typeof gate.afterRead==='function'){
      try{gate.afterRead();}catch(err){console.error('[MLP] Spezialeffekt nach Lesebestätigung:',err);}
    }
  }
  finishSelectionChoicePause(r,gate.pauseToken);
  if(r.phase==='select'){sendState(r);scheduleBotsForSelect(r);maybeEvaluate(r);}
}
function updateSpecialReadGate(r,now=Date.now()){
  const gate=r?.specialReadGate;if(!gate)return;
  if(r.phase!=='select'){finishSpecialReadGate(r);return;}
  for(const id of gate.waiting){
    const p=r.players.get(id);
    if(!p||p.isBot||p.surrendered||(p.disconnectedAt&&now-p.disconnectedAt>8000))gate.waiting.delete(id);
  }
  if(!gate.waiting.size||now>=gate.expiresAt){finishSpecialReadGate(r);return;}
  io.to(r.code).emit('specialReadUpdate',{token:gate.token,waiting:[...gate.waiting].map(id=>r.players.get(id)?.name||'Spieler')});
}
function startSpecialReadGate(r,p,c){
  if(!r.specialReadConfirm||r.phase!=='select')return;
  const waiting=new Set(roomPlayers(r).filter(x=>!x.isBot&&!x.surrendered&&!x.disconnectedAt).map(x=>x.id));
  const pauseToken=pauseSelectionForChoice(r);
  const gate={token:crypto.randomUUID(),round:r.round,pauseToken,waiting,cardId:c.id,casterId:p.id,name:p.name,expiresAt:Date.now()+120000};
  r.specialReadGate=gate;
  io.to(r.code).emit('specialReadRequired',{token:gate.token,round:r.round,
    name:p.name,card:c,waiting:[...waiting].map(id=>r.players.get(id)?.name||'Spieler')});
  if(!waiting.size)setTimeout(()=>updateSpecialReadGate(r),0);
}
// A cancelled round must never permanently consume an unresolved action card.
function refundCancelledRoundSpecials(r,reason='Runde ohne Wertung'){
  const history=Array.isArray(r.specialHistory)?r.specialHistory:[];
  const refunded=[];
  for(const entry of history){
    const player=r.players.get(resolveResumedId(r,entry.playerId));
    if(!player||player.surrendered||!byId[entry.cardId])continue;
    // Only undo cards that actually went into the reward discard this round.
    const index=r.rewardDiscard.lastIndexOf(entry.cardId);
    if(index<0)continue;
    r.rewardDiscard.splice(index,1);
    player.hand.push(entry.cardId);
    if(entry.grantedHelementsArtifactId){
      // Only reverse the artifact created by this exact play, never pre-existing
      // artifacts or rewards obtained through a completed round.
      const artifactIndex=player.artifacts.indexOf(entry.grantedHelementsArtifactId);
      if(artifactIndex>=0){
        player.artifacts.splice(artifactIndex,1);
        io.to(r.code).emit('artifactFound',{
          playerId:player.id,playerName:player.name,card:null,
          artifacts:player.artifacts.map(id=>byId[id]).filter(Boolean),
          collected:new Set(player.artifacts).size,total:artifacts.length,
          rollback:true
        });
        io.to(player.id).emit('notice','↩ Helements of Armory: Das Artefakt wurde wegen des Rundenabbruchs zurückgenommen.');
      }
    }
    if(entry.effect==='luck')player.luckBoostActive=false;
    player.specialUsed=Math.max(0,(player.specialUsed||0)-1);
    refunded.push({playerId:player.id,card:byId[entry.cardId]});
  }
  if(refunded.length){
    io.to(r.code).emit('specialsRefunded',{reason,refunded:refunded.map(x=>({playerId:x.playerId,cardName:x.card.name}))});
    for(const item of refunded)io.to(item.playerId).emit('notice','↩ Deine Spezialkarte '+item.card.name+' wurde zurückgegeben: '+reason+'.');
  }
  r.specialHistory=[];
  return refunded.length;
}
function consumeSpecial(r,p,c){
  const i=p.hand.indexOf(c.id);
  if(i<0)return false;
  p.hand.splice(i,1);r.rewardDiscard.push(c.id);
  p.specialUsed=(p.specialUsed||0)+1;
  p.normalPlayBlockedUntil=Date.now()+1000;
  p.botTestSpecialReady=false;
  r.specialHistory.push({playerId:p.id,cardId:c.id,effect:c.effect});
  // Begin the optional read phase before any visual is broadcast.
  // If enabled, the effect and all visuals run ONLY after all acknowledgements.
  startSpecialReadGate(r,p,c);
  if(!r.specialReadGate){
    if(c.effect!=='changelingjoker'){
      pauseSelectionForAnimation(r,c.effect==='windchaos'?7600:c.effect==='queen_chandra'?11300:2700);
      io.to(r.code).emit('specialPlayed',{playerId:p.id,name:p.name,card:c});
    }else io.to(r.code).emit('notice',p.name+' spielt Changeling Joker.');
  }
  return true;
}
// Serialize special cards from ALL players of one room. The first request
// wins FIFO order; no later effect or animation can begin before the previous
// animation, reading screen and target choices have finished.
function startSpecialSequence(r,socket,cardId){
  if(!r||r.phase!=='select')return;
  let seq=r.specialSequence;
  if(!seq){
    seq={active:null,queue:[],matchId:r.matchId,round:r.round,
      pauseToken:pauseSelectionForChoice(r)};
    r.specialSequence=seq;
  }
  if(seq.active){
    seq.queue.push({playerId:socket.id,cardId,matchId:r.matchId,round:r.round});return;
  }
  const p=r.players.get(socket.id),card=byId[cardId];
  if(!p||p.surrendered||!card||card.type!=='special'||!p.hand.includes(cardId)||!mayUseSpecial(p)){
    socket.emit('notice','Die wartende Spezialkarte ist nicht mehr verfügbar.');
    tickSpecialSequence(r);return;
  }
  seq.active={playerId:p.id,cardId,startedAt:Date.now()};
  const used=p.specialUsed||0;
  try{
    // This is the normal, server-validated implementation of every card.
    socket.specialSequenceExecute(cardId);
  }catch(err){console.error('[MLP] Spezialkarten-Warteschlange:',err);}
  if((p.specialUsed||0)===used){
    seq.active=null;
    tickSpecialSequence(r);
    return;
  }
  // Even cards with no custom visual get their own 2.7s presentation.
  tickSpecialSequence(r);
}
function tickSpecialSequence(r){
  const seq=r?.specialSequence;
  if(!seq)return;
  if(r.specialSequenceTimer){clearTimeout(r.specialSequenceTimer);r.specialSequenceTimer=null;}
  const valid=rooms.has(r.code)&&r.phase==='select'&&r.matchId===seq.matchId&&r.round===seq.round;
  if(!valid){r.specialSequence=null;return;}
  const active=seq.active,now=Date.now();
  if(active){
    const currentId=resolveResumedId(r,active.playerId);
    const socket=io.sockets.sockets.get(currentId);
    const waitingChoice=!!(socket?.data?.pendingSpecial||socket?.data?.pendingFlutter||
      socket?.data?.pendingRarity);
    const pendingDiscard=roomPlayers(r).some(p=>p.pendingForcedDiscard);
    const otherLocks=!![...(r.selectionPauseLocks?.keys()||[])].find(id=>id!==seq.pauseToken);
    const needsMore=!!r.specialReadGate||waitingChoice||pendingDiscard||otherLocks||
      (r.windchaosUntil||0)>now;
    if(needsMore&&now-active.startedAt<220000){
      r.specialSequenceTimer=setTimeout(()=>tickSpecialSequence(r),250);return;
    }
    if(needsMore&&now-active.startedAt>=220000){
      // Recover from abandoned target-choice dialogs. Never freeze the room.
      if(socket)clearSpecialChoice(socket,r,true);
      if(r.specialReadGate)finishSpecialReadGate(r);
    }
    seq.active=null;
  }
  while(seq.queue.length){
    const next=seq.queue.shift(),id=resolveResumedId(r,next.playerId);
    const socket=io.sockets.sockets.get(id);
    if(!socket||!socket.connected||next.round!==r.round||next.matchId!==r.matchId)continue;
    const p=r.players.get(id);
    if(!p||p.surrendered||!p.hand.includes(next.cardId)||!mayUseSpecial(p))continue;
    io.to(r.code).emit('specialQueueAdvance',{playerName:p.name,cardId:next.cardId});
    startSpecialSequence(r,socket,next.cardId);
    return;
  }
  r.specialSequence=null;
  finishSelectionChoicePause(r,seq.pauseToken);
  if(r.deferredGameOver){
    const pending=r.deferredGameOver;r.deferredGameOver=null;
    const champ=r.players.get(resolveResumedId(r,pending.championId));
    if(champ)endGame(r,champ,pending.reason);
  }else if(r.phase==='select'){sendState(r);scheduleBotsForSelect(r);maybeEvaluate(r);}
}
function specialAllowance(){return 1}
function mayUseSpecial(p){return (p.specialUsed||0)<specialAllowance(p) || !!p.botTestSpecialReady}
function forceDiscardChoice(r,target,sourceName){
  if(!target||!target.hand.length)return;
  if(target.pendingForcedDiscard?.timer)clearTimeout(target.pendingForcedDiscard.timer);
  const token=`${Date.now()}-${Math.random()}`;
  const auto=()=>{
    if(!target.pendingForcedDiscard||target.pendingForcedDiscard.token!==token||!target.hand.length)return;
    const normals=target.hand.filter(id=>byId[id]?.type==='normal');
    const pool=normals.length?normals:target.hand;
    const id=target.isBot
      ? [...pool].sort((a,b)=>(byId[a]?.[r.category]||0)-(byId[b]?.[r.category]||0))[0]
      : pool[Math.floor(Math.random()*pool.length)];
    target.hand.splice(target.hand.indexOf(id),1);discardCard(r,id);
    target.pendingForcedDiscard=null;
    if(!target.isBot)io.to(target.id).emit('specialDone',{text:`${sourceName}: Eine Karte wurde automatisch abgelegt.`});
    emitImpact(r,'discard',target.id,`${target.name} legt 1 Karte ab.`);
    sendState(r);maybeEvaluate(r);setTimeout(()=>{try{maybeEvaluate(r)}catch(e){}},180);
  };
  const delay=target.isBot?550:8000;
  const timer=setTimeout(auto,delay);
  target.pendingForcedDiscard={token,sourceName,timer};
  if(!target.isBot)io.to(target.id).emit('forcedDiscardRequest',{title:`${sourceName}: Lege 1 Handkarte ab`,cards:target.hand.map(id=>byId[id]).filter(Boolean)});
}



// Starlight: the caster chooses exactly one discard for EACH eligible opponent.
// Choices are resolved server-side and never expose the hand to other players.
function nextStarlightDiscardChoice(socket,r,caster){
  const pending=socket?.data?.pendingSpecial;
  if(!pending||pending.action!=='starlight-cards'||pending.room!==r.code||pending.round!==r.round)return;
  while(pending.remainingTargetIds.length){
    const target=r.players.get(pending.remainingTargetIds.shift());
    if(!target||target.id===caster.id||target.surrendered||!target.hand.length)continue;
    if(isProtectedFrom(r,target.id,caster.id)){
      io.to(r.code).emit('specialBlocked',{targetId:target.id,targetName:target.name,sourceName:'Starlight Glimmer'});
      continue;
    }
    pending.targetId=target.id;
    pending.choices=[...target.hand];
    socket.emit('specialCardRequest',{
      title:`Starlight Glimmer: Welche Karte muss ${target.name} ablegen?`,
      cards:target.hand.map(id=>byId[id]).filter(Boolean)
    });
    return;
  }
  socket.data.pendingSpecial=null;
  socket.emit('specialDone',{text:'Starlight Glimmer: Du hast für jeden erreichbaren Gegner eine Handkarte zum Ablegen bestimmt.'});
  sendState(r);
  maybeEvaluate(r);
}
function startStarlightDiscardChoices(socket,r,caster,source){
  socket.data.pendingSpecial={
    room:r.code,round:r.round,action:'starlight-cards',sourceCardId:source.id,
    remainingTargetIds:roomPlayers(r).filter(t=>t.id!==caster.id&&!t.surrendered).map(t=>t.id)
  };
  nextStarlightDiscardChoice(socket,r,caster);
}

function botTargets(r,p,mode='any'){
  return availableTargets(r,p,mode).filter(t=>!t.surrendered);
}
function botTarget(r,p,mode='any'){
  const pool=botTargets(r,p,mode);
  if(!pool.length)return null;
  // Bots bevorzugen Spieler, die dem Artefaktsieg näher sind, bleiben aber nicht perfekt.
  pool.sort((a,b)=>(new Set(b.artifacts||[]).size-new Set(a.artifacts||[]).size)||((b.hand?.length||0)-(a.hand?.length||0)));
  return Math.random()<.68?pool[0]:pool[Math.floor(Math.random()*pool.length)];
}
function botNormalCards(p,category){
  return p.hand.map(id=>byId[id]).filter(c=>c?.type==='normal').sort((a,b)=>(b[category]||0)-(a[category]||0));
}
function botChooseNormalIds(r,p,count=1){
  let cards=botNormalCards(p,r.category);
  if(cards.length>1&&p.lastPlayedCardId){
    const without=cards.filter(c=>c.id!==p.lastPlayedCardId);
    if(without.length)cards=without;
  }
  const chosen=[];
  while(cards.length&&chosen.length<count){
    const top=cards.slice(0,Math.min(3,cards.length));
    const pick=Math.random()<.74?top[0]:top[Math.floor(Math.random()*top.length)];
    chosen.push(pick.id);
    cards=cards.filter(c=>c.id!==pick.id);
  }
  return chosen;
}
function botDiscardWorst(r,p){
  if(!p?.hand?.length)return null;
  const normals=p.hand.filter(id=>byId[id]?.type==='normal');
  let id;
  if(normals.length){
    id=[...normals].sort((a,b)=>(byId[a]?.[r.category]||0)-(byId[b]?.[r.category]||0))[0];
  }else id=p.hand[Math.floor(Math.random()*p.hand.length)];
  p.hand.splice(p.hand.indexOf(id),1);discardCard(r,id);return id;
}
function botKeepBestNormal(ids,category){
  return [...ids].sort((a,b)=>(byId[b]?.[category]||0)-(byId[a]?.[category]||0))[0]||null;
}
function botHasNegative(r,p){
  return fxHas(r,'skipped',p.id)||fxHas(r,'forcedLose',p.id)||!!r.roundFX?.debuff?.[p.id]||!!r.roundFX?.strengthDebuff?.[p.id];
}
function botApplySpecial(r,p,c){
  const effect=c.effect;
  if(effect==='changelingjoker'){
    const best=[...normal].sort((a,b)=>Number(b[r.category]||0)-Number(a[r.category]||0))[0];
    if(best)commitJokerNormal(r,p,best.id);
    return;
  }
  if(effect==='helements'){grantHelements(r,p);gameOverIfNeeded(r);return;}
  if(effect==='sweetiebot'){const t=botTarget(r,p,'played_unhalved');if(t)applySweetieBot(r,p,t);return;}
  const targetAny=()=>botTarget(r,p,'any');
  const targetHand=()=>botTarget(r,p,'hand');
  if(effect==='artifactcopy'||effect==='artifactsteal'){
    const t=botTarget(r,p,'artifact_new');
    if(t){const options=artifactMagicOptions(p,t);if(options.length){applyArtifactMagic(r,p,t,options[0],effect);gameOverIfNeeded(r);}}
  }else if(effect==='shadowform'){
    const t=botTarget(r,p,'artifact');if(t)applyShadowForm(r,p,t);
  }else if(effect==='windchaos'){
    applyWindchaos(r,p);
  }else if(effect==='rainbow'){
    r.roundBuff[p.id]={...(r.roundBuff[p.id]||{}),speed:(r.roundBuff[p.id]?.speed||0)+2};
  }else if(effect==='applejack'){
    r.roundBuff[p.id]={...(r.roundBuff[p.id]||{}),strength:(r.roundBuff[p.id]?.strength||0)+1};
  }else if(effect==='pinkie'){
    p.hand.push(...drawNormal(r,1));
  }else if(effect==='twilight'){
    p.hand.push(...drawNormal(r,2));
  }else if(effect==='fluttershy'){
    const d=drawNormal(r,2),keep=botKeepBestNormal(d,r.category);
    if(keep)p.hand.push(keep);
    r.normalDiscard.push(...d.filter(id=>id!==keep));
  }else if(effect==='rarity'){
    botDiscardWorst(r,p);p.hand.push(...drawNormal(r,1));
  }else if(effect==='tirek'){
    const t=targetAny();if(t)addDebuff(r,t.id,-2,p.id,'Tirek');
  }else if(effect==='stormking'){
    fxAdd(r,'stormKing',p.id);
  }else if(effect==='flimflam'){
    const t=botTarget(r,p,'played_trade');if(t)swapPlayedNormals(r,p,t);
  }else if(effect==='cozy'){
    const t=targetHand();
    if(t&&t.hand.length&&p.hand.length){
      const stolenId=t.hand[Math.floor(Math.random()*t.hand.length)];
      t.hand.splice(t.hand.indexOf(stolenId),1);
      const givePool=p.hand.filter(id=>byId[id]?.type==='normal');
      const pickFrom=(givePool.length?givePool:p.hand);
      const giveId=[...pickFrom].sort((a,b)=>(byId[a]?.[r.category]||0)-(byId[b]?.[r.category]||0))[0]||pickFrom[0];
      p.hand.splice(p.hand.indexOf(giveId),1);
      p.hand.push(stolenId);
      t.hand.push(giveId);
      emitImpact(r,'cozy',[t.id,p.id],`${p.name} stiehlt ${t.name} zufällig 1 Karte und tauscht sie aus.`);
    }
  }else if(effect==='sludge'||effect==='maneiac'){
    const t=targetHand();if(t&&t.hand.length){
      const normals=t.hand.filter(id=>byId[id]?.type==='normal');
      const pool=normals.length?normals:t.hand;
      const id=effect==='sludge'
        ? [...pool].sort((a,b)=>(byId[b]?.[r.category]||0)-(byId[a]?.[r.category]||0))[0]
        : pool[Math.floor(Math.random()*pool.length)];
      t.hand.splice(t.hand.indexOf(id),1);discardCard(r,id);emitImpact(r,effect,t.id,`${t.name} muss ${byId[id]?.name||'eine Karte'} ablegen.`);
    }
  }else if(effect==='diamonddogs'){
    const t=targetAny();if(t)diamondDogsThief(r,p,t);
  }else if(effect==='nightmare'){
    r.forcedNextCategory='magic';io.to(r.code).emit('specialImpact',{effect:'nightmare',targetIds:[],text:'Die nächste Runde wird automatisch Magie.'});
  }else if(effect==='hydra'){
    const redrawCount=p.hand.length;
    const old=[...p.hand];
    p.hand.length=0;
    for(const id of old)discardCard(r,id);
    p.hand.push(...drawNormalForHand(r,p,redrawCount));
  }else if(effect==='cockatrice'){
    const t=targetAny();if(t)skipPlayerThisRound(r,t.id,p.id,'Cockatrice','cockatrice');
  }else if(effect==='bugbear'){
    const t=targetAny();if(t)skipPlayerThisRound(r,t.id,p.id,'Bugbear');
  }else if(effect==='manticore'){
    let id=null,zone=null;
    if(r.normalDiscard.length){id=botKeepBestNormal(r.normalDiscard,r.category);zone='normal';}
    else if(r.rewardDiscard.length){id=r.rewardDiscard[r.rewardDiscard.length-1];zone='reward';}
    if(id){const pile=zone==='normal'?r.normalDiscard:r.rewardDiscard;const i=pile.indexOf(id);if(i>=0)pile.splice(i,1);p.hand.push(id);}
  }else if(effect==='timberwolves'){
    fxAdd(r,'doubleNormal',p.id);
  }else if(effect==='grogar'){
    let best=r.category,bestVal=-1;
    for(const cat of CATEGORIES){
      if(wouldMakeThreeCategories(r,cat,{replaceCurrent:true}))continue;
      const v=Math.max(0,...botNormalCards(p,cat).map(x=>x[cat]||0));
      if(v>bestVal){bestVal=v;best=cat;}
    }
    r.category=best;if(Array.isArray(r.categoryHistory)&&r.categoryHistory.length)r.categoryHistory[r.categoryHistory.length-1]=best;
    io.to(r.code).emit('categoryOverride',{round:r.round,category:best,label:CATEGORY_LABEL[best],icon:CATEGORY_ICON[best],source:'Grogar'});
  }else if(effect==='sombra'){
    const t=botTarget(r,p,'played');if(t)registerSombraTribute(r,p,t);
  }else if(effect==='daybreaker'){
    fxAdd(r,'autoWinner',p.id);
  }else if(effect==='luck'){
    p.luckBoostActive=true;
  }else if(effect==='ironwill'){
    r.roundFX.artifactBlocked=true;io.to(r.code).emit('specialImpact',{effect:'ironwill',targetIds:[],text:'Artefaktziehungen sind für diese Runde blockiert.'});
  }else if(effect==='ponyshadows'){
    const t=targetAny();if(t)markForcedLose(r,t.id,p.id,'Pony of Shadows','shadow');
  }else if(effect==='windigos'){
    for(const t of roomPlayers(r))if(t.id!==p.id&&!t.surrendered)skipPlayerThisRound(r,t.id,p.id,'Windigos');
  }else if(effect==='sunset'){
    const t=botTarget(r,p,'played');if(t)registerSunsetMirror(r,p,t);
  }else if(effect==='discord'){
    if(!r.discordPending)r.discordPending={casterId:p.id};
  }else if(effect==='starlight'){
    for(const t of roomPlayers(r)){
      if(t.id===p.id||t.surrendered||!t.hand.length)continue;
      if(isProtectedFrom(r,t.id,p.id)){io.to(r.code).emit('specialBlocked',{targetId:t.id,targetName:t.name,sourceName:'Starlight Glimmer'});continue;}
      // Bot chooses each opponent's strongest normal card in the active category.
      const pool=t.hand.filter(id=>byId[id]?.type==='normal');
      const candidates=pool.length?pool:t.hand;
      const id=[...candidates].sort((a,b)=>(byId[b]?.[r.category]||0)-(byId[a]?.[r.category]||0))[0];
      if(!id)continue;
      t.hand.splice(t.hand.indexOf(id),1);discardCard(r,id);
      emitImpact(r,'discard',t.id,`${t.name} muss ${byId[id]?.name||'eine Karte'} ablegen.`);
    }
  }else if(effect==='trixie'){
    clearNegativeEffects(r,p.id);io.to(r.code).emit('specialCleansed',{playerId:p.id,name:p.name});
  }else if(effect==='ahuizotl'){
    const t=botTarget(r,p,'played');if(t)addDebuff(r,t.id,-2,p.id,'Ahuizotl');
  }else if(effect==='lightningdust'){
    const t=targetAny();if(t)markForcedLose(r,t.id,p.id,'Lightning Dust','lightning');
  }else if(effect==='gilda'){
    const t=targetHand();if(t&&t.hand.length){const id=t.hand[Math.floor(Math.random()*t.hand.length)];t.hand.splice(t.hand.indexOf(id),1);p.hand.push(id);emitImpact(r,'steal',[t.id,p.id],`${p.name} nimmt eine zufällige Karte von ${t.name}.`);}
  }else if(effect==='sphinx'){
    const normals=p.hand.filter(id=>byId[id]?.type==='normal').sort((a,b)=>(byId[a]?.[r.category]||0)-(byId[b]?.[r.category]||0));
    const specials=p.hand.filter(id=>byId[id]?.type==='special');
    let chosen=normals.filter(id=>(byId[id]?.[r.category]||0)<=5).slice(0,4);
    if(!chosen.length)chosen=normals.slice(0,Math.min(2,normals.length));
    if(chosen.length<2 && specials.length && p.hand.length>3)chosen=[...chosen,...specials.slice(0,Math.min(4-chosen.length,1))];
    chosen=[...new Set(chosen)].slice(0,4);
    const drawn=[];
    for(const id of chosen){
      const idx=p.hand.indexOf(id);
      if(idx<0)continue;
      p.hand.splice(idx,1);discardCard(r,id);
      const replacement=drawEquivalentReplacement(r,id,p);
      if(replacement)drawn.push(replacement);
    }
    if(drawn.length)p.hand.push(...drawn);
  }
}
function botUsableSpecials(r,p){
  const history=!!lastEnemySpecialEffect(r,p);
  return p.hand.map(id=>byId[id]).filter(c=>c?.type==='special').filter(c=>{
    if(c.effect==='rainbow'||c.effect==='stormking')return r.category==='speed';
    if(c.effect==='applejack')return r.category==='strength';
    if(c.effect==='chrysalis')return history;
    if(c.effect==='luck')return !p.luckBoostActive;
    if(c.effect==='sweetiebot')return botTargets(r,p,'played_unhalved').length>0;
    if(c.effect==='helements')return (p.artifacts||[]).length<artifacts.length;
    if(c.effect==='ahuizotl')return botTargets(r,p,'played').length>0;
    if(c.effect==='flimflam')return playedCardIds(r.played?.[p.id]).length>0 && !r.played?.[p.id]?.jokerVirtual && botTargets(r,p,'played_trade').length>0;
    if(c.effect==='sunset')return playedCardIds(r.played?.[p.id]).length>0 && botTargets(r,p,'played').length>0;
    if(c.effect==='sombra')return botTargets(r,p,'played').length>0;
    if(c.effect==='discord')return !r.discordPending;
    if(c.effect==='cozy')return botTargets(r,p,'hand').length>0 && p.hand.length>1;
    if(['sludge','maneiac','gilda'].includes(c.effect))return botTargets(r,p,'hand').length>0;
    if(['tirek','bugbear','cockatrice','ponyshadows','lightningdust'].includes(c.effect))return botTargets(r,p,'any').length>0;
    if(c.effect==='timberwolves')return botNormalCards(p,r.category).length>=2;
    if(c.effect==='manticore')return r.normalDiscard.length+r.rewardDiscard.length>0;
    if(c.effect==='shadowform')return botTargets(r,p,'artifact').length>0;
    if(c.effect==='artifactcopy'||c.effect==='artifactsteal')return botTargets(r,p,'artifact_new').length>0;
    if(c.effect==='trixie')return botHasNegative(r,p);
    if(c.effect==='ironwill')return roomPlayers(r).some(x=>x.id!==p.id&&new Set(x.artifacts||[]).size>=2);
    return true;
  });
}
function botMaybeUseSpecial(r,p,forced=false){
  if((r?.windchaosUntil||0)>Date.now())return false;
  if(!r||r.phase!=='select'||r.discordResolved||!p?.isBot||!r.roundPlayerIds.includes(p.id)||!mayUseSpecial(p)||r.specialReadGate)return false;
  const usable=botUsableSpecials(r,p);if(!usable.length)return false;
  let chance=forced?.86:.42;
  if(new Set(p.artifacts||[]).size>=2)chance+=.08;
  if(Math.random()>chance)return false;
  const priority=['daybreaker','windigos','lightningdust','grogar','bugbear','sombra'];
  usable.sort((a,b)=>priority.indexOf(b.effect)-priority.indexOf(a.effect));
  let source=Math.random()<.55?usable[0]:usable[Math.floor(Math.random()*usable.length)];
  if(!source)return false;
  let effective=source;
  if(source.effect==='chrysalis'){
    const copy=lastEnemySpecialEffect(r,p);
    if(!copy)return false;
    effective=copy;
  }
  if(!consumeSpecial(r,p,source))return false;
  const applyBotSpecial=()=>{
    if(r.phase!=='select')return;
    if(source.effect==='chrysalis'){
      const latest=r.specialHistory[r.specialHistory.length-1];
      if(latest)latest.resolvedCardId=effective.id;
      io.to(r.code).emit('specialCopied',{playerId:p.id,name:p.name,copied:effective});
    }
    botApplySpecial(r,p,effective);
    sendState(r);
    maybeEvaluate(r);
  };
  if(r.specialReadGate)r.specialReadGate.afterRead=applyBotSpecial;
  else applyBotSpecial();
  sendState(r);
  return true;
}
function botCommitNormal(r,p){
  if((r?.windchaosUntil||0)>Date.now())return false;
  if(!r||r.phase!=='select'||!p?.isBot||p.selected||p.surrendered||!r.roundPlayerIds.includes(p.id))return;
  if(r.specialReadGate)return;
  if(Date.now()<(p.normalPlayBlockedUntil||0)){
    botLater(r,()=>botCommitNormal(r,p),Math.max(70,p.normalPlayBlockedUntil-Date.now()+80));
    return;
  }
  const needed=fxHas(r,'doubleNormal',p.id)?2:1;
  const ids=botChooseNormalIds(r,p,needed);
  if(!ids.length)return;
  const entry=r.played[p.id]||{cardIds:[]};
  for(const id of ids){
    if(!p.hand.includes(id))continue;
    p.hand.splice(p.hand.indexOf(id),1);entry.cardIds.push(id);io.to(r.code).emit('cardCommitted',{playerId:p.id,name:p.name});
  }
  if(!entry.cardIds.length)return;
  entry.cardId=entry.cardIds[0];r.played[p.id]=entry;
  if(entry.cardIds.length>=needed){p.selected=true;p.lastPlayedCardId=entry.cardIds[entry.cardIds.length-1];io.to(r.code).emit('playerSelected',{playerId:p.id,name:p.name});}
  sendState(r);maybeEvaluate(r);setTimeout(()=>{try{maybeEvaluate(r)}catch(e){}},180);
}
function scheduleBotsForSelect(r){
  for(const id of (r.roundPlayerIds||[])){
    const p=r.players.get(id);if(!p?.isBot||p.surrendered)continue;
    botLater(r,()=>botMaybeUseSpecial(r,p,false),650+Math.floor(Math.random()*550));
    botLater(r,()=>botCommitNormal(r,p),1550+Math.floor(Math.random()*1000));
  }
}
function scheduleBotDice(r){
  if(!r||r.phase!=='tie')return;
  for(const id of (r.tieIds||[])){
    const p=r.players.get(id);if(!p?.isBot||r.dice[id]!==undefined)continue;
    botLater(r,()=>{
      if(r.phase!=='tie'||!r.tieIds.includes(id)||r.dice[id]!==undefined)return;
      r.dice[id]='rolling';io.to(r.code).emit('diceRolling',{playerId:id,name:p.name});
      botLater(r,()=>completeDiceRoll(r,id),850);
    },600+Math.floor(Math.random()*500));
  }
}
function makeBotPlayer(r){
  const id=`bot:${r.code}:1`;
  return {id,name:'PonyBot',isBot:true,accessory:'changeling',frame:'',hand:[],artifacts:[],selected:null,lastPlayedCardId:null,ready:false,surrendered:false,specialUsed:0,specialExtra:0,pendingForcedDiscard:null};
}
function addBotToRoom(r){
  if(!r||r.phase!=='lobby'||roomPlayers(r).some(p=>p.isBot)||r.players.size>=8)return false;
  const bot=makeBotPlayer(r);r.players.set(bot.id,bot);return true;
}
function removeBotFromRoom(r){
  if(!r||r.phase!=='lobby')return false;
  const bot=roomPlayers(r).find(p=>p.isBot);if(!bot)return false;
  if(bot.pendingForcedDiscard?.timer)clearTimeout(bot.pendingForcedDiscard.timer);
  r.players.delete(bot.id);return true;
}

function refillNormalHands(r){
  const report=[];
  for(const p of roomPlayers(r)){
    if(p.surrendered)continue;
    const have=p.hand.filter(id=>byId[id]?.type==='normal').length;
    const cap=Math.max(0,NORMAL_HAND_TARGET-(p.timeoutPenaltyCount||0));
    // Never refill past 7 total cards, including specials won from the gold deck.
    const need=Math.max(0,Math.min(cap-have,MAX_TOTAL_HAND-p.hand.length));
    const drawn=drawNormalForHand(r,p,need);
    if(drawn.length){
      p.hand.push(...drawn);
      report.push({playerId:p.id,name:p.name,cards:drawn.map(id=>byId[id]).filter(Boolean)});
    }
  }
  if(report.length)io.to(r.code).emit('handRefill',{players:report,target:MAX_TOTAL_HAND});
  return report;
}
function hasAllArtifacts(p){
  return new Set(p.artifacts||[]).size>=artifacts.length;
}
function drawRewardCandidate(r,p,{allowArtifact=true,excludeIds=[]}={}){
  const already=new Set(p.artifacts||[]);
  const excluded=new Set(excludeIds||[]);
  const deferred=[];
  let result=null;
  let attempts=0;

  while(attempts++<220){
    recycleRewardDeck(r);
    const id=r.rewardDeck.pop();
    if(!id)break;
    const card=byId[id];
    if(!card)continue;

    if(excluded.has(id)){
      deferred.push(id);
      continue;
    }

    if(card.type==='artifact'){
      // Iron Will oder Artefakt-Cooldown: in dieser Goldauswahl keine Artefakte.
      if(!allowArtifact || r.roundFX?.artifactBlocked){
        deferred.push(id);
        continue;
      }
      // Ein Artefakt, das dieser Spieler bereits besitzt, wird ihm nicht erneut angeboten.
      if(already.has(card.id)){
        deferred.push(id);
        continue;
      }
    }

    result=id;
    break;
  }

  // Übersprungene Karten bleiben im Goldstapel und werden neu gemischt.
  if(deferred.length){
    r.rewardDeck.push(...deferred);
    r.rewardDeck=shuffle(r.rewardDeck);
  }

  return result;
}
function returnRewardCandidate(r,id){
  if(!id)return;
  r.rewardDeck.push(id);
  r.rewardDeck=shuffle(r.rewardDeck);
}
// ARTIFAKT_PITY_V13: Eine garantierte Karte wird aus dem echten Goldstapel
// bzw. dessen Ablage entnommen, nicht dupliziert. Nur Artefakte, die dem Gewinner fehlen.
function takePityArtifact(r,p){
  const missing=shuffle(artifacts.filter(c=>!(p.artifacts||[]).includes(c.id)));
  if(!missing.length)return null;
  recycleRewardDeck(r);
  for(const card of missing){
    for(const pile of [r.rewardDeck,r.rewardDiscard]){
      const at=pile.lastIndexOf(card.id);
      if(at!==-1){pile.splice(at,1);return card.id;}
    }
  }
  // Falls wirklich alle Kopien in anderen Auswahlen liegen, bleibt die Garantie erhalten.
  // Die Karte wird in dieser seltenen Situation einmalig fuer die Auswahl erstellt.
  return missing[0].id;
}
function beginRewardChoice(r,winnerId){
  winnerId=resolveResumedId(r,winnerId);
  const p=r.players.get(winnerId);
  if(!p||p.surrendered){
    startRound(r,1200);
    return;
  }

  const candidates=[];
  const artifactAllowed=(r.artifactRewardCooldown||0)<=0 && !r.roundFX?.artifactBlocked;
  // Nicht jede 7. Runde: Nur nach einer Pechstraehne von 7 Runden seit dem
  // letzten sichtbaren Artefaktangebot erzwingt die naechste moegliche Goldwahl eins.
  // Die Sperre durch Iron Will und der normale Ein-Wahl-Cooldown bleiben gueltig.
  const lastOffer=r.lastArtifactOfferRound||0;
  const pityDue=artifactAllowed && r.round-lastOffer>=ARTIFACT_PITY_ROUNDS;

  // 2 Goldkarten, aber höchstens EIN Artefakt in derselben Auswahl.
  const first=(pityDue?takePityArtifact(r,p):null)
    ||drawRewardCandidate(r,p,{allowArtifact:artifactAllowed});
  if(first)candidates.push(first);

  const firstIsArtifact=first&&byId[first]?.type==='artifact';
  const second=drawRewardCandidate(r,p,{
    allowArtifact:artifactAllowed&&!firstIsArtifact,
    excludeIds:first?[first]:[]
  });
  if(second)candidates.push(second);

  // Wir zaehlen das ANGEBOT, nicht erst die Wahl: Auch wenn die Special-Karte
  // genommen wird, ist das Artefakt in dieser Runde bereits erschienen.
  if(candidates.some(id=>byId[id]?.type==='artifact')){
    r.lastArtifactOfferRound=r.round;
  }

  if(!candidates.length){
    io.to(r.code).emit('rewardPhaseDone',{winnerId,winnerName:p.name,rewardKind:null});
    startRound(r,1300);
    return;
  }

  r.phase='rewardchoice';
  const token=`reward:${r.round}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  r.pendingReward={winnerId,cards:candidates,token};
  r.rewardChoiceDeadline=Date.now()+18000;
  sendState(r);

  const publicInfo={winnerId,playerName:p.name,count:candidates.length};
  io.to(r.code).emit('rewardChoiceWaiting',publicInfo);

  if(p.isBot){
    botLater(r,()=>{
      if(!r.pendingReward||r.pendingReward.token!==token)return;
      // PonyBot bevorzugt ein fehlendes Artefakt, sonst zufällige Spezialkarte.
      const missingArtifact=candidates.find(id=>byId[id]?.type==='artifact' && !(p.artifacts||[]).includes(id));
      const chosen=missingArtifact||candidates[Math.floor(Math.random()*candidates.length)];
      resolveRewardChoice(r,winnerId,chosen,token);
    },900);
    return;
  }

  io.to(p.id).emit('rewardChoice',{
    token,
    cards:candidates.map(id=>byId[id]).filter(Boolean),
    seconds:18
  });

  if(r.rewardChoiceTimer)clearTimeout(r.rewardChoiceTimer);
  r.rewardChoiceTimer=setTimeout(()=>{
    r.rewardChoiceTimer=null;
    if(!r.pendingReward||r.pendingReward.token!==token)return;
    const auto=candidates[Math.floor(Math.random()*candidates.length)];
    resolveRewardChoice(r,winnerId,auto,token);
  },18000);
}
function resolveRewardChoice(r,winnerId,chosenId,token){
  // Reconnection changes socket IDs; timeouts still capture the old ID.
  // Resolve it before validating and crediting the reward.
  winnerId=resolveResumedId(r,winnerId);
  const pending=r.pendingReward;
  const p=r.players.get(winnerId);
  if(!pending||!p||pending.winnerId!==winnerId)return false;
  if(token&&pending.token!==token)return false;
  if(!pending.cards.includes(chosenId))return false;

  if(r.rewardChoiceTimer){clearTimeout(r.rewardChoiceTimer);r.rewardChoiceTimer=null;}

  const chosen=byId[chosenId];
  const unchosen=pending.cards.filter(id=>id!==chosenId);

  // Nicht gewählte Goldkarte geht zurück in den Goldstapel und kann später wieder auftauchen.
  for(const id of unchosen)returnRewardCandidate(r,id);

  if(chosen?.type==='artifact'){
    if(!(p.artifacts||[]).includes(chosen.id))p.artifacts.push(chosen.id);

    // Nach einem gefundenen Artefakt ist die nächste Goldauswahl garantiert
    // artefaktfrei. Erst die darauffolgende darf wieder eines enthalten.
    r.artifactRewardCooldown=ARTIFACT_REWARD_COOLDOWN;

    io.to(r.code).emit('artifactFound',{
      playerId:p.id,playerName:p.name,card:chosen,
      artifacts:p.artifacts.map(x=>byId[x]).filter(Boolean),
      collected:new Set(p.artifacts).size,total:artifacts.length
    });
  }else if(chosen?.type==='special'){
    p.hand.push(chosen.id);

    // Eine komplette artefaktfreie Goldauswahl verbraucht den Cooldown.
    if((r.artifactRewardCooldown||0)>0){
      r.artifactRewardCooldown=Math.max(0,r.artifactRewardCooldown-1);
    }

  }

  r.pendingReward=null;
  const publicReward={playerId:p.id,playerName:p.name,kind:chosen?.type||null};
  if(chosen?.type==='artifact'){
    // Artefakte sind öffentliche Sammelobjekte.
    io.to(r.code).emit('rewardChosen',{...publicReward,card:chosen});
  }else{
    // Niemals eine geheime Spezialkarte an den gesamten Raum senden.
    io.to(r.code).emit('rewardChosen',{...publicReward,card:null});
    if(!p.isBot)io.to(p.id).emit('rewardChosenPrivate',{...publicReward,card:chosen});
  }
  sendState(r);

  if(gameOverIfNeeded(r))return true;

  io.to(r.code).emit('rewardPhaseDone',{
    winnerId:p.id,winnerName:p.name,rewardKind:chosen?.type||null
  });
  startRound(r,1800);
  return true;
}
// Categories are independently random. Two identical consecutive rolls are fine,
// but a third consecutive roll of the same category is never allowed.
function wouldMakeThreeCategories(r,category,{replaceCurrent=false}={}){
  const history=Array.isArray(r.categoryHistory)?r.categoryHistory:[];
  const preceding=replaceCurrent?history.slice(0,-1):history;
  return preceding.length>=2 &&
    preceding[preceding.length-1]===category &&
    preceding[preceding.length-2]===category;
}
function nextCategory(r){
  if(!Array.isArray(r.categoryHistory))r.categoryHistory=[];
  const choices=CATEGORIES.filter(c=>!wouldMakeThreeCategories(r,c));
  const forced=r.forcedNextCategory;
  r.forcedNextCategory=null;
  r.forceNextCategoryDifferent=false;
  // Nightmare Moon's forced category is honored unless that would cause
  // three identical categories in a row.
  r.category=forced&&choices.includes(forced)?forced:
    choices[Math.floor(Math.random()*choices.length)];
  r.categoryHistory.push(r.category);
  if(r.categoryHistory.length>3)r.categoryHistory=r.categoryHistory.slice(-3);
}
function requiredPlayers(r){ return (r.roundPlayerIds||[]).map(id=>r.players.get(id)).filter(p=>p&&!p.surrendered); }

function resetToLobby(r){
  clearTimers(r);
  clearRoomSpecialChoices(r);
  r.phase='lobby';r.category=null;r.categoryHistory=[];r.roundIntroUntil=null;r.arenaId=null;r.readyLock=false;r.specialReadGate=null;r.specialSequence=null;r.deferredGameOver=null;
  r.round=0;r.played={};r.dice={};r.tieIds=[];r.roundBuff={};r.roundPlayerIds=[];
  r.pendingRoundWinner=null;
  r.postGameReady=new Set();r.forceNextCategoryDifferent=false;r.forcedNextCategory=null;resetRoundFX(r);
  r.watchdogTag=null;r.watchdogSince=0;r.resumedIds=Object.create(null);
  r.normalDeck=[];r.normalDiscard=[];r.rewardDeck=[];r.rewardDiscard=[];r.pendingReward=null;r.artifactRewardCooldown=0;r.lastArtifactOfferRound=0;
  for(const p of roomPlayers(r)){
    p.hand=[];p.artifacts=[];p.roundWins=0;p.consecutiveLosses=0;p.luckBoostActive=false;p.luckRewardPending=0;p.noWinStreak=0;p.hydraRewardsPending=0;p.lossStreak=0;p.lossStreakRewardPending=false;p.normalPlayBlockedUntil=0;p.timeoutPenaltyCount=0;p.selected=null;p.lastPlayedCardId=null;p.ready=false;p.surrendered=false;p.specialUsed=0;p.specialExtra=0;p.botTestSpecialReady=false;p.pendingForcedDiscard=null;
  }
  sendState(r);
  io.to(r.code).emit('backToLobby');
}
function resolveResumedId(r,id){
  if(!r)return id;
  for(let i=0;i<8&&r.resumedIds?.[id];i++)id=r.resumedIds[id];
  return id;
}
function offerRoomTicket(socket,r,p){
  if(!p.resumeToken)p.resumeToken=crypto.randomBytes(32).toString('hex');
  socket.emit('roomResumeToken',{code:r.code,token:p.resumeToken});
}
function restoreSeat(socket,roomCode,ticket){
  if(socket.data.room)return socket.emit('roomResumeFailed','Du bist bereits in einem Raum.');
  const r=rooms.get(String(roomCode||'').toUpperCase());
  if(!r)return socket.emit('roomResumeFailed','Der bisherige Raum existiert nicht mehr (etwa nach einem Server-Neustart).');
  const p=roomPlayers(r).find(x=>!x.isBot&&x.resumeToken&&x.resumeToken===ticket);
  if(!p)return socket.emit('roomResumeFailed','Der Wiederbeitritts-Schlüssel passt nicht zu diesem Raum.');
  const oldId=p.id,newId=socket.id;
  const oldSocket=io.sockets.sockets.get(oldId);
  if(oldSocket&&oldId!==newId){
    oldSocket.data.room=null;oldSocket.emit('roomTakenOver');oldSocket.disconnect(true);
  }
  if(p.disconnectTimer){clearTimeout(p.disconnectTimer);p.disconnectTimer=null;}
  p.disconnectedAt=null;
  r.players.delete(oldId);p.id=newId;r.players.set(newId,p);
  if(r.specialReadGate?.waiting?.delete(oldId))r.specialReadGate.waiting.add(newId);
  r.resumedIds ||= Object.create(null);
  if(oldId!==newId)r.resumedIds[oldId]=newId;
  if(r.hostId===oldId)r.hostId=newId;
  if(r.windchaosCasterId===oldId)r.windchaosCasterId=newId;
  const ids=xs=>(xs||[]).map(id=>id===oldId?newId:id);
  r.roundPlayerIds=ids(r.roundPlayerIds);
  r.tieIds=ids(r.tieIds);
  for(const key of ['played','roundBuff','dice']){
    const obj=r[key];if(obj&&Object.prototype.hasOwnProperty.call(obj,oldId)){obj[newId]=obj[oldId];delete obj[oldId];}
  }
  if(r.roundFX){
    for(const key of ['skipped','forcedLose','protected','autoWinner','hydra','stormKing','doubleNormal'])r.roundFX[key]=ids(r.roundFX[key]);
    for(const key of ['debuff','strengthDebuff']){
      const obj=r.roundFX[key];if(obj&&Object.prototype.hasOwnProperty.call(obj,oldId)){obj[newId]=obj[oldId];delete obj[oldId];}
    }
  }
  for(const h of r.specialHistory||[])if(h.playerId===oldId)h.playerId=newId;
  if(r.pendingReward?.winnerId===oldId)r.pendingReward.winnerId=newId;
  if(r.pendingRoundWinner===oldId)r.pendingRoundWinner=newId;
  if(r.postGameReady?.has(oldId)){r.postGameReady.delete(oldId);r.postGameReady.add(newId);}
  socket.data.room=r.code;socket.join(r.code);
  offerRoomTicket(socket,r,p);
  socket.emit('roomResumed',{code:r.code,phase:r.phase});
  sendState(r);
  if(r.phase==='select'){
    socket.emit('notice','Du bist wieder in deiner laufenden Partie. Die Auswahl läuft weiter.');
    if(!p.selected&&Date.now()>=(r.selectionDeadline||Infinity))handleSelectionTimeout(r);
  }else if(r.phase==='rewardchoice'&&r.pendingReward?.winnerId===newId){
    socket.emit('rewardChoice',{token:r.pendingReward.token,cards:r.pendingReward.cards.map(id=>byId[id]).filter(Boolean),seconds:Math.max(1,Math.ceil((r.rewardChoiceDeadline-Date.now())/1000))});
  }else if(r.phase==='tie'&&r.tieIds.includes(newId))socket.emit('tieStart',{playerIds:r.tieIds,names:r.tieIds.map(id=>r.players.get(id)?.name)});
  if(r.phase==='ready')maybeStartWhenReady(r);
}
function reserveDisconnectedSeat(socket){
  const r=getRoom(socket),p=r?.players.get(socket.id);
  if(!r||!p)return;
  p.disconnectedAt=Date.now();
  clearSpecialChoice(socket,r,false);
  sendState(r);
  io.to(r.code).emit('notice',`${p.name} hat die Verbindung verloren und kann innerhalb von 2 Minuten zurückkehren.`);
  p.disconnectTimer=setTimeout(()=>{
    if(!rooms.has(r.code)||r.players.get(p.id)!==p||!p.disconnectedAt)return;
    removePlayerFromRoom(socket,false);
  },RECONNECT_GRACE_MS);
}
function removePlayerFromRoom(socket,notify=true){
  const r=getRoom(socket);if(!r)return;
  const leaving=r.players.get(socket.id);
  if(leaving?.disconnectTimer){clearTimeout(leaving.disconnectTimer);leaving.disconnectTimer=null;}
  if(leaving?.pendingForcedDiscard?.timer)clearTimeout(leaving.pendingForcedDiscard.timer);
  if(r.phase==='rewardchoice'&&r.pendingReward?.winnerId===socket.id){
    if(r.rewardChoiceTimer){clearTimeout(r.rewardChoiceTimer);r.rewardChoiceTimer=null;}
    for(const id of (r.pendingReward.cards||[]))returnRewardCandidate(r,id);
    r.pendingReward=null;
    startRound(r,900);
  }
  r.players.delete(socket.id);socket.leave(r.code);socket.data.room=null;socket.emit('roomLeft');
  const humans=roomPlayers(r).filter(p=>!p.isBot);
  if(!humans.length){
    clearTimers(r);
    for(const old of roomPlayers(r))if(old.disconnectTimer)clearTimeout(old.disconnectTimer);
    rooms.delete(r.code);return;
  }
  if(r.hostId===socket.id)r.hostId=humans[0].id;
  r.roundPlayerIds=(r.roundPlayerIds||[]).filter(id=>id!==socket.id);
  if(notify)io.to(r.code).emit('notice','Ein Spieler hat den Raum verlassen.');
  sendState(r);
  if(r.phase==='select')maybeEvaluate(r);
  if(r.phase==='ready')maybeStartWhenReady(r);
  if(r.phase==='gameover'&&r.postGameReady&&roomPlayers(r).length&&roomPlayers(r).every(p=>p.isBot||r.postGameReady.has(p.id))){
    setTimeout(()=>{if(rooms.has(r.code)&&r.phase==='gameover')resetToLobby(r)},250);
  }
}
// Normal cards are revealed immediately when all required players have
// committed; tactical specials must be played before the final commitment.
function maybeEvaluate(r){
  if(!r||r.phase!=='select'||(r.windchaosUntil||0)>Date.now()||Number.isFinite(r.selectionPausedRemainingMs))return;
  const req=requiredPlayers(r);
  // Effekte wie Starlight / Flim & Flam müssen erst vollständig abgearbeitet
  // sein, bevor die Karten aufgedeckt werden.
  if(req.some(p=>p.pendingForcedDiscard && p.hand.length>0))return;
  if(!req.length){
    refundCancelledRoundSpecials(r,'Runde ohne spielbare Karten');
    recordNoWinRound(r,null);grantHydraStreakRewards(r);
    if(r.selectionTimer){clearTimeout(r.selectionTimer);r.selectionTimer=null;}
    clearSelectionAnimationPause(r);
    r.selectionDeadline=null;
    r.phase='result';
    io.to(r.code).emit('notice','In dieser Runde kann keine Karte mehr ausgespielt werden. Nächste Runde.');
    startRound(r,1100);
    return;
  }
  if(req.every(p=>p.selected)){
    // A pending special choice may be initiated before or after an ordinary card.
    if(req.some(p=>{
      const socket=io.sockets.sockets.get(p.id);
      return socket?.data?.pendingSpecial||socket?.data?.pendingFlutter||socket?.data?.pendingRarity;
    }))return;
    // No artificial 4.3-second delay after the last card.
    if(r.finalSpecialTimer){clearTimeout(r.finalSpecialTimer);r.finalSpecialTimer=null;}
    if(r.discordPending&&!r.discordResolved){
      // A timeout-driven automatic card placement may have cleared the clock.
      // Re-establish a deadline so the animation ALWAYS acquires a real pause lock.
      if(!Number.isFinite(r.selectionDeadline))r.selectionDeadline=Date.now()+6000;
      r.discordResolved=true;
      const options=CATEGORIES.filter(cat=>cat!==r.category&&!wouldMakeThreeCategories(r,cat,{replaceCurrent:true}));
      const chosen=options[Math.floor(Math.random()*options.length)]||r.category;
      // Secret until the animation finishes: no early HUD/category spoilers.
      r.discordNewCategory=chosen;
      r.roundFX.discordReverse=true;
      // Allow slow audio decoding / playback on clients; acknowledgements still release early.
      const animationPauseToken=pauseSelectionForAnimation(r,30000,{acknowledge:true});
      io.to(r.code).emit('mlpSpecialActivated',{
        cardId:'discord',casterId:r.discordPending.casterId,animationPauseToken,
        category:chosen,categoryLabel:CATEGORY_LABEL[chosen],
        categoryIcon:CATEGORY_ICON[chosen],reverse:true,round:r.round
      });
      sendState(r);return;
    }
    if(r.discordPending&&r.discordResolved&&r.discordNewCategory&&!r.discordCategoryApplied){
      r.discordCategoryApplied=true;
      r.category=r.discordNewCategory;
      if(Array.isArray(r.categoryHistory)&&r.categoryHistory.length)
        r.categoryHistory[r.categoryHistory.length-1]=r.category;
      io.to(r.code).emit('categoryOverride',{
        round:r.round,category:r.category,label:CATEGORY_LABEL[r.category],
        icon:CATEGORY_ICON[r.category],source:'Discord'
      });
    }
    if(r.selectionTimer){clearTimeout(r.selectionTimer);r.selectionTimer=null;}
    clearSelectionAnimationPause(r);
    r.selectionDeadline=null;
    evaluate(r);
  }
}
function endGame(r,champion,reason='artifacts'){
  if(!r||r.phase==='gameover'||!champion)return true;
  if(r.specialSequence?.active){
    r.deferredGameOver ||= {championId:champion.id,reason};return true;
  }
  // Respect the animation deadline even if some effect tries to end the
  // match early. No Champion/Return-to-Lobby dialog over the animation.
  if(Number.isFinite(r.finisherEndsAt)&&Date.now()<r.finisherEndsAt){
    const match=r.matchId,round=r.round,delay=r.finisherEndsAt-Date.now()+180;
    if(!r.deferredGameOverTimer)r.deferredGameOverTimer=setTimeout(()=>{
      r.deferredGameOverTimer=null;
      if(rooms.has(r.code)&&r.phase!=='gameover'&&r.matchId===match&&r.round===round)
        endGame(r,champion,reason);
    },delay);
    return true;
  }
  clearTimers(r);r.phase='gameover';r.postGameReady=new Set(roomPlayers(r).filter(p=>p.isBot).map(p=>p.id));
  // Rewards are awarded by the SERVER, once per completed match, and committed
  // in Postgres before informing the winner. No browser-generated win claims.
  const winnerSocket=io.sockets.sockets.get(champion.id);
  const profileId=winnerSocket?.data?.profile?.id||champion.profileId;
  if(profileStore && profileId){
    profileStore.awardWin(profileId,r.matchId||crypto.randomUUID()).then(result=>{
      // V19: Der Gewinn aktualisiert nicht nur PostgreSQL und den Browser,
      // sondern auch das serverseitige Profil dieser laufenden Verbindung.
      // Sonst gelten gerade gewonnene Rahmen/Items bis zum nächsten Login
      // fälschlich noch als gesperrt und lassen sich nicht ausrüsten.
      if(winnerSocket?.data?.profile && result?.profile && winnerSocket.data.profile.id===result.profile.id){
        winnerSocket.data.profile=result.profile;
      }
      winnerSocket?.emit('profileData',{profile:result.profile});
      winnerSocket?.emit('profileWinReward',result.reward);
    }).catch(err=>{
      console.error('[MLP] Speichern der Belohnung fehlgeschlagen:',err);
      winnerSocket?.emit('profileSaveError','Dein Gewinn konnte nicht gespeichert werden. Bitte den Server/die Datenbank prüfen.');
    });
  }else if(!champion.isBot){
    winnerSocket?.emit('profileSaveError','Gewinn nicht dauerhaft speicherbar: kein verbundenes Spielerprofil / DATABASE_URL fehlt.');
  }

  io.to(r.code).emit('gameOver',{
    winnerId:champion.id,winnerName:champion.name,reason,
    artifacts:(champion.artifacts||[]).map(id=>byId[id]).filter(Boolean),
    counts:roomPlayers(r).map(p=>({
      id:p.id,name:p.name,count:p.hand.length,artifactCount:new Set(p.artifacts||[]).size,
      roundWins:p.roundWins||0,consecutiveLosses:p.consecutiveLosses||0
    }))
  });
  sendState(r);return true;
}
function gameOverIfNeeded(r){
  const artifactChampion=roomPlayers(r).find(p=>!p.surrendered&&hasAllArtifacts(p));
  if(artifactChampion)return endGame(r,artifactChampion,'artifacts');
  const alive=activePlayers(r);
  if(alive.length===1)return endGame(r,alive[0],'last-player');
  return false;
}
function handleSelectionTimeout(r){
  if(!r||r.phase!=='select'||Number.isFinite(r.selectionPausedRemainingMs))return;
  if(Number.isFinite(r.selectionDeadline)&&Date.now()+25<r.selectionDeadline)return;
  clearRoomSpecialChoices(r);
  clearSelectionAnimationPause(r);
  r.selectionTimer=null;r.selectionDeadline=null;
  const req=requiredPlayers(r),late=req.filter(p=>!p.selected);
  if(!late.length){maybeEvaluate(r);return;}
  // Even Discord may not play a normal card on behalf of a human.
  // Timeout handling below returns already placed cards and refunds specials
  // instead of pretending an inactive human voluntarily committed a card.
  refundCancelledRoundSpecials(r,'Rundenabbruch durch Zeitablauf');
  for(const [pid,entry] of Object.entries(r.played)){
    const p=r.players.get(pid);
    if(!p)continue;
    for(const id of playedCardIds(entry))if(!(entry.jokerVirtual&&entry.cardId===id))p.hand.push(id);
  }

  const penalties=[];
  for(const p of late){
    const normals=p.hand.filter(id=>byId[id]?.type==='normal');
    const pool=normals.length?normals:p.hand;
    if(!pool.length)continue;
    const lostId=pool[Math.floor(Math.random()*pool.length)];
    p.hand.splice(p.hand.indexOf(lostId),1);discardCard(r,lostId);
    p.timeoutPenaltyCount=Math.min(NORMAL_HAND_TARGET,(p.timeoutPenaltyCount||0)+1);
    penalties.push({playerId:p.id,name:p.name,card:byId[lostId],remainingRefillTarget:Math.max(0,NORMAL_HAND_TARGET-p.timeoutPenaltyCount)});
  }
  for(const p of req)p.selected=null;
  r.played={};r.roundBuff={};r.roundPlayerIds=[];
  recordNoWinRound(r,null);
  grantHydraStreakRewards(r);
  io.to(r.code).emit('roundTimeout',{penalties,message:'Zeit abgelaufen! Strafkarte verloren. Sie wird nicht automatisch ersetzt.'});
  sendState(r);
  if(gameOverIfNeeded(r))return;
  r.phase='result';refillNormalHands(r);sendState(r);startRound(r,1700);
}
// One authoritative transition from the crystal animation to card selection.
// Can safely be called by the timer, the watchdog or after a reconnect.
function advanceRoundIntro(r){
  if(!r||!rooms.has(r.code)||r.phase!=='roundintro')return false;
  if(r.roundTimer){clearTimeout(r.roundTimer);r.roundTimer=null;}
  clearSelectionAnimationPause(r);
  r.roundIntroUntil=null;r.phase='select';
  const selectionMs=isBotCardTestRoom(r)?180000:30000;
  r.selectionDeadline=Date.now()+selectionMs;
  io.to(r.code).emit('roundStart',{
    round:r.round,category:r.category,label:CATEGORY_LABEL[r.category],icon:CATEGORY_ICON[r.category],deadline:r.selectionDeadline
  });
  sendState(r);scheduleBotsForSelect(r);
  const match=r.matchId,round=r.round;
  if(r.selectionTimer)clearTimeout(r.selectionTimer);
  r.selectionTimer=setTimeout(()=>{
    if(rooms.has(r.code)&&r.matchId===match&&r.round===round&&r.phase==='select')handleSelectionTimeout(r);
  },selectionMs+50);
  return true;
}
function startRound(r,delay=900){
  if(!r||!rooms.has(r.code)||r.phase==='gameover'||r.phase==='lobby')return;
  // A next-round transition is now scheduled. Clear all old finisher
  // deadlines so the watchdog cannot restart or interrupt this transition.
  r.finisherEndsAt=null;
  r.resultCycleFinishing=false;
  r.rewardPrepDueAt=0;
  r.rewardPreparationStarted=false;
  r.watchdogTag=null;
  r.specialReadGate=null;
  r.specialSequence=null;
  r.deferredGameOver=null;
  r.finalSpecialWindowUntil=0;
  clearSelectionAnimationPause(r);
  if(r.roundTimer)clearTimeout(r.roundTimer);
  if(r.selectionTimer){clearTimeout(r.selectionTimer);r.selectionTimer=null;}
  const token=r.roundTransitionToken=(r.roundTransitionToken||0)+1;
  const match=r.matchId;
  r.roundTimer=setTimeout(()=>{
    // Ignore callbacks from an aborted match, old round or a newer transition.
    if(!rooms.has(r.code)||r.matchId!==match||r.roundTransitionToken!==token||['lobby','gameover'].includes(r.phase))return;
    clearRoomSpecialChoices(r);
    r.roundTimer=null;r.round++;r.phase='roundintro';r.played={};r.dice={};r.tieIds=[];r.roundBuff={};resetRoundFX(r);r.discordPending=null;r.discordResolved=false;
    r.pendingRoundWinner=null;r.revealOutcome=null;
    for(const p of roomPlayers(r)){
      if(p.pendingForcedDiscard?.timer)clearTimeout(p.pendingForcedDiscard.timer);
      p.pendingForcedDiscard=null;p.selected=null;p.specialUsed=0;p.specialExtra=0;p.botTestSpecialReady=false;
    }
    nextCategory(r);
    r.roundPlayerIds=roomPlayers(r).filter(p=>!p.surrendered&&p.hand.length>0&&hasNormalCard(p)).map(p=>p.id);
    if(!r.roundPlayerIds.length){
      if(gameOverIfNeeded(r))return;
      const eligible=activePlayers(r).filter(p=>hasNormalCard(p));
      if(!eligible.length){
        const ranked=activePlayers(r).sort((a,b)=>(new Set(b.artifacts||[]).size-new Set(a.artifacts||[]).size)||(b.hand.length-a.hand.length));
        if(ranked.length){io.to(r.code).emit('notice','Keine normalen Karten mehr spielbar. Die Partie endet nach Artefakten und Handkarten.');endGame(r,ranked[0],'no-playable-cards');}
        else resetToLobby(r);
      }else{r.phase='result';startRound(r,1100);}
      return;
    }
    r.roundIntroUntil=Date.now()+4000;
    io.to(r.code).emit('roundIntro',{
      round:r.round,category:r.category,label:CATEGORY_LABEL[r.category],icon:CATEGORY_ICON[r.category],until:r.roundIntroUntil
    });
    sendState(r);
    const enteringRound=r.round;
    r.roundTimer=setTimeout(()=>{
      if(rooms.has(r.code)&&r.matchId===match&&r.round===enteringRound)advanceRoundIntro(r);
    },4000);
  },delay);
}
// Three consecutive round losses grant one random card from the REAL gold
// deck. This is done after the finisher, never during the reveal animation.
// Independent five-no-win streak: separate from 3-loss random gold cards.
function recordNoWinRound(r,winnerId=null){
  if(!r||!r.matchId||!r.round)return;
  const key=r.matchId+':'+r.round;
  if(r.noWinRecordedRound===key)return;
  r.noWinRecordedRound=key;
  const resolved=winnerId?resolveResumedId(r,winnerId):null;
  for(const p of roomPlayers(r)){
    if(p.surrendered)continue;
    if(p.id===resolved){p.noWinStreak=0;continue;}
    p.noWinStreak=(p.noWinStreak||0)+1;
    if(p.noWinStreak>=5){p.noWinStreak=0;p.hydraRewardsPending=(p.hydraRewardsPending||0)+1;}
  }
}
function grantHydraStreakRewards(r){
  const hydra=byId.s76;
  if(!hydra||hydra.type!=='special')return;
  for(const p of roomPlayers(r)){
    if(p.surrendered)continue;
    while((p.hydraRewardsPending||0)>0){
      if(p.hand.length>=MAX_TOTAL_HAND){
        const idx=p.hand.findIndex(id=>byId[id]?.type==='normal');
        if(idx<0)break; // Never erase another special: keep Hydra owed.
        r.normalDeck.push(p.hand.splice(idx,1)[0]);
      }
      let physical=false;
      for(const pile of [r.rewardDeck,r.rewardDiscard]){
        const at=pile.lastIndexOf(hydra.id);
        if(at>=0){pile.splice(at,1);physical=true;break;}
      }
      p.hand.push(hydra.id);
      p.hydraRewardsPending--;
      io.to(r.code).emit('hydraStreakReward',{playerId:p.id,name:p.name,cardName:hydra.name});
      if(!p.isBot)io.to(p.id).emit('hydraStreakRewardPrivate',{card:hydra,fromDeck:physical});
    }
  }
}
function grantLossStreakBonuses(r){
  for(const p of roomPlayers(r)){
    if(!p.lossStreakRewardPending||p.surrendered)continue;
    p.lossStreakRewardPending=false;
    const id=drawRewardCandidate(r,p,{allowArtifact:!r.roundFX?.artifactBlocked});
    if(!id)continue;
    const card=byId[id];
    if(!card)continue;
    if(card.type==='artifact'){
      if(!(p.artifacts||[]).includes(id))p.artifacts.push(id);
      io.to(r.code).emit('artifactFound',{playerId:p.id,playerName:p.name,card,
        artifacts:p.artifacts.map(x=>byId[x]).filter(Boolean),
        collected:new Set(p.artifacts).size,total:artifacts.length});
    }else if(card.type==='special'){
      if(p.hand.length>=MAX_TOTAL_HAND){
        const normalIndex=p.hand.findIndex(x=>byId[x]?.type==='normal');
        if(normalIndex>=0)r.normalDeck.push(p.hand.splice(normalIndex,1)[0]);
        else{
          returnRewardCandidate(r,id);
          io.to(p.id).emit('notice','Drei Niederlagen: Hand voll. Deine Gold-Belohnung kann erst bei freiem Platz vergeben werden.');
          p.lossStreakRewardPending=true;
          continue;
        }
      }
      p.hand.push(id);
    }
    io.to(r.code).emit('lossStreakReward',{playerId:p.id,name:p.name,
      kind:card.type});
    if(!p.isBot)io.to(p.id).emit('lossStreakRewardPrivate',{card});
  }
}
function grantLuckStreakCards(r){
  const luck=byId.s103;
  if(!luck)return;
  for(const p of roomPlayers(r)){
    if(p.surrendered)continue;
    while((p.luckRewardPending||0)>0){
      if(p.hand.length>=MAX_TOTAL_HAND){
        const normalIndex=p.hand.findIndex(id=>byId[id]?.type==='normal');
        if(normalIndex<0)break;
        r.normalDeck.push(p.hand.splice(normalIndex,1)[0]);
      }
      p.hand.push(luck.id);
      p.luckRewardPending--;
      io.to(r.code).emit('luckStreakReward',{playerId:p.id,name:p.name});
      if(!p.isBot)io.to(p.id).emit('luckStreakRewardPrivate',{card:luck});
    }
  }
}
function finishRoundCycle(r,winnerId,playedIds){
  if(!r||r.phase!=='result'||!rooms.has(r.code)||r.resultCycleFinishing)return;
  // Exactly-once finalization: a slow finisher and the watchdog must never
  // finish the same round twice or skip the winner's gold-card reward.
  r.resultCycleFinishing=true;
  r.finisherEndsAt=null;
  const winner=r.players.get(resolveResumedId(r,winnerId));
  if(!winner){
    for(const id of jokerPlayedCardIds(r))discardCard(r,id);
    r.played={};
    for(const p of roomPlayers(r))p.selected=null;
    refillNormalHands(r);sendState(r);
    if(gameOverIfNeeded(r))return;
    startRound(r,900);
    return;
  }

  for(const id of jokerPlayedCardIds(r))discardCard(r,id);
  r.played={};
  for(const p of roomPlayers(r))p.selected=null;
  grantLossStreakBonuses(r);
  grantHydraStreakRewards(r);
  grantLuckStreakCards(r);

  refillNormalHands(r);

  sendState(r);
  if(gameOverIfNeeded(r))return;

  const capturedMatch=r.matchId,capturedRound=r.round;
  r.rewardPrepDueAt=Date.now()+900;
  setTimeout(()=>{
    if(!rooms.has(r.code)||r.phase!=='result'||r.round!==capturedRound||r.matchId!==capturedMatch)return;
    startFinisherReward(r,winner.id);
  },900);
}
// The finisher's scheduled callback and watchdog share this exactly-once path.
function startFinisherReward(r,winnerId){
  if(!r||!rooms.has(r.code)||r.phase!=='result'||r.rewardPreparationStarted)return;
  r.rewardPreparationStarted=true;
  r.rewardPrepDueAt=0;
  r.finisherEndsAt=null;
  beginRewardChoice(r,winnerId);
}
const FINISHERS=['fall','melt','glass','portal','xmark','shadow','spin','meteor','dust','heart','smolder','cookie'];
function pickFinisher(r){
  const choices=FINISHERS.filter(x=>x!==r.lastFinisher);
  const f=choices[Math.floor(Math.random()*choices.length)]||FINISHERS[0];
  r.lastFinisher=f;return f;
}
function settleRound(r,winnerId){
  if(!r||!rooms.has(r.code)||!['reveal','tie'].includes(r.phase))return;
  winnerId=resolveResumedId(r,winnerId);
  const ids=Object.values(r.played).flatMap(playedCardIds),winner=r.players.get(winnerId);
  if(!winner){
    if(gameOverIfNeeded(r))return;
    r.phase='result';startRound(r,1000);return;
  }
  recordNoWinRound(r,winnerId);
  r.pendingRoundWinner=winnerId;
  r.phase='result';
  // One round win is counted server-side exactly once, never in the browser.
  winner.roundWins=(winner.roundWins||0)+1;
  for(const p of roomPlayers(r)){
    if(p.surrendered)continue;
    if(p.id===winnerId){
      p.lossStreak=0;
      p.consecutiveLosses=0;
      p.luckBoostActive=false; // A win ends the comeback boost.
    }else{
      p.consecutiveLosses=(p.consecutiveLosses||0)+1;
      if(p.consecutiveLosses%6===0)p.luckRewardPending=(p.luckRewardPending||0)+1;
      p.lossStreak=(p.lossStreak||0)+1;
      if(p.lossStreak>=3){p.lossStreak=0;p.lossStreakRewardPending=true;}
    }
  }
  r.resultCycleFinishing=false;
  r.rewardPreparationStarted=false;
  r.rewardPrepDueAt=0;
  const littleGemWins=(r.revealCardSnapshot||[]).some(x=>x.pid===winnerId&&x.cardId==='n95');
  const mimschWins=(r.revealCardSnapshot||[]).some(x=>x.pid===winnerId&&x.cardId==='n96');
  // Unique victory finishers override ALL standard loser animations.
  const finisher=littleGemWins?'little_gem_crystal_ash':
    mimschWins?'mimsch_magic_claws':pickFinisher(r);
  const duration=littleGemWins?9200:mimschWins?8500:4200;
  r.finisherEndsAt=Date.now()+duration+220;
  // Use every normal card actually COMMITTED to the table, including
  // a virtual card expressly chosen with Changeling Joker and both Timberwolves
  // cards. Never substitute an unplayed hand preview for the animation.
  const playedCards=Object.entries(r.played||{}).flatMap(([pid,entry])=>
    playedCardIds(entry)
      .map(cardId=>({pid,name:r.players.get(pid)?.name||'Spieler',card:byId[cardId]}))
      .filter(x=>x.card?.type==='normal'));
  io.to(r.code).emit('roundWinner',{winnerId,winnerName:winner.name,cards:ids.map(id=>byId[id]).filter(Boolean),finisher,duration,
    roundWins:winner.roundWins||0,
    playedCards,revealEntries:(r.revealCardSnapshot||[]).filter(x=>x.card&&!x.previewOnly)});
  sendState(r);
  const settledMatch=r.matchId,settledRound=r.round;
  setTimeout(()=>{
    if(!rooms.has(r.code)||r.matchId!==settledMatch||r.round!==settledRound||r.phase!=='result')return;
    finishRoundCycle(r,winnerId,ids);
  },duration+220);
}
function evaluate(r){
  if(r.phase!=='select')return;
  if(r.selectionTimer){clearTimeout(r.selectionTimer);r.selectionTimer=null;}
  r.selectionDeadline=null;

  let vals=[];
  for(const [pid,e] of Object.entries(r.played)){
    const ids=playedCardIds(e),cards=ids.map(id=>byId[id]).filter(c=>c?.type==='normal');
    if(!cards.length)continue;

    // Timberwolves: Von den zwei gespielten normalen Karten zählt der höhere
    // Wert der aktuellen Kategorie. Beide Karten gehen danach in den Ablagestapel.
    let c=cards[0];
    for(const candidate of cards){
      if(Number(candidate[r.category]||0)>Number(c[r.category]||0))c=candidate;
    }

    const base=Math.min(9,Number(c[r.category]||0));
    let value=base;
    const buff=r.roundBuff[pid]||{};
    if(r.category==='speed'&&buff.speed)value+=buff.speed;
    if(r.category==='strength'&&buff.strength)value+=buff.strength;
    value+=(r.roundFX?.debuff?.[pid]||0);
    if(r.category==='strength')value+=(r.roundFX?.strengthDebuff?.[pid]||0);
    value=Math.max(0,value);
    if(r.roundFX?.sweetieHalved?.includes(pid))value=Math.ceil(value/2);

    vals.push({
      pid,cardId:c.id,value,base,bonus:value-base,cards:cards.map(x=>x.id),
      forcedLose:fxHas(r,'forcedLose',pid)||fxHas(r,'skipped',pid),
      skipped:fxHas(r,'skipped',pid)
    });
  }

  // Players skipped before laying a card still appear in reveal/finisher.
  // A preview card is not physically played: no extra discard or penalty.
  for(const p of activePlayers(r)){
    if(!fxHas(r,'skipped',p.id)||vals.some(x=>x.pid===p.id))continue;
    const previewId=p.hand.find(id=>byId[id]?.type==='normal');
    if(!previewId)continue;
    const c=byId[previewId],value=Math.min(9,Number(c[r.category]||0));
    vals.push({pid:p.id,cardId:c.id,value,base:value,bonus:0,cards:[],
      forcedLose:true,skipped:true,previewOnly:true});
  }
  // Apply mirrored values after all ordinary buffs/debuffs. Copy only higher
  // enemy values; transfer Sombra's tribute without generating free points.
  const preMirrorValues=new Map(vals.map(v=>[v.pid,v.value]));
  for(const eff of (r.roundFX?.sunsetMirrors||[])){
    const caster=vals.find(v=>v.pid===eff.casterId);
    const mirrored=vals.find(v=>v.pid===eff.targetId);
    if(caster&&mirrored&&!mirrored.forcedLose)
      caster.value=Math.max(caster.value,preMirrorValues.get(mirrored.pid)||0);
  }
  for(const eff of (r.roundFX?.sombraTributes||[])){
    const caster=vals.find(v=>v.pid===eff.casterId);
    const target=vals.find(v=>v.pid===eff.targetId);
    if(!caster||!target||target.forcedLose)continue;
    const stolen=Math.min(2,Math.max(0,target.value));
    target.value-=stolen;caster.value+=stolen;
  }
  for(const v of vals)v.bonus=v.value-v.base;
  r.revealCardSnapshot=vals.map(x=>({...x,card:byId[x.cardId],
    name:r.players.get(x.pid)?.name||'Spieler'}));

  if(!vals.length){
    refundCancelledRoundSpecials(r,'Runde ohne gültige Karten');
    recordNoWinRound(r,null);grantHydraStreakRewards(r);
    r.phase='result';r.played={};
    io.to(r.code).emit('notice','Keine spielbaren Karten aufgedeckt. Der Kristall startet die nächste Runde.');
    startRound(r,700);return;
  }

  // Daybreaker: Nur Daybreaker-Nutzer mit einer gelegten normalen Karte können gewinnen.
  const auto=r.roundFX?.discordReverse?[]:vals.filter(x=>fxHas(r,'autoWinner',x.pid)&&!x.forcedLose);
  let contenders=auto.length?auto:vals.filter(x=>!x.forcedLose);
  if(!contenders.length){
    recordNoWinRound(r,null);
    r.revealOutcome={round:r.round,kind:'all-skipped'};
    // Everyone with a visible card was disabled. Reveal them all as inactive,
    // discard once and continue cleanly without awarding an undeserved win.
    r.phase='reveal';
    io.to(r.code).emit('reveal',{
      round:r.round,category:r.category,label:CATEGORY_LABEL[r.category],icon:CATEGORY_ICON[r.category],
      entries:r.revealCardSnapshot
    });
    sendState(r);
    const match=r.matchId,round=r.round;
    setTimeout(()=>{
      if(!rooms.has(r.code)||r.matchId!==match||r.round!==round||r.phase!=='reveal')return;
      for(const id of jokerPlayedCardIds(r))discardCard(r,id);
      r.played={};for(const p of roomPlayers(r))p.selected=null;
      grantHydraStreakRewards(r);
      refillNormalHands(r);r.phase='result';sendState(r);
      if(!gameOverIfNeeded(r))startRound(r,950);
    },2200);
    return;
  }

  // Storm King: Nur bei Schnelligkeit und nur wenn er tatsächlich im höchsten
  // Gleichstand liegt, bekommt er +2 und kann den Gleichstand brechen.
  if(!r.roundFX?.discordReverse&&!auto.length&&r.category==='speed'){
    let top=Math.max(...contenders.map(x=>x.value));
    const initiallyTied=contenders.filter(x=>x.value===top);
    if(initiallyTied.length>1){
      for(const x of initiallyTied){
        if(fxHas(r,'stormKing',x.pid))x.value+=2;
      }
    }
  }

  const winningValue=r.roundFX?.discordReverse?Math.min(...contenders.map(x=>x.value)):Math.max(...contenders.map(x=>x.value));
  const tied=contenders.filter(x=>x.value===winningValue);

  r.revealOutcome={round:r.round,kind:tied.length===1?'winner':'tie',winnerId:tied.length===1?tied[0].pid:null,tieIds:tied.map(x=>x.pid)};
  r.phase='reveal';
  io.to(r.code).emit('reveal',{
    round:r.round,category:r.category,label:CATEGORY_LABEL[r.category],icon:CATEGORY_ICON[r.category],
    entries:r.revealCardSnapshot
  });
  sendState(r);

  const revealMatch=r.matchId,revealRound=r.round;
  const stillRevealing=()=>rooms.has(r.code)&&r.phase==='reveal'&&r.round===revealRound&&r.matchId===revealMatch;
  if(tied.length===1)setTimeout(()=>{if(stillRevealing())settleRound(r,tied[0].pid);},2100);
  else setTimeout(()=>{
    if(!stillRevealing())return;
    r.phase='tie';r.tieIds=tied.map(x=>resolveResumedId(r,x.pid)).filter(id=>r.players.has(id));r.dice={};
    if(r.tieIds.length<=1){
      if(r.tieIds.length)settleRound(r,r.tieIds[0]);else startRound(r,900);
      return;
    }
    io.to(r.code).emit('tieStart',{playerIds:r.tieIds,names:r.tieIds.map(id=>r.players.get(id)?.name)});
    sendState(r);scheduleBotDice(r);
  },1700);
}
function drawFromPool(r,count,exclude=[],kind='any'){
  if(kind==='normal'||kind==='any')return drawNormal(r,count);
  if(kind==='special'){
    const out=[];
    for(let i=0;i<count;i++){const id=drawSpecialOnly(r);if(id)out.push(id);}
    return out;
  }
  return [];
}
function completeDiceRoll(r,pid){
  pid=resolveResumedId(r,pid);
  if(!r||r.phase!=='tie'||r.dice[pid]!=='rolling'||!r.tieIds.includes(pid))return;
  const value=1+Math.floor(Math.random()*6);r.dice[pid]=value;
  io.to(r.code).emit('diceRolled',{playerId:pid,name:r.players.get(pid)?.name,value});
  if(r.tieIds.every(id=>typeof r.dice[id]==='number')){
    const max=Math.max(...r.tieIds.map(id=>r.dice[id])),top=r.tieIds.filter(id=>r.dice[id]===max);
    if(top.length===1){
      r.forceNextCategoryDifferent=true;
      setTimeout(()=>settleRound(r,top[0]),1300);
    }
    else {
      const rolledMatch=r.matchId,rolledRound=r.round;
      setTimeout(()=>{
        if(!rooms.has(r.code)||r.phase!=='tie'||r.matchId!==rolledMatch||r.round!==rolledRound)return;
        const stillHere=top.map(id=>resolveResumedId(r,id)).filter(id=>r.players.has(id));
        if(stillHere.length<=1){if(stillHere.length)settleRound(r,stillHere[0]);else startRound(r,900);return;}
        r.tieIds=stillHere;r.dice={};io.to(r.code).emit('tieAgain',{playerIds:stillHere,names:stillHere.map(id=>r.players.get(id)?.name)});sendState(r);scheduleBotDice(r);
      },1300);
    }
  }
}

function beginMatch(r){
  if(!r||r.phase!=='ready'||r.players.size<2)return;
  clearTimers(r);
  if(!r.arenaId)r.arenaId=arenaForNextMatch(r);
  // Host-Arenaauswahl bleibt auch fuer weitere Multiplayer-Matches erhalten.
  const ps=roomPlayers(r);
  r.matchId=crypto.randomUUID();
  r.lastArtifactOfferRound=0;
  r.artifactRewardCooldown=0;
  initDecks(r);

  for(const p of ps){
    p.hand=[];p.artifacts=[];p.roundWins=0;p.consecutiveLosses=0;p.luckBoostActive=false;p.luckRewardPending=0;p.noWinStreak=0;p.hydraRewardsPending=0;p.lossStreak=0;p.lossStreakRewardPending=false;p.normalPlayBlockedUntil=0;p.timeoutPenaltyCount=0;p.selected=null;p.lastPlayedCardId=null;p.ready=false;p.surrendered=false;p.specialUsed=0;p.specialExtra=0;p.botTestSpecialReady=false;p.pendingForcedDiscard=null;
    p.hand.push(...drawNormalForHand(r,p,NORMAL_HAND_TARGET));
    const starterSpecial=drawSpecialOnly(r,p.hand);
    if(starterSpecial)p.hand.push(starterSpecial);
  }

  r.categoryHistory=[];r.forceNextCategoryDifferent=false;r.forcedNextCategory=null;resetRoundFX(r);r.phase='countdown';r.round=0;r.countdownUntil=Date.now()+5000;
  io.to(r.code).emit('matchLoadout',{
    normalCards:NORMAL_HAND_TARGET,
    specialCards:1,
    artifactGoal:artifacts.map(a=>({id:a.id,name:a.name,image:a.image}))
  });
  sendState(r);
  io.to(r.code).emit('countdown',{seconds:5,until:r.countdownUntil,arenaId:r.arenaId});
  r.countdownTimer=setTimeout(()=>{r.countdownTimer=null;r.countdownUntil=null;startRound(r,0);},5100);
}
function enterArenaReady(r){
  if(!r||r.phase!=='lobby'||r.players.size<2)return false;
  clearTimers(r);
  // Fuer das komplette Match bleibt dieselbe Arena bestehen.
  r.arenaId=arenaForNextMatch(r);
  r.phase='ready';
  r.readyLock=false;
  for(const p of roomPlayers(r)){p.ready=!!p.isBot;p.selected=null;}
  io.to(r.code).emit('arenaReadyPhase',{arenaId:r.arenaId});
  sendState(r);
  maybeStartWhenReady(r);
  return true;
}
function maybeStartWhenReady(r){
  if(!r||r.phase!=='ready'||r.readyLock||r.players.size<2)return;
  if(roomPlayers(r).every(p=>p.ready)){
    r.readyLock=true;
    io.to(r.code).emit('allReady',{message:'Alle sind bereit! Der Kampf beginnt.'});
    sendState(r);
    r.readyTimer=setTimeout(()=>{r.readyTimer=null;r.readyLock=false;beginMatch(r)},850);
  }
}



// Server-authoritative emergency command: never trust a client round/state.
// A scored result keeps its winner/reward; an unresolved round is cancelled
// without a timeout penalty. All callbacks are invalidated by clearTimers.
function recoverNextRound(r,source='Host'){
  if(!r||!rooms.has(r.code)||['lobby','ready','countdown','gameover'].includes(r.phase))return false;
  const prevRound=r.round;
  if(r.phase==='result'&&r.pendingRoundWinner){
    const id=resolveResumedId(r,r.pendingRoundWinner);
    if(!r.resultCycleFinishing)finishRoundCycle(r,id,Object.values(r.played||{}).flatMap(playedCardIds));
    if(r.phase==='result'&&!r.rewardPreparationStarted)startFinisherReward(r,id);
  }
  if(r.phase==='rewardchoice'){
    const q=r.pendingReward;
    if(q?.cards?.length)resolveRewardChoice(r,q.winnerId,q.cards[0],q.token);
    else startRound(r,300);
    io.to(r.code).emit('roundRecovered',{round:prevRound,reason:source});
    if(r.phase!=='gameover')startRound(r,500);
    return true;
  }
  if(r.phase==='gameover')return true;
  clearRoomSpecialChoices(r);
  // This is a cancelled (not scored) selection/reveal/tie. Undo committed
  // normal cards and unplayed action cards rather than stealing a player's hand.
  if(r.phase==='select')refundCancelledRoundSpecials(r,'Runde durch '+source+' zurückgesetzt');
  for(const [pid,entry] of Object.entries(r.played||{})){
    const player=r.players.get(pid);
    for(const id of playedCardIds(entry)){
      if(entry?.jokerVirtual&&entry.cardId===id)continue;
      if(r.phase==='select'&&player&&!player.surrendered)player.hand.push(id);
      else discardCard(r,id);
    }
  }
  clearTimers(r);
  for(const p of roomPlayers(r)){
    if(p.pendingForcedDiscard?.timer)clearTimeout(p.pendingForcedDiscard.timer);
    p.pendingForcedDiscard=null;p.selected=null;
  }
  // Change phase before scheduling the transition: old finisher callbacks
  // require phase==='result' and therefore cannot re-award a cancelled round.
  r.phase='roundintro';r.roundIntroUntil=null;
  r.played={};r.dice={};r.tieIds=[];r.roundPlayerIds=[];
  r.pendingRoundWinner=null;r.revealOutcome=null;
  r.resultCycleFinishing=false;r.rewardPreparationStarted=false;r.rewardPrepDueAt=0;
  resetRoundFX(r);
  refillNormalHands(r);
  io.to(r.code).emit('roundRecovered',{round:prevRound,reason:source});
  sendState(r);
  startRound(r,500);
  return true;
}

// Last-resort server-side protection against abandoned phases and endless ties.
// All deadlines are LONGER than the normal animations/round timeouts.
function guardRoomProgress(r,now=Date.now()){
  if(!rooms.has(r.code)||['lobby','gameover'].includes(r.phase))return;
  if(r.specialReadGate)updateSpecialReadGate(r,now);
  const tag=`${r.matchId||'no-match'}:${r.round}:${r.phase}`;
  if(r.watchdogTag!==tag){r.watchdogTag=tag;r.watchdogSince=now;return;}
  const age=now-r.watchdogSince;
  if(['ready','countdown'].includes(r.phase)&&r.players.size<2){resetToLobby(r);return;}
  if(['roundintro','select','reveal','tie','result','rewardchoice'].includes(r.phase)&&gameOverIfNeeded(r))return;
  if(r.phase==='select'){
    // Choice locks, disconnected spectators and swallowed audio acknowledgments
    // must never freeze a match permanently.
    if(age>155000&&(r.specialReadGate||r.specialSequence||Number.isFinite(r.selectionPausedRemainingMs))){
      recoverNextRound(r,'Rundenwächter');return;
    }
    if((r.windchaosUntil||0)>now||Number.isFinite(r.selectionPausedRemainingMs))return;
    if(!requiredPlayers(r).length){maybeEvaluate(r);return;}
    if(!r.selectionDeadline){
      r.selectionDeadline=now+15000;
      io.to(r.code).emit('notice','Kartenauswahl wiederhergestellt: 15 Sekunden Restzeit.');
      sendState(r);
    }
    if(now>r.selectionDeadline+1800){handleSelectionTimeout(r);return;}
    maybeEvaluate(r);return;
  }
  if(r.phase==='tie'&&age>14000){
    const valid=(r.tieIds||[]).filter(id=>r.players.has(id)&&!r.players.get(id).surrendered);
    if(valid.length<=1){if(valid.length)settleRound(r,valid[0]);else startRound(r,900);return;}
    for(const id of valid){
      if(r.dice[id]===undefined){r.dice[id]='rolling';io.to(r.code).emit('diceRolling',{playerId:id,name:r.players.get(id)?.name});}
    }
    for(const id of valid)if(r.dice[id]==='rolling')completeDiceRoll(r,id);
    r.watchdogSince=now;
    return;
  }
  if(r.phase==='rewardchoice'&&age>24000){
    const q=r.pendingReward;
    if(q?.cards?.length){resolveRewardChoice(r,q.winnerId,q.cards[0],q.token);}
    else startRound(r,900);
    return;
  }
  if(r.phase==='result'){
    // Gem's 9.2s and Mimsch's 8.5s finishers intentionally outlast the
    // ordinary 9s watchdog. Do not intervene until their official end.
    if(Number.isFinite(r.finisherEndsAt)&&now<r.finisherEndsAt+1200)return;
    if(r.resultCycleFinishing){
      if(age>35000&&r.phase==='result'){
        io.to(r.code).emit('notice','Eine blockierte Belohnungsphase wurde wiederhergestellt.');
        recoverNextRound(r,'Rundenwächter');return;
      }
      // The finisher was settled, but the gold-card transition callback
      // might be missing (tab suspended / delayed). Recover it once.
      if(!r.rewardPreparationStarted&&Number.isFinite(r.rewardPrepDueAt)&&r.rewardPrepDueAt>0&&now>r.rewardPrepDueAt+1500){
        const winner=r.players.get(resolveResumedId(r,r.pendingRoundWinner));
        if(winner)startFinisherReward(r,winner.id);
        else startRound(r,900);
      }
      return;
    }
    // A next-round timer from a no-winner result is already in progress.
    if(r.roundTimer)return;
    if(age>9000||(Number.isFinite(r.finisherEndsAt)&&now>=r.finisherEndsAt+1200)){
      const winner=r.players.get(resolveResumedId(r,r.pendingRoundWinner));
      if(winner)finishRoundCycle(r,winner.id,Object.values(r.played||{}).flatMap(playedCardIds));
      else startRound(r,900);
    }
    return;
  }
  if(r.phase==='reveal'&&age>6000){
    // If an animation callback was dropped, finish THIS round instead of
    // silently skipping the winner, discarding their cards or losing rewards.
    const outcome=r.revealOutcome;
    io.to(r.code).emit('notice','Die Aufdeckung wird automatisch abgeschlossen.');
    if(outcome?.round===r.round && outcome.kind==='winner'){
      settleRound(r,outcome.winnerId);
    }else if(outcome?.round===r.round && outcome.kind==='tie'){
      const valid=(outcome.tieIds||[]).map(id=>resolveResumedId(r,id))
        .filter(id=>r.players.has(id)&&!r.players.get(id).surrendered);
      if(valid.length===1)settleRound(r,valid[0]);
      else if(valid.length>1){
        r.phase='tie';r.tieIds=valid;r.dice={};
        io.to(r.code).emit('tieStart',{playerIds:valid,names:valid.map(id=>r.players.get(id)?.name)});
        sendState(r);scheduleBotDice(r);
      }else{r.phase='result';startRound(r,900);}
    }else if(outcome?.round===r.round && outcome.kind==='all-skipped'){
      for(const id of jokerPlayedCardIds(r))discardCard(r,id);
      r.played={};for(const p of roomPlayers(r))p.selected=null;
      grantHydraStreakRewards(r);
      refillNormalHands(r);r.phase='result';sendState(r);
      if(!gameOverIfNeeded(r))startRound(r,950);
    }else{
      // A malformed or interrupted reveal should not keep a room stuck.
      r.phase='result';startRound(r,900);
    }
    return;
  }
  if(r.phase==='roundintro'&&age>9000){advanceRoundIntro(r);return;}
  if(r.phase==='countdown'&&age>9000){startRound(r,500);return;}
  if(r.phase==='ready'&&age>65000){
    io.to(r.code).emit('notice','Bereitschaftsphase abgelaufen. Ihr könnt erneut starten.');
    resetToLobby(r);return;
  }
}
const roundGuardInterval=setInterval(()=>{
  for(const r of rooms.values()){
    try{
      guardRoomProgress(r);
      // A compact authoritative sync makes crystal/category/phase recoverable
      // when a client misses an event during a long-running match.
      if(!['lobby','gameover'].includes(r.phase)){
        io.to(r.code).emit('roundSync',{
          code:r.code,matchId:r.matchId||null,round:r.round,phase:r.phase,
          category:r.category,roundIntroUntil:r.roundIntroUntil||null,
          selectionDeadline:r.selectionDeadline||null,
          selectionPausedRemainingMs:Number.isFinite(r.selectionPausedRemainingMs)?r.selectionPausedRemainingMs:null
        });
      }
    }catch(e){console.error('[MLP] Rundenwächter:',e);}
  }
},ROUND_WATCHDOG_PERIOD_MS);
roundGuardInterval.unref?.();

// Ein Spieler, der nach Spielende bereits zur Lobby zurückgekehrt ist,
// darf seine Dekoration auch während der gemeinsamen gameover-Wartephase ändern.
// Spieler, die noch ihr Ergebnis anschauen, sind davon ausgenommen.
function canEditLobbyCosmetics(r,playerId){
  return r && (r.phase==='lobby' || r.phase==='ready' ||
    (r.phase==='gameover' && r.postGameReady?.has(playerId)));
}

io.on('connection',socket=>{
  // Host-only read-only gallery. Never sends cards to other players and never changes decks.
  socket.on('selectionAnimationDone',({token}={})=>{
    const r=getRoom(socket);
    if(!r||r.phase!=='select'||!r.players.has(socket.id)||!r.selectionPauseLocks)return;
    const lock=r.selectionPauseLocks.get(token);
    if(!lock?.waiting?.has(socket.id))return;
    lock.waiting.delete(socket.id);
    if(!lock.waiting.size){
      r.selectionPauseLocks.delete(token);
      refreshSelectionAnimationPause(r);
    }
  });
  socket.on('hostCardGalleryRequest',()=>{
    const room=getRoom(socket);
    const eligible=room && room.hostId===socket.id && room.players.has(socket.id)
      && (room.phase==='lobby'||(room.phase==='gameover'&&room.postGameReady?.has(socket.id)));
    if(!eligible)return; // Do not reveal the catalogue through this event to non-hosts.
    const {galleryCards}=require('./host_gallery_autocatalog');
    socket.emit('hostCardGalleryData',{cards:galleryCards(normal,specials,artifacts)});
  });
  // In-room chat: messages are scoped to the current room and never broadcast globally.
  socket.on('chatSend', payload=>{
    const r=getRoom(socket),p=r?.players.get(socket.id);
    if(!r||!p||p.isBot||p.disconnectedAt)return;
    if(typeof payload?.text!=='string')return;
    const message=payload.text.trim().replace(/[\u0000-\u001f\u007f]/g,' ');
    if(/^\/(?:naechsterunde|nextrunde|weiter)$/i.test(message)){
      if(r.hostId!==socket.id){
        socket.emit('chatError','Nur der Host kann /nextrunde verwenden.');
        return;
      }
      if(Date.now()-(r.lastManualRecoveryAt||0)<10000){
        socket.emit('chatError','Bitte 10 Sekunden zwischen Notfallbefehlen warten.');
        return;
      }
      if(!recoverNextRound(r,'Host-Notfallbefehl')){
        socket.emit('chatError','Der Notfallbefehl funktioniert nur während einer laufenden Runde.');
        return;
      }
      r.lastManualRecoveryAt=Date.now();
      io.to(r.code).emit('notice','🛟 '+p.name+' hat /nextrunde benutzt. Das Spiel setzt fort.');
      return;
    }
    if(!message||message.length>300){socket.emit('chatError','Nachrichten dürfen höchstens 300 Zeichen haben.');return;}
    const now=Date.now();
    const previous=socket.data.chatSendTimes||[];
    const recent=previous.filter(t=>now-t<10000);
    if(recent.length>=5){socket.emit('chatError','Bitte etwas langsamer schreiben.');return;}
    recent.push(now);socket.data.chatSendTimes=recent;
    const entry={id:`${now}-${socket.id}-${recent.length}`,playerId:p.id,name:p.name,text:message,at:now};
    if(!Array.isArray(r.chatHistory))r.chatHistory=[];
    r.chatHistory.push(entry);
    if(r.chatHistory.length>40)r.chatHistory.splice(0,r.chatHistory.length-40);
    io.to(r.code).emit('chatMessage',entry);
  });
  socket.on('chatHistoryRequest',()=>{
    const r=getRoom(socket),p=r?.players.get(socket.id);
    if(r&&p&&!p.isBot)socket.emit('chatHistory',{code:r.code,messages:r.chatHistory||[]});
  });
  socket.on('resumeRoom',({code,token}={})=>restoreSeat(socket,code,token));
  // Account login: server-side profiles, salted password hashes and revocable sessions.
  // Limit attempted registrations/logins per connection AND address.
  const replyAccountError=(err)=>{
    console.error('[MLP] Account:',err.message);
    const publicErrors=['Benutzername:','Passwort muss','Dieser Benutzername','Dieser Benutzername oder','Benutzername oder Passwort',
      'Deine Anmeldung','Altes Profil','Dieses Profil','Dein alter Profil-Schlüssel','Benutzername oder Wiederherstellungscode','Bitte melde dich zuerst an.'];
    const friendly=publicErrors.some(prefix=>String(err.message).startsWith(prefix));
    socket.emit('accountError',friendly?err.message:'Account-Datenbank nicht erreichbar. Prüfe DATABASE_URL bei Render.');
  };
  function accountAllowed(){
    if(socket.data.room){socket.emit('accountError','Accountwechsel ist während einer Partie nicht möglich.');return false}
    if(!profileStore){socket.emit('accountError','Accounts benötigen eine PostgreSQL-Datenbank. Bitte DATABASE_URL bei Render einrichten.');return false}
    const now=Date.now();
    const key=socket.handshake.address||socket.id;
    const previous=accountAttemptLimits.get(key)||[];
    const recent=previous.filter(time=>now-time<60000);
    if(recent.length>=12){socket.emit('accountError','Zu viele Versuche. Bitte in einer Minute erneut probieren.');accountAttemptLimits.set(key,recent);return false}
    recent.push(now);accountAttemptLimits.set(key,recent);
    if(accountAttemptLimits.size>2000){for(const [k,v] of accountAttemptLimits)if(v.every(t=>now-t>60000))accountAttemptLimits.delete(k)}
    if(socket.data.accountBusy)return false;
    socket.data.accountBusy=true;
    return true;
  }
  async function useAccount(type,args){
    if(!accountAllowed())return;
    try{
      const result=await profileStore[type](args);
      socket.data.profile=result.profile;
      socket.data.accountSession=result.sessionToken;
      socket.data.accountUsername=result.username;
      const gift=testerGiftForUsername(result.username);
      socket.emit('accountData',{...result,giftOffer:gift&&(!result.profile.testerGiftClaimed||result.profile.testerGiftUpdatePending)?gift:null});
    }catch(err){replyAccountError(err)}finally{socket.data.accountBusy=false}
  }
  socket.on('accountRecoveryGenerate',async ()=>{
    if(!accountAllowed())return;
    try{socket.emit('accountRecoveryCode',await profileStore.accountRecoveryGenerate({sessionToken:socket.data.accountSession}))}
    catch(err){replyAccountError(err)}finally{socket.data.accountBusy=false}
  });
  socket.on('accountPasswordReset',async data=>{
    if(!accountAllowed())return;
    try{await profileStore.accountPasswordReset(data);socket.emit('accountPasswordResetDone',{message:'Passwort geändert. Bitte neu anmelden.'})}
    catch(err){replyAccountError(err)}finally{socket.data.accountBusy=false}
  });
  socket.on('accountRegister',data=>useAccount('accountRegister',data));
  socket.on('accountLogin',data=>useAccount('accountLogin',data));
  socket.on('accountResume',data=>useAccount('accountResume',data));
  socket.on('accountLogout',async ()=>{
    if(socket.data.room)return socket.emit('accountError','Bitte zuerst die Partie verlassen.');
    try{if(profileStore&&socket.data.accountSession)
      await profileStore.accountLogout({sessionToken:socket.data.accountSession});
    }catch(err){return replyAccountError(err)}
    socket.data.profile=null;socket.data.accountSession=null;socket.data.accountUsername=null;
    socket.emit('accountLoggedOut');
  });
  socket.on('testerGiftClaim',async ()=>{
    if(!profileStore||!socket.data.profile||!socket.data.accountSession)return socket.emit('testerGiftError','Bitte zuerst bei deinem Spieleraccount anmelden.');
    if(socket.data.testerGiftBusy)return;
    socket.data.testerGiftBusy=true;
    try{
      const result=await profileStore.claimTesterGift(socket.data.profile.id);
      socket.data.profile=result.profile;
      socket.emit('testerGiftGranted',result);
      socket.emit('profileData',{profile:result.profile});
    }catch(err){
      console.error('[MLP] Probetester-Geschenk:',err);
      socket.emit('testerGiftError','Das Geschenk konnte nicht gespeichert werden. Bitte erneut versuchen.');
    }finally{socket.data.testerGiftBusy=false}
  });
  socket.on('profileChoose',async ({accessory,frame,title}={})=>{
    if(!profileStore||!socket.data.profile)return socket.emit('profileSaveError','Profil nicht verbunden; Auswahl nicht dauerhaft gespeichert.');
    const a=String(accessory||'changeling'),f=String(frame??'');
    const t=title===undefined?(socket.data.profile.title||''):String(title);
    // Reflect locally only after checking ownership.
    const owns=socket.data.profile.items.includes(a)&&(f===''||socket.data.profile.frames.includes(f))
      && (t===''||(t==='die Königin'&&socket.data.profile.testerGiftKey==='chandra'));
    if(!owns)return socket.emit('profileSaveError','Dieses Item oder dieser Rahmen ist noch gesperrt.');
    try{
      const result=await profileStore.choose(socket.data.profile.id,a,f,t);
      // V19: Erst nach erfolgreichem Speichern als ausgerüstet bestätigen.
      socket.data.profile={...socket.data.profile,accessory:result.accessory,frame:result.frame,title:result.title};
      const r=getRoom(socket),p=r?.players.get(socket.id);
      // Nur Kosmetik: Aktualisierungen sind auch im laufenden Spiel und im
      // Ergebnisbildschirm erlaubt; sie ändern keine Karten/Artefakte/Phasen.
      // Broadcast an den Raum aktualisiert Lobby UND Arena aller Mitspieler.
      if(p && !p.isBot){
        p.accessory=result.accessory;
        p.frame=result.frame;
        p.title=result.title;
        sendState(r);
      }
      socket.emit('profileSaved',{accessory:result.accessory,frame:result.frame,title:result.title});
    }catch(err){console.error('[MLP] Kosmetik speichern:',err);socket.emit('profileSaveError','Item-/Rahmen-Auswahl konnte nicht gespeichert werden.');}
  });
  socket.on('setSpecialReadConfirm',({enabled}={})=>{
    const r=getRoom(socket);
    if(!r||r.phase!=='lobby'||r.hostId!==socket.id)return;
    r.specialReadConfirm=!!enabled;
    sendState(r);
  });
  socket.on('specialReadAcknowledged',({token}={})=>{
    const r=getRoom(socket),gate=r?.specialReadGate;
    if(!r||!gate||r.phase!=='select'||gate.token!==token||gate.round!==r.round)return;
    gate.waiting.delete(socket.id);
    updateSpecialReadGate(r);
  });
  socket.on('createRoom',({name,accessory,frame})=>{
    if(profileStore&&!socket.data.profile)return socket.emit('errorMsg','Bitte zuerst dein dauerhaftes Spielerprofil laden.');
    let c;do c=code();while(rooms.has(c));
    const r={code:c,hostId:socket.id,players:new Map(),phase:'lobby',specialReadConfirm:false,category:null,categoryHistory:[],round:0,played:{},dice:{},tieIds:[],roundBuff:{},roundPlayerIds:[],roundTimer:null,selectionTimer:null,countdownTimer:null,selectionDeadline:null,countdownUntil:null,roundIntroUntil:null,arenaId:null,arenaSelection:'random',lastFinisher:null,readyLock:false,readyTimer:null,postGameReady:new Set(),forceNextCategoryDifferent:false,forcedNextCategory:null,normalDeck:[],normalDiscard:[],rewardDeck:[],rewardDiscard:[],roundFX:null,specialHistory:[],botTimers:[],pendingReward:null,rewardChoiceTimer:null,artifactRewardCooldown:0};
    r.players.set(socket.id,{id:socket.id,name:String(name||'Spieler').slice(0,24),accessory:(socket.data.profile?.items.includes(accessory)?accessory:(socket.data.profile?.accessory||'changeling')),frame:(frame===''||socket.data.profile?.frames.includes(frame)?frame:(socket.data.profile?.frame||'')),profileId:socket.data.profile?.id||null,title:socket.data.profile?.title||'',hand:[],artifacts:[],selected:null,lastPlayedCardId:null,ready:false,surrendered:false,specialUsed:0,specialExtra:0,pendingForcedDiscard:null});
    rooms.set(c,r);socket.join(c);socket.data.room=c;offerRoomTicket(socket,r,r.players.get(socket.id));sendState(r);
  });
  socket.on('createBotRoom',({name,accessory,frame})=>{
    if(profileStore&&!socket.data.profile)return socket.emit('errorMsg','Bitte zuerst dein dauerhaftes Spielerprofil laden.');
    let c;do c=code();while(rooms.has(c));
    const r={code:c,hostId:socket.id,players:new Map(),phase:'lobby',specialReadConfirm:false,category:null,categoryHistory:[],round:0,played:{},dice:{},tieIds:[],roundBuff:{},roundPlayerIds:[],roundTimer:null,selectionTimer:null,countdownTimer:null,selectionDeadline:null,countdownUntil:null,roundIntroUntil:null,arenaId:null,arenaSelection:'random',lastFinisher:null,readyLock:false,readyTimer:null,postGameReady:new Set(),forceNextCategoryDifferent:false,forcedNextCategory:null,normalDeck:[],normalDiscard:[],rewardDeck:[],rewardDiscard:[],roundFX:null,specialHistory:[],botTimers:[],pendingReward:null,rewardChoiceTimer:null,artifactRewardCooldown:0};
    r.players.set(socket.id,{id:socket.id,name:String(name||'Spieler').slice(0,24),accessory:(socket.data.profile?.items.includes(accessory)?accessory:(socket.data.profile?.accessory||'changeling')),frame:(frame===''||socket.data.profile?.frames.includes(frame)?frame:(socket.data.profile?.frame||'')),profileId:socket.data.profile?.id||null,title:socket.data.profile?.title||'',hand:[],artifacts:[],selected:null,lastPlayedCardId:null,ready:false,surrendered:false,specialUsed:0,specialExtra:0,pendingForcedDiscard:null});
    r.botCardTester=true;
    rooms.set(c,r);socket.join(c);socket.data.room=c;addBotToRoom(r);offerRoomTicket(socket,r,r.players.get(socket.id));sendState(r);
    socket.emit('notice','🤖 PonyBot wurde als Testgegner hinzugefügt.');
  });
  socket.on('toggleBot',()=>{
    const r=getRoom(socket);if(!r||r.phase!=='lobby')return socket.emit('errorMsg','Bots können nur in der Lobby geändert werden.');
    if(r.hostId!==socket.id)return socket.emit('errorMsg','Nur der Host kann den Test-Bot ändern.');
    const hasBot=roomPlayers(r).some(p=>p.isBot);
    if(hasBot){removeBotFromRoom(r);io.to(r.code).emit('notice','🤖 Test-Bot entfernt.');}
    else if(addBotToRoom(r)){io.to(r.code).emit('notice','🤖 PonyBot ist dem Raum beigetreten.');}
    else return socket.emit('errorMsg','Es kann gerade kein Bot hinzugefügt werden.');
    sendState(r);
  });
  socket.on('joinRoom',({code:rc,name,accessory,frame})=>{
    if(profileStore&&!socket.data.profile)return socket.emit('errorMsg','Bitte zuerst dein dauerhaftes Spielerprofil laden.');
    const c=String(rc||'').trim().toUpperCase(),r=rooms.get(c);
    if(!r)return socket.emit('errorMsg','Raum nicht gefunden.');
    if(r.phase!=='lobby')return socket.emit('errorMsg','Die Partie läuft bereits.');
    if(r.players.size>=8)return socket.emit('errorMsg','Der Raum ist voll.');
    r.players.set(socket.id,{id:socket.id,name:String(name||'Spieler').slice(0,24),accessory:(socket.data.profile?.items.includes(accessory)?accessory:(socket.data.profile?.accessory||'changeling')),frame:(frame===''||socket.data.profile?.frames.includes(frame)?frame:(socket.data.profile?.frame||'')),profileId:socket.data.profile?.id||null,title:socket.data.profile?.title||'',hand:[],artifacts:[],selected:null,lastPlayedCardId:null,ready:false,surrendered:false,specialUsed:0,specialExtra:0,pendingForcedDiscard:null});
    if(r.readyTimer){clearTimeout(r.readyTimer);r.readyTimer=null;r.readyLock=false;}
    for(const p of roomPlayers(r))p.ready=false;
    socket.join(c);socket.data.room=c;offerRoomTicket(socket,r,r.players.get(socket.id));sendState(r);
  });
  socket.on('setAccessory',({accessory})=>{
    const r=getRoom(socket),p=r?.players.get(socket.id);
    if(!r||!['lobby','ready'].includes(r.phase)||!p)return;
    const a=String(accessory||'changeling');
    if(socket.data.profile&&!socket.data.profile.items.includes(a))return socket.emit('errorMsg','Item noch gesperrt.');
    p.accessory=a;sendState(r);
  });
  socket.on('setCosmetics',({accessory,frame})=>{
    const r=getRoom(socket),p=r?.players.get(socket.id);
    if(!p||!canEditLobbyCosmetics(r,socket.id))return;
    const a=String(accessory||'changeling'),f=String(frame??'');
    if(socket.data.profile && (!socket.data.profile.items.includes(a)||!(f===''||socket.data.profile.frames.includes(f))))
      return socket.emit('errorMsg','Item oder Rahmen noch gesperrt.');
    p.accessory=a;p.frame=f;sendState(r);
  });
  socket.on('toggleReady',()=>{
    const r=getRoom(socket),p=r?.players.get(socket.id);
    if(!r||r.phase!=='ready'||!p||r.readyLock)return;
    p.ready=!p.ready;

    // Computer-Spieler brauchen keinen eigenen Button und bleiben immer bereit.
    for(const bot of roomPlayers(r).filter(x=>x.isBot))bot.ready=true;

    sendState(r);
    maybeStartWhenReady(r);
  });
  socket.on('setNextArena',({arenaId}={})=>{
    const r=getRoom(socket);
    if(!r||r.phase!=='lobby')return socket.emit('errorMsg','Die Arena kann nur in der Wartelobby eingestellt werden.');
    if(r.hostId!==socket.id)return socket.emit('errorMsg','Nur der Host darf die Arena auswaehlen.');
    if(arenaId!=='random'&&!ARENA_IDS.includes(arenaId))return socket.emit('errorMsg','Unbekannte Arena.');
    r.arenaSelection=arenaId;
    sendState(r);
  });
  socket.on('startGame',()=>{
    const r=getRoom(socket);
    if(!r||r.phase!=='lobby')return;
    if(r.hostId!==socket.id)return socket.emit('errorMsg','Nur der Host kann das Match vorbereiten.');
    if(r.players.size<2)return socket.emit('errorMsg','Mindestens 2 Spieler werden benötigt.');
    enterArenaReady(r);
  });
  // Nur im privaten Testmatch mit PonyBot: echte serverseitige Kartenaktionen.
  socket.on('botTestCatalog',()=>{
    const r=getRoom(socket);
    if(!isBotCardTestRoom(r)||r.hostId!==socket.id)return;
    socket.emit('botTestCatalog',{
      cards:[...normal,...specials,...artifacts].map(c=>({
        id:c.id,type:c.type,name:c.name,image:c.image,text:c.text||c.useLabel||''
      }))
    });
  });
  socket.on('botTestPlay',({cardId,target}={})=>{
    const r=getRoom(socket),p=r?.players.get(socket.id);
    if(!isBotCardTestRoom(r)||r.hostId!==socket.id||!p||p.isBot||p.surrendered)
      return socket.emit('errorMsg','Karten-Tests sind nur fuer den Host im PonyBot-Testspiel erlaubt.');
    const c=byId[String(cardId||'')];
    if(!c)return socket.emit('errorMsg','Diese Karte ist nicht im Kartensatz enthalten.');
    if(c.type==='artifact'){
      if(r.phase!=='select')return socket.emit('errorMsg','Artefakte koennen waehrend der Kartenauswahl vergeben werden.');
      const receiver=target==='bot'?roomPlayers(r).find(x=>x.isBot):p;
      if(!receiver)return;
      receiver.artifacts=receiver.artifacts||[];
      if(receiver.artifacts.includes(c.id))return socket.emit('errorMsg',receiver.name+' besitzt dieses Artefakt bereits.');
      receiver.artifacts.push(c.id);
      io.to(r.code).emit('artifactFound',{
        playerId:receiver.id,playerName:receiver.name,card:c,
        artifacts:receiver.artifacts.map(id=>byId[id]).filter(Boolean),
        collected:new Set(receiver.artifacts).size,total:artifacts.length
      });
      sendState(r);
      socket.emit('botTestCardReady',{type:'artifact',name:c.name,targetName:receiver.name});
      gameOverIfNeeded(r);
      return;
    }
    if(r.phase!=='select'||!r.roundPlayerIds.includes(socket.id)||p.selected)
      return socket.emit('errorMsg','Bitte in der laufenden Kartenauswahl testen, bevor du deine normale Karte legst.');
    if((r.windchaosUntil||0)>Date.now())return socket.emit('errorMsg','Warte, bis der Windchaos-Tornado vorbei ist.');
    if(socket.data.pendingSpecial||socket.data.pendingFlutter||socket.data.pendingRarity)
      return socket.emit('errorMsg','Beende erst die aktuelle Spezialkarten-Auswahl.');
    // Die Hand bleibt auf maximal 7 Karten; passende Karte wird ausgetauscht.
    if(!p.hand.includes(c.id)){
      if(p.hand.length>=MAX_TOTAL_HAND){
        let i=p.hand.findIndex(id=>byId[id]?.type===c.type);
        if(i<0)i=p.hand.findIndex(id=>byId[id]?.type==='special');
        if(i<0)i=p.hand.findIndex(id=>byId[id]?.type==='normal');
        if(i<0)return socket.emit('errorMsg','Kein freier Platz fuer diese Testkarte.');
        const [old]=p.hand.splice(i,1);
        discardCard(r,old);
      }
      p.hand.push(c.id);
    }
    if(c.type==='special'){
      // Tester kann Spezial-Effekte mehrmals innerhalb derselben Runde ausloesen.
      p.botTestSpecialReady=true;
    }else if(p.lastPlayedCardId===c.id){
      p.lastPlayedCardId=null;
    }
    sendState(r);
    socket.emit('botTestCardReady',{cardId:c.id,type:c.type,name:c.name});
  });
  socket.on('playCard',({cardId})=>{
    const r=getRoom(socket);
    if(r&&(r.windchaosUntil||0)>Date.now())return socket.emit('errorMsg','Bitte warte, bis der Windchaos-Tornado vorbei ist.');
    if(!r||r.phase!=='select')return socket.emit('errorMsg','Gerade kann keine Karte gespielt werden.');
    if(r.specialReadGate)return socket.emit('errorMsg','Warte, bis alle die Spezialkarte gelesen haben.');
    if(!r.roundPlayerIds.includes(socket.id))return socket.emit('errorMsg','Du bist in dieser Runde nicht aktiv.');
    const p=r.players.get(socket.id),c=byId[cardId];
    if(p?.surrendered)return socket.emit('errorMsg','Du hast aufgegeben und schaust nur noch zu.');
    if(p&&Date.now()<(p.normalPlayBlockedUntil||0))return socket.emit('errorMsg','Bitte warte eine Sekunde nach der Spezialkarte.');
    if(!p||!c||c.type!=='normal'||!p.hand.includes(cardId))return socket.emit('errorMsg','Diese Karte kann nicht gespielt werden.');
    if(p.selected)return socket.emit('errorMsg','Du hast bereits alle Karten für diese Runde gewählt.');
    if(socket.data.pendingSpecial||socket.data.pendingFlutter||socket.data.pendingRarity){
      return socket.emit('errorMsg','Bitte die Spezialkarten-Auswahl zuerst abschließen oder über „Schließen“ abbrechen.');
    }

    const entry=r.played[socket.id]||{cardIds:[]};
    const needed=fxHas(r,'doubleNormal',p.id)?2:1;
    if(entry.cardIds.length>=needed)return socket.emit('errorMsg','Du hast bereits genug normale Karten gelegt.');

    if(p.lastPlayedCardId===cardId&&entry.cardIds.length===0){
      const alt=p.hand.some(id=>id!==cardId&&byId[id]?.type==='normal');
      if(alt)return socket.emit('errorMsg','Diese Karte hast du gerade gespielt. Nimm diesmal eine andere.');
    }

    p.hand.splice(p.hand.indexOf(cardId),1);
    entry.cardIds.push(cardId);entry.cardId=entry.cardIds[0];
    r.played[socket.id]=entry;
    socket.emit('cardAccepted',{cardId});
    io.to(r.code).emit('cardCommitted',{playerId:socket.id,name:p.name});

    if(entry.cardIds.length<needed){
      p.selected=false;
      socket.emit('extraNormalNeeded',{remaining:needed-entry.cardIds.length,source:'Timberwolves'});
      sendState(r);
      return;
    }

    p.selected=true;
    p.lastPlayedCardId=cardId;
    // When the last player commits, reveal immediately unless a genuine
    // special animation/choice is still in progress.
    r.finalSpecialWindowUntil=0;
    if(r.finalSpecialTimer){clearTimeout(r.finalSpecialTimer);r.finalSpecialTimer=null;}
    io.to(r.code).emit('playerSelected',{playerId:socket.id,name:p.name});
    sendState(r);maybeEvaluate(r);setTimeout(()=>{try{maybeEvaluate(r)}catch(e){}},180);
  });
  function executeSpecialRequest(socket,cardId){
    const r=getRoom(socket);
    if(r&&(r.windchaosUntil||0)>Date.now())return socket.emit('errorMsg','Bitte warte, bis der Windchaos-Tornado vorbei ist.');
    if(!r||r.phase!=='select')return socket.emit('errorMsg','Spezialkarten nur während der Auswahl.');
    if(r.specialReadGate)return socket.emit('errorMsg','Zuerst müssen alle die Spezialkarte lesen.');
    const p=r.players.get(socket.id),source=byId[cardId];
    if(p?.surrendered)return socket.emit('errorMsg','Du hast aufgegeben und schaust nur noch zu.');
    if(!p||!source||source.type!=='special'||!p.hand.includes(cardId))return;
    // Specials are legal after committing your normal card, until reveal starts.
    if(!r.roundPlayerIds.includes(p.id))return socket.emit('errorMsg','Du spielst diese Runde nicht aktiv mit.');
    if(socket.data.pendingSpecial||socket.data.pendingFlutter||socket.data.pendingRarity){
      const old=socket.data.pendingSpecial||socket.data.pendingFlutter||socket.data.pendingRarity;
      if(old.round!==r.round||old.room!==r.code)clearSpecialChoice(socket,r,true);
      else return socket.emit('errorMsg','Beende zuerst die aktuelle Spezialkarten-Auswahl oder schließe das Fenster.');
    }
    if(!mayUseSpecial(p))return socket.emit('errorMsg','Du kannst in dieser Runde nur 1 Spezialkarte einsetzen.');

    let effectCard=source;

    // Chrysalis kopiert die zuletzt von einem Gegner ausgespielte Spezialkarte.
    if(source.effect==='chrysalis'){
      effectCard=lastEnemySpecialEffect(r,p);
      if(!effectCard)return socket.emit('errorMsg','Chrysalis kann erst eingesetzt werden, nachdem ein Gegner in DIESER Runde eine Spezialkarte aktiviert hat. Chrysalis bleibt auf deiner Hand.');
    }

    const effect=effectCard.effect;

    // Vorbedingungen VOR dem Verbrauch prüfen.
    if(effect==='luck'&&p.luckBoostActive)return socket.emit('errorMsg','Dein Glücksstern ist bereits aktiv. Die Karte bleibt auf deiner Hand.');
    if(effect==='rainbow'&&r.category!=='speed')return socket.emit('errorMsg','Rainbow Dash kann nur bei Schnelligkeit eingesetzt werden.');
    if(effect==='applejack'&&r.category!=='strength')return socket.emit('errorMsg','Applejack kann nur bei Stärke eingesetzt werden.');
    if(effect==='stormking'&&r.category!=='speed')return socket.emit('errorMsg','Storm King wirkt nur bei Schnelligkeit.');
    if(effect==='sweetiebot'&&!availableTargets(r,p,'played_unhalved').length)return socket.emit('errorMsg','Sweetie Bot benötigt einen noch nicht halbierten Gegner mit gelegter Karte.');
    if(effect==='helements'&&!artifacts.some(a=>!(p.artifacts||[]).includes(a.id)))return socket.emit('errorMsg','Du besitzt bereits alle Artefakte. Helements bleibt auf deiner Hand.');
    if(effect==='ahuizotl'&&!availableTargets(r,p,'played').length)return socket.emit('errorMsg','Ahuizotl braucht einen Gegner, der seine Karte bereits gelegt hat.');
    if(['flimflam','sunset'].includes(effect)&&!playedCardIds(r.played?.[p.id]).length)return socket.emit('errorMsg','Lege zuerst deine normale Karte, bevor du diese Fähigkeit benutzt.');
    if(effect==='flimflam'&&(r.played?.[p.id]?.jokerVirtual||!availableTargets(r,p,'played_trade').length))return socket.emit('errorMsg','Etikettenschwindel benötigt zwei echte, bereits gelegte Karten.');
    if(['sunset','sombra'].includes(effect)&&!availableTargets(r,p,'played').length)return socket.emit('errorMsg','Dieser Effekt benötigt einen Gegner mit bereits gelegter Karte.');
    if(effect==='discord'&&r.discordPending)return socket.emit('errorMsg','Discord hat diese Runde bereits auf den Kopf gestellt.');
    if(['tirek','cozy','sludge','bugbear','cockatrice','diamonddogs','ponyshadows','maneiac','lightningdust','gilda'].includes(effect)){
      const mode=['cozy','sludge','maneiac','gilda'].includes(effect)?'hand':'any';
      if(!availableTargets(r,p,mode).length)return socket.emit('errorMsg','Für diese Spezialkarte gibt es gerade kein gültiges Ziel.');
    }
    if(effect==='cozy' && p.hand.filter(id=>id!==cardId).length<1)return socket.emit('errorMsg','Cozy Glow braucht noch mindestens 1 weitere Handkarte zum Tauschen.');
    if(effect==='shadowform'&&!availableTargets(r,p,'artifact').length)return socket.emit('errorMsg','Schattengestalt benötigt einen Gegner mit mindestens einem Artefakt. Die Karte bleibt auf deiner Hand.');
    if(['artifactcopy','artifactsteal'].includes(effect)&&!availableTargets(r,p,'artifact_new').length)return socket.emit('errorMsg','Es gibt derzeit kein gegnerisches Artefakt, das du noch nicht besitzt. Die Karte bleibt auf deiner Hand.');
    if(effect==='manticore'&&!r.normalDiscard.length&&!r.rewardDiscard.length)return socket.emit('errorMsg','Die Ablagestapel sind noch leer.');
    // Changeling Joker may replace an already placed normal card.

    if(!consumeSpecial(r,p,source))return;
    // When read receipts are enabled, no visual or card effect starts until
    // every human has acknowledged. The server clock remains paused.
    const applyUsedSpecial=()=>{
      if(!rooms.has(r.code)||r.phase!=='select')return;

    // Bei Chrysalis wird visuell Chrysalis gezeigt, aber mechanisch der kopierte Effekt ausgeführt.
    if(source.effect==='chrysalis'){
      const latest=r.specialHistory[r.specialHistory.length-1];
      if(latest)latest.resolvedCardId=effectCard.id;
      socket.emit('specialDone',{text:`Chrysalis kopiert ${effectCard.name}. Folge der Auswahl (falls erforderlich), danach lege deine normale Karte.`});
      io.to(r.code).emit('specialCopied',{playerId:p.id,name:p.name,copied:effectCard});
    }

    if(effect==='changelingjoker'){
      const jokerPauseToken=pauseSelectionForAnimation(r,40000,{acknowledge:true});
      const lock=r.selectionPauseLocks?.get(jokerPauseToken);
      if(lock)lock.waiting=new Set([p.id]);
      socket.data.pendingSpecial={room:r.code,round:r.round,action:'changelingjoker',sourceCardId:source.id,jokerPauseToken};
      socket.emit('changelingJokerChoices',{
        title:'🃏 Changeling Joker: Wähle eine normale Karte',
        category:r.category,
        cards:normal.map(c=>({id:c.id,type:c.type,name:c.name,image:c.image,
          strength:c.strength,speed:c.speed,energy:c.energy,magic:c.magic}))
      });
    }else if(effect==='queen_chandra'){
      socket.data.pendingSpecial={room:r.code,round:r.round,action:'queen_chandra',sourceCardId:source.id,chandraChoicePauseToken:pauseSelectionForChoice(r)};
      setTimeout(()=>{if(socket.connected&&pendingForCurrentSelection(socket,r)?.action==='queen_chandra')socket.emit('specialCardRequest',{title:'👑 Königin Chandra: Wähle genau eine Spezialkarte',cards:specials.map(c=>({id:c.id,type:c.type,name:c.name,image:c.image,text:c.text}))});},11200);
    }else if(effect==='sweetiebot'){
      requestTarget(socket,r,p,source,'sweetiebot','played_unhalved','Sweetie Bot: Wessen gelegte Karte wird halbiert?');
    }else if(effect==='helements'){
      const granted=grantHelements(r,p);
      socket.emit('specialDone',{text:granted?'Helements: Ein fehlendes Artefakt erhalten!':'Du besitzt bereits alle Artefakte.'});
      if(granted)gameOverIfNeeded(r);
    }else if(effect==='artifactcopy'||effect==='artifactsteal'){
      requestTarget(socket,r,p,source,effect,'artifact_new',effect==='artifactcopy'
        ?'Zauberkopierer: Von welchem Gegner kopierst du ein Artefakt?'
        :'Zauberklau: Von welchem Gegner stiehlst du ein Artefakt?');
    }else if(effect==='shadowform'){
      requestTarget(socket,r,p,source,'shadowform','artifact','Schattengestalt: Wer muss ein Artefakt ablegen?');
    }else if(effect==='windchaos'){
      applyWindchaos(r,p);
      socket.emit('specialDone',{text:'WINDCHAOS! Alle Gegner erhalten 6 normale und 1 neue Special-Karte.'});
    }else if(effect==='luck'){
      p.luckBoostActive=true;
      socket.emit('specialDone',{text:'🍀 Glücksstern aktiv! Beim Nachziehen besteht pro Karte eine 50% Chance auf eine starke Karte mit Gesamtwert mindestens 27 – bis zu deinem nächsten Sieg.'});
    }else if(effect==='rainbow'){
      r.roundBuff[p.id]={...(r.roundBuff[p.id]||{}),speed:(r.roundBuff[p.id]?.speed||0)+2};
      socket.emit('specialDone',{text:'+2 Schnelligkeit.'});
    }else if(effect==='applejack'){
      r.roundBuff[p.id]={...(r.roundBuff[p.id]||{}),strength:(r.roundBuff[p.id]?.strength||0)+1};
      socket.emit('specialDone',{text:'+1 Stärke.'});
    }else if(effect==='pinkie'){
      const d=drawNormalForHand(r,p,1);p.hand.push(...d);socket.emit('specialDone',{text:d.length?'1 normale Karte gezogen.':'Keine Karte verfügbar.'});
    }else if(effect==='twilight'){
      const d=drawNormalForHand(r,p,2);p.hand.push(...d);socket.emit('specialDone',{text:`${d.length} normale Karten gezogen.`});
    }else if(effect==='fluttershy'){
      const d=drawNormal(r,2);socket.data.pendingFlutter={room:r.code,round:r.round,choices:d};
      if(d.length)socket.emit('flutterChoices',{cards:d.map(id=>byId[id]).filter(Boolean)});
      else {socket.data.pendingFlutter=null;socket.emit('specialDone',{text:'Keine Karte zum Auswählen verfügbar.'});}
    }else if(effect==='rarity'){
      if(p.hand.length){
        socket.data.pendingRarity={room:r.code,round:r.round};
        socket.emit('rarityChoose',{cards:p.hand.map(id=>byId[id]).filter(Boolean)});
      }else socket.emit('specialDone',{text:'Keine Karte zum Tauschen verfügbar.'});
    }else if(effect==='tirek'){
      requestTarget(socket,r,p,source,'tirek','any','Tirek: Welchen Gegner willst du schwächen?');
    }else if(effect==='stormking'){
      fxAdd(r,'stormKing',p.id);socket.emit('specialDone',{text:'Bei Schnelligkeits-Gleichstand erhältst du +2.'});
    }else if(effect==='flimflam'){
      requestTarget(socket,r,p,source,'flimflam','played_trade','Etikettenschwindel: Mit wem tauschst du deine gelegte Karte?');
    }else if(effect==='cozy'){
      requestTarget(socket,r,p,source,'cozy','hand','Cozy Glow: Von welchem Spieler willst du zufällig 1 Karte klauen?');
    }else if(effect==='sludge'){
      requestTarget(socket,r,p,source,'sludge','hand','Sludge: Wähle den Gegner, dessen Karte du bestimmst.');
    }else if(effect==='diamonddogs'){
      requestTarget(socket,r,p,source,'diamonddogs','any','Juwelendiebe: Wen sollen die Diamond Dogs ausrauben?');
    }else if(effect==='nightmare'){
      r.forcedNextCategory='magic';
      socket.emit('specialDone',{text:'Die nächste Runde wird automatisch Magie.'});
      io.to(r.code).emit('specialImpact',{effect:'nightmare',targetIds:[],text:'Die nächste Runde gehört der Magie.'});
    }else if(effect==='hydra'){
      const redrawCount=p.hand.length;
      const old=[...p.hand];
      p.hand.length=0;
      for(const id of old)discardCard(r,id);
      const fresh=drawNormalForHand(r,p,redrawCount);
      p.hand.push(...fresh);
      socket.emit('specialDone',{text:fresh.length?`Hydra erneuert deine Hand: ${fresh.length} neue Karte(n).`:'Hydra hat deine übrigen Handkarten abgelegt.'});
    }else if(effect==='cockatrice'){
      requestTarget(socket,r,p,source,'cockatrice','any','Cockatrice: Welche gegnerische Karte wird versteinert?');
    }else if(effect==='bugbear'){
      requestTarget(socket,r,p,source,'bugbear','any','Bugbear: Wer setzt diese Runde aus?');
    }else if(effect==='manticore'){
      const pool=[...r.normalDiscard.map(id=>({id,zone:'normal'})),...r.rewardDiscard.map(id=>({id,zone:'reward'}))];
      socket.data.pendingSpecial={room:r.code,round:r.round,action:'manticore',sourceCardId:source.id,choices:pool};
      socket.emit('specialCardRequest',{title:'Manticore: Nimm 1 Karte aus dem Ablagestapel zurück',cards:pool.map(x=>byId[x.id]).filter(Boolean)});
    }else if(effect==='timberwolves'){
      fxAdd(r,'doubleNormal',p.id);
      const already=playedCardIds(r.played?.[p.id]).length;
      if(already===1){
        if(!hasNormalCard(p))p.hand.push(...drawNormalForHand(r,p,1));
        // The first card was already committed; make the extra slot playable.
        p.selected=false;
        socket.emit('extraNormalNeeded',{remaining:1,source:'Timberwolves'});
      }
      socket.emit('specialDone',{text:already===1
        ?'Timberwolves: Deine erste Karte liegt schon. Lege jetzt eine zweite normale Karte.'
        :'Lege diese Runde 2 normale Karten. Der höhere Kategorienwert zählt.'});
    }else if(effect==='grogar'){
      socket.data.pendingSpecial={room:r.code,round:r.round,action:'grogar',sourceCardId:source.id};
      socket.emit('specialCategoryRequest',{title:'Grogar: Wähle die Kategorie',categories:CATEGORIES.filter(id=>!wouldMakeThreeCategories(r,id,{replaceCurrent:true})).map(id=>({id,label:CATEGORY_LABEL[id],icon:CATEGORY_ICON[id]}))});
    }else if(effect==='sombra'){
      requestTarget(socket,r,p,source,'sombra','played','Königlicher Tribut: Von welcher gelegten Karte stehlst du 2 Punkte?');
    }else if(effect==='daybreaker'){
      fxAdd(r,'autoWinner',p.id);socket.emit('specialDone',{text:'Sobald du deine normale Karte legst, gewinnst du diese Runde automatisch.'});
    }else if(effect==='ironwill'){
      r.roundFX.artifactBlocked=true;socket.emit('specialDone',{text:'In dieser Runde kann niemand ein Artefakt ziehen.'});
      io.to(r.code).emit('specialImpact',{effect:'ironwill',targetIds:[],text:'Artefaktziehungen sind für diese Runde blockiert.'});
    }else if(effect==='ponyshadows'){
      requestTarget(socket,r,p,source,'ponyshadows','any','Pony of Shadows: Welche gegnerische Karte soll nicht zählen?');
    }else if(effect==='windigos'){
      for(const t of roomPlayers(r)){
        if(t.id!==p.id&&!t.surrendered)skipPlayerThisRound(r,t.id,p.id,'Windigos');
      }
      socket.emit('specialDone',{text:'Alle anderen Spieler setzen diese Runde aus.'});
      maybeEvaluate(r);
    }else if(effect==='sunset'){
      requestTarget(socket,r,p,source,'sunset','played','Magischer Spiegel: Wessen gelegten Kategorienwert möchtest du spiegeln?');
    }else if(effect==='discord'){
      r.discordPending={casterId:p.id};
      socket.emit('specialDone',{text:playedCardIds(r.played?.[p.id]).length?'Discord wartet, bis alle Spieler gelegt haben.':'Discord aktiviert! Du MUSST noch eine normale Karte legen. Erst danach beginnt das Chaos.'});
      if(!playedCardIds(r.played?.[p.id]).length)socket.emit('discordNormalRequired',{message:'🙃 Discord: Du musst noch eine normale Karte ausspielen!'});
    }else if(effect==='starlight'){
      startStarlightDiscardChoices(socket,r,p,source);
    }else if(effect==='trixie'){
      clearNegativeEffects(r,p.id);
      socket.emit('specialDone',{text:'Trixie hebt die negativen Spezialeffekte auf dir auf.'});
      io.to(r.code).emit('specialCleansed',{playerId:p.id,name:p.name});
    }else if(effect==='ahuizotl'){
      requestTarget(socket,r,p,source,'ahuizotl','played','Ahuizotl: Wähle einen Gegner, der bereits gelegt hat.');
    }else if(effect==='maneiac'){
      requestTarget(socket,r,p,source,'maneiac','hand','Mane-iac: Wähle den Gegner, dessen Handkarte du bestimmst.');
    }else if(effect==='lightningdust'){
      requestTarget(socket,r,p,source,'lightningdust','any','Lightning Dust: Wer verliert diese Runde automatisch?');
    }else if(effect==='gilda'){
      requestTarget(socket,r,p,source,'gilda','hand','Gilda: Von welchem Gegner willst du eine zufällige Karte nehmen?');
    }else if(effect==='sphinx'){
      const choices=p.hand.map(id=>byId[id]).filter(Boolean);
      if(!choices.length){
        socket.emit('specialDone',{text:'Keine weitere Handkarte zum Austauschen verfügbar.'});
      }else{
        socket.data.pendingSpecial={room:r.code,round:r.round,action:'sphinx',sourceCardId:source.id,choices:choices.map(c=>c.id)};
        socket.emit('specialMultiCardRequest',{
          title:'Sphinx: Wähle bis zu 4 Handkarten zum Austauschen',
          description:'Lege bis zu 4 Karten aus deiner Hand ab und ziehe genauso viele neue Karten nach.',
          cards:choices,
          maxSelect:Math.min(4,choices.length),
          confirmLabel:'Karten austauschen'
        });
      }
    }

    sendState(r);
    maybeEvaluate(r);
    };
    if(r.specialReadGate){
      r.specialReadGate.afterRead=applyUsedSpecial;
      sendState(r);
    }else applyUsedSpecial();
  }
  socket.specialSequenceExecute=cardId=>executeSpecialRequest(socket,cardId);
  socket.on('useSpecial',({cardId}={})=>{
    const r=getRoom(socket);
    if(!r||r.phase!=='select')return socket.emit('errorMsg','Spezialkarten nur während der Auswahl.');
    if(r.discordResolved)return socket.emit('errorMsg','Discords Umgekehrte Welt wird gerade ausgewertet.');
    const p=r.players.get(socket.id),card=byId[cardId];
    if(!p||p.surrendered||!r.roundPlayerIds.includes(p.id)||!card||card.type!=='special'||!p.hand.includes(cardId))
      return socket.emit('errorMsg','Diese Spezialkarte ist gerade nicht spielbar.');
    if(!mayUseSpecial(p))return socket.emit('errorMsg','Du hast dein Spezialkarten-Limit für diese Runde erreicht.');
    if(r.specialSequence?.active){
      if(r.specialSequence.queue.some(x=>resolveResumedId(r,x.playerId)===p.id))
        return socket.emit('notice','Deine Spezialkarte wartet bereits in der Warteschlange.');
      r.specialSequence.queue.push({playerId:p.id,cardId,matchId:r.matchId,round:r.round});
      socket.emit('specialQueued',{cardId,position:r.specialSequence.queue.length});
      return;
    }
    startSpecialSequence(r,socket,cardId);
  });

  socket.on('cancelSpecialChoice',()=>{
    const r=getRoom(socket);
    if(!r)return;
    const had=clearSpecialChoice(socket,r,false);
    if(had){
      socket.emit('specialDone',{text:'Spezialkarten-Auswahl abgebrochen. Die Runde kann normal weitergehen.'});
      sendState(r);maybeEvaluate(r);
    }
  });

  socket.on('specialTargetChoice',({targetId})=>{
    const r=getRoom(socket),pending=pendingForCurrentSelection(socket,r),p=r?.players.get(socket.id);
    if(!pending||!p)return;
    const target=r.players.get(targetId),action=pending.action,source=byId[pending.sourceCardId];
    if(!target||target.id===p.id||target.surrendered){
      socket.emit('errorMsg','Ungültiges Ziel. Auswahl beendet; du kannst die Runde fortsetzen.');
      clearSpecialChoice(socket,r,true);return;
    }
    socket.data.pendingSpecial=null;

    if(action==='sweetiebot'){
      if(!playedCardIds(r.played?.[target.id]).length||r.roundFX?.sweetieHalved?.includes(target.id)){socket.emit('errorMsg','Gegner hat keine gültige, unhalbierte Karte mehr.');sendState(r);return;}
      applySweetieBot(r,p,target);
    }else if(action==='artifactcopy'||action==='artifactsteal'){
      const choices=artifactMagicOptions(p,target);
      if(!choices.length){
        socket.emit('errorMsg','Dieser Gegner hat kein für dich neues Artefakt mehr.');
        sendState(r);return;
      }
      socket.data.pendingSpecial={room:r.code,round:r.round,action:'artifactmagic-card',kind:action,sourceCardId:source.id,targetId:target.id,choices};
      socket.emit('specialCardRequest',{title:`${action==='artifactcopy'?'Zauberkopierer':'Zauberklau'}: Welches Artefakt von ${target.name}?`,cards:choices.map(id=>byId[id])});
      return;
    }else if(action==='shadowform'){
      if(!applyShadowForm(r,p,target))socket.emit('errorMsg','Das gewählte Ziel besitzt inzwischen kein Artefakt mehr.');
    }else if(action==='tirek'){
      addDebuff(r,target.id,-2,p.id,'Tirek');
    }else if(action==='cozy'){
      if(!target.hand.length)return socket.emit('errorMsg','Dieser Gegner hat keine Handkarte.');
      const giveChoices=cozyGiveChoiceOptions(r,p);
      if(!giveChoices.length)return socket.emit('errorMsg','Du brauchst eine eigene Handkarte zum Tauschen.');
      // Bis die eigene Tauschkarte ausgewählt ist, bleibt die gegnerische Karte
      // auf ihrer Hand. So verliert niemand Karten, wenn das Fenster schließt.
      const stolenId=target.hand[Math.floor(Math.random()*target.hand.length)];
      socket.data.pendingSpecial={room:r.code,round:r.round,action:'cozy-exchange',sourceCardId:source.id,targetId:target.id,stolenId,choices:giveChoices.map(c=>c.id)};
      socket.emit('specialCardRequest',{title:`Cozy Glow: Welche deiner Karten gibst du ${target.name} im Tausch?`,cards:giveChoices});
      return;
    }else if(action==='sludge'||action==='maneiac'){
      if(!target.hand.length)return socket.emit('errorMsg','Dieser Gegner hat keine Handkarte.');
      socket.data.pendingSpecial={room:r.code,round:r.round,action:action==='sludge'?'sludge-card':'maneiac-card',sourceCardId:source.id,targetId:target.id};
      socket.emit('specialCardRequest',{title:`${action==='sludge'?'Sludge':'Mane-iac'}: Welche Karte von ${target.name} soll abgelegt werden?`,cards:target.hand.map(id=>byId[id]).filter(Boolean)});
      return;
    }else if(action==='cockatrice'){
      skipPlayerThisRound(r,target.id,p.id,'Cockatrice','cockatrice');maybeEvaluate(r);
    }else if(action==='bugbear'){
      skipPlayerThisRound(r,target.id,p.id,'Bugbear');maybeEvaluate(r);
    }else if(action==='sombra'){
      registerSombraTribute(r,p,target);
    }else if(action==='sunset'){
      registerSunsetMirror(r,p,target);
    }else if(action==='flimflam'){
      swapPlayedNormals(r,p,target);
    }else if(action==='diamonddogs'){
      diamondDogsThief(r,p,target);
    }else if(action==='ponyshadows'){
      markForcedLose(r,target.id,p.id,'Pony of Shadows','shadow');
    }else if(action==='ahuizotl'){
      if(!playedCardIds(r.played[target.id]).length)return socket.emit('errorMsg','Dieser Gegner hat noch keine Karte gelegt.');
      addDebuff(r,target.id,-2,p.id,'Ahuizotl');
    }else if(action==='lightningdust'){
      markForcedLose(r,target.id,p.id,'Lightning Dust','lightning');
    }else if(action==='gilda'){
      if(!target.hand.length)return socket.emit('errorMsg','Dieser Gegner hat keine Handkarte.');
      const id=target.hand[Math.floor(Math.random()*target.hand.length)];
      target.hand.splice(target.hand.indexOf(id),1);p.hand.push(id);
      emitImpact(r,'steal',[target.id,p.id],`${p.name} nimmt eine zufällige Karte von ${target.name}.`);
    }
    sendState(r);maybeEvaluate(r);
  });

  socket.on('specialCategoryChoice',({category})=>{
    const r=getRoom(socket),pending=pendingForCurrentSelection(socket,r);
    if(!pending||pending.action!=='grogar'||!CATEGORIES.includes(category))return;
    if(wouldMakeThreeCategories(r,category,{replaceCurrent:true}))
      return socket.emit('errorMsg','Eine Kategorie darf höchstens zweimal hintereinander erscheinen. Wähle eine andere.');
    socket.data.pendingSpecial=null;
    r.category=category;
    if(Array.isArray(r.categoryHistory)&&r.categoryHistory.length)r.categoryHistory[r.categoryHistory.length-1]=category;
    io.to(r.code).emit('categoryOverride',{round:r.round,category,label:CATEGORY_LABEL[category],icon:CATEGORY_ICON[category],source:'Grogar'});
    io.to(socket.id).emit('specialDone',{text:`Grogar bestimmt: ${CATEGORY_LABEL[category]}.`});
    sendState(r);
  });

  socket.on('changelingJokerChoice',({cardId}={})=>{
    const r=getRoom(socket),pending=pendingForCurrentSelection(socket,r),p=r?.players.get(socket.id);
    if(!pending||pending.action!=='changelingjoker'||!p)return;
    const chosen=byId[String(cardId||'')];
    if(chosen?.type!=='normal')return socket.emit('errorMsg','Bitte eine normale Karte wählen.');
    // Replacing a placed normal card is allowed during the reaction window.
    if(!commitJokerNormal(r,p,chosen.id))return socket.emit('errorMsg','Die normale Karte konnte nicht gespielt werden.');
    socket.data.pendingSpecial=null;
    finishJokerChoicePause(r,pending);
    socket.emit('specialDone',{text:'🃏 Changeling Joker spielt sofort '+chosen.name+'!'});
    sendState(r);maybeEvaluate(r);
  });
  socket.on('specialCardChoice',({cardId})=>{
    const r=getRoom(socket),pending=pendingForCurrentSelection(socket,r),p=r?.players.get(socket.id);
    if(!pending||!p)return;
    const action=pending.action;

    if(action==='queen_chandra'){
      const wished=byId[cardId];
      if(wished?.type!=='special'||!specials.some(c=>c.id===cardId))return socket.emit('errorMsg','Bitte ausschließlich eine Spezialkarte auswählen.');
      if(p.hand.length>=MAX_TOTAL_HAND)return socket.emit('errorMsg','Deine Hand ist voll.');
      socket.data.pendingSpecial=null;
      p.hand.push(wished.id);
      finishSelectionChoicePause(r,pending.chandraChoicePauseToken);
      socket.emit('specialDone',{text:'Dein Wunsch wurde erfüllt: '+wished.name+' ist jetzt auf deiner Hand.'});
      sendState(r);
      return;
    }

    if(action==='artifactmagic-card'){
      const target=r.players.get(pending.targetId);
      const kind=pending.kind;
      if(!pending.choices?.includes(cardId)||!applyArtifactMagic(r,p,target,cardId,kind)){
        socket.data.pendingSpecial=null;
        socket.emit('errorMsg','Dieses Artefakt ist inzwischen nicht mehr verfügbar.');
        sendState(r);return;
      }
      socket.data.pendingSpecial=null;
      socket.emit('specialDone',{text:kind==='artifactcopy'?'Artefakt erfolgreich kopiert!':'Artefakt erfolgreich gestohlen!'});
      sendState(r);
      // Falls dies das dritte unterschiedliche Artefakt war, ist der Sieg verdient.
      gameOverIfNeeded(r);
      return;
    }

    if(action==='starlight-cards'){
      const target=r.players.get(pending.targetId);
      if(!target||target.surrendered||!pending.choices?.includes(cardId)||!target.hand.includes(cardId)){
        socket.emit('errorMsg','Diese Karte ist nicht mehr verfügbar. Wähle eine andere.');
        if(!target||target.surrendered||!target.hand.length){
          pending.targetId=null;
          nextStarlightDiscardChoice(socket,r,p);
        }else{
          pending.choices=[...target.hand];
          socket.emit('specialCardRequest',{title:`Starlight Glimmer: Welche Karte muss ${target.name} ablegen?`,cards:target.hand.map(id=>byId[id]).filter(Boolean)});
        }
        return;
      }
      target.hand.splice(target.hand.indexOf(cardId),1);
      discardCard(r,cardId);
      emitImpact(r,'discard',target.id,`${target.name} muss ${byId[cardId]?.name||'eine Karte'} ablegen.`);
      sendState(r);
      nextStarlightDiscardChoice(socket,r,p);
      return;
    }

    if(action==='sludge-card'||action==='maneiac-card'){
      const target=r.players.get(pending.targetId);
      if(!target||!target.hand.includes(cardId))return socket.emit('errorMsg','Diese Karte ist nicht mehr verfügbar.');
      target.hand.splice(target.hand.indexOf(cardId),1);discardCard(r,cardId);
      emitImpact(r,action==='sludge-card'?'sludge':'maneiac',target.id,`${target.name} muss ${byId[cardId]?.name||'eine Karte'} ablegen.`);
      socket.data.pendingSpecial=null;sendState(r);return;
    }

    if(action==='cozy-exchange'){
      const target=r.players.get(pending.targetId);
      const stolenId=pending.stolenId;
      if(!target||!stolenId||target.surrendered||!target.hand.includes(stolenId)){
        socket.data.pendingSpecial=null;
        return socket.emit('errorMsg','Der Tausch ist nicht mehr möglich.');
      }
      if(!pending.choices?.includes(cardId)||!p.hand.includes(cardId)){
        return socket.emit('errorMsg','Diese Tauschkarte ist nicht mehr verfügbar.');
      }
      // Beidseitiger Kartentausch in einem Schritt: keine Karten gehen verloren.
      p.hand.splice(p.hand.indexOf(cardId),1,stolenId);
      target.hand.splice(target.hand.indexOf(stolenId),1,cardId);
      socket.data.pendingSpecial=null;
      socket.emit('specialDone',{text:`Du stiehlst ${byId[stolenId]?.name||'1 Karte'} und gibst ${byId[cardId]?.name||'1 Karte'} an ${target.name}.`});
      emitImpact(r,'cozy',[target.id,p.id],`${p.name} stiehlt ${target.name} zufällig 1 Karte und tauscht sie aus.`);
      sendState(r);return;
    }

    if(action==='__legacy_draw_choice_removed__'){
      if(!pending.choices?.includes(cardId))return;
      p.hand.push(cardId);
      const rest=[...pending.choices];
      rest.splice(rest.indexOf(cardId),1);
      if(action==='sunset'){
        // Die zwei nicht gewählten Karten bleiben im normalen Ziehstapel.
        r.normalDeck.unshift(...rest);
      }else{
        r.normalDiscard.push(...rest);
      }
      socket.data.pendingSpecial=null;
      socket.emit('specialDone',{text:`${byId[cardId]?.name||'Karte'} behalten.`});
      sendState(r);return;
    }

    if(action==='manticore'){
      const idx=pending.choices?.findIndex(x=>x.id===cardId);
      if(idx<0)return;
      const choice=pending.choices[idx];
      const pile=choice.zone==='reward'?r.rewardDiscard:r.normalDiscard;
      const pileIndex=pile.indexOf(cardId);
      if(pileIndex<0)return socket.emit('errorMsg','Diese Karte liegt nicht mehr im Ablagestapel.');
      pile.splice(pileIndex,1);p.hand.push(cardId);
      socket.data.pendingSpecial=null;
      socket.emit('specialDone',{text:`${byId[cardId]?.name||'Karte'} aus dem Ablagestapel zurückgeholt.`});
      sendState(r);return;
    }
  });


  socket.on('specialMultiCardChoice',({cardIds})=>{
    const r=getRoom(socket),pending=pendingForCurrentSelection(socket,r),p=r?.players.get(socket.id);
    if(!pending||!p)return;
    if(pending.action!=='sphinx')return;
    const raw=Array.isArray(cardIds)?cardIds:[];
    const unique=[...new Set(raw)].slice(0,4);
    const allowed=new Set(pending.choices||[]);
    if(unique.some(id=>!allowed.has(id)||!p.hand.includes(id))){
      return socket.emit('errorMsg','Eine der gewählten Karten ist nicht mehr verfügbar.');
    }
    socket.data.pendingSpecial=null;
    if(!unique.length){
      socket.emit('specialDone',{text:'Sphinx wurde eingesetzt, aber es wurden keine Karten ausgetauscht.'});
      sendState(r);return;
    }
    const drawn=[];
    for(const id of unique){
      const idx=p.hand.indexOf(id);
      if(idx<0)continue;
      p.hand.splice(idx,1);
      discardCard(r,id);
      const replacement=drawEquivalentReplacement(r,id,p);
      if(replacement)drawn.push(replacement);
    }
    if(drawn.length)p.hand.push(...drawn);
    socket.emit('specialDone',{text:`Sphinx: ${unique.length} Karte(n) abgelegt und ${drawn.length} neue Karte(n) gezogen.`});
    sendState(r);maybeEvaluate(r);
  });

  socket.on('forcedDiscardChoice',({cardId})=>{
    const r=getRoom(socket),p=r?.players.get(socket.id);
    if(!r||!p?.pendingForcedDiscard||!p.hand.includes(cardId))return;
    clearTimeout(p.pendingForcedDiscard.timer);
    const sourceName=p.pendingForcedDiscard.sourceName;
    p.pendingForcedDiscard=null;
    p.hand.splice(p.hand.indexOf(cardId),1);discardCard(r,cardId);
    socket.emit('specialDone',{text:`${sourceName}: ${byId[cardId]?.name||'Eine Karte'} abgelegt.`});
    emitImpact(r,'discard',p.id,`${p.name} legt 1 Karte ab.`);
    sendState(r);maybeEvaluate(r);setTimeout(()=>{try{maybeEvaluate(r)}catch(e){}},180);
  });

  socket.on('chooseReward',({cardId,token})=>{
    const r=getRoom(socket),p=r?.players.get(socket.id);
    if(!r||!p||p.isBot)return;
    if(r.phase!=='rewardchoice'||!r.pendingReward||r.pendingReward.winnerId!==socket.id){
      return socket.emit('errorMsg','Gerade gibt es keine Goldkarte für dich auszuwählen.');
    }
    if(!resolveRewardChoice(r,socket.id,cardId,token)){
      socket.emit('errorMsg','Diese Goldkarte kann nicht mehr gewählt werden.');
    }
  });

  socket.on('flutterKeep',({cardId})=>{const x=socket.data.pendingFlutter,r=getRoom(socket);if(!x||!r||r.phase!=='select'||x.room!==r.code||x.round!==r.round||!x.choices.includes(cardId))return;const p=r.players.get(socket.id);
    const other=x.choices.filter(id=>id!==cardId);
    r.normalDiscard.push(...other);
    p.hand.push(cardId);socket.data.pendingFlutter=null;socket.emit('specialDone',{text:`${byId[cardId].name} behalten.`});sendState(r);});
  socket.on('raritySwap',({cardId})=>{const x=socket.data.pendingRarity,r=getRoom(socket);if(!x||!r||r.phase!=='select'||x.room!==r.code||x.round!==r.round)return;const p=r.players.get(socket.id);if(!p.hand.includes(cardId))return;p.hand.splice(p.hand.indexOf(cardId),1);discardCard(r,cardId);const d=drawFromPool(r,1,[cardId],'normal');if(d.length)p.hand.push(d[0]);socket.data.pendingRarity=null;socket.emit('specialDone',{text:d.length?`${byId[cardId].name} getauscht.`:'Keine freie Karte.'});sendState(r);});

  socket.on('giveUp',()=>{
    const r=getRoom(socket),p=r?.players.get(socket.id);
    if(!r||!p)return socket.emit('errorMsg','Du bist in keinem laufenden Match.');
    if(!['countdown','roundintro','select'].includes(r.phase)){
      return socket.emit('errorMsg','Aufgeben ist vor dem Aufdecken einer Runde möglich.');
    }
    if(p.surrendered)return;
    if(activePlayers(r).length<=1)return socket.emit('errorMsg','Das Match ist bereits entschieden.');

    // Bereits gelegte Karte sauber zurücknehmen, damit die laufende Runde
    // ohne den aufgegebenen Spieler weiter ausgewertet werden kann.
    const entry=r.played[socket.id];
    for(const id of playedCardIds(entry))if(!(entry.jokerVirtual&&entry.cardId===id))discardCard(r,id);
    delete r.played[socket.id];
    delete r.roundBuff[socket.id];
    delete r.dice[socket.id];

    p.selected=null;
    p.surrendered=true;
    r.roundPlayerIds=(r.roundPlayerIds||[]).filter(id=>id!==socket.id);
    r.tieIds=(r.tieIds||[]).filter(id=>id!==socket.id);

    io.to(r.code).emit('playerGaveUp',{playerId:p.id,name:p.name});
    sendState(r);

    if(gameOverIfNeeded(r))return;
    if(r.phase==='select')maybeEvaluate(r);
  });

  socket.on('rollDice',()=>{const r=getRoom(socket);if(!r||r.phase!=='tie'||!r.tieIds.includes(socket.id)||r.dice[socket.id]!==undefined)return;r.dice[socket.id]='rolling';io.to(r.code).emit('diceRolling',{playerId:socket.id,name:r.players.get(socket.id)?.name});setTimeout(()=>completeDiceRoll(r,socket.id),900);});
  socket.on('returnToLobby',()=>{
    const r=getRoom(socket);
    if(!r)return socket.emit('errorMsg','Du bist in keinem Raum.');
    if(r.phase!=='gameover')return socket.emit('errorMsg','Während einer laufenden Partie nutzt der Host bitte „Spiel abbrechen“.');
    if(!r.postGameReady)r.postGameReady=new Set();
    r.postGameReady.add(socket.id);
    socket.emit('postGameWaiting',{ready:r.postGameReady.size,total:r.players.size});
    io.to(r.code).emit('postGameReadyState',{ready:[...r.postGameReady],total:r.players.size});
    // Erst wenn wirklich ALLE selbst fertig sind, geht der gemeinsame Raum zurück in die Lobby.
    if(roomPlayers(r).every(p=>p.isBot||r.postGameReady.has(p.id))){
      if(rooms.has(r.code)&&r.phase==='gameover') resetToLobby(r);
    }
  });
  socket.on('abortGame',()=>{const r=getRoom(socket);if(!r)return socket.emit('errorMsg','Du bist in keinem Raum.');if(r.hostId!==socket.id)return socket.emit('errorMsg','Nur der Host kann abbrechen.');if(r.phase==='lobby')return;io.to(r.code).emit('notice','Die Partie wurde abgebrochen.');resetToLobby(r);});
  socket.on('leaveRoom',()=>removePlayerFromRoom(socket));
  socket.on('disconnect',()=>reserveDisconnectedSeat(socket));
});

const PORT=process.env.PORT||3000;
server.listen(PORT,()=>console.log(`MLP Battle Cards läuft auf http://localhost:${PORT}`));