import { NextResponse } from 'next/server';
import { MongoClient } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { CROPS, getSeasonForDate, normalizeState } from '@/lib/crop_kb';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// ----------- Mongo -----------
let _client;
async function db(){
  if(!_client){ _client = new MongoClient(process.env.MONGO_URL); await _client.connect(); }
  return _client.db(process.env.DB_NAME || 'agrisarthi');
}

const j = (data, status=200) => NextResponse.json(data, { status, headers:{'Access-Control-Allow-Origin':'*'} });
const getPath = (req) => new URL(req.url).pathname.replace(/^\/api\/?/, '');

// ----------- Deterministic "random" from string -----------
function hashNum(s=''){ let h=0; for(const c of String(s)){ h=((h<<5)-h)+c.charCodeAt(0); h|=0; } return Math.abs(h); }
function seeded(seed, min=0, max=1){ const n = (hashNum(seed) % 10000)/10000; return min + n*(max-min); }

// ============================================================
// GEOCODING (Nominatim) + reverse geocode
// ============================================================
async function geocode(query){
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query+', India')}&limit=1&addressdetails=1`;
    const r = await fetch(url, { headers:{ 'User-Agent': process.env.NOMINATIM_USER_AGENT || 'agrisarthi-ai-local-dev' }, next:{ revalidate: 3600 }});
    if(!r.ok) throw new Error('nominatim '+r.status);
    const data = await r.json();
    if(!data.length) return { ok:false, source:'nominatim', reason:'not-found' };
    const it = data[0];
    const a = it.address||{};
    return { ok:true, source:'live', lat: parseFloat(it.lat), lon: parseFloat(it.lon), display: it.display_name,
      state: a.state||'', district: a.state_district||a.county||'', village: a.village||a.town||a.city||a.hamlet||'',
      confidence: (a.village||a.town) ? 'medium' : (a.state_district ? 'low' : 'low') };
  } catch(e){
    // Fallback deterministic table
    const table = {
      warangal:{lat:17.978, lon:79.594, state:'Telangana', district:'Warangal'},
      guntur:{lat:16.306, lon:80.436, state:'Andhra Pradesh', district:'Guntur'},
      nizamabad:{lat:18.671, lon:78.094, state:'Telangana', district:'Nizamabad'},
      hyderabad:{lat:17.385, lon:78.487, state:'Telangana', district:'Hyderabad'},
      rangareddy:{lat:17.395, lon:78.325, state:'Telangana', district:'Rangareddy'},
      pune:{lat:18.520, lon:73.856, state:'Maharashtra', district:'Pune'},
    };
    const key = String(query||'').toLowerCase().split(/[, ]+/).find(k=>table[k]);
    if(key) return { ok:true, source:'fallback', ...table[key], display: query, confidence:'low' };
    return { ok:false, source:'fallback', reason:'not-found' };
  }
}

async function reverseGeocode(lat, lon){
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}&addressdetails=1`;
    const r = await fetch(url, { headers:{ 'User-Agent': process.env.NOMINATIM_USER_AGENT || 'agrisarthi-ai-local-dev' }});
    if(!r.ok) throw new Error('reverse '+r.status);
    const d = await r.json(); const a = d.address||{};
    return { ok:true, state:a.state||'', district:a.state_district||a.county||'', village:a.village||a.town||a.city||a.hamlet||'', display:d.display_name };
  } catch(e){ return { ok:false }; }
}

