// QA73 pre-upload check of the existing iOS draft. Never log Apple bodies, URLs,
// credentials, contact fields, customer data, free text or private identifiers.
import { signingConfiguration, connectToken, IOS_APP_ID, IOS_BUNDLE_ID } from './ios-testflight-config.mjs';
const config = signingConfiguration(process.env);
const appPath = '/v1/apps/6825120444';
const id = row => {
  const key = row?.id;
  if (typeof key!=='string' || !/^[a-zA-Z0-9_.=-]{1,256}$/.test(key)) throw Error('shape');
  return key;
};
async function get(path) {
  const url = new URL(path, 'https://api.appstoreconnect.apple.com');
  if (url.origin !== 'https://api.appstoreconnect.apple.com' || !/^\/v[12]\//.test(url.pathname) || url.username || url.password) throw Error('path');
  const response = await fetch(url,{method:'GET',headers:{Authorization:'Bearer '+connectToken(config)},redirect:'error',signal:AbortSignal.timeout(20000)});
  if(!response.ok) throw Error('http-'+response.status);
  return response.json();
}
async function many(path) {
  const rows=[];
  for(let page=0;path && page<4;page++) {
    const answer=await get(path);
    if(!Array.isArray(answer.data)) throw Error('shape');
    rows.push(...answer.data);
    path=answer.links?.next;
  }
  if(path)throw Error('pages');
  return rows;
}
const checks={};
const mark = (key,ok) => {checks[key]=ok===true?'pass':'check';};
const text = v => typeof v==='string' && !!v.trim();
async function probe(key,fn) {
  try {await fn();}
  catch(e){checks[key]=/^http-\d{3}$/.test(e?.message)?e.message:'unknown';}
}
async function verify() {
  if(IOS_APP_ID!=='6825120444'||IOS_BUNDLE_ID!=='com.smartelearning.satslegends')throw Error('app');
  const app=(await get(appPath)).data;
  if (app.type!=='apps'||id(app)!==IOS_APP_ID||app.attributes.bundleId!==IOS_BUNDLE_ID) throw Error('app');
  mark('target',true);
  const rows=await many(appPath+'/appStoreVersions?limit=200');
  const match=rows.filter(v=>v.type==='appStoreVersions'&&v.attributes.platform==='IOS'&&v.attributes.versionString==='1.0');
  if(match.length!==1)throw Error('version');
  const version=match[0],base='/v1/appStoreVersions/'+id(version),a=version.attributes;
  mark('iosVersion',true);
  mark('inPreparation',(a.appVersionState??a.appStoreState)==='PREPARE_FOR_SUBMISSION');
  mark('readyForReview',(a.appVersionState??a.appStoreState)==='READY_FOR_REVIEW');
  mark('copyright',text(a.copyright));
  mark('automaticRelease',a.releaseType==='AFTER_APPROVAL');
  await probe('build',async()=>{
    const link=(await get(base+'/relationships/build')).data;
    if(!link){mark('previousBuildSelected',false);return}
    const item=(await get('/v1/builds/'+id(link))).data;
    const info=item.attributes;
    if(item.type!=='builds'||item.id!==link.id)throw Error('shape');
    mark('previousBuildSelected',info.version==='101.86.1');
    mark('buildValid',info.processingState==='VALID' && info.expired===false && info.buildAudienceType==='APP_STORE_ELIGIBLE');
    mark('encryptionDeclaration',info.usesNonExemptEncryption===false);
  });
  await probe('review',async()=>{
    // Sparse fieldset explicitly excludes the demo password.
    const record=(await get(base+'/appStoreReviewDetail?fields[appStoreReviewDetails]=contactFirstName,contactLastName,contactPhone,contactEmail,demoAccountRequired,demoAccountName,notes')).data;
    const v=record?.attributes||{};
    mark('contacts',[v.contactFirstName,v.contactLastName,v.contactEmail,v.contactPhone].every(text));
    mark('notes',text(v.notes));
    mark('accountRequired',v.demoAccountRequired===true);
    mark('accountNamePresent',text(v.demoAccountName));
    mark('reviewAccessConfigured',v.demoAccountRequired===false || (v.demoAccountRequired===true && text(v.demoAccountName)));
  });
  await probe('listing',async()=>{
    const locales=await many(base+'/appStoreVersionLocalizations?limit=100');
    const uk=locales.find(row=>row.attributes.locale==='en-GB');
    mark('ukListing',!!uk);
    if(!uk)return;
    const m=uk.attributes;
    mark('descriptionAndKeywords',text(m.description)&&text(m.keywords));
    mark('termsLink',/apple\.com\/legal\/internet-services\/itunes\/dev\/stdeula|satslegends\.com\/terms/i.test(m.description||''));
    mark('supportLink',/^https:\/\/(?:www\.)?satslegends\.com\/support\/?$/.test(m.supportUrl||''));
    await probe('screenshots',async()=>{
      const sets=await many('/v1/appStoreVersionLocalizations/'+id(uk)+'/appScreenshotSets?limit=100');
      const count={phone:0,tablet:0};
      for(const s of sets) {
        const family=/^APP_IPHONE/.test(s.attributes.screenshotDisplayType)?'phone':/^APP_IPAD/.test(s.attributes.screenshotDisplayType)?'tablet':null;
        if(!family)continue;
        const images=await many('/v1/appScreenshotSets/'+id(s)+'/appScreenshots?limit=10');
        count[family]+=images.filter(o=>o.attributes.assetDeliveryState?.state==='COMPLETE').length;
      }
      mark('phoneImages',count.phone>=9);mark('tabletImages',count.tablet>=9);
    });
  });
  await probe('policy',async()=>{
    const infos=await many(appPath+'/appInfos?limit=200');
    let present=false;
    for(const info of infos){
      const locations=await many('/v1/appInfos/'+id(info)+'/appInfoLocalizations?limit=100');
      present ||= locations.some(r=>r.attributes.locale==='en-GB'&&/^https:\/\/(?:www\.)?satslegends\.com\/privacy\/?$/.test(r.attributes.privacyPolicyUrl||''));
    }
    mark('ukPolicyLink',present);
  });
  await probe('availability',async()=>{
    const av=(await get(appPath+'/appAvailabilityV2')).data;
    const all=await many('/v2/appAvailabilities/'+id(av)+'/territoryAvailabilities?include=territory&limit=200');
    const offered=all.filter(x=>x.attributes.available===true);
    mark('ukAvailable',offered.some(x=>x.relationships?.territory?.data?.id==='GBR'));
    mark('onlyUk',offered.length===1&&offered[0].relationships?.territory?.data?.id==='GBR');
  });
  await probe('subscriptions',async()=>{
    const groups=await many(appPath+'/subscriptionGroups?limit=200');
    const group=groups.find(r=>r.id==='22540959');
    mark('fullAccess',!!group);
    if(!group)return;
    const prefix='/v1/subscriptionGroups/'+id(group);
    const plans=await many(prefix+'/subscriptions?limit=200');
    for(const [key,num,period] of [['monthly','6830158618','ONE_MONTH'],['yearly','6830160702','ONE_YEAR']]) {
      const plan=plans.find(r=>r.id===num&&r.attributes.productId===IOS_BUNDLE_ID+'.matharia.'+key);
      mark(key+'Period',plan?.attributes.subscriptionPeriod===period);
      if(!plan)continue;
      mark(key+'Ready',plan.attributes.state==='READY_TO_SUBMIT');
      mark(key+'NeedsMetadata',plan.attributes.state==='MISSING_METADATA');
      mark(key+'Notes',text(plan.attributes.reviewNote));
      await probe(key+'Image',async()=>{
        const img=(await get('/v1/subscriptions/'+num+'/appStoreReviewScreenshot')).data;
        mark(key+'Screenshot',img?.attributes?.assetDeliveryState?.state==='COMPLETE');
      });
    }
    await probe('groupLocale',async()=>{
      const localizations=await many(prefix+'/subscriptionGroupLocalizations?limit=50');
      mark('groupEnglish',localizations.some(r=>r.attributes.locale==='en-GB' && text(r.attributes.name)));
    });
  });
  await probe('submissions',async()=>{
    const pending=await many(appPath+'/reviewSubmissions?filter[platform]=IOS&limit=100');
    mark('openDraft',pending.some(r=>r.attributes.state==='READY_FOR_REVIEW'));
    mark('underReview',pending.some(r=>['WAITING_FOR_REVIEW','IN_REVIEW'].includes(r.attributes.state)));
    for(const sub of pending.filter(r=>r.attributes.state==='READY_FOR_REVIEW').slice(0,5)){
      const rows=await many('/v1/reviewSubmissions/'+id(sub)+'/items?include=appStoreVersion,subscriptionVersion,subscriptionGroupVersion&limit=50');
      const links=key=>rows.map(t=>t.relationships?.[key]?.data?.id).filter(Boolean);
      if(links('appStoreVersion').includes(version.id)){
        mark('versionInDraft',true);
        mark('oneGroupInDraft',links('subscriptionGroupVersion').length===1);
        mark('twoPlansInDraft',links('subscriptionVersion').length===2);
      }
    }
  });
}
try {await verify();} catch {checks.core='unknown';process.exitCode=1;}
console.log('Matharia checks '+JSON.stringify(checks));
if (checks.target!=='pass' || checks.iosVersion!=='pass' ||
    (checks.inPreparation!=='pass' && checks.readyForReview!=='pass') || checks.underReview==='pass') {
  console.error('Verify the existing iOS draft before uploading.'); process.exitCode=1;
}
