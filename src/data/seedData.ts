import type {StaffUser,Customer,CustomerSubName,Parcel,ParcelItem,Box,BoxItem,Courier,CourierLooseItem,StatusHistory,PackageContent,CourierCheckpoint} from '../types'

/**
 * LOCAL DEMO DATA (never used by the live Supabase site).
 *
 * Every parcel is here to test one situation; the comment above it says which.
 * Item names match the photo in /public/demo-photos/items/<photo>.jpg.
 * Bump DEMO_SEED_VERSION whenever this file changes: browsers holding older demo data reload it.
 *
 * Timeline (days before today):
 *   30–25 received → truck SK001 (delivered)       22–18 → SK002 (delivered)
 *   16–13          → SK003 (big truck like the client's SK065 sheet, delivered; its loading sheet has several pages)
 *   14–10          → SK004 (delivered)             8–5   → SK005 (arrived in YGN)
 *   4–2            → SK006 (on the road)           2–1   → SK007 (loading today)
 *   SK008 is a new, empty truck. Boxes B-011…B-014 are still in the warehouse.
 */
export const DEMO_SEED_VERSION='2026-12-29.2'

const id=()=>crypto.randomUUID()
const DAY=86400000
/** Local date `YYYY-MM-DD`, `days` before today (the form saves received dates like this). */
const dateAgo=(days:number)=>{const d=new Date(Date.now()-days*DAY);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`}
/** ISO time `days` before today at a local hour (never in the future). */
const timeAgo=(days:number,hour=10,min=0)=>{const d=new Date(Date.now()-days*DAY);d.setHours(hour,min,0,0);return new Date(Math.min(d.getTime(),Date.now()-60000)).toISOString()}
const pad=(n:number,w=4)=>String(n).padStart(w,'0')
const YEAR=String(new Date().getFullYear()).slice(-2)

/**
 * Only a few photos are bundled; similar items share one (all clothes use "fabric", sealed goods use "box-1").
 * Names on the left are what the parcels below ask for; files on the right are in /demo-photos/items.
 */
const PHOTO_FILE:Record<string,string>={
  shirts:'fabric',jeans:'fabric',socks:'fabric','bed-sheets':'fabric',towels:'fabric',
  sandals:'sneakers',smartphone:'phone-cases',watch:'phone-cases','light-bulbs':'box-1','electric-fan':'box-1',
  noodles:'snacks','dried-fish':'snacks',cosmetics:'box-1',medicine:'box-1',vitamins:'box-1','milk-powder':'box-1',
  'cooking-oil':'box-1','rice-bag':'box-1',tyres:'box-1',kitchenware:'rice-cooker',umbrella:'backpack',handbag:'backpack',
  documents:'books','box-2':'box-1','box-3':'box-1','truck-1':'truck-3','truck-2':'truck-3',
}
const photoFile=(name:string)=>PHOTO_FILE[name]??name

// ---------------------------------------------------------------------------
// Staff. Fixed ids so a signed-in session survives a demo data reload.
// Logins: staff@ / admin@ / owner@example.test, password demo1234. staff5 is switched off.
// ---------------------------------------------------------------------------
const USER_ROWS:[string,string,'staff'|'admin',boolean?,boolean?][]=[
  ['staff','Ko Aung Min','staff'],['staff2','Ma Su Hlaing','staff'],['staff3','Ko Zaw Lin','staff'],['staff4','Ma Ei Phyu','staff'],
  ['staff5','Ko Htet (left)','staff',false,false],['admin','Daw Thandar','admin'],['admin2','Ko Min Thu','admin'],['owner','U Ye Thiha','admin',true],
]
export const SEED_USERS:StaffUser[]=USER_ROWS.map(([username,name,role,is_owner=false,is_active=true],i)=>({
  id:`00000000-0000-4000-8000-${pad(i+1,12)}`,username,email:username+'@example.test',password:'demo1234',name,role,is_owner,is_active,created_at:timeAgo(60)
}))
const [STAFF,STAFF2,STAFF3,STAFF4,,ADMIN,ADMIN2]=SEED_USERS
const STAFF_ROTA=[STAFF,STAFF2,STAFF3,STAFF4]

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------
export const SEED_CUSTOMERS:Customer[]=[]
export const SEED_SUB_NAMES:CustomerSubName[]=[]
const customer=(name:string,extra:Partial<Customer>={}):Customer=>{
  const n=SEED_CUSTOMERS.length+1
  const c:Customer={id:id(),code:'C'+pad(n),name,phone:'09-'+String(420000000+n*7919).slice(0,9),created_at:timeAgo(45-n),...extra}
  SEED_CUSTOMERS.push(c)
  return c
}
const subName=(c:Customer,name:string)=>{const s={id:id(),customer_id:c.id,name};SEED_SUB_NAMES.push(s);return s}

const THIDA=customer('Ma Thida Oo',{address:'Room 3B, Pearl Condo, Bahan, Yangon',notes:'Regular customer. Call 30 minutes before delivery.'})
const KYAW=customer('Ko Kyaw Swar',{address:'No. 45, Bogyoke Road, Yangon',notes:'VIP — handle with care'})
const GOLDEN_LOTUS=customer('Daw Khin Myat Noe — Mandalay Golden Lotus General Trading Co., Ltd.',{address:'No. 1234, 78th Street, between 33rd & 34th Street, Chanayethazan Township, Mandalay',notes:'Second floor, ask for the warehouse manager.'})
const KHIN=customer('ဒေါ်ခင်မြတ်နိုး',{address:'အမှတ် ၁၂၊ ဗိုလ်ချုပ်လမ်း၊ ရန်ကုန်'})
const ZAW=customer('Ko Zaw (ကိုဇော်) Electronics')
const AUTO=customer('Aung Myint Auto Parts',{address:'Mingaladon Industrial Zone, Yangon'})
const SUSU=customer('Su Su Fashion',{notes:'Clothes shop. Returns wrong sizes often.'})
const PHARMA=customer('Nandar Pharmacy')
const KITCHEN=customer('Moe Kitchen Supply')
const TOYS=customer('Lin Lin Toys')
const HLAING=customer('Hlaing Tech')
const BURMESE_LONG=customer('ဦးအောင်ကျော်မင်း ရွှေမန္တလေး ကုန်သွယ်ရေး လုပ်ငန်း')
const ONE_WORD=customer('GOLDENRIVERTRADINGCOMPANYYANGONBRANCH')
// Near-duplicate of Ma Thida Oo: try "Merge customers" on these two
const THIDA_DUP=customer('Ma Thidar Oo',{phone:THIDA.phone})
// Customers of the big truck SK003 (made-up names)
const YADANAR=customer('Ma Yadanar Shoes')
const NAING=customer('Ko Naing Aircon Service',{address:'No. 88, Insein Road, Yangon'})
const THURA=customer('Ko Thura Electronics')
const KYAWZIN=customer('U Kyaw Zin Home Appliances',{notes:'Big orders every month.'})
const SHWEPYI=customer('Shwe Pyi Trading')
const AYE=customer('Daw Aye Aye Mar',{notes:'Food goods. Keep chocolate tubs upright.'})
const HNIN=customer('Ma Hnin Wai')
const PHYU=customer('Ma Phyu Phyu')
const FURNITURE=customer('Golden Star Furniture')
// Only goods in the warehouse
const WAIYAN=customer('Ko Wai Yan')
const MYAMYA=customer('ဒေါ်မြမြ',{address:'အမှတ် ၇၊ သုဝဏ္ဏ၊ ရန်ကုန်'})
// No parcels at all: try deleting this customer
customer('U Tin Maung',{notes:'Asked for a price list only.'})

const THIDA_HUSBAND=subName(THIDA,'Ko Min (husband)')
const LOTUS_YGN=subName(GOLDEN_LOTUS,'Ma Thandar (sister, Yangon office)')
const KHIN_SUB=subName(KHIN,'မသီတာ')
const PHARMA_BRANCH=subName(PHARMA,'Nandar Pharmacy — Hlaing branch')

// ---------------------------------------------------------------------------
// Trucks and boxes
// ---------------------------------------------------------------------------
export const SEED_COURIERS:Courier[]=[]
export const SEED_BOXES:Box[]=[]
export const HISTORY:StatusHistory[]=[]
const log=(entity_type:StatusHistory['entity_type'],entity_id:string,from_status:string|null,to_status:string,note:string|null,by:StaffUser,at:string)=>
  HISTORY.push({id:id(),entity_type,entity_id,from_status,to_status,note,changed_by:by.id,changed_at:at})

type TruckPlan={truck:string;created:number;dispatched?:number;border?:[CourierCheckpoint,number];arrived?:number;delivered?:number}
const BORDER_NAME:Record<CourierCheckpoint,string>={ranong:'Ranong',mae_sot:'Mae Sot',payathonzu:'Payathonzu'}
const truck=(p:TruckPlan):Courier=>{
  const status:Courier['status']=p.delivered!=null?'delivered':p.arrived!=null?'in_ygn':p.dispatched!=null?'in_transit':'draft'
  const c:Courier={id:id(),courier_code:`SK${pad(SEED_COURIERS.length+1,3)}/${YEAR}`,truck_no:p.truck,dispatch_date:p.dispatched!=null?dateAgo(p.dispatched):'',status,created_by:STAFF.id,created_at:timeAgo(p.created,8)}
  if(p.border){c.checkpoint=p.border[0];c.checkpoint_at=timeAgo(p.border[1],13)}
  SEED_COURIERS.push(c)
  if(p.dispatched!=null)log('courier',c.id,'draft','in_transit',`Dispatched on ${c.dispatch_date}`,STAFF2,timeAgo(p.dispatched,17))
  if(p.border)log('courier',c.id,'in_transit',p.border[0],`Reached ${BORDER_NAME[p.border[0]]}`,STAFF2,timeAgo(p.border[1],13))
  if(p.arrived!=null)log('courier',c.id,'in_transit','in_ygn','Arrived at Yangon warehouse',ADMIN,timeAgo(p.arrived,9))
  if(p.delivered!=null)log('courier',c.id,'in_ygn','delivered','All boxes handed to customers',ADMIN2,timeAgo(p.delivered,15))
  return c
}
const box=(created:number,onTruck?:Courier,extra:Partial<Box>={}):Box=>{
  const status:Box['status']=!onTruck||onTruck.status==='draft'?'active':onTruck.status
  const b:Box={id:id(),box_code:'B-'+pad(SEED_BOXES.length+1,3),status,courier_id:onTruck?.id??null,created_by:STAFF3.id,created_at:timeAgo(created,11),...extra}
  SEED_BOXES.push(b)
  if(onTruck)log('box',b.id,null,'loaded',`Loaded into ${onTruck.courier_code}`,STAFF2,timeAgo(created,16))
  if(extra.weight_kg)log('box',b.id,null,'updated',`Box weighed: ${extra.weight_kg} kg`,STAFF3,timeAgo(created,15))
  return b
}

const T1=truck({truck:'2B-4521',created:25,dispatched:24,border:['mae_sot',23],arrived:22,delivered:21})
const T2=truck({truck:'5K-7788',created:18,dispatched:17,border:['ranong',16],arrived:15,delivered:14})
const TB=truck({truck:'8M-6501',created:13,dispatched:12,border:['ranong',11],arrived:10,delivered:9})
const T3=truck({truck:'3C-1290',created:10,dispatched:9,arrived:7,delivered:6})
const T4=truck({truck:'7D-4521',created:5,dispatched:4,border:['payathonzu',3],arrived:2})
const T5=truck({truck:'9F-3366',created:2,dispatched:1,border:['mae_sot',0]})
const T6=truck({truck:'1A-8080',created:0})
truck({truck:'6H-2211',created:0}) // SK008: just created, nothing loaded yet

const B1=box(25,T1,{weight_kg:41.2,length_cm:60,width_cm:50,height_cm:45})
const B2=box(25,T1)
const B3=box(18,T2,{weight_kg:46.8,length_cm:70,width_cm:50,height_cm:50})
const BB=box(13,TB,{weight_kg:25.6,length_cm:60,width_cm:50,height_cm:45}) // one customer's mixed goods, weighed
const B4=box(10,T3)
const B5=box(10,T3,{weight_kg:24.8})
const B6=box(5,T4,{weight_kg:56.3,length_cm:60,width_cm:40,height_cm:40})
const B7=box(2,T5)
const B8=box(2,T5,{weight_kg:7.4})
const B9=box(1,T6)
const B10=box(1)                                                     // packing, not weighed yet
const B11=box(1,undefined,{weight_kg:18.5,length_cm:60,width_cm:40,height_cm:40}) // weighed, with size and photos
const B12=box(0)                                                     // holds only some items of two packages
box(0)                                                               // B-013: empty, just created

// ---------------------------------------------------------------------------
// Parcels
// ---------------------------------------------------------------------------
export const SEED_PARCELS:Parcel[]=[]
export const ITEMS:ParcelItem[]=[]
export const LINKS:BoxItem[]=[]
export const LOOSE:CourierLooseItem[]=[]
/** Photos to attach: package id → photo names in /demo-photos/items. */
export const PHOTO_PLAN:{parcel_id:string;parcel_item_id:string;photos:string[];content_ids:(string|null)[];at:string}[]=[]
export const BOX_PHOTO_PLAN:{box_id:string;photos:string[];at:string}[]=([
  {box_id:B1.id,photos:['box-1','box-2'],at:timeAgo(25,15)},
  {box_id:B3.id,photos:['box-2'],at:timeAgo(18,15)},
  {box_id:B6.id,photos:['box-1','box-3'],at:timeAgo(5,15)},
  {box_id:B11.id,photos:['box-3','box-1','box-2'],at:timeAgo(1,15)},
] as {box_id:string;photos:string[];at:string}[]).map(x=>({...x,photos:x.photos.map(photoFile)}))
export const COURIER_PHOTO_PLAN:{courier_id:string;photos:string[];at:string}[]=([
  {courier_id:T1.id,photos:['truck-1'],at:timeAgo(24,16)},
  {courier_id:T3.id,photos:['truck-2','truck-3'],at:timeAgo(9,16)},
  {courier_id:T5.id,photos:['truck-3','truck-1'],at:timeAgo(1,16)},
  {courier_id:T6.id,photos:['truck-2'],at:timeAgo(0,9)},
] as {courier_id:string;photos:string[];at:string}[]).map(x=>({...x,photos:x.photos.map(photoFile)}))


type Line=[name:string,qty:number,kg:number|null,photo?:string]
type Pkg={name?:string;kg:number;size?:[number,number,number]|null;note?:string;lines?:Line[];photo?:string|string[]|null;sub?:CustomerSubName}
type Made={parcel:Parcel;items:ParcelItem[]}
const round2=(n:number)=>Math.round(n*100)/100

/**
 * One received lot. `photo` defaults to the package's lines' photos; null = no photos.
 */
const parcel=(c:Customer,daysAgo:number,pkgs:Pkg[],opts:{status?:'to_be_returned'|'returned';by?:StaffUser}={}):Made=>{
  const parcel_id=id(), created_at=timeAgo(daysAgo,9+SEED_PARCELS.length%8,(SEED_PARCELS.length*13)%60)
  const by=opts.by??STAFF_ROTA[SEED_PARCELS.length%STAFF_ROTA.length]
  const items:ParcelItem[]=pkgs.map((p,j)=>{
    const [l,w,h]=p.size===null||p.note?[0,0,0]:p.size??[40,30,30]
    const contents:PackageContent[]=(p.lines||[]).map(([name,qty,kg])=>({id:id(),name,qty,weight_per_piece_kg:kg}))
    const it:ParcelItem={id:id(),parcel_id,item_index:j+1,item_name:p.name??'',sub_name_id:p.sub?.id??null,name_on_parcel:p.sub?.name??c.name,
      qty:1,weight_per_piece_kg:p.kg,weight_kg:p.kg,length_cm:l,width_cm:w,height_cm:h,size_note:p.note??null,contents,reweigh_kg:null,created_at}
    // Explicit photos show the whole package. Otherwise each item line with a photo gets its own, tagged to
    // that line; packages with several lines also get a carton photo first.
    const photos:string[]=[], content_ids:(string|null)[]=[]
    if(p.photo!==null){
      if(p.photo)([] as string[]).concat(p.photo).forEach(n=>{photos.push(photoFile(n));content_ids.push(null)})
      else{
        if((p.lines||[]).length>1){photos.push('box-1');content_ids.push(null)}
        (p.lines||[]).forEach(([,, ,photo],k)=>{if(photo){photos.push(photoFile(photo));content_ids.push(contents[k].id)}})
      }
    }
    if(photos.length)PHOTO_PLAN.push({parcel_id,parcel_item_id:it.id,photos,content_ids,at:created_at})
    return it
  })
  ITEMS.push(...items)
  const total=round2(items.reduce((s,it)=>s+it.weight_kg,0))
  const parcel:Parcel={id:parcel_id,parcel_code:'P-'+pad(SEED_PARCELS.length+1),customer_id:c.id,received_at:dateAgo(daysAgo),total_qty:items.length,total_weight_kg:total,status:'stored',created_by:by.id,created_at}
  SEED_PARCELS.push(parcel)
  log('parcel',parcel_id,null,'stored',`Received ${items.length} package(s), ${total} kg`,by,created_at)
  if(opts.status){
    log('parcel',parcel_id,'stored','to_be_returned','Customer refused: wrong size',ADMIN,timeAgo(Math.max(0,daysAgo-1),14))
    if(opts.status==='returned')log('parcel',parcel_id,'to_be_returned','returned','Handed back to the sender',ADMIN,timeAgo(Math.max(0,daysAgo-2),11))
    parcel.status=opts.status
  }
  return {parcel,items}
}
const lineOf=(it:ParcelItem,name:string)=>it.contents!.find(c=>c.name===name)!
/** Put a whole package (or `qty` pieces of one item line) into a box. */
const pack=(b:Box,m:Made,idx:number,line?:{name:string;qty:number})=>{
  const it=m.items[idx]
  LINKS.push({id:id(),box_id:b.id,parcel_id:m.parcel.id,parcel_item_id:it.id,content_id:line?lineOf(it,line.name).id:null,qty:line?line.qty:1,created_at:b.created_at})
  log('box',b.id,null,'packed',`Packed ${line?`${line.qty} × ${line.name} from `:'package '}${it.item_name||`Package ${it.item_index}`} of ${m.parcel.parcel_code}`,STAFF3,b.created_at)
}
/** Load a whole package (or some pieces of one item line) straight onto a truck, without a box. */
const loose=(t:Courier,m:Made,idx:number,line?:{name:string;qty:number})=>{
  const it=m.items[idx]
  LOOSE.push({id:id(),courier_id:t.id,parcel_id:m.parcel.id,parcel_item_id:it.id,content_id:line?lineOf(it,line.name).id:null,qty:line?line.qty:1,created_at:t.created_at})
  log('courier',t.id,null,'loading',`Loaded ${line?`${line.qty} × ${line.name} from `:''}${it.item_name||`Package ${it.item_index}`} of ${m.parcel.parcel_code} (loose)`,STAFF2,t.created_at)
}

// ---- SK001 (delivered 3 weeks ago) --------------------------------------
const p1=parcel(THIDA,28,[{name:'Books',kg:12.5,size:[40,30,25],photo:'books'},{name:'Shirts',kg:8,lines:[['Shirts',20,0.35,'shirts']]}])
const p2=parcel(KYAW,27,[{name:'Rice cooker',kg:4.2,size:[35,30,30],photo:'rice-cooker'},{name:'Electric fan',kg:6,size:[60,25,25],photo:'electric-fan'}])
const p3=parcel(AUTO,26,[1,2,3,4].map(()=>({name:'Car tyres',kg:9.5,size:[65,65,20] as [number,number,number],photo:'tyres'})))
const p4=parcel(SUSU,25,[{name:'Jeans',kg:10.2,lines:[['Jeans',16,0.6,'jeans']]},{name:'Handbags',kg:5,photo:'handbag'}])
pack(B1,p1,0);pack(B1,p1,1);pack(B1,p2,0);pack(B1,p4,0);pack(B1,p4,1)
pack(B2,p2,1);[0,1,2,3].forEach(i=>pack(B2,p3,i))

// ---- SK002 (delivered 2 weeks ago) --------------------------------------
const p5=parcel(PHARMA,21,[{name:'Medicine',kg:2.6,size:[30,20,20],lines:[['Paracetamol boxes',20,0.1,'medicine']]},{name:'Vitamins',kg:1.8,photo:'vitamins'}])
const p6=parcel(KITCHEN,20,[{name:'Kitchenware',kg:14,size:[50,40,40],photo:'kitchenware'},{name:'Cooking oil',kg:13.2,lines:[['Cooking oil 1 L',12,1,'cooking-oil']]}])
const p7=parcel(HLAING,19,[{name:'Laptop',kg:2.8,size:[45,35,10],photo:'laptop'},{name:'Smartphones',kg:3.1,lines:[['Smartphones',10,0.25,'smartphone']]}])
const p8=parcel(THIDA,18,[{name:'Tea',kg:3,photo:'tea'},{name:'Coffee beans',kg:5,photo:'coffee'}])
;[p5,p6,p7,p8].forEach(m=>m.items.forEach((_,i)=>pack(B3,m,i)))

// ---- SK003 (big truck, delivered 9 days ago) ------------------------------
// Shaped like the client's SK065 sheet: identical cartons, one item in several sizes, a tub with no L×W×H,
// many item lines in one carton, one weighed box. Open the truck → Loading sheet: it runs over several pages.
const many=(n:number,p:Pkg):Pkg[]=>Array.from({length:n},()=>({...p}))
const sz=(l:number,w:number,h:number):[number,number,number]=>[l,w,h]
const q1=parcel(YADANAR,16,[...many(8,{name:'Shoes',kg:20,size:sz(64,48,41),lines:[['Sneakers',24,0.8,'sneakers']]}),
  {name:'Shoes',kg:10,size:sz(50,40,38),lines:[['Sandals',12,0.8,'sandals']]},{name:'Clothes',kg:21.6,size:sz(55,45,40),lines:[['Shirts',60,0.35,'shirts']]},
  {name:'Clothes',kg:5.6,size:sz(35,32,27),lines:[['Jeans',8,0.6,'jeans']]}])
const q2=parcel(NAING,16,[{name:'Aircon (indoor)',kg:9.5,size:sz(77,27,37),photo:'box-1'},{name:'Aircon (indoor)',kg:8.7,size:sz(89,37,24),photo:'box-1'},
  {name:'Aircon (outdoor)',kg:20.5,size:sz(73,32,53),photo:'box-1'},{name:'Aircon (outdoor)',kg:22.1,size:sz(64,31,54),photo:'box-1'},
  ...many(2,{name:'TV stand',kg:10.9,size:sz(80,48,11),photo:'box-1'})])
const q3=parcel(THURA,15,[...many(9,{name:'Monitor 27"',kg:4.8,size:sz(72,41,11),photo:'laptop'}),...many(6,{name:'UPS 1600 VA',kg:10.7,size:sz(39,20,28),photo:'box-1'}),
  {name:'Power supply',kg:25,size:sz(58,39,37),lines:[['Power supply',10,2.4]]},...many(2,{name:'Speakers',kg:12.6,size:sz(46,35,39),lines:[['Speakers',2,6]]}),
  {name:'Headphones',kg:8.8,size:sz(40,32,35),lines:[['Headphones',30,0.25,'headphones']]}])
const q4=parcel(KYAWZIN,15,[...many(7,{name:'Slow juicer',kg:9.5,size:sz(40,25,64),photo:'kitchenware'}),...many(4,{name:'Food chopper',kg:9.65,size:sz(99,46,23),lines:[['Food chopper',4,2.2]]}),
  ...many(4,{name:'Table blender',kg:10.3,size:sz(45,40,31),lines:[['Table blender',2,5]]}),{name:'Bread maker 2 L',kg:6,size:sz(41,33,30),photo:'rice-cooker'},
  {name:'Air fryer 5.7 L',kg:7,size:sz(42,38,38),photo:'rice-cooker'},...many(3,{name:'Air purifier',kg:7.8,size:sz(35,35,62),photo:'electric-fan'}),
  {name:'Ladder 3 steps',kg:4.5,size:sz(92,48,7),photo:null}])
const q5=parcel(SHWEPYI,14,[...many(2,{name:'Curtains',kg:14.7,size:sz(190,30,14),lines:[['Curtains',4,3.5,'fabric']]}),
  ...([[50,32,30,20.5],[50,32,30,20.5],[40,30,30,17.5],[40,30,30,17.5],[40,30,30,17.5],[40,30,30,17.5],[52,43,36,23.7],[46,38,36,25],[42,30,19,9],[33,33,33,13.6],[44,42,23,21.5],[38,42,23,14.5]] as const)
    .map(([l,w,h,kg])=>({name:'Plates',kg,size:sz(l,w,h),photo:'kitchenware'}))])
const q6=parcel(AYE,14,[...many(10,{name:'Chocolate paste 5 kg',kg:26.5,note:'ကော်ပုံး',photo:'box-1'}),...many(8,{name:'Chili powder',kg:11,size:sz(40,29,37),photo:'box-1'})])
const q7=parcel(HNIN,13,[{name:'Mixed goods',kg:12.6,size:sz(55,45,40),lines:[['Towels',10,0.2,'towels'],['Phone stands',10,0.1],['Socks (pairs)',16,0.05,'socks'],['Lunch boxes',8,0.3],['Toothbrush packs',3,0.1],['Water filters',16,0.15]]},
  {name:'Kitchen set',kg:12.2,size:sz(55,45,40),lines:[['Electric kettle 1.7 L',2,1.2],['Knife block set',1,2],['Multi cooker 1.5 L',1,2.5],['Stand mixer 4.3 L',1,4]]}])
const q8=parcel(PHYU,13,[{name:'Car liner',kg:1.4,size:sz(115,6,5),photo:null},{name:'Shoes',kg:0.9,size:sz(36,26,16),photo:'sneakers'}])
// Furniture parts in 16 sizes: one row each, so the sheet needs a second page
const q9=parcel(FURNITURE,13,Array.from({length:16},(_,i)=>({name:i%2?'Table parts':'Shelf parts',kg:round2(8+i*1.7),size:sz(60+i*6,35+(i%4)*5,12+(i%3)*8),photo:'box-1'})))
pack(BB,q7,0);pack(BB,q7,1)
;[q1,q2,q3,q4,q5,q6,q8,q9].forEach(m=>m.items.forEach((_,i)=>loose(TB,m,i)))

// ---- SK004 (delivered last week) ----------------------------------------
const p9=parcel(TOYS,14,[{name:'Toys',kg:12,size:[50,40,40],lines:[['Teddy bears',15,0.3,'toys'],['Toy cars',20,0.15]]}])
const p10=parcel(KYAW,13,[{name:'Backpacks',kg:6,photo:'backpack'},{name:'Umbrellas',kg:10.4,size:[90,25,25],lines:[['Umbrellas',24,0.4,'umbrella']]}])
const p11=parcel(GOLDEN_LOTUS,12,[{name:'Bed sheets',kg:7,photo:'bed-sheets',sub:LOTUS_YGN},{name:'Towels',kg:4.5,photo:'towels'}])
const p12=parcel(KHIN,11,[{name:'ထမင်းချက်အိုး',kg:3.5,photo:'rice-cooker'},{name:'လက်ဖက်ခြောက်',kg:2.7,lines:[['လက်ဖက်ခြောက်',5,0.5,'tea']],sub:KHIN_SUB}])
// Split lot: shirts were delivered, sandals and socks are still in the warehouse
const p13=parcel(SUSU,10,[{name:'Shirts',kg:6.4,lines:[['Shirts',16,0.35,'shirts']]},{name:'Sandals',kg:4.1,lines:[['Sandals',8,0.45,'sandals']]},{name:'Socks',kg:1.6,lines:[['Socks (pairs)',30,0.05,'socks']]}])
pack(B4,p9,0);pack(B4,p10,0);loose(T3,p10,1)
pack(B5,p11,0);pack(B5,p11,1);pack(B5,p12,0);pack(B5,p12,1);pack(B5,p13,0)

// ---- SK005 (arrived in Yangon) ------------------------------------------
const p14=parcel(AUTO,8,[{name:'Car tyres',kg:9.5,size:[65,65,20],photo:'tyres'},{name:'Car tyres',kg:9.5,size:[65,65,20],photo:'tyres'}])
const p15=parcel(HLAING,7,[{name:'Headphones',kg:8,lines:[['Headphones',30,0.25,'headphones']]},{name:'Phone cases',kg:5.4,lines:[['Phone cases',100,0.05,'phone-cases']]}])
const p16=parcel(KITCHEN,6,[{name:'Plastic chairs',kg:12,size:[50,50,90],photo:'plastic-chairs'}])
const p17=parcel(PHARMA,5,[{name:'Milk powder',kg:22.5,lines:[['Milk powder 900 g',24,0.9,'milk-powder']],sub:PHARMA_BRANCH}])
pack(B6,p14,0);pack(B6,p14,1);pack(B6,p15,0);pack(B6,p15,1);pack(B6,p17,0);loose(T4,p16,0)

// ---- SK006 (on the road) -------------------------------------------------
const p18=parcel(THIDA,4,[{name:'Clothes',kg:12.4,size:[50,40,30],lines:[['Shirts',10,0.25,'shirts'],['Jeans',6,0.6,'jeans'],['Socks (pairs)',12,0.05,'socks']]}])
const p19=parcel(KYAW,3,[{name:'Watch',kg:1.2,size:[20,15,10],photo:'watch'},{name:'Light bulbs',kg:3.4,lines:[['LED bulbs',50,0.06,'light-bulbs']]}])
const p20=parcel(GOLDEN_LOTUS,3,[{name:'Fabric rolls',kg:25,note:'အထုပ်',photo:'fabric'}])
// Opened package: 12 teddy bears in B-008 and 4 dolls loose on the truck; the rest is still here
const p21=parcel(TOYS,2,[{name:'Toys',kg:9.5,size:[50,40,40],lines:[['Teddy bears',20,0.3,'toys'],['Dolls',10,0.25]]}])
const p22=parcel(HLAING,2,[{name:'Smartphones',kg:2.9,lines:[['Smartphones',10,0.25,'smartphone']]}])
pack(B7,p18,0);pack(B7,p19,0);pack(B7,p19,1);loose(T5,p20,0)
pack(B8,p21,0,{name:'Teddy bears',qty:12});pack(B8,p22,0);loose(T5,p21,0,{name:'Dolls',qty:4})

// ---- SK007 (loading today) ----------------------------------------------
const p23=parcel(KITCHEN,2,[1,2,3].map(()=>({name:'Rice bag 25 kg',kg:25.3,size:[80,50,15] as [number,number,number],photo:'rice-bag'})))
const p24=parcel(PHARMA,1,[{name:'Medicine',kg:3.2,lines:[['Paracetamol boxes',25,0.1,'medicine']]}])
const p25=parcel(BURMESE_LONG,1,[{name:'Baby milk powder နို့မှုန့်',kg:11.2,lines:[['Milk powder 900 g',12,0.9,'milk-powder']]},{name:'Vitamins',kg:1.4,photo:'vitamins'}])
pack(B9,p23,0);pack(B9,p23,1);pack(B9,p24,0);pack(B9,p25,0);pack(B9,p25,1);loose(T6,p23,2)

// ---- Boxes still in the warehouse ----------------------------------------
const p26=parcel(KYAW,1,[{name:'Snacks',kg:4.8,lines:[['Potato chips',24,0.15,'snacks']]}])
const p27=parcel(SUSU,1,[{name:'Jeans',kg:7.4,lines:[['Jeans',12,0.6,'jeans']]}])
pack(B10,p26,0);pack(B10,p27,0)
const p28=parcel(HLAING,1,[{name:'Laptop',kg:2.6,size:[45,35,10],photo:'laptop'}])
const p29=parcel(THIDA,1,[{name:'Books',kg:15.2,size:[40,30,30],photo:'books',sub:THIDA_HUSBAND}])
pack(B11,p28,0);pack(B11,p29,0)
// Opened packages: 4 of 10 shirts in B-012; shoes and rice cooker still whole in the warehouse
const p30=parcel(THIDA,0,[
  {name:'Clothes',kg:12.4,size:[50,40,30],lines:[['Shirts',10,0.25,'shirts'],['Jeans',6,0.6,'jeans'],['Socks (pairs)',12,0.05,'socks']]},
  {name:'Shoes',kg:8.1,size:[45,35,25],lines:[['Sneakers',4,0.9,'sneakers'],['Sandals',5,0.5,'sandals']]},
  {name:'Rice cooker',kg:3.6,size:[35,30,30],photo:'rice-cooker'},
])
// Opened and re-weighed: 2 pots went into B-012, the rest of the carton was weighed again (11.6 kg)
const p31=parcel(KITCHEN,1,[{name:'Kitchenware',kg:15,size:[50,40,40],lines:[['Cooking pots',6,1.5,'kitchenware'],['Frying pans',4,1.2]]}])
pack(B12,p30,0,{name:'Shirts',qty:4});pack(B12,p31,0,{name:'Cooking pots',qty:2})
p31.items[0].reweigh_kg=11.6
log('parcel',p31.parcel.id,null,'updated','Package #1 re-weighed: 11.6 kg left',STAFF3,timeAgo(0,9,30))

// ---- Only in the warehouse -----------------------------------------------
// Two item lines with photos
parcel(THIDA,0,[{name:'Instant noodles',kg:4.2,lines:[['Instant noodles',48,0.08,'noodles']]},{name:'Cosmetics',kg:2.2,size:[30,20,15],lines:[['Lipstick',20,0.03,'cosmetics'],['Face cream',12,0.1]]}])
// One-word customer name that cannot wrap
parcel(ONE_WORD,0,[{name:'Dried fish',kg:8,photo:'dried-fish'}])
// No package names, no item lines, no size, no photos → "Package 1", "Package 2"
parcel(ZAW,0,[{kg:2,size:null,photo:null},{kg:3.5,size:null,photo:null}])
// Very light; a line with no kg; a package with 0 kg (not weighed)
parcel(ZAW,0,[{name:'Documents',kg:0.05,size:[35,25,1],photo:'documents'},{name:'SIM cards',kg:0.05,size:null,lines:[['SIM cards',3,0.01]],photo:null}])
// Big lot: 12 packages
parcel(GOLDEN_LOTUS,0,[
  {name:'Towels',kg:4.5,photo:'towels'},{name:'Bed sheets',kg:6.8,photo:'bed-sheets'},{name:'Kitchenware',kg:11,photo:'kitchenware'},
  {name:'Electric fan',kg:6,photo:'electric-fan'},{name:'Light bulbs',kg:2.4,lines:[['LED bulbs',40,0.06,'light-bulbs']]},{name:'Umbrellas',kg:5.2,photo:'umbrella'},
  {name:'Backpacks',kg:4,photo:'backpack'},{name:'Handbags',kg:3.6,photo:'handbag'},{name:'Watch',kg:0.9,photo:'watch'},
  {name:'Headphones',kg:2.1,photo:'headphones'},{name:'Phone cases',kg:1.5,photo:'phone-cases'},{name:'Fabric rolls',kg:18,size:[120,30,30],photo:'fabric'},
])
// Many photos of one package
parcel(KYAW,1,[{name:'Electric fan',kg:6.2,size:[60,25,25],photo:['electric-fan','box-3','box-1','box-2','electric-fan','box-3']}])
// Very long item name, and a different name on the parcel (sub-name)
parcel(GOLDEN_LOTUS,1,[{name:'Samsung Galaxy phone cases and tempered glass screen protectors (assorted models)',kg:1.4,lines:[['Phone cases',24,0.05,'phone-cases']],sub:LOTUS_YGN},{name:'Kitchen stainless steel cookware set with glass lids, 10 pieces',kg:6.4,photo:'kitchenware'}])
// Items weigh more than the package (typing mistake): the warning shows
parcel(TOYS,1,[{name:'Toys',kg:3,lines:[['Teddy bears',20,0.3,'toys']]}])
// In the warehouse for over a month
parcel(AUTO,35,[{name:'Car tyres',kg:9.5,size:[65,65,20],photo:'tyres'}])
// Received last year: the date shows the year
parcel(KYAW,400,[{name:'Winter jackets',kg:7.2,lines:[['Jackets',6,1.2,'shirts']]}])
// Very heavy
parcel(AUTO,2,[{name:'Cement tiles',kg:480,size:[60,60,40],lines:[['Cement tiles',40,12]],photo:null}])
// Burmese customer, Burmese item lines
parcel(KHIN,2,[{name:'မီးဖိုချောင်သုံး ပစ္စည်းများ',kg:7.5,lines:[['ဒယ်အိုး',3,1.5,'kitchenware'],['ဇွန်း',24,0.05]]}])
// Near-duplicate customer (merge test)
parcel(THIDA_DUP,3,[{name:'Umbrellas',kg:4.4,lines:[['Umbrellas',10,0.4,'umbrella']]}])
// New customers with goods only in the warehouse
parcel(WAIYAN,0,[{name:'Bicycle parts',kg:14,size:sz(80,40,30),lines:[['Bicycle chains',10,0.4],['Brake sets',8,0.6]],photo:'box-1'},{name:'Helmets',kg:6,size:sz(60,40,40),lines:[['Helmets',6,0.9]],photo:'box-1'}])
parcel(MYAMYA,1,[{name:'ငါးခြောက်',kg:9,note:'အိတ်',photo:'snacks'},{name:'ပဲ',kg:20,note:'အိတ်',photo:null}])
parcel(AYE,2,[...many(4,{name:'Chocolate paste 5 kg',kg:26.5,note:'ကော်ပုံး',photo:'box-1'})])
parcel(YADANAR,3,[...many(3,{name:'Shoes',kg:20,size:sz(64,48,41),lines:[['Sneakers',24,0.8,'sneakers']]})])
// Sub-name for a branch
parcel(PHARMA,2,[{name:'Vitamins',kg:2,photo:'vitamins',sub:PHARMA_BRANCH}])
// Flagged: to be returned, and already returned
parcel(SUSU,6,[{name:'Wrong size shirts',kg:2.4,lines:[['Shirts',6,0.35,'shirts']]}],{status:'to_be_returned'})
parcel(HLAING,15,[{name:'Faulty headphones',kg:1.1,photo:'headphones'}],{status:'returned'})

// ---------------------------------------------------------------------------
// Keep each parcel's saved status in step with where its packages are.
// ---------------------------------------------------------------------------
{
  const truckOfBox=new Map(SEED_BOXES.map(b=>[b.id,b.courier_id?SEED_COURIERS.find(c=>c.id===b.courier_id)!:null]))
  const place=(s:Courier['status']|undefined)=>s==null||s==='draft'?'packed':s==='delivered'?'delivered':'in_transit'
  for(const p of SEED_PARCELS){
    if(p.status!=='stored')continue
    const where=[...LINKS.filter(l=>l.parcel_id===p.id).map(l=>place(truckOfBox.get(l.box_id)?.status)),
      ...LOOSE.filter(l=>l.parcel_id===p.id).map(l=>place(SEED_COURIERS.find(c=>c.id===l.courier_id)?.status))]
    const movedWhole=new Set([...LINKS,...LOOSE].filter(l=>l.parcel_id===p.id&&!l.content_id).map(l=>l.parcel_item_id))
    const anyLeft=ITEMS.some(it=>it.parcel_id===p.id&&!movedWhole.has(it.id))
    p.status=where.includes('in_transit')?'in_transit':where.includes('packed')?'packed':where.length&&!anyLeft?'delivered':'stored'
  }
  HISTORY.sort((a,b)=>a.changed_at.localeCompare(b.changed_at))
}