// ============================================================
// WEATHER (Open-Meteo)
// ============================================================
async function weather(lat, lon){
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,precipitation,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max&forecast_days=7&timezone=auto`;
    const r = await fetch(url, { next:{ revalidate: 900 }});
    if(!r.ok) throw new Error('open-meteo '+r.status);
    const w = await r.json();
    // risk scoring
    const rain7 = (w.daily?.precipitation_sum||[]).reduce((a,b)=>a+b,0);
    const heat = Math.max(...(w.daily?.temperature_2m_max||[0]));
    const wind = Math.max(...(w.daily?.wind_speed_10m_max||[0]));
    const rainMax = Math.max(...(w.daily?.precipitation_sum||[0]));
    const risks = [];
    if(rain7 > 120) risks.push({ id:'heavy_rain', level:'high', msg:'Heavy rain expected in next 7 days' });
    else if(rain7 < 5) risks.push({ id:'dry_spell', level:'medium', msg:'Dry spell risk — plan irrigation' });
    if(heat > 38) risks.push({ id:'heat', level:'high', msg:'Heat stress — avoid mid-day irrigation & spray' });
    if(wind > 35) risks.push({ id:'wind', level:'medium', msg:'High wind — skip pesticide spray' });
    if((w.current?.relative_humidity_2m||0) > 85 && heat > 28) risks.push({ id:'pest', level:'medium', msg:'High humidity — pest/disease risk' });
    return { ok:true, source:'live', data:w, risks, summary:{ rain7, heat, wind, rainMax } };
  } catch(e){
    return { ok:false, source:'fallback', risks:[{id:'unknown',level:'low',msg:'Weather unavailable, using cautious defaults'}], summary:{ rain7: 40, heat: 33, wind: 15, rainMax: 15 } };
  }
}

// ============================================================
// RECOMMENDATION ENGINE
// ============================================================
function scoreCrop(crop, ctx){
  const state = normalizeState(ctx.state);
  const season = ctx.season || getSeasonForDate();
  const soil = (ctx.soil||'loam').toLowerCase();
  const water = ctx.water || 'medium'; // low/medium/high
  const budget = ctx.budget || 'medium';
  const rain7 = ctx.weatherSummary?.rain7 ?? 40;
  const heat = ctx.weatherSummary?.heat ?? 32;

  // Soil fit
  let soilFit = crop.soils.includes(soil) ? 1.0 : (crop.soils.some(s=>s.includes(soil.split('_')[0])) ? 0.6 : 0.35);

  // Season fit
  let seasonFit = crop.seasons.includes(season) ? 1.0 : (crop.seasons.includes('annual') ? 0.8 : 0.15);

  // Regional suitability
  let regionFit = crop.statesHigh.includes(state) ? 1.0 : (crop.statesMed.includes(state) ? 0.65 : 0.3);

  // Water fit
  const waterMap = { low:1, medium:2, high:3 };
  const cropWater = waterMap[crop.water];
  const farmerWater = waterMap[water];
  let waterFit = 1 - Math.max(0, cropWater - farmerWater) * 0.35;

  // Weather fit (rain vs need)
  let weatherFit = 1;
  if(crop.water==='high' && rain7 < 20) weatherFit = 0.5;
  if(crop.water==='low' && rain7 > 150) weatherFit = 0.5;
  if(heat > 38 && crop.water==='high') weatherFit -= 0.1;

  // Profit score (revenue/inputCost ratio, capped)
  const profitRatio = crop.revenue / Math.max(1,crop.inputCost);
  let profitFit = Math.min(1, profitRatio/3); // ~3x is excellent

  // Budget fit
  const budgetMap = { low: 20000, medium: 50000, high: 120000 };
  let budgetFit = crop.inputCost <= (budgetMap[budget]||50000) ? 1.0 : Math.max(0.3, (budgetMap[budget]||50000)/crop.inputCost);

  // National demand vs oversupply
  let demandFit = crop.demand;
  if(crop.oversupplyStates.includes(state)) demandFit -= 0.25;

  // Mandi score (slight deterministic variation by state+crop)
  const mandiFit = 0.6 + 0.4 * seeded(state+crop.id, 0, 1);

  // Combine
  const total = (
    soilFit*0.16 + seasonFit*0.12 + regionFit*0.20 + waterFit*0.14 +
    weatherFit*0.08 + profitFit*0.10 + budgetFit*0.06 + demandFit*0.10 + mandiFit*0.04
  );

  const price = mandiPriceForCrop(crop, ctx.state, ctx.district).modal;
  const expRevenue = Math.round(crop.revenue * (0.7 + regionFit*0.5) * (0.85 + waterFit*0.3));
  const expProfit = Math.round(expRevenue - crop.inputCost);

  return {
    id: crop.id, name: crop.name, name_te: crop.te, name_hi: crop.hi,
    total: +(total*100).toFixed(1),
    scores: {
      profit: +(profitFit*100).toFixed(0), soil: +(soilFit*100).toFixed(0), season: +(seasonFit*100).toFixed(0),
      region: +(regionFit*100).toFixed(0), water: +(waterFit*100).toFixed(0), weather: +(weatherFit*100).toFixed(0),
      mandi: +(mandiFit*100).toFixed(0), demand: +(demandFit*100).toFixed(0), budget: +(budgetFit*100).toFixed(0),
    },
    inputCost: crop.inputCost, expectedRevenue: expRevenue, expectedProfit: expProfit,
    modalPrice: price, oversupplyRisk: crop.oversupplyStates.includes(state),
    riskPests: crop.riskPests, water: crop.water, seasons: crop.seasons,
    reason: reasonFor(crop, { soilFit, regionFit, waterFit, demandFit, profitFit, seasonFit }, ctx),
  };
}

function reasonFor(crop, s, ctx){
  const bits = [];
  if(s.regionFit>=0.9) bits.push(`well-suited to ${ctx.state}`);
  if(s.soilFit>=0.9) bits.push(`matches your ${ctx.soil||'soil'} soil`);
  if(s.waterFit>=0.9) bits.push(`fits your ${ctx.water||'medium'} water availability`);
  if(s.profitFit>=0.7) bits.push(`good profit potential`);
  if(s.demandFit>=0.85) bits.push(`strong national demand`);
  if(crop.oversupplyStates.includes(normalizeState(ctx.state))) bits.push(`⚠ oversupply risk in your state`);
  if(!bits.length) bits.push(`reasonable overall fit`);
  return bits.join(', ');
}

// ============================================================
// MANDI (transparent estimator; live if DATAGOV_API_KEY present)
// ============================================================
function mandiPriceForCrop(crop, state, district){
  const stateNorm = normalizeState(state);
  const bump = crop.statesHigh.includes(stateNorm) ? 1.05 : (crop.statesMed.includes(stateNorm) ? 1.00 : 0.94);
  const seasonBump = 0.95 + seeded(crop.id + stateNorm + (district||''), 0, 0.15);
  const modal = Math.round(crop.basePrice * bump * seasonBump);
  const min = Math.round(modal * (0.88 + seeded(crop.id+state+'min', 0, 0.05)));
  const max = Math.round(modal * (1.05 + seeded(crop.id+state+'max', 0, 0.10)));
  const trendSeed = seeded(crop.id + stateNorm + new Date().getUTCDate(), 0, 1);
  const trend = trendSeed > 0.66 ? 'up' : (trendSeed < 0.33 ? 'down' : 'stable');
  return { crop: crop.name, cropId: crop.id, state, district, min, modal, max, trend, source: 'estimated' };
}

async function fetchMandiLive(cropId, state, district){
  const key = process.env.DATAGOV_API_KEY;
  if(!key) return null;
  try {
    const url = `https://api.data.gov.in/resource/9ef84268-d588-465a-a308-a864a43d0070?api-key=${key}&format=json&limit=10&filters%5Bstate%5D=${encodeURIComponent(state||'')}&filters%5Bcommodity%5D=${encodeURIComponent(cropId)}`;
    const r = await fetch(url, { next:{ revalidate: 3600 }});
    if(!r.ok) return null;
    const d = await r.json();
    if(!d.records?.length) return null;
    const rec = d.records[0];
    return { source:'live', modal:+rec.modal_price, min:+rec.min_price, max:+rec.max_price, mandi:rec.market };
  } catch(e){ return null; }
}

