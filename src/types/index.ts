export type UserRole = 'staff' | 'admin';

export interface StaffUser {
  id: string; // UUID
  email?: string;
  username: string;
  name: string;
  role: UserRole;
  is_owner?: boolean;
  password?: string;
  is_active?: boolean;
  created_at?: string;
}

export interface CreateStaffUserInput {
  email?: string;
  username?: string;
  name: string;
  role: UserRole;
  password?: string;
}

export interface UpdateStaffUserInput {
  email?: string;
  username?: string;
  name?: string;
  role?: UserRole;
  password?: string;
  is_active?: boolean;
}

export interface Customer {
  id: string; // UUID
  code: string; // e.g. C0001
  name: string;
  phone?: string | null;
  alt_name?: string | null;
  address?: string | null;
  notes?: string | null;
  created_at: string; // ISO
}

export interface CreateCustomerInput {
  name: string;
  phone?: string | null;
  alt_name?: string | null;
  address?: string | null;
  notes?: string | null;
}

export interface UpdateCustomerInput {
  name?: string;
  phone?: string | null;
  alt_name?: string | null;
  address?: string | null;
  notes?: string | null;
}

export interface CustomerSubName {
  id: string; // UUID
  customer_id: string; // UUID
  name: string;
}

export type ParcelStatus =
  | 'stored'
  | 'packed'
  | 'in_transit'
  | 'delivered'
  | 'to_be_returned'
  | 'returned';

/**
 * One line of goods inside a package, e.g. "Shirts · 10 × 1 kg".
 * The kg per piece is optional. Item weights never have to add up to the package weight
 * (the carton, paper and tape weigh something too).
 */
export interface PackageContent {
  id: string; // UUID
  name: string;
  qty: number;
  weight_per_piece_kg: number | null; // null = not weighed
}

/**
 * An individual package item within a received parcel lot.
 * One receive input creates ONE parcel (e.g. P-0001) containing 1 or more parcel items.
 */
export interface ParcelItem {
  id: string; // UUID
  parcel_id: string; // UUID of parent parcel
  item_index: number; // 1, 2, ...
  item_name?: string; // Description of item e.g. Book, Shirt, Clothes
  sub_name_id: string | null; // null = same as customer
  name_on_parcel: string;
  qty: number; // always 1 now: one package = one carton (older data could hold more)
  weight_per_piece_kg: number; // kept equal to weight_kg for older screens
  weight_kg: number; // measured weight of the whole package
  contents?: PackageContent[]; // optional items inside the package
  reweigh_kg?: number | null; // staff re-weighed an opened package: a note only, totals keep the received weight
  length_cm: number;
  width_cm: number;
  height_cm: number;
  size_note?: string | null; // no L×W×H, a word instead (e.g. ကော်ပုံး); the sheet prints it across the size cells
  created_at: string;
}

export interface ParcelItemPhoto {
  id: string;
  url: string;
  content_id?: string | null; // item line the photo shows; null = the whole package
  thumbnail_url?: string;
  storage_path?: string;
  thumbnail_path?: string;
}

export interface PackageContentWithDetails extends PackageContent {
  stored_qty: number; // pieces of this line still in the warehouse
  locations: ParcelStatusLocation[];
}

export interface ParcelItemWithDetails extends ParcelItem {
  contents: PackageContentWithDetails[];
  contents_weight_kg: number; // sum of item lines with a known kg
  opened: boolean; // some items were taken out into a box or truck
  remaining_weight_kg: number; // package kg minus the items taken out (or the re-weighed kg)
  sub_name?: CustomerSubName | null;
  photos_count: number;
  photo_urls?: string[];
  thumbnail_urls?: string[];
  photos?: ParcelItemPhoto[];
  stored_qty: number;
  packed_qty: number;
  in_transit_qty: number;
  delivered_qty: number;
  locations?: ParcelStatusLocation[];
}

/**
 * A Parcel represents ONE received group/lot per input.
 * If 1 package was entered, it contains 1 item.
 * If multiple packages were entered under one name, they are logged in this ONE parcel.
 */
