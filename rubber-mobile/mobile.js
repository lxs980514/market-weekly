
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const number=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:4});
const fmt=n=>n==null?'—':number.format(n);
const state={categories:[],series:[],chart:null,page:'analysis',group:'',request:0,hover:null,seasonalData:null, seasonalKey:'', years:new Set(), yearChoice:'recent', manualKey:null, layout:null};
const csvURL=p=>new URLSearchParams(p);
let snapshot=null;
const valueCache=new Map();

async function downloadSnapshot(){
  if(!globalThis.DecompressionStream||!globalThis.crypto?.subtle)throw Error('请在新版 Safari、Chrome 或 Edge 中打开。');
  const manifest=await fetch('./snapshot.json',{cache:'no-store'});
  if(!manifest.ok)throw Error('暂时无法读取快照，请稍后重试。');
  const {format,sha256,files}=await manifest.json();
  if(format!==2||!/^[0-9a-f]{64}$/.test(sha256)||!Array.isArray(files)||files.length<1||files.length>30||
     files.some((name,index)=>name!==sha256.slice(0,16)+'-'+String(index).padStart(2,'0')+'.gzpart'))throw Error('快照格式不受支持。');
  const chunks=await Promise.all(files.map(async name=>{
    const response=await fetch('./'+name);
    if(!response.ok)throw Error('快照未下载完整，请重试。');
    return new Uint8Array(await response.arrayBuffer());
  }));
  const packed=new Uint8Array(chunks.reduce((size,part)=>size+part.length,0));
  let offset=0;
  for(const chunk of chunks){packed.set(chunk,offset);offset+=chunk.length;}
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',packed)),b=>b.toString(16).padStart(2,'0')).join('');
  if(digest!==sha256)throw Error('快照校验未通过，请重试。');
  const stream=new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).json();
}
function observations(series,start,end){
  if(!valueCache.has(series.id)){
    let index=0;
    const numbers=snapshot.values[series.id],points=[];
    for(let i=0;i<numbers.length;i+=2){
      index+=numbers[i];
      points.push([snapshot.days[index],numbers[i+1]]);
    }
    valueCache.set(series.id,points);
  }
  return valueCache.get(series.id).filter(([day])=>day>=start&&day<=end);
}
function readChart(query){
  const a=snapshot.series.find(s=>s.id===query.get('a'));
  const b=query.get('b')?snapshot.series.find(s=>s.id===query.get('b')):null;
  if(!a||(query.get('b')&&!b))throw Error('请选择有效指标');
  if(b?.id===a.id)throw Error('请选择两条不同的指标');
  const start=query.get('start')||'1990-01-01',end=query.get('end')||'9999-12-31';
  const aPoints=observations(a,start,end);
  if(!b)return {unit:a.unit,points:aPoints,missing:0,basis:[],fx_missing_days:[]};
  const unit=s=>String(s.unit??'').normalize('NFKC').trim();
  const units=[unit(a),unit(b)],prices=['元/吨','美元/吨'];
  const basis=[],fxMissing=[];
  const convert=units.map(u=>u==='美元/吨'&&Boolean(query.get('fx')));
  let fxValues=new Map();
  if(convert.some(Boolean)){
    if(units.some(u=>!prices.includes(u)))throw Error('汇率换算支持美元/吨与元/吨报价');
    const fx=snapshot.series.find(s=>s.id===query.get('fx'));
    if(!fx||!['M0000185','M0067855'].includes(fx.code)||unit(fx)!=='人民币/美元')throw Error('请选择美元兑人民币汇率');
    fxValues=new Map(observations(fx,start,end));
    basis.push('同日换汇：'+(fx.code==='M0000185'?'美元兑人民币中间价':'美元兑人民币即期汇率'));
    units.fill('元/吨');
  }
  if(units.includes('美元/吨')&&units.includes('元/吨'))throw Error('A、B 分别以美元/吨和元/吨报价，请开启按日换汇并选择汇率');
  if(!units[0]||units[0]!==units[1])throw Error('两条指标的单位不同或缺失，请核对所选序列');
  let factors=[1,1];
  const target=query.get('tax')||'original';
  const taxNames={gross:'含税',net:'不含税',exempt:'免税'};
  if(target!=='original'){
    if(!['gross','net'].includes(target)||!prices.includes(units[0]))throw Error('含税口径统一适用于价格序列');
    const originals=['tax_a','tax_b'].map(key=>query.get(key));
    if(originals.some(v=>!Object.hasOwn(taxNames,v)))throw Error('请选择 A、B 各自的原始含税口径');
    const inputs=originals.map(v=>v==='exempt'?'net':v);
    if(inputs.some(v=>v!==target)){
      const raw=query.get('rate'),rate=Number(raw);
      if(!raw?.trim()||!Number.isFinite(rate)||rate<0||rate>100)throw Error('请输入用于换算的税率百分数，范围 0 至 100');
      const multiplier=1+rate/100;
      factors=inputs.map(v=>v===target?1:target==='gross'?multiplier:1/multiplier);
      basis.push('统一'+taxNames[target]+'（税率 '+rate+'%）');
    }else basis.push('统一'+taxNames[target]);
    if(originals.includes('exempt'))basis.push('A '+taxNames[originals[0]]+' / B '+taxNames[originals[1]]);
  }
  const av=new Map(aPoints),bv=new Map(observations(b,start,end));
  const dates=[...new Set([...av.keys(),...bv.keys()])].sort();
  const points=dates.map(day=>{
    if(!av.has(day)||!bv.has(day))return [day,null];
    const rate=fxValues.get(day);
    if(convert.some(Boolean)&&!(rate>0)){fxMissing.push(day);return [day,null];}
    const left=av.get(day)*(convert[0]?rate:1)*factors[0];
    const right=bv.get(day)*(convert[1]?rate:1)*factors[1];
    return [day,left-right];
  });
  return {unit:convert.some(Boolean)?'元/吨':a.unit,points,missing:points.filter(([,v])=>v===null).length,basis,fx_missing_days:fxMissing};
}
async function api(path){
  if(!snapshot)throw Error('行情快照尚未载入');
  const url=new URL(path,location.href);
  if(url.pathname==='/api/inventory')return {categories:snapshot.categories,series:snapshot.series};
  if(url.pathname==='/api/series')return readChart(url.searchParams);
  throw Error('网页版只读');
}
async function openPublicSnapshot(){
  const message=$('snapshotMessage'),retry=$('snapshotRetry');
  retry.hidden=true;
  message.textContent='正在读取行情快照…';
  try{
    snapshot=await downloadSnapshot();
    $('snapshotDate').textContent='公开只读 · 行情最晚 '+snapshot.last;
    $('snapshotShell').hidden=false;
    $('snapshotLoading').hidden=true;
    const end=snapshot.last;
    $('from').value=end.replace(/^\d{4}/,year=>Number(year)-2).replace(/(\d{4})-02-29$/,'$1-02-28');
    $('to').value=end;
    $('chartControls').open=window.matchMedia('(min-width: 641px)').matches;
    await refresh(true);
    show('analysis');
  }catch(error){
    $('snapshotShell').hidden=true;
    $('snapshotLoading').hidden=false;
    message.textContent=error.message||'无法打开快照。';
    retry.hidden=false;
  }
}
function show(page,group=''){
  state.page=page;state.group=group;
  for(const id of ['analysis','source'])$(id).hidden=id!==page;
  $('chartControls').hidden=page!=='analysis';
  for(const btn of $('nav').children){const active=btn.dataset.page===page&&btn.dataset.group===group;btn.classList.toggle('active',active);btn.setAttribute('aria-pressed',active);}
  if(page==='source'){$('search').value='';$('sourceMajor').value='';$('sourceMinor').value='';renderSource();}
  if(page==='analysis')loadChart();
}
function buildNav(){
  $('nav').replaceChildren();
  for(const [page,group,label] of [['analysis','','价差分析'],...state.categories.map(c=>['source',c,c])]){
    const btn=document.createElement('button');btn.textContent=label;btn.dataset.page=page;btn.dataset.group=group;btn.onclick=()=>show(page,group);$('nav').append(btn);
  }
}
const getSeries=id=>state.series.find(series=>series.id===$(id).value);
const shownUnit=s=>s.unit||'待确认单位';
const adjustmentUnit=s=>String(s?.unit??'').normalize('NFKC').trim();
const supportedPrice=s=>['元/吨','美元/吨'].includes(adjustmentUnit(s));
const picker={side:'a',category:'',opener:null};