// ============================================================
// IRRIGATION PLAN
// ============================================================
function irrigationPlan({ crop, soil, water, budget, weatherSummary }){
  const rain7 = weatherSummary?.rain7 ?? 40;
  const heat = weatherSummary?.heat ?? 32;
  const cropObj = CROPS.find(c=>c.id===crop) || CROPS[0];
  const primary = (water==='low' || budget==='low') ? 'drip' : (cropObj.water==='high' ? 'furrow' : 'sprinkler');
  const alt = water==='low' ? 'mulching + farm pond' : 'rainfed with supplemental drip';
  const skipDays = rain7 > 60 ? [1,2,3] : (rain7 > 25 ? [2,3] : []);
  const schedule = [];
  for(let i=0;i<7;i++){
    const skip = skipDays.includes(i);
    schedule.push({ day:i, action: skip ? 'Skip — rain expected' : (heat>36 && (i%2===0) ? 'Irrigate at dawn' : (i%3===0 ? 'Irrigate light' : 'Monitor')) });
  }
  return {
    primary, alternative: alt,
    costLevel: primary==='drip' ? 'medium (subsidy available under PMKSY)' : 'low',
    benefit: primary==='drip' ? 'Saves 40-60% water, boosts yield 20-30%' : 'Good coverage at low cost',
    schedule, subsidy: 'PMKSY — Per Drop More Crop; micro-irrigation subsidy 55-90% for small/marginal farmers',
    warning: rain7 < 5 ? 'Very low rainfall next 7 days — secure water source' : (rain7 > 120 ? 'Heavy rain — focus on drainage, not irrigation' : null),
  };
}