export interface Parcel {
  id: string; // UUID
  parcel_code: string; // e.g. P-0001
  customer_id: string; // UUID
  received_at: string; // date editable, time auto
  total_qty: number; // sum of all item quantities
  total_weight_kg: number; // sum of all item weights
  status: ParcelStatus; // primary calculated status: stored | packed | in_transit | delivered
  created_by: string; // UUID of user
  created_at?: string; // ISO
}

export interface ParcelPhoto {
  id: string; // UUID
  parcel_id: string; // UUID
  parcel_item_id?: string | null; // UUID of specific package item
  content_id?: string | null; // item line inside the package the photo shows; null = the whole package
  blob: Blob;
  thumbnail_blob?: Blob;
  storage_path?: string;
  thumbnail_path?: string;
  created_at: string; // ISO
}

export interface Box {
  id: string; // UUID
  box_code: string; // e.g. B-001
  status: 'active' | 'in_transit' | 'in_ygn' | 'delivered';
  courier_id?: string | null; // null until loaded on courier run
  weight_kg?: number | null; // measured box weight (optional); empty = contents weight is used
  length_cm?: number | null;
  width_cm?: number | null;
  height_cm?: number | null;
  size_note?: string | null; // a word in place of L×W×H (e.g. ကော်ပုံး)
  created_by: string; // UUID
  created_at: string; // ISO
}

export interface BoxItem {
  id: string; // UUID
  box_id: string; // UUID
  parcel_id: string; // UUID
  parcel_item_id: string; // UUID of specific parcel item
  content_id?: string | null; // null = the whole package; else one item line inside it
  qty: number; // 1 for a whole package; pieces of the item line otherwise
  created_at: string; // ISO
}

export type CourierStatus = 'draft' | 'in_transit' | 'in_ygn' | 'delivered';
/** Border town an in-transit truck reached before Yangon. Trucks come through one of them, in any order. */
export type CourierCheckpoint = 'ranong' | 'mae_sot' | 'payathonzu';
export const COURIER_CHECKPOINTS: CourierCheckpoint[] = ['ranong', 'mae_sot', 'payathonzu'];

export interface Courier {
  id: string; // UUID
  courier_code: string; // e.g. SK0001/26
  truck_no: string; // e.g. 7D-4521
  dispatch_date: string; // YYYY-MM-DD
  status: CourierStatus;
  checkpoint?: CourierCheckpoint | null; // set while in transit; kept once the truck is In YGN
  checkpoint_at?: string | null; // ISO, when it was reached
  created_by: string; // UUID
  created_at: string; // ISO
}

export interface CourierLooseItem {
  id: string; // UUID
  courier_id: string; // UUID
  parcel_id: string; // UUID
  parcel_item_id: string; // UUID
  content_id?: string | null; // null = the whole package; else one item line inside it
  qty: number; // 1 for a whole package; pieces of the item line otherwise
  created_at: string; // ISO
}

export interface StatusHistory {
  id: string; // UUID
  entity_type: 'parcel' | 'box' | 'courier' | 'customer' | 'staff';
  entity_id: string; // UUID
  from_status: string | null;
  to_status: string;
  note?: string | null;
  changed_by: string; // UUID
  changed_at: string; // ISO
  entity_label?: string | null; // code saved on delete rows (e.g. "P-0012"), so the log still names it after it is gone
}

export interface EnrichedStatusHistory extends StatusHistory {
  changed_by_name: string;
  entity_label?: string;
}

export interface DailyVolumeTrend {
  date: string; // YYYY-MM-DD
  displayDate: string; // e.g. "Nov 11"
  pieces: number;
  weightKg: number;
  lotsCount: number;
  deliveredPieces?: number;
  deliveredWeightKg?: number;
  deliveredLotsCount?: number;
  returnedPieces?: number;
  returnedWeightKg?: number;
  returnedCount?: number;
}

