// Frozen copy of the legacy M2 formulas that lived in index.html (Props Analyzer, Update 33.8)
// until NBA-33 removed that tab on 10 Dec 2026. Kept only so the model tests can keep comparing
// against the exact historical formula. Not loaded by the app.
function btNormalCdf(x){
 const sign=x<0?-1:1,z=Math.abs(x)/Math.SQRT2,t=1/(1+0.3275911*z);
 const erf=1-(((((1.061405429*t-1.453152027)*t)+1.421413741)*t-0.284496736)*t+0.254829592)*t*Math.exp(-z*z);
 return 0.5*(1+sign*erf);
}
const btClip=p=>Math.min(.98,Math.max(.02,p));
// One forecast for the NEXT game uses only the previous 12 player appearances.
// The reference line is constructed from that training window, not past odds.
function btNextForecast(train){
 if(train.length!==12||train.some(x=>!Number.isFinite(x)||x<0))return null;
 const mean=train.reduce((a,b)=>a+b,0)/train.length;
 const sorted=[...train].sort((a,b)=>a-b);
 const median=(sorted[5]+sorted[6])/2;
 const line=Math.floor(median)+0.5; // Synthetic, not bookmaker-provided.
 const variance=train.reduce((sum,x)=>sum+(x-mean)**2,0)/(train.length-1);
 const sd=Math.max(1,Math.sqrt(variance));
 const normal=1-btNormalCdf((line-mean)/sd);
 const nOver=train.filter(x=>x>line).length;
 const empirical=(nOver+2)/(train.length+4); // Weak symmetric prior.
 const probability=btClip(.55*normal+.45*empirical);
 return {line,p:probability,empirical};
}
// Update 35.3A pre-game minutes/role diagnostics (pure; no requests) BEGIN
const BT_ROLE_SHIFT_RATIO=.15; // Predeclared; never fitted on held-out outcomes.
function btTrainingRoleSignal(train){
 if(!Array.isArray(train)||train.length!==12||
   train.some(x=>!Number.isFinite(x?.value)||x.value<0||
     !Number.isFinite(x?.minutes)||x.minutes<=0||x.minutes>60))return null;
 const mean=x=>x.reduce((v,g)=>v+g.minutes,0)/x.length;
 const minutes12=mean(train),minutes4=mean(train.slice(-4)),change=(minutes4-minutes12)/minutes12;
 return {minutes12,minutes4,changePct:change*100,
  trend:change>=BT_ROLE_SHIFT_RATIO?'up':change<=-BT_ROLE_SHIFT_RATIO?'down':'stable'};
}
function btRoleShiftMetrics(predictions){
 const shifted=[],stable=[];let total=0,missing=0,up=0,down=0;
 for(const row of Array.isArray(predictions)?predictions:[]){
  if(!Number.isFinite(row?.probability)||row.probability<0||row.probability>1||
    ![0,1].includes(row.actual))continue;
  total++;
  if(!Number.isFinite(row.minutesAwareProbability)||row.minutesAwareProbability<0||
    row.minutesAwareProbability>1||!['up','down','stable'].includes(row.minutesTrend)){
   missing++;continue;
  }
  if(row.minutesTrend==='stable')stable.push(row);
  else{shifted.push(row);if(row.minutesTrend==='up')up++;else down++}
 }
 const paired=rows=>({
  n:rows.length,
  current:rows.length?rows.reduce((sum,r)=>sum+(r.probability-r.actual)**2,0)/rows.length:null,
  candidate:rows.length?rows.reduce((sum,r)=>sum+(r.minutesAwareProbability-r.actual)**2,0)/rows.length:null
 });
 return {total,missing,up,down,shift:paired(shifted),stable:paired(stable)};
}
// Update 35.3A pre-game minutes/role diagnostics END
// 34.1B: strictly pre-game, fixed-form experimental minutes/role adjustment.
// Parameters are fixed in advance, not optimized on these historical outcomes.
function btMinutesAwareForecast(train,f){
 const role=btTrainingRoleSignal(train);
 if(!role||!Number.isFinite(f?.p)||!Number.isFinite(f?.line))return null;
 const recent=train.slice(-4),sum=(arr,key)=>arr.reduce((s,x)=>s+x[key],0);
 const m12=role.minutes12,m4=role.minutes4;
 const nextMinutes=Math.min(48,Math.max(1,Math.max(.85*m12,Math.min(1.15*m12,.65*m12+.35*m4))));
 const rate12=sum(train,'value')/sum(train,'minutes'),rate4=sum(recent,'value')/sum(recent,'minutes');
 const adjustedMean=nextMinutes*(.7*rate12+.3*rate4),mean=sum(train,'value')/12;
 const sd=Math.max(1,Math.sqrt(train.reduce((v,x)=>v+(x.value-mean)**2,0)/11));
 const over=mu=>1-btNormalCdf((f.line-mu)/sd);
 const p=btClip(f.p+.35*(over(adjustedMean)-over(mean)));
 return Number.isFinite(p)?{p,nextMinutes,adjustedMean,...role}:null;
}