function indicatorGroup(series){
  const name=series.name;
  const find=(rules,fallback)=>rules.find(([,pattern])=>pattern.test(name))?.[0]||fallback;
  if(series.category==='期货合约'){
    const group=find([['BR · 顺丁橡胶',/丁二烯橡胶/],['NR · 20号胶',/20#|20号胶|标准胶/],['RU · 天然橡胶',/天然橡胶/]],'其他合约');
    return [group,find([['主力合约',/主力/],['固定月份',/\d+合约/]],'其他')];
  }
  if(series.category==='原料价格'){
    const group=find([['泰国原料',/合艾|泰国/],['云南原料',/云南|西双版纳/],['海南原料',/海南/]],'其他原料');
    const type=find([['胶水 / 胶乳',/胶水|胶乳/],['杯胶 / 凝胶',/杯胶|凝胶/],['胶片',/胶片|烟片/],['胶块',/胶块/]],'其他');
    return [group,type];
  }
  if(series.category==='汇率持仓'){
    if(/持仓/.test(name))return ['期货持仓',find([['RU · 天然橡胶',/天然橡胶|\bRU\b/],['NR · 20号胶',/20号胶|\bNR\b/],['BR · 顺丁橡胶',/顺丁|丁二烯|\bBR\b/]],'汇总持仓')];
    return ['汇率',find([['美元兑人民币',/美元/],['人民币兑泰铢',/泰/]],'其他币对')];
  }
  return [series.sheet,find([
    ['远期现货',/远期/],['CIF 报价',/CIF/i],['国内出厂价',/出厂/],['青岛保税区',/青岛保税/],
    ['国内市场价',/市场价|市场低端价/],
  ],'其他')];
}
function selectChoices(control,choices,placeholder){
  const active=control.value;
  control.replaceChildren(new Option(placeholder,''),...choices.map(label=>new Option(label,label)));
  if(choices.includes(active))control.value=active;
  control.disabled=!choices.length;
}
function filterIndicators(series,majorId,minorId,query){
  const major=$(majorId),minor=$(minorId);
  const itemGroups=series.map(item=>({item,path:indicatorGroup(item)}));
  const unique=values=>[...new Set(values)];
  selectChoices(major,unique(itemGroups.map(({path})=>path[0])),'全部大类');
  const top=major.value?itemGroups.filter(({path})=>path[0]===major.value):itemGroups;
  selectChoices(minor,major.value?unique(top.map(({path})=>path[1])):[],'全部细分');
  const tokens=query.trim().split(/\s+/).filter(Boolean).map(natural);
  return top.filter(({item,path})=>{
    if(minor.value&&path[1]!==minor.value)return false;
    const haystack=natural([shortName(item),item.name,item.code,item.sheet,item.category,...path,item.unit].join(' '));
    return tokens.every(token=>haystack.includes(token));
  });
}
function natural(value){return String(value).normalize('NFKC').toLowerCase().replace(/\s+/g,'');}
function drawPicker(){
  const groups=new Map();
  const pool=state.series.filter(series=>!picker.category||series.category===picker.category);
  const visible=filterIndicators(pool,'pickerMajor','pickerMinor',$('pickerSearch').value);
  for(const {item,path} of visible){
    const key=[picker.category?'':item.category,...path].filter(Boolean).join(' · ');
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(item);
  }
  for(const tab of $('pickerTabs').children)tab.setAttribute('aria-pressed',tab.dataset.category===picker.category);
  const list=$('pickerList');
  list.innerHTML=[...groups].map(([group,items])=>'<section><h3>'+esc(group)+'</h3>'+items.map(item=>
    '<button class="picker-row" type="button" data-series="'+esc(item.id)+'" aria-current="'+(item.id===$(picker.side).value)+'">'+
    '<span><strong>'+esc(shortName(item))+'</strong><small>'+esc(item.name)+(item.code?' · '+esc(item.code):'')+'</small></span>'+
    '<span>'+esc(shownUnit(item))+'</span></button>'
  ).join('')+'</section>').join('')||'<p class="muted">没有符合条件的指标</p>';
  list.scrollTop=0;
}
function openPicker(side){
  picker.side=side;
  picker.category=getSeries(side)?.category||'';
  picker.opener=$(side==='a'?'pickA':'pickB');
  $('pickerTitle').textContent='选择指标 '+side.toUpperCase();
  $('pickerClear').hidden=side==='a'||!$(side).value;
  $('pickerSearch').value='';$('pickerMajor').value='';$('pickerMinor').value='';
  drawPicker();
  $('indicatorDialog').showModal();
  $('pickerSearch').focus();
}
function pickIndicator(side,id){
  if($(side).value!==id){
    $(side).value=id;
    $(side==='a'?'taxA':'taxB').value='';
    loadChart();
  }
}
function updatePickerButtons(a,b){
  for(const [id,item] of [['pickA',a],['pickB',b]]){
    $(id).firstElementChild.textContent=item?shortName(item):id==='pickA'?'选择指标 A':'单指标走势';
    $(id).title=item?.name||'';
  }
  $('swap').disabled=!a||!b;
}
function updateFxOptions(){
  const saved=$('fxSeries').value;
  const rates=state.series.filter(s=>['M0000185','M0067855'].includes(s.code)&&s.unit==='人民币/美元');
  rates.sort((a,b)=>a.code.localeCompare(b.code));
  $('fxSeries').innerHTML=rates.map(s=>'<option value="'+esc(s.id)+'">'+
    (s.code==='M0000185'?'美元兑人民币中间价':'美元兑人民币即期汇率')+'</option>').join('');
  if(rates.some(s=>s.id===saved))$('fxSeries').value=saved;
  $('fxUnavailable').hidden=Boolean(rates.length);
}
function pricingOptions(a,b){
  const both=supportedPrice(a)&&supportedPrice(b);
  const canFX=both&&[a,b].some(s=>adjustmentUnit(s)==='美元/吨');
  const mixed=canFX&&adjustmentUnit(a)!==adjustmentUnit(b);
  const pairKey=(a?.id||'')+'/'+(b?.id||'');
  $('adjustments').hidden=!both;
  $('fxControls').hidden=!canFX;
  $('fxRateField').hidden=!(canFX&&$('fxEnabled').checked);
  if(pairKey!==state.pricingPair&&mixed)$('adjustments').open=true;
  state.pricingPair=pairKey;
  const target=both?$('taxTarget').value:'original';
  $('taxInputs').hidden=target==='original';
  const taxA=$('taxA').value,taxB=$('taxB').value;
  const normalizeTax=original=>original==='exempt'?'net':original;
  const needsRate=target!=='original'&&Boolean(taxA&&taxB)&&[taxA,taxB].some(original=>normalizeTax(original)!==target);
  $('rateField').hidden=!needsRate;
  return {fx:canFX&&$('fxEnabled').checked?$('fxSeries').value:'',tax:target,
    tax_a:target==='original'?'':taxA,tax_b:target==='original'?'':taxB,rate:needsRate?$('vatRate').value:''};
}
$('pickerTabs').onclick=event=>{
  const tab=event.target.closest('button[data-category]');
  if(tab){picker.category=tab.dataset.category;$('pickerMajor').value='';$('pickerMinor').value='';drawPicker();}
};
$('pickerList').onclick=event=>{
  const button=event.target.closest('button[data-series]');
  if(button){pickIndicator(picker.side,button.dataset.series);$('indicatorDialog').close();}
};
$('pickerSearch').oninput=drawPicker;
$('pickerMajor').onchange=()=>{$('pickerMinor').value='';drawPicker();};
$('pickerMinor').onchange=drawPicker;
$('pickA').onclick=()=>openPicker('a');$('pickB').onclick=()=>openPicker('b');
$('pickerClose').onclick=()=>$('indicatorDialog').close();
$('pickerClear').onclick=()=>{pickIndicator('b','');$('indicatorDialog').close();};
$('indicatorDialog').onclose=()=>picker.opener?.focus();
async function refresh(initial=false){
  const data=await api('/api/inventory');Object.assign(state,data);
  const a=$('a').value,b=$('b').value;
  state.seasonalData=null;
  updateFxOptions();
  if(initial)$('pickerTabs').innerHTML=['',...state.categories].map(category=>
    '<button type="button" data-category="'+esc(category)+'" aria-pressed="false">'+esc(category||'全部')+'</button>'
  ).join('');
  if(initial){
    buildNav();
    const spot=state.series.find(s=>s.category==='现货价格'&&s.name.replace(/\s+/g,'').includes('STR20MIX')&&s.unit==='元/吨'&&!s.name.includes('远期')&&!s.name.includes('低端'));
    const future=state.series.find(s=>s.category==='期货合约'&&s.name.includes('天然橡胶')&&s.name.includes('主力'));
    $('a').value=spot?.id||future?.id||state.series[0]?.id||'';$('b').value=spot&&future?future.id:'';
  }else{$('a').value=a;$('b').value=b;}
}
function table(cols,rows){return '<table><thead><tr>'+cols.map(c=>'<th>'+esc(c)+'</th>').join('')+'</tr></thead><tbody>'+rows.map(r=>'<tr>'+r.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</tbody></table>';}
function renderSource(){
  const pool=state.series.filter(series=>series.category===state.group);
  const filtered=filterIndicators(pool,'sourceMajor','sourceMinor',$('search').value).map(({item})=>item);
  $('sourceTitle').textContent=state.group;$('sourceCount').textContent=filtered.length+' 条指标';
  $('sourceTable').innerHTML=filtered.length?table(['指标','单位','覆盖日期','有效值',''],filtered.map(s=>[
    esc(s.name)+'<br><small>'+esc([s.code,s.sheet,s.source].filter(Boolean).join(' · '))+'</small>',
    esc(shownUnit(s)),esc((s.first||'—')+' 至 '+(s.last||'—')),fmt(s.points),
    '<button data-view="'+esc(s.id)+'">查看走势</button>'
  ])):'<p class="muted">没有符合条件的指标</p>';
  $('sourceTable').querySelectorAll('button[data-view]').forEach(btn=>btn.onclick=()=>{$('a').value=btn.dataset.view;$('b').value='';$('taxA').value='';$('taxB').value='';show('analysis');});
}
function stat(label,value,style=''){return '<div class="stat"><span>'+esc(label)+'</span><strong class="'+style+'">'+esc(value)+'</strong></div>';}
const trendColor='#167153';
const standardYearColors={2026:'#b53632',2025:'#cd681e',2024:'#203b76',2023:'#176f49',2022:'#bd8b00'};
const otherYearColors=['#875194','#3d7888','#805c46','#9e4662','#597974','#6c637e'];
const dayMs=86400000;
const pad=value=>String(value).padStart(2,'0');
const nominalStart=Date.UTC(2000,0,1);
const ordinal=monthDay=>(Date.parse('2000-'+monthDay+'T00:00:00Z')-nominalStart)/dayMs;
const dateOrdinal=day=>Date.parse(day+'T00:00:00Z')/dayMs;
const dayLabel=position=>new Date(nominalStart+(position%366)*dayMs).toISOString().slice(5,10);
const dateLabel=position=>new Date(position*dayMs).toISOString().slice(0,10);

function shortName(series){
  if(!series)return '';
  const name=series.name.replace(/[（(][日周月年][）)]$/,'');
  const parts=name.split(/[:：]/).map(part=>part.trim()).filter(Boolean);
  if(series.category==='期货合约'){
    const product= name.includes('丁二烯橡胶')?'BR':/20#|20号胶|标准胶/.test(name)?'NR':name.includes('天然橡胶')?'RU':'';
    const month=name.match(/(\d{2,4})合约/);
    if(product&&(month||name.includes('主力')))return product+' '+(month?month[1]+(month[1].length===2?'月':''):'主力');
  }
  if(series.category==='汇率持仓'){
    if(name.includes('持仓量'))return name.includes('INE20')?'NR 持仓':name.includes('天然橡胶')?'RU 持仓':/BR|顺丁|丁二烯/.test(name)?'BR 持仓':'汇总持仓';
    const pair=name.includes('美元')?'美元兑人民币':name.includes('泰')?'人民币兑泰铢':'';
    if(pair)return pair+(name.includes('中间价')?'中间价':'即期');
  }
  const currency=name.includes('美元')||series.unit==='美元/吨'?'美元':/人民币价/.test(name)?'人民币':'';
  if(/STR\s*20\s*MIX/i.test(name)){
    const basis=name.includes('远期')?(name.includes('低端')?'远期低端':'远期'):name.includes('CIF')?' CIF':'';
    return '泰混'+basis+(currency||(series.unit==='元/吨'?'人民币':''));
  }
  if(/SMR\s*20\s*MIX/i.test(name)){
    const basis=name.includes('远期')?'远期':name.includes('CIF')?' CIF':'';
    return '马混'+basis+(currency||(series.unit==='元/吨'?'人民币':''));
  }
  const grade=parts.find(p=>/^(?:[A-Z]{2,}\s*\d.*?|\d{4}[A-Z]?|\d{1,2}#)$/.test(p));
  const material=parts.find(p=>/全乳|烟片|胶水|杯胶|生胶片|胶块|园凝胶/.test(p));
  const qualifier=parts.find(p=>/远期|低端|出厂|CIF|FOB/.test(p))?.replace(/人民币价|市场|现货|价格|价/g,'');
  const place=parts.at(-1)?.replace('中国主港地区','中国主港').replace('青岛保税区','青岛保税').replace('西双版纳州','西双版纳');
  const product=grade||material||parts[0];
  const specifics=product===place?'':place;
  return [...new Set([product,specifics,qualifier,currency].filter(Boolean))].join(' ');
}

function chartName(){
  const get=id=>state.series.find(s=>s.id===$(id).value);
  const a=get('a'),b=get('b');
  let left=shortName(a),right=shortName(b);
  if(left&&left===right&&a?.id!==b?.id){
    const getSuffix=s=>s.code||s.sheet;
    left+='（'+getSuffix(a)+'）';
    right+='（'+getSuffix(b)+'）';
  }
  return left?(right?left+' − '+right:left):'选择指标';
}

function prepareMonthDay(){
  for(const prefix of ['from','to']){
    const month=$(prefix+'Month'),day=$(prefix+'Day');
    month.innerHTML=Array.from({length:12},(_,i)=>'<option value="'+(i+1)+'">'+(i+1)+'月</option>').join('');
    month.value=prefix==='from'?'1':'12';
    updateDays(prefix);
    day.value=prefix==='from'?'1':'31';
    month.onchange=()=>{updateDays(prefix);loadChart();};
    day.onchange=loadChart;
  }
}
function updateDays(prefix){
  const month=Number($(prefix+'Month').value),control=$(prefix+'Day');
  const days=new Date(Date.UTC(2000,month,0)).getUTCDate();
  const selected=Math.min(Number(control.value)||1,days);
  control.innerHTML=Array.from({length:days},(_,i)=>'<option value="'+(i+1)+'">'+(i+1)+'日</option>').join('');
  control.value=selected;
}
function seasonWindow(){
  const monthDay=prefix=>pad($(prefix+'Month').value)+'-'+pad($(prefix+'Day').value);
  const start=ordinal(monthDay('from')),end=ordinal(monthDay('to'));
  return {start,end:end<start?end+366:end,wrap:end<start};
}
function seasonGroups(points,range){
  const result=new Map();
  for(const [date,value] of points){
    let year=Number(date.slice(0,4)),x=ordinal(date.slice(5));
    if(range.wrap&&x<range.start){x+=366;year--;}
    if(x<range.start||x>range.end)continue;
    if(!result.has(year))result.set(year,[]);
    result.get(year).push({date,x,value});
  }
  for(const [year,items] of result){
    if(!items.some(p=>p.value!=null))result.delete(year);
    else items.sort((a,b)=>a.x-b.x);
  }
  return result;
}
function yearLabel(year,range){return range.wrap?year+'–'+String(year+1).slice(-2):String(year);}
function seasonColor(year){
  const offset=year<2022?2021-year:year-2027;
  return standardYearColors[year]||otherYearColors[offset]||
    'hsl('+((offset*137+285)%360)+' 43% 38%)';
}
function showYears(years,range){
  const choices=$('yearOptions');
  choices.replaceChildren();
  for(const year of years){
    const label=document.createElement('label'),box=document.createElement('input');
    box.type='checkbox';box.checked=state.years.has(year);
    box.onchange=()=>{
      state.yearChoice='manual';
      state.manualKey=state.seasonalKey;
      if(box.checked)state.years.add(year);else state.years.delete(year);
      if(state.seasonalData)applyChart(state.seasonalData);
    };
    label.append(box,yearLabel(year,range));choices.append(label);
  }
  for(const id of ['allYears','recentYears','clearYears'])$(id).disabled=!years.length;
  if(!years.length)choices.textContent='这段时间暂无数据';
}
function switchYears(choice){
  state.yearChoice=choice;
  if(choice==='manual'){state.manualKey=state.seasonalKey;state.years.clear();}
  if(state.seasonalData)applyChart(state.seasonalData);
}

async function loadChart(){
  const request=++state.request,season=$('mode').value==='season';
  $('historyRange').hidden=season;$('seasonRange').hidden=!season;
  state.chart=null;state.layout=null;state.hover=null;$('tip').style.display='none';
  $('export').disabled=true;$('exportPng').disabled=true;updateLegend([]);
  $('chartFootnote').hidden=true;$('chartFootnote').textContent='';
  $('chartTitle').textContent=chartName();
  $('stats').innerHTML=stat('最新有效值','—')+stat('最新有效日期','—','date')+stat('缺值日','—');
  draw();
  const a=$('a').value,b=$('b').value,key=a+'/'+b;
  const aSeries=getSeries('a'),bSeries=getSeries('b');
  updatePickerButtons(aSeries,bSeries);
  const pricing=pricingOptions(aSeries,bSeries);
  const dataKey=JSON.stringify([a,b,pricing]);
  if(state.seasonalDataKey!==dataKey){state.seasonalData=null;state.seasonalDataKey=dataKey;}
  if(season&&state.seasonalKey!==key){
    state.seasonalKey=key;state.seasonalData=null;
    if(state.yearChoice==='manual'&&state.manualKey!==key){state.yearChoice='recent';state.years.clear();}
    showYears([],seasonWindow());
  }
  if(!a){$('chartNote').textContent='请选择至少一条指标。';return;}
  if(!season&&$('from').value&&$('to').value&&$('from').value>$('to').value){
    $('chartNote').textContent='开始日期须早于或等于结束日期。';return;
  }
  if(season&&state.seasonalData){applyChart(state.seasonalData);return;}
  $('chartNote').textContent='正在读取数据…';
  const params=season?{a,b,...pricing}:{a,b,...pricing,start:$('from').value,end:$('to').value};
  try{
    const result=await api('/api/series?'+csvURL(params));
    if(request!==state.request)return;
    if(season)state.seasonalData=result;
    applyChart(result);
  }catch(err){
    if(request===state.request){$('chartNote').textContent=err.message;if(season)showYears([],seasonWindow());}
  }
}
function applyChart(result){
  const season=$('mode').value==='season',title=chartName();
  let series,range,points,period;
  if(season){
    range=seasonWindow();
    const groups=seasonGroups(result.points,range);
    const years=[...groups.keys()].sort((a,b)=>b-a);
    if(state.yearChoice!=='manual')state.years=new Set(state.yearChoice==='all'?years:years.slice(0,5));
    showYears(years,range);
    series=years.flatMap(year=>state.years.has(year)?[{label:yearLabel(year,range),color:seasonColor(year),items:groups.get(year)}]:[]).reverse();
    points=series.flatMap(s=>s.items.map(p=>[p.date,p.value])).sort((a,b)=>a[0].localeCompare(b[0]));
    period=dayLabel(range.start)+' 至 '+dayLabel(range.end)+(range.wrap?'（跨年）':'');
  }else{
    points=result.points;
    const items=points.map(([date,value])=>({date,value,x:dateOrdinal(date)}));
    series=[{label:title,color:trendColor,items}];
    range={start:items[0]?.x??0,end:items.at(-1)?.x??0};
    period=items.length?items[0].date+' 至 '+items.at(-1).date:'';
  }
  const valid=points.filter(p=>p[1]!=null);
  const last=valid.at(-1),missing=points.length-valid.length;
  state.chart={...result,points};
  const fxMissing=new Set(result.fx_missing_days||[]);
  const missingRates=points.filter(([day])=>fxMissing.has(day)).length;
  const basis=(result.basis||[]).join(' · ');
  const notes=[missing?'缺值处连接相邻有效点':'',missingRates?missingRates+' 天缺同日汇率':'',basis].filter(Boolean);
  const footnote=valid.length&&notes.length?'* '+notes.join(' · '):'';
  state.layout={series,range,title,period,season,unit:result.unit,valid:valid.length,basis,footnote};
  $('chartFootnote').hidden=!footnote;
  $('chartFootnote').textContent=footnote;
  $('stats').innerHTML=stat('最新有效值'+(result.unit?' · '+result.unit:''),fmt(last?.[1]))+stat('最新有效日期',last?.[0]||'—','date')+stat('缺值日',fmt(missing));
  $('chartNote').textContent=valid.length?(season?period:''):missingRates?'所选区间缺少同日汇率，无法计算。':season&&!series.length?'请选择有数据的年份。':'所选区间没有可画的有效值。';
  $('export').disabled=!valid.length;$('exportPng').disabled=!valid.length;
  updateLegend(valid.length?series:[]);draw();
}
function updateLegend(series){
  $('chartLegend').replaceChildren();
  for(const s of series){
    const entry=document.createElement('span'),line=document.createElement('span');
    entry.className='legend-item';line.className='legend-line';line.style.background=s.color;
    entry.append(line,s.label);$('chartLegend').append(entry);
  }
}

function chartTicks(start,end,n){
  if(start===end)return [start];
  const count=Math.min(n,end-start+1);
  return Array.from({length:count},(_,i)=>Math.round(start+(end-start)*i/(count-1)));
}
function renderPlot(ctx,w,h,layout){
  if(!layout?.valid)return [];
  const {series,range,season,unit}=layout;
  const samples=series.flatMap(s=>s.items.filter(p=>p.value!=null).map(p=>p.value));
  let low=Math.min(...samples),high=Math.max(...samples);
  const spread=high-low;
  const estimate=(spread||Math.abs(high)*.1||1)/4,magnitude=10**Math.floor(Math.log10(estimate));
  const factor=[1,2,2.5,5,10].find(v=>v*magnitude>=estimate)||10;
  const step=factor*magnitude;
  if(!spread){low-=step;high+=step;}
  const bottomTick=Math.floor(low/step),topTick=Math.ceil(high/step);
  low=bottomTick*step;high=topTick*step;
  const labels=Array.from({length:topTick-bottomTick+1},(_,i)=>fmt((bottomTick+i)*step));
  ctx.font='11px ui-monospace,monospace';
  const left=Math.max(48,Math.ceil(Math.max(...labels.map(v=>ctx.measureText(v).width)))+13);
  const right=w-13,top=unit?29:17,bottom=h-30;
  const x=value=>range.start===range.end?(left+right)/2:left+(value-range.start)/(range.end-range.start)*(right-left);
  const y=value=>bottom-(value-low)/(high-low)*(bottom-top);
  ctx.lineWidth=1;
  if(unit){ctx.textAlign='left';ctx.fillStyle='#546b61';ctx.fillText(unit,left,13);}
  for(let i=0;i<labels.length;i++){
    const sy=y((bottomTick+i)*step);
    ctx.strokeStyle=bottomTick+i===0?'#a6bab0':'#e7eee8';
    ctx.beginPath();ctx.moveTo(left,sy);ctx.lineTo(right,sy);ctx.stroke();
    ctx.fillStyle='#546b61';ctx.textAlign='right';ctx.fillText(labels[i],left-8,sy+4);
  }
  const ticks=chartTicks(range.start,range.end,w<475?3:w<790?5:7);
  ticks.forEach((d,i)=>{
    ctx.textAlign=ticks.length===1?'center':i===0?'left':i===ticks.length-1?'right':'center';
    ctx.fillText(season?dayLabel(d):dateLabel(d),x(d),bottom+21);
  });
  const marks=[];
  for(const s of series){
    ctx.strokeStyle=s.color;ctx.fillStyle=s.color;ctx.lineWidth=2.5;ctx.beginPath();
    let prior=null,bridgesMissing=false;
    const isolated=[];
    for(const p of s.items){
      if(p.value==null){bridgesMissing=true;continue;}
      const item={...p,px:x(p.x),py:y(p.value),single:!prior,previous:prior,bridgesMissing};
      if(prior){ctx.lineTo(item.px,item.py);prior.single=false;}
      else ctx.moveTo(item.px,item.py);
      prior=item;bridgesMissing=false;marks.push(item);
    }
    if(prior?.single)isolated.push(prior);
    ctx.stroke();
    for(const item of isolated){ctx.beginPath();ctx.arc(item.px,item.py,2.6,0,Math.PI*2);ctx.fill();}
  }
  return marks;
}
function draw(){
  const canvas=$('chart'),w=canvas.clientWidth,h=canvas.clientHeight;
  if(!w||!h)return;
  const scale=window.devicePixelRatio||1;
  canvas.width=Math.round(w*scale);canvas.height=Math.round(h*scale);
  const ctx=canvas.getContext('2d');ctx.scale(scale,scale);
  state.hover=renderPlot(ctx,w,h,state.layout);
}
function wrapLegend(ctx,series,width){
  ctx.font='14px -apple-system, sans-serif';
  const rows=[];
  let row=[],used=0;
  for(const s of series){
    const size=ctx.measureText(s.label).width+36;
    if(used+size>width&&row.length){rows.push({entries:row,used});row=[];used=0;}
    row.push({s,size});used+=size;
  }
  if(row.length)rows.push({entries:row,used});
  return rows;
}
function createImage(layout){
  const canvas=document.createElement('canvas');
  const w=1220,padding=30,plotY=104,plotHeight=488;
  const rows=wrapLegend(canvas.getContext('2d'),layout.series,w-2*padding);
  const legendEnd=plotY+plotHeight+rows.length*25;
  const h=legendEnd+(layout.footnote?41:24),scale=2;
  canvas.width=w*scale;canvas.height=h*scale;
  const ctx=canvas.getContext('2d');ctx.scale(scale,scale);ctx.fillStyle='#fff';ctx.fillRect(0,0,w,h);
  ctx.textAlign='left';ctx.textBaseline='alphabetic';ctx.fillStyle='#20302b';
  ctx.font='700 28px -apple-system, sans-serif';ctx.fillText(layout.title,padding,48,w-2*padding);
  ctx.font='15px -apple-system, sans-serif';ctx.fillStyle='#546b61';
  ctx.fillText((layout.season?'历史同期 · ':'历史走势 · ')+layout.period,padding,76,w-2*padding);
  ctx.save();ctx.translate(padding,plotY);renderPlot(ctx,w-2*padding,plotHeight,layout);ctx.restore();
  ctx.font='14px -apple-system, sans-serif';
  rows.forEach((row,i)=>{
    let x=(w-row.used)/2;
    const y=plotY+plotHeight+13+i*25;
    for(const {s,size} of row.entries){
      ctx.fillStyle=s.color;ctx.fillRect(x,y-6,19,3);
      ctx.fillStyle='#39594b';ctx.fillText(s.label,x+25,y);x+=size;
    }
  });
  if(layout.footnote){
    ctx.font='12px -apple-system, sans-serif';ctx.fillStyle='#546b61';
    ctx.fillText(layout.footnote,padding,legendEnd+18,w-2*padding);
  }
  return canvas;
}
function downloadFile(blob,name){
  if(!blob)return;
  const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}
function safeName(title){return title.replace(/[\\/:*?"<>|]/g,'-').slice(0,100);}
function pointOnCurve(marks,x,y){
  const radius=8;
  let best=null,closest=radius**2;
  for(const point of marks){
    const previous=point.previous||point;
    const dx=point.px-previous.px,dy=point.py-previous.py;
    const lengthSquared=dx*dx+dy*dy;
    const t=lengthSquared?Math.max(0,Math.min(1,((x-previous.px)*dx+(y-previous.py)*dy)/lengthSquared)):1;
    const distance=(x-previous.px-t*dx)**2+(y-previous.py-t*dy)**2;
    if(distance>closest)continue;
    const actual=t<.5?previous:point;
    if(point.bridgesMissing&&((x-actual.px)**2+(y-actual.py)**2)>radius**2)continue;
    closest=distance;
    best=actual;
  }
  return best;
}
$('chart').onpointermove=event=>{
  const tip=$('tip'),marks=state.hover;
  const box=$('chart').getBoundingClientRect(),panel=$('chartPanel').getBoundingClientRect();
  const best=pointOnCurve(marks||[],event.clientX-box.left,event.clientY-box.top);
  if(!best){tip.style.display='none';return;}
  $('tipDate').textContent=best.date;
  $('tipValue').textContent=($('b').value?'价差 ':'数值 ')+fmt(best.value)+
    (state.layout.unit?' '+state.layout.unit:'');
  tip.style.display='block';
  tip.style.left=Math.max(8,Math.min(event.clientX-panel.left+12,panel.width-tip.offsetWidth-8))+'px';
  tip.style.top=Math.max(8,event.clientY-panel.top-tip.offsetHeight-9)+'px';
};
$('chart').onpointerleave=()=>{$('tip').style.display='none';};
new ResizeObserver(draw).observe($('chart'));
$('search').oninput=renderSource;
$('sourceMajor').onchange=()=>{$('sourceMinor').value='';renderSource();};
$('sourceMinor').onchange=renderSource;
$('swap').onclick=()=>{if($('b').value){
  const a=$('a').value,taxA=$('taxA').value;
  $('a').value=$('b').value;$('b').value=a;
  $('taxA').value=$('taxB').value;$('taxB').value=taxA;
  loadChart();
}};
for(const id of ['from','to','mode','fxEnabled','fxSeries','taxTarget','taxA','taxB','vatRate'])$(id).onchange=loadChart;
$('allYears').onclick=()=>switchYears('all');
$('recentYears').onclick=()=>switchYears('recent');
$('clearYears').onclick=()=>switchYears('manual');
prepareMonthDay();
$('exportPng').onclick=()=>{
 const layout=state.layout;
 if(!layout?.valid)return;
 const title=safeName(layout.title), kind=layout.season?'历史同期':'走势';
 createImage(layout).toBlob(blob=>downloadFile(blob,title+'-'+kind+'.png'),'image/png');
};
$('export').onclick=()=>{if(!state.chart)return;
 const blob=new Blob(['\ufeff日期,数值\n'+state.chart.points.map(([d,v])=>d+','+(v??'')).join('\n')],{type:'text/csv;charset=utf-8'});
 downloadFile(blob,safeName(state.layout.title)+'.csv');
};
$('chart').onpointerdown=$('chart').onpointermove;
$('snapshotRetry').onclick=openPublicSnapshot;
openPublicSnapshot();