// ============================================================
// PDF EXTRACTION (soil/land report)
// ============================================================
async function extractPdf(fileBuffer){
  try {
    const pdfParse = (await import('pdf-parse')).default;
    const parsed = await pdfParse(fileBuffer);
    const text = parsed.text || '';
    const grab = (re) => { const m = text.match(re); return m ? m[1].trim() : null; };
    const num = (v) => v ? parseFloat(String(v).replace(/[^\d.]/g,''))||null : null;
    const fields = {
      farmerName: grab(/(?:farmer|name)[\s:]+([A-Z][a-zA-Z ]{2,40})/i),
      village: grab(/village[\s:]+([A-Za-z ]{2,40})/i),
      mandal: grab(/(?:mandal|taluk|tehsil)[\s:]+([A-Za-z ]{2,40})/i),
      district: grab(/district[\s:]+([A-Za-z ]{2,40})/i),
      state: grab(/state[\s:]+([A-Za-z ]{2,40})/i),
      surveyNo: grab(/(?:survey|sy\.?)\s*(?:no\.?)?[\s:]+([\d\/\-A-Za-z]+)/i),
      farmArea: num(grab(/(?:area|extent)[\s:]+([\d\.]+\s*(?:acre|ac|ha|hectare))/i)),
      soilType: grab(/soil\s*(?:type)?[\s:]+([A-Za-z ]{3,20})/i),
      pH: num(grab(/pH[\s:]+([\d\.]+)/i)),
      EC: num(grab(/EC[\s:]+([\d\.]+)/i)),
      organicCarbon: num(grab(/organic\s*carbon[\s:]+([\d\.]+)/i)),
      nitrogen: num(grab(/(?:nitrogen|\bN\b)[\s:]+([\d\.]+)/i)),
      phosphorus: num(grab(/(?:phosphor|\bP\b)[\s:]+([\d\.]+)/i)),
      potassium: num(grab(/(?:potass|\bK\b)[\s:]+([\d\.]+)/i)),
      zinc: num(grab(/zinc[\s:]+([\d\.]+)/i)),
      lat: num(grab(/lat(?:itude)?[\s:]+([\-\d\.]+)/i)),
      lon: num(grab(/lon(?:gitude)?[\s:]+([\-\d\.]+)/i)),
    };
    const present = Object.entries(fields).filter(([,v])=>v!=null && v!=='').length;
    const confidence = Math.min(1, present/8);
    const missing = Object.entries(fields).filter(([,v])=>v==null||v==='').map(([k])=>k);
    return { ok:true, fields, confidence:+(confidence*100).toFixed(0), missing, rawSample: text.slice(0,400) };
  } catch(e){
    return { ok:false, error: e.message };
  }
}