export interface AdminKPIData {
  intakeCount: number; // lots received
  intakePieces: number; // total pcs received in period
  intakeWeightKg: number; // total weight kg received in period
  storedParcelsCount: number;
  storedPieces: number;
  storedWeightKg: number; // packages still on the shelf + boxes in the warehouse (scale reading if weighed)
  storedBoxesCount?: number; // boxes still in the warehouse (their kg is in storedWeightKg)
  packingWeightKg?: number; // carton kg that weighed boxes (warehouse + active trucks) add on top of their items
  inTransitParcelsCount: number;
  inTransitBoxesCount: number;
  inTransitWeightKg: number;
  activeTrucksCount: number;
  deliveredParcelsCount: number;
  deliveredPieces: number;
  deliveredWeightKg: number;
  toBeReturnedCount: number;
  toBeReturnedPieces: number;
  toBeReturnedWeightKg: number;
  returnedCount: number;
  returnedPieces: number;
  returnedWeightKg: number;
  dailyTrends: DailyVolumeTrend[];
  topCustomers: {
    id: string;
    name: string;
    code: string;
    parcelsCount: number;
    piecesCount: number;
    totalWeightKg: number;
  }[];
  activeCouriers: CourierWithDetails[];
}

export interface CustomerMergeResult {
  targetCustomer: Customer;
  parcelsMovedCount: number;
  subNamesMovedCount: number;
}

/**
 * Rich join types for UI display
 */
export interface ParcelStatusLocation {
  type: 'box' | 'courier';
  id: string;
  code: string; // e.g. B-001 or SK0001
  label: string; // e.g. "B-001" or "Truck: 7D-4521"
  item_name: string; // package name on parcel
  content_name?: string; // set when only some items of the package are here
  qty: number;
  weight_kg?: number; // weight of what is at this place (package remainder or item pieces)
  status: 'packed' | 'in_transit' | 'in_ygn' | 'delivered';
}

export interface ParcelStatusBreakdown {
  stored_qty: number;
  packed_qty: number;
  in_transit_qty: number;
  delivered_qty: number;
  locations: ParcelStatusLocation[];
}

export interface ParcelWithDetails extends Parcel {
  customer?: Customer;
  created_by_name?: string;
  items: ParcelItemWithDetails[];
  photos_count: number;
  breakdown: ParcelStatusBreakdown;
}

export interface BoxItemWithParcel {
  id: string; // box_item id
  parcel_id: string;
  parcel_item_id: string;
  parcel: ParcelWithDetails;
  item: ParcelItemWithDetails;
  content?: PackageContent | null; // set when only some items of the package are in the box
  qty: number;
  weight_kg: number;
  weight_known: boolean; // false when items have no kg
}

export interface BoxPhoto {
  id: string; // UUID
  box_id: string; // UUID
  blob: Blob;
  created_at: string; // ISO
}

export interface BoxPhotoWithUrl extends BoxPhoto {
  url: string; // Object URL or signed URL
  thumbnail_url?: string;
}

export interface BoxWithDetails extends Box {
  parcels_count: number; // number of entries in the box
  total_pieces: number; // whole packages in the box
  content_pieces: number; // loose item pieces (part of a package)
  contents_weight_kg: number; // what's inside added up
  total_weight_kg: number; // measured box weight if entered, else contents weight
  courier?: Courier | null;
  items: BoxItemWithParcel[];
  photos?: BoxPhotoWithUrl[];
  photo_urls?: string[];
  thumbnail_urls?: string[];
}

export interface CourierPhoto {
  id: string; // UUID
  courier_id: string; // UUID
  blob: Blob;
  created_at: string; // ISO
}

export interface CourierPhotoWithUrl extends CourierPhoto {
  url: string; // Object URL or signed URL
  thumbnail_url?: string;
}

export interface CourierLooseItemWithParcel {
  id: string; // courier_loose_item id
  parcel_id: string;
  parcel_item_id: string;
  parcel: ParcelWithDetails;
  item: ParcelItemWithDetails;
  content?: PackageContent | null;
  qty: number;
  weight_kg: number;
  weight_known: boolean;
}

export interface CourierWithDetails extends Courier {
  boxes: BoxWithDetails[];
  loose_items: CourierLooseItemWithParcel[];
  total_boxes_count: number;
  total_pieces_count: number;
  total_weight_kg: number; // boxes at their scale reading when weighed (carton included), else items' kg, + loose packages
  photos?: CourierPhotoWithUrl[];
  photo_urls?: string[];
  thumbnail_urls?: string[];
}