// ============================================================
// LOCAL ADVISORY (multilingual, rule-based, transparent)
// ============================================================
function buildAdvisory({ crop, state, weatherSummary, water, lang='en', irrigation }){
  const cropObj = CROPS.find(c=>c.id===crop) || CROPS[0];
  const rain7 = weatherSummary?.rain7 ?? 40;
  const heat = weatherSummary?.heat ?? 32;
  const cropName = lang==='te' ? cropObj.te : lang==='hi' ? cropObj.hi : cropObj.name;

  const en = {
    short: `For your ${cropObj.name} in ${state||'your area'}: expect ${rain7>60?'heavy':'moderate'} rainfall this week. Peak heat around ${Math.round(heat)}°C.`,
    technical: `Crop ${cropObj.name} is a ${cropObj.water}-water requirement crop. Rain forecast 7-day cumulative ${rain7.toFixed(0)}mm. Watch for ${cropObj.riskPests.join(', ')}.`,
    weather: rain7>60 ? 'Rain is coming. Do drainage and stake tall crops.' : (rain7<10 ? 'Dry week. Irrigate at dawn or evening.' : 'Mixed weather. Monitor soil moisture.'),
    irrigation: irrigation?.primary ? `Use ${irrigation.primary} irrigation. ${irrigation.warning||''}` : 'Follow standard schedule.',
    mandi: 'Check mandi trend below before selling. Prices vary by district.',
    fertilizer: cropObj.water==='high' ? 'Apply nitrogen in split doses, avoid before heavy rain.' : 'Follow soil-test based NPK. Add organic matter.',
    risk: `Watch out for: ${cropObj.riskPests.join(', ')}. Spray only in low-wind evenings.`,
    voice: `For ${cropObj.name}, expect ${rain7>60?'heavy rain':(rain7<10?'a dry week':'mixed weather')}. Peak heat ${Math.round(heat)} degrees. Irrigate at dawn. Watch for ${cropObj.riskPests[0]||'pests'}.`
  };
  const te = {
    short: `${state||''} లో మీ ${cropObj.te} కోసం: ఈ వారం ${rain7>60?'భారీ వర్షం':'సాధారణ వర్షం'} వస్తుంది. గరిష్ట ఉష్ణోగ్రత ${Math.round(heat)}°C.`,
    technical: `${cropObj.te} అనేది ${cropObj.water} నీరు అవసరం కల పంట. 7 రోజుల వర్షపాతం ${rain7.toFixed(0)}मि.मी. పరీకషించవలసిన కీటకాలు: ${cropObj.riskPests.join(', ')}.`,
    weather: rain7>60 ? 'వర్షం వస్తుంది. డ్రైనేజ్ చూసుకోండి, పొడవైన పంటలకు కట్టలు వేయండి.' : (rain7<10 ? 'వారం పొడిగా ఉంటుంది. తెల్లవార్థున లేదా సాయంత్రం నీరు ఇవ్వండి.' : 'మిశ్రమ వాతావరణం. మట్టి తేమ పరీక్షించండి.'),
    irrigation: irrigation?.primary ? `${irrigation.primary} పద్ధతి వాడండి.` : 'సాధారణ షెడ్యూల్ అనుసరించండి.',
    mandi:'అమ్మే ముందు కింద మార్కెట్ ట్రెండ్ చూడండి.',
    fertilizer:'నైట్రోజన్ పై దశలుగా వేయండి, భారీ వర్షానికి ముందు వద్దు.',
    risk:`जोखिम: ${cropObj.riskPests.join(', ')}`,
    voice: `${cropObj.te} కోసం, ఈ వారం ${rain7>60?'భారీ వర్షం':'సాధారణ'} వస్తుంది. ఉష్ణోగ్రత ${Math.round(heat)} డిగ్రీలు. తెల్లవారుఝామున నీరు పెట్టండి.`
  };
  const hi = {
    short: `${state||''} में आपकी ${cropObj.hi} के लिए: इस सप्ताह ${rain7>60?'आच्छी बारिश':'सामान्य बारिश'}। गर्मी ${Math.round(heat)}°C तक।`,
    technical: `${cropObj.hi} को ${cropObj.water} पानी चाहिए। 7 दिन में बारिश ${rain7.toFixed(0)}मिमी। खतरा: ${cropObj.riskPests.join(', ')}.`,
    weather: rain7>60 ? 'बारिश आ रही है। जल-निकासी बनाएं और लम्बे पौधों को बांधें।' : (rain7<10 ? 'सूखा सप्ताह। सुबह या शाम सिंचाई करें।' : 'मिला-जुला मौसम। मिट्टी नमी चेक करें।'),
    irrigation: irrigation?.primary ? `${irrigation.primary} प्रणाली उपयोग करें।` : 'सामान्य शेड्यूल पालन करें।',
    mandi:'बेचने से पहले मंडी ट्रेंड देखें।',
    fertilizer:'नाइट्रोजन दो भागों में डालें, भारी बारिश से पहले न डालें।',
    risk:`जोखिम: ${cropObj.riskPests.join(', ')}`,
    voice: `${cropObj.hi} के लिए, इस सप्ताह ${rain7>60?'भारी बारिश':'सामान्य मौसम'}। गर्मी ${Math.round(heat)} डिग्री। सुबह सिंचाई करें।`
  };
  const pack = lang==='te'?te : lang==='hi'?hi : en;
  return { ...pack, source: 'local-rule' };
}

// ============================================================
// ROUTES
// ============================================================
async function handle(req){
  const path = getPath(req);
  const method = req.method;

  try {
    if(path==='' || path==='health') return j({ ok:true, service:'AgriSarthi AI', now: new Date().toISOString() });

    if(path==='geocode' && method==='POST'){
      const { query } = await req.json();
      return j(await geocode(query));
    }
    if(path==='reverse-geocode' && method==='POST'){
      const { lat, lon } = await req.json();
      return j(await reverseGeocode(lat,lon));
    }
    if(path==='weather' && method==='POST'){
      const { lat, lon } = await req.json();
      return j(await weather(lat, lon));
    }
    if(path==='pdf-extract' && method==='POST'){
      const form = await req.formData();
      const file = form.get('file');
      if(!file) return j({ ok:false, error:'no file' }, 400);
      const buf = Buffer.from(await file.arrayBuffer());
      return j(await extractPdf(buf));
    }
    if(path==='recommend' && method==='POST'){
      const body = await req.json();
      const w = (body.lat && body.lon) ? await weather(body.lat, body.lon) : { summary:{ rain7:40, heat:32, wind:15 }, risks:[] };
      const ctx = { ...body, weatherSummary: w.summary, season: body.season || getSeasonForDate() };
      const scored = CROPS.map(c=>scoreCrop(c, ctx)).sort((a,b)=>b.total-a.total);
      const top = scored.slice(0,5);
      const alt = scored.slice(5,10).map(c=>({ id:c.id, name:c.name, total:c.total, reason:'lower fit for your soil/region/water' }));
      return j({ ok:true, top, whyNotOthers: alt, weather:w, season: ctx.season, generatedAt: new Date().toISOString() });
    }
    if(path==='mandi' && method==='POST'){
      const { crop, state, district } = await req.json();
      const cropObj = CROPS.find(c=>c.id===crop) || CROPS[0];
      const live = await fetchMandiLive(crop, state, district);
      const est = mandiPriceForCrop(cropObj, state, district);
      const nearby = ['Local APMC', district ? `${district} Market Yard` : 'District Mandi', 'Regional Wholesale'].map((m,i)=>({ market:m,
         modal: Math.round(est.modal * (0.95 + 0.1*seeded(m+crop, 0, 1))), trend: est.trend }));
      return j({ ok:true, primary: live || est, nearby, source: live?'live':'estimated' });
    }
    if(path==='irrigation' && method==='POST'){
      const body = await req.json();
      const w = (body.lat && body.lon) ? await weather(body.lat, body.lon) : { summary:{ rain7:40, heat:32 } };
      return j({ ok:true, plan: irrigationPlan({ ...body, weatherSummary: w.summary }) });
    }
    if(path==='advisory' && method==='POST'){
      const body = await req.json();
      const w = (body.lat && body.lon) ? await weather(body.lat, body.lon) : { summary:{ rain7:40, heat:32 } };
      const irr = irrigationPlan({ ...body, weatherSummary: w.summary });
      const adv = buildAdvisory({ ...body, weatherSummary: w.summary, irrigation: irr });
      return j({ ok:true, advisory: adv, weather: w, irrigation: irr });
    }
    if(path==='feedback' && method==='POST'){
      const body = await req.json();
      const database = await db();
      const doc = { id: uuidv4(), sessionId: body.sessionId, rating: body.rating, prefs: body.prefs||{}, cropId: body.cropId, at: new Date() };
      await database.collection('feedback').insertOne(doc);
      // Simple weighted preference update
      const prev = await database.collection('profiles').findOne({ sessionId: body.sessionId }) || { sessionId: body.sessionId, weights:{ tone:'simple', length:0.5, risk:0.5 } };
      const delta = body.rating==='up' ? 0.1 : -0.1;
      const weights = { ...prev.weights, length: Math.max(0.1, Math.min(1, (prev.weights?.length||0.5)+delta)), risk: Math.max(0.1, Math.min(1, (prev.weights?.risk||0.5)+delta*0.5)) };
      await database.collection('profiles').updateOne({ sessionId: body.sessionId }, { $set: { ...prev, weights, updatedAt: new Date() } }, { upsert:true });
      return j({ ok:true, weights, learned:true });
    }
    if(path==='profile' && method==='POST'){
      const body = await req.json();
      const database = await db();
      await database.collection('profiles').updateOne({ sessionId: body.sessionId }, { $set: { ...body, updatedAt: new Date() } }, { upsert:true });
      return j({ ok:true });
    }
    if(path==='profile' && method==='GET'){
      const url = new URL(req.url);
      const sid = url.searchParams.get('sessionId');
      const database = await db();
      const p = await database.collection('profiles').findOne({ sessionId: sid });
      return j({ ok:true, profile: p || null });
    }

    return j({ ok:false, error:'route not found', path }, 404);
  } catch(e){
    console.error('API error', e);
    return j({ ok:false, error: e.message }, 500);
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
export const OPTIONS = () => new NextResponse(null, { headers:{ 'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Methods':'*', 'Access-Control-Allow-Headers':'*' }});
