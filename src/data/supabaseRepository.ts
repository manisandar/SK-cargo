import {
  IRepository,
  CreateParcelInput,
  CreatePackageItemInput,
  ParcelFilters,
  PaginatedResult,
  PaginatedParcelsResult,
  ParcelTabCounts,
  BoxFilters,
  CourierFilters,
  PaginatedCouriersResult,
  CourierTabCounts,
  CustomerFilters,
  CustomerWithStats,
} from './repository';
import {
  Customer,
  CreateCustomerInput,
  UpdateCustomerInput,
  CustomerSubName,
  Parcel,
  ParcelItem,
  ParcelItemPhoto,
  ParcelItemWithDetails,
  ParcelWithDetails,
  ParcelPhoto,
  Box,
  BoxWithDetails,
  BoxItemWithParcel,
  BoxPhotoWithUrl,
  Courier,
  CourierWithDetails,
  CourierLooseItemWithParcel,
  CourierPhotoWithUrl,
  StatusHistory,
  ParcelStatus,
  CourierStatus,
  StaffUser,
  CreateStaffUserInput,
  UpdateStaffUserInput,
  EnrichedStatusHistory,
  AdminKPIData,
  CustomerMergeResult,
  ParcelStatusBreakdown,
  ParcelStatusLocation,
  DailyVolumeTrend,
} from '../types';
import { getSupabaseClient } from './supabaseClient';
import { formatLocalDate, getTodayIsoDate } from '../utils/date';
import { generateThumbnail } from '../utils/imageCompression';
import {
  CacheResourcePrefix,
  clearAllClientCaches,
  dataQueryCache,
  getAdminKpiCacheKey,
  getBoxesPageCacheKey,
  getCouriersPageCacheKey,
  getCustomersPageCacheKey,
  getParcelsPageCacheKey,
  signedUrlCache,
} from '../utils/inMemoryCache';

const STORAGE_BUCKET = 'parcel-photos';
const OWNER_EMAIL = 'yethiha@skcargo.com';
const SIGNED_URL_EXPIRY_SEC = 3600; // 1 hour expiry (reused in memory for 50 min)
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB hard guard (client compresses to <= 250 KB)
const MAX_PHOTOS_PER_PARCEL = 12;

// Explicit column projections — NEVER use select('*')
const COLS = {
  STAFF: 'id, email, username, name, role, is_owner, is_active, created_at',
  CUSTOMER: 'id, code, name, phone, alt_name, address, notes, created_at',
  SUB_NAME: 'id, customer_id, name',
  PARCEL: 'id, parcel_code, customer_id, received_at, total_qty, total_weight_kg, status, created_by, created_at',
  PARCEL_ITEM:
    'id, parcel_id, item_index, item_name, sub_name_id, name_on_parcel, qty, weight_per_piece_kg, weight_kg, length_cm, width_cm, height_cm, created_at',
  PARCEL_PHOTO: 'id, parcel_id, parcel_item_id, storage_path, thumbnail_path, created_at',
  BOX: 'id, box_code, status, courier_id, created_by, created_at',
  BOX_ITEM: 'id, box_id, parcel_id, parcel_item_id, qty, created_at',
  BOX_PHOTO: 'id, box_id, storage_path, thumbnail_path, created_at',
  COURIER: 'id, courier_code, truck_no, dispatch_date, status, created_by, created_at',
  COURIER_LOOSE: 'id, courier_id, parcel_id, parcel_item_id, qty, created_at',
  COURIER_PHOTO: 'id, courier_id, storage_path, thumbnail_path, created_at',
  HISTORY: 'id, entity_type, entity_id, from_status, to_status, note, changed_by, changed_at',
} as const;

// Single-request PostgREST nested selects (explicit columns + disambiguated FK names, zero select('*'))
const SELECT_PARCEL_BASE = [
  COLS.PARCEL,
  `customer:customers!parcels_customer_id_fkey(${COLS.CUSTOMER})`,
  `parcel_items:parcel_items!parcel_items_parcel_id_fkey(${COLS.PARCEL_ITEM},sub_name:customer_sub_names!parcel_items_sub_name_id_fkey(${COLS.SUB_NAME}))`,
  `box_items:box_items!box_items_parcel_id_fkey(${COLS.BOX_ITEM},box:boxes!box_items_box_id_fkey(${COLS.BOX},courier:couriers!boxes_courier_id_fkey(${COLS.COURIER})))`,
  `courier_loose_items:courier_loose_items!courier_loose_items_parcel_id_fkey(${COLS.COURIER_LOOSE},courier:couriers!courier_loose_items_courier_id_fkey(${COLS.COURIER}))`,
].join(',');

const SELECT_PARCEL_WITH_PHOTOS = [
  SELECT_PARCEL_BASE,
  `parcel_photos:parcel_photos!parcel_photos_parcel_id_fkey(${COLS.PARCEL_PHOTO})`,
].join(',');

const SELECT_PARCEL_STATUS_SYNC = [
  'id,status,total_qty',
  'box_items:box_items!box_items_parcel_id_fkey(qty,box:boxes!box_items_box_id_fkey(status,courier:couriers!boxes_courier_id_fkey(status)))',
  'courier_loose_items:courier_loose_items!courier_loose_items_parcel_id_fkey(qty,courier:couriers!courier_loose_items_courier_id_fkey(status))',
].join(',');

const SELECT_BOX_ITEM_BASE = [
  COLS.BOX_ITEM,
  `parcel:parcels!box_items_parcel_id_fkey(${COLS.PARCEL},customer:customers!parcels_customer_id_fkey(${COLS.CUSTOMER}))`,
  `item:parcel_items!box_items_parcel_item_id_fkey(${COLS.PARCEL_ITEM},sub_name:customer_sub_names!parcel_items_sub_name_id_fkey(${COLS.SUB_NAME}))`,
].join(',');

const SELECT_BOX_ITEM_WITH_PHOTOS = [
  COLS.BOX_ITEM,
  `parcel:parcels!box_items_parcel_id_fkey(${COLS.PARCEL},customer:customers!parcels_customer_id_fkey(${COLS.CUSTOMER}))`,
  `item:parcel_items!box_items_parcel_item_id_fkey(${COLS.PARCEL_ITEM},sub_name:customer_sub_names!parcel_items_sub_name_id_fkey(${COLS.SUB_NAME}),parcel_photos:parcel_photos!parcel_photos_parcel_item_id_fkey(${COLS.PARCEL_PHOTO}))`,
].join(',');

const SELECT_BOX_WITH_PHOTOS = [
  COLS.BOX,
  `courier:couriers!boxes_courier_id_fkey(${COLS.COURIER})`,
  `box_photos:box_photos!box_photos_box_id_fkey(${COLS.BOX_PHOTO})`,
  `box_items:box_items!box_items_box_id_fkey(${SELECT_BOX_ITEM_WITH_PHOTOS})`,
].join(',');

const SELECT_LOOSE_ITEM_BASE = [
  COLS.COURIER_LOOSE,
  `parcel:parcels!courier_loose_items_parcel_id_fkey(${COLS.PARCEL},customer:customers!parcels_customer_id_fkey(${COLS.CUSTOMER}))`,
  `item:parcel_items!courier_loose_items_parcel_item_id_fkey(${COLS.PARCEL_ITEM},sub_name:customer_sub_names!parcel_items_sub_name_id_fkey(${COLS.SUB_NAME}))`,
].join(',');

const SELECT_LOOSE_ITEM_WITH_PHOTOS = [
  COLS.COURIER_LOOSE,
  `parcel:parcels!courier_loose_items_parcel_id_fkey(${COLS.PARCEL},customer:customers!parcels_customer_id_fkey(${COLS.CUSTOMER}))`,
  `item:parcel_items!courier_loose_items_parcel_item_id_fkey(${COLS.PARCEL_ITEM},sub_name:customer_sub_names!parcel_items_sub_name_id_fkey(${COLS.SUB_NAME}),parcel_photos:parcel_photos!parcel_photos_parcel_item_id_fkey(${COLS.PARCEL_PHOTO}))`,
].join(',');

const SELECT_COURIER_BASE = [
  COLS.COURIER,
  `boxes:boxes!boxes_courier_id_fkey(${COLS.BOX},box_items:box_items!box_items_box_id_fkey(${SELECT_BOX_ITEM_BASE}))`,
  `courier_loose_items:courier_loose_items!courier_loose_items_courier_id_fkey(${SELECT_LOOSE_ITEM_BASE})`,
].join(',');

const SELECT_COURIER_WITH_PHOTOS = [
  COLS.COURIER,
  `courier_photos:courier_photos!courier_photos_courier_id_fkey(${COLS.COURIER_PHOTO})`,
  `boxes:boxes!boxes_courier_id_fkey(${COLS.BOX},box_photos:box_photos!box_photos_box_id_fkey(${COLS.BOX_PHOTO}),box_items:box_items!box_items_box_id_fkey(${SELECT_BOX_ITEM_WITH_PHOTOS}))`,
  `courier_loose_items:courier_loose_items!courier_loose_items_courier_id_fkey(${SELECT_LOOSE_ITEM_WITH_PHOTOS})`,
].join(',');

type PhotoSignMode = 'none' | 'thumbnail' | 'full';

interface RawPhotoRow {
  id: string;
  parcel_id?: string;
  parcel_item_id?: string | null;
  box_id?: string;
  courier_id?: string;
  storage_path: string;
  thumbnail_path?: string | null;
  created_at: string;
}

interface RawNestedParcelItem extends ParcelItem {
  sub_name?: CustomerSubName | CustomerSubName[] | null;
  parcel_photos?: RawPhotoRow[] | null;
}

interface RawNestedBoxItem {
  id: string;
  box_id: string;
  parcel_id: string;
  parcel_item_id: string;
  qty: number;
  created_at: string;
  box?: (Box & { courier?: Courier | Courier[] | null }) | Array<Box & { courier?: Courier | Courier[] | null }> | null;
  parcel?: (Parcel & { customer?: Customer | Customer[] | null }) | Array<Parcel & { customer?: Customer | Customer[] | null }> | null;
  item?: RawNestedParcelItem | RawNestedParcelItem[] | null;
}

interface RawNestedLooseItem {
  id: string;
  courier_id: string;
  parcel_id: string;
  parcel_item_id: string;
  qty: number;
  created_at: string;
  courier?: Courier | Courier[] | null;
  parcel?: (Parcel & { customer?: Customer | Customer[] | null }) | Array<Parcel & { customer?: Customer | Customer[] | null }> | null;
  item?: RawNestedParcelItem | RawNestedParcelItem[] | null;
}

interface RawNestedParcel extends Parcel {
  customer?: Customer | Customer[] | null;
  parcel_items?: RawNestedParcelItem[] | null;
  parcel_photos?: RawPhotoRow[] | null;
  box_items?: RawNestedBoxItem[] | null;
  courier_loose_items?: RawNestedLooseItem[] | null;
}

interface RawNestedBox extends Box {
  courier?: Courier | Courier[] | null;
  box_photos?: RawPhotoRow[] | null;
  box_items?: RawNestedBoxItem[] | null;
}

interface RawNestedCourier extends Courier {
  courier_photos?: RawPhotoRow[] | null;
  boxes?: RawNestedBox[] | null;
  courier_loose_items?: RawNestedLooseItem[] | null;
}

function unwrapOne<T>(val: T | T[] | null | undefined): T | null {
  if (val == null) return null;
  return Array.isArray(val) ? (val[0] ?? null) : val;
}

function asArray<T>(val: T[] | null | undefined): T[] {
  return Array.isArray(val) ? val : [];
}

function collectPhotoPaths(photos: RawPhotoRow[], photoMode: PhotoSignMode, out: string[]): void {
  if (photoMode === 'none') return;
  if (photoMode === 'thumbnail') {
    for (const ph of photos) {
      if (ph.thumbnail_path || ph.storage_path) out.push(ph.thumbnail_path || ph.storage_path);
    }
  } else {
    for (const ph of photos) {
      if (ph.storage_path) out.push(ph.storage_path);
      if (ph.thumbnail_path) out.push(ph.thumbnail_path);
    }
  }
}

function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function getExtensionFromMime(mime: string): string {
  const lower = (mime || '').toLowerCase();
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('png')) return 'png';
  return 'jpg';
}

export class SupabaseRepository implements IRepository {
  private get sb() {
    return getSupabaseClient();
  }

  private enrichUser(user: StaffUser): StaffUser {
    const isOwner = Boolean(user.is_owner || user.email?.toLowerCase() === OWNER_EMAIL);
    return {
      ...user,
      is_owner: isOwner,
    };
  }

  private markResourcesStale(resources: CacheResourcePrefix[]): void {
    dataQueryCache.markStale(resources);
  }

  // --------------------------------------------------------------------------
  // Private Storage Helpers (Batch Signed URLs + 50-min In-Memory Cache)
  // --------------------------------------------------------------------------
  private async signPathsBatch(paths: string[]): Promise<Map<string, string>> {
    const uniquePaths = Array.from(new Set(paths.filter(Boolean)));
    if (uniquePaths.length === 0) return new Map();

    const { cached, missing } = signedUrlCache.getBatchStatus(uniquePaths);
    if (missing.length === 0) {
      return cached;
    }

    const { data, error } = await this.sb.storage
      .from(STORAGE_BUCKET)
      .createSignedUrls(missing, SIGNED_URL_EXPIRY_SEC);

    if (error) {
      console.error('Failed to batch sign storage URLs:', error.message);
      return cached;
    }

    const newlySigned: Array<{ path: string; signedUrl: string }> = [];
    for (const item of data || []) {
      if (item.path && item.signedUrl) {
        cached.set(item.path, item.signedUrl);
        newlySigned.push({ path: item.path, signedUrl: item.signedUrl });
      }
    }

    if (newlySigned.length > 0) {
      signedUrlCache.setBatch(newlySigned);
    }

    return cached;
  }

  private async uploadPhotoWithThumbnail(
    folder: string,
    blob: Blob
  ): Promise<{ storage_path: string; thumbnail_path: string | null }> {
    if (blob.size > MAX_UPLOAD_BYTES) {
      throw new Error('Photo exceeds the 2 MB size limit even after compression. Please retake or choose a smaller image.');
    }

    const contentType = blob.type || 'image/webp';
    const ext = getExtensionFromMime(contentType);
    const fileId = crypto.randomUUID();
    const storagePath = `${folder}/${fileId}.${ext}`;

    const { error: uploadErr } = await this.sb.storage
      .from(STORAGE_BUCKET)
      .upload(storagePath, blob, {
        cacheControl: '31536000',
        upsert: false,
        contentType,
      });

    if (uploadErr) {
      throw new Error(`Failed to upload photo: ${uploadErr.message}`);
    }

    let thumbnailPath: string | null = null;
    try {
      const thumbBlob = await generateThumbnail(blob);
      const thumbType = thumbBlob.type || contentType;
      const thumbExt = getExtensionFromMime(thumbType);
      const candidateThumbPath = `${folder}/thumbs/${fileId}.${thumbExt}`;
      const { error: thumbErr } = await this.sb.storage
        .from(STORAGE_BUCKET)
        .upload(candidateThumbPath, thumbBlob, {
          cacheControl: '31536000',
          upsert: false,
          contentType: thumbType,
        });
      if (!thumbErr) {
        thumbnailPath = candidateThumbPath;
      }
    } catch {
      // Non-fatal: list views fall back to storage_path if thumbnail generation fails
      thumbnailPath = null;
    }

    return { storage_path: storagePath, thumbnail_path: thumbnailPath };
  }

  private async removeStoragePaths(paths: Array<string | null | undefined>): Promise<void> {
    const clean = Array.from(new Set(paths.filter((p): p is string => Boolean(p && p.trim()))));
    if (clean.length === 0) return;
    const { error } = await this.sb.storage.from(STORAGE_BUCKET).remove(clean);
    if (error) {
      console.error('Failed to remove storage objects:', error.message);
    }
  }

  // --------------------------------------------------------------------------
  // Auth & Staff Management
  // --------------------------------------------------------------------------
  async getCurrentUser(): Promise<StaffUser | null> {
    const { data: sessionData } = await this.sb.auth.getSession();
    const authUser = sessionData?.session?.user;
    if (!authUser) return null;

    const { data, error } = await this.sb
      .from('staff_users')
      .select(COLS.STAFF)
      .eq('id', authUser.id)
      .maybeSingle();

    if (error || !data) return null;
    if (data.is_active === false) {
      await this.logout();
      return null;
    }
    return this.enrichUser(data as StaffUser);
  }

  async login(identifier: string, password?: string): Promise<StaffUser> {
    const cleanEmail = identifier.trim().toLowerCase();
    if (!cleanEmail || !password) {
      throw new Error('Email and password are required.');
    }

    clearAllClientCaches();

    const { data: authData, error: authError } = await this.sb.auth.signInWithPassword({
      email: cleanEmail,
      password,
    });

    if (authError || !authData.user) {
      throw new Error('Invalid email address or password');
    }

    const { data: profile, error: profileErr } = await this.sb
      .from('staff_users')
      .select(COLS.STAFF)
      .eq('id', authData.user.id)
      .maybeSingle();

    if (profileErr || !profile) {
      await this.sb.auth.signOut();
      throw new Error('Staff profile not found. Please contact the System Owner.');
    }

    if (profile.is_active === false) {
      await this.sb.auth.signOut();
      throw new Error('This account has been deactivated. Please contact an administrator.');
    }

    return this.enrichUser(profile as StaffUser);
  }

  async logout(): Promise<void> {
    clearAllClientCaches();
    await this.sb.auth.signOut();
  }

  async getStaffUsers(): Promise<StaffUser[]> {
    const current = await this.getCurrentUser();
    const { data, error } = await this.sb
      .from('staff_users')
      .select(COLS.STAFF)
      .order('created_at', { ascending: true });

    if (error) throw new Error(error.message);
    const enriched = ((data || []) as StaffUser[]).map((u) => this.enrichUser(u));

    if (current && !current.is_owner) {
      return enriched.filter((u) => !u.is_owner);
    }
    return enriched;
  }

  async createStaffUser(input: CreateStaffUserInput): Promise<StaffUser> {
    const { data, error } = await this.sb.functions.invoke('manage-staff', {
      body: {
        action: 'create',
        email: input.email,
        username: input.username,
        name: input.name,
        role: input.role,
        password: input.password,
      },
    });

    if (error || data?.error) {
      const msg = data?.error || error?.message || 'Failed to create staff account. Ensure the manage-staff Edge Function is deployed.';
      throw new Error(msg);
    }

    this.markResourcesStale(['staff']);
    return this.enrichUser(data.user as StaffUser);
  }

  async updateStaffUser(id: string, input: UpdateStaffUserInput): Promise<StaffUser> {
    const { data, error } = await this.sb.functions.invoke('manage-staff', {
      body: {
        action: 'update',
        id,
        email: input.email,
        username: input.username,
        name: input.name,
        role: input.role,
        password: input.password,
        is_active: input.is_active,
      },
    });

    if (error || data?.error) {
      // Fallback for non-password/non-email profile updates if Edge Function isn't deployed yet
      const needsAuthChange = Boolean(input.password && input.password.trim());
      if (!needsAuthChange) {
        const updates: Record<string, unknown> = {};
        if (input.name) updates.name = input.name.trim();
        if (input.role) updates.role = input.role;
        if (typeof input.is_active === 'boolean') updates.is_active = input.is_active;

        const { data: fallbackData, error: fallbackErr } = await this.sb
          .from('staff_users')
          .update(updates)
          .eq('id', id)
          .select(COLS.STAFF)
          .single();

        if (!fallbackErr && fallbackData) {
          this.markResourcesStale(['staff']);
          return this.enrichUser(fallbackData as StaffUser);
        }
      }
      throw new Error(data?.error || error?.message || 'Failed to update staff account.');
    }

    this.markResourcesStale(['staff']);
    return this.enrichUser(data.user as StaffUser);
  }

  async deleteStaffUser(id: string): Promise<void> {
    const { data, error } = await this.sb.functions.invoke('manage-staff', {
      body: { action: 'delete', id },
    });

    if (error || data?.error) {
      throw new Error(data?.error || error?.message || 'Failed to delete staff account.');
    }
    this.markResourcesStale(['staff']);
  }

  // --------------------------------------------------------------------------
  // Customers
  // --------------------------------------------------------------------------
  async getCustomers(): Promise<Customer[]> {
    const cacheKey = 'customers:all';
    const cached = dataQueryCache.get<Customer[]>(cacheKey);
    if (cached) return cached;

    return dataQueryCache.dedupe(cacheKey, async () => {
      const { data, error } = await this.sb
        .from('customers')
        .select(COLS.CUSTOMER)
        .order('created_at', { ascending: false });

      if (error) throw new Error(error.message);
      return (data || []) as Customer[];
    });
  }

  async getCustomersPaginated(filters?: CustomerFilters): Promise<PaginatedResult<CustomerWithStats>> {
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 15;
    const offset = filters?.offset && filters.offset > 0 ? filters.offset : 0;
    const sort = filters?.sort || 'shipments';
    const q = filters?.query?.trim().toLowerCase() || '';

    const cacheKey = getCustomersPageCacheKey({ query: q, sort, limit, offset });
    const cached = dataQueryCache.get<PaginatedResult<CustomerWithStats>>(cacheKey);
    if (cached) return cached;

    return dataQueryCache.dedupe(cacheKey, async () => {
      // Lightweight query: select only customer columns + (customer_id, total_weight_kg) from parcels
      const [{ data: custRows, error: cErr }, { data: parcelStats, error: pErr }] = await Promise.all([
        this.sb.from('customers').select(COLS.CUSTOMER),
        this.sb.from('parcels').select('customer_id, total_weight_kg'),
      ]);

      if (cErr) throw new Error(cErr.message);
      if (pErr) throw new Error(pErr.message);

      const statsMap = new Map<string, { count: number; weight: number }>();
      for (const row of parcelStats || []) {
        const cid = row.customer_id as string;
        const w = toNum(row.total_weight_kg);
        const prev = statsMap.get(cid);
        if (prev) {
          prev.count += 1;
          prev.weight += w;
        } else {
          statsMap.set(cid, { count: 1, weight: w });
        }
      }

      let list: CustomerWithStats[] = ((custRows || []) as Customer[]).map((c) => {
        const st = statsMap.get(c.id);
        return {
          ...c,
          shipment_count: st?.count || 0,
          total_weight_kg: Number((st?.weight || 0).toFixed(2)),
        };
      });

      if (q) {
        list = list.filter(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            c.code.toLowerCase().includes(q) ||
            (c.phone && c.phone.toLowerCase().includes(q)) ||
            (c.address && c.address.toLowerCase().includes(q))
        );
      }

      list.sort((a, b) => {
        if (sort === 'shipments') {
          if (b.shipment_count !== a.shipment_count) return b.shipment_count - a.shipment_count;
          if (b.total_weight_kg !== a.total_weight_kg) return b.total_weight_kg - a.total_weight_kg;
          return a.name.localeCompare(b.name);
        }
        if (sort === 'weight') {
          if (b.total_weight_kg !== a.total_weight_kg) return b.total_weight_kg - a.total_weight_kg;
          if (b.shipment_count !== a.shipment_count) return b.shipment_count - a.shipment_count;
          return a.name.localeCompare(b.name);
        }
        return a.name.localeCompare(b.name);
      });

      const total = list.length;
      const items = list.slice(offset, offset + limit);
      return {
        items,
        total,
        hasMore: offset + items.length < total,
      };
    });
  }

  async getCustomerById(id: string): Promise<Customer | null> {
    const { data, error } = await this.sb
      .from('customers')
      .select(COLS.CUSTOMER)
      .eq('id', id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    return (data as Customer) || null;
  }

  async findSimilarCustomers(query: string): Promise<Customer[]> {
    const cleaned = query.trim().toLowerCase().replace(/\s+/g, ' ');
    if (cleaned.length < 2) return [];

    const { data, error } = await this.sb
      .from('customers')
      .select(COLS.CUSTOMER)
      .ilike('name', cleaned)
      .limit(10);

    if (error) throw new Error(error.message);
    return ((data || []) as Customer[]).filter(
      (c) => c.name.trim().toLowerCase().replace(/\s+/g, ' ') === cleaned
    );
  }

  async createCustomer(data: CreateCustomerInput): Promise<Customer> {
    const code = await this.getNextCustomerCode();
    const { data: created, error } = await this.sb
      .from('customers')
      .insert({
        code,
        name: data.name.trim(),
        phone: data.phone?.trim() || null,
        alt_name: data.alt_name?.trim() || null,
        address: data.address?.trim() || null,
        notes: data.notes?.trim() || null,
      })
      .select(COLS.CUSTOMER)
      .single();

    if (error) throw new Error(error.message);
    this.markResourcesStale(['customers']);
    return created as Customer;
  }

  async updateCustomer(id: string, data: UpdateCustomerInput): Promise<Customer> {
    const updates: Record<string, unknown> = {};
    if (data.name !== undefined) updates.name = data.name.trim();
    if (data.phone !== undefined) updates.phone = data.phone ? data.phone.trim() : null;
    if (data.alt_name !== undefined) updates.alt_name = data.alt_name ? data.alt_name.trim() : null;
    if (data.address !== undefined) updates.address = data.address ? data.address.trim() : null;
    if (data.notes !== undefined) updates.notes = data.notes ? data.notes.trim() : null;

    const { data: updated, error } = await this.sb
      .from('customers')
      .update(updates)
      .eq('id', id)
      .select(COLS.CUSTOMER)
      .single();

    if (error) throw new Error(error.message);
    this.markResourcesStale(['customers', 'parcels', 'boxes', 'couriers', 'kpi']);
    return updated as Customer;
  }

  async deleteCustomer(id: string): Promise<void> {
    const { count, error: cntErr } = await this.sb
      .from('parcels')
      .select('id', { count: 'exact', head: true })
      .eq('customer_id', id);

    if (cntErr) throw new Error(cntErr.message);
    if ((count ?? 0) > 0) {
      throw new Error('Cannot delete customer who still has recorded parcels.');
    }

    const { error } = await this.sb.from('customers').delete().eq('id', id);
    if (error) throw new Error(error.message);
    this.markResourcesStale(['customers', 'kpi']);
  }

  async getNextCustomerCode(): Promise<string> {
    const { data, error } = await this.sb
      .from('customers')
      .select('code')
      .order('code', { ascending: false })
      .limit(25);

    if (error) throw new Error(error.message);
    let max = 0;
    for (const row of data || []) {
      const m = String(row.code || '').match(/C(\d+)/i);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > max) max = n;
      }
    }
    return `C${String(max + 1).padStart(4, '0')}`;
  }

  async mergeCustomers(
    sourceCustomerId: string,
    targetCustomerId: string,
    userId: string
  ): Promise<CustomerMergeResult> {
    if (sourceCustomerId === targetCustomerId) {
      throw new Error('Source and target customers must be different.');
    }

    const [source, target] = await Promise.all([
      this.getCustomerById(sourceCustomerId),
      this.getCustomerById(targetCustomerId),
    ]);
    if (!source || !target) throw new Error('Customer not found.');

    const { data: movedParcels, error: mpErr } = await this.sb
      .from('parcels')
      .update({ customer_id: targetCustomerId })
      .eq('customer_id', sourceCustomerId)
      .select('id');
    if (mpErr) throw new Error(mpErr.message);

    const { data: movedSubs, error: msErr } = await this.sb
      .from('customer_sub_names')
      .update({ customer_id: targetCustomerId })
      .eq('customer_id', sourceCustomerId)
      .select('id');
    if (msErr) throw new Error(msErr.message);

    await this.sb.from('customers').delete().eq('id', sourceCustomerId);

    await this.logStatusChange({
      entity_type: 'customer',
      entity_id: targetCustomerId,
      from_status: null,
      to_status: 'merged',
      note: `Merged customer ${source.name} (${source.code}) into ${target.name} (${target.code})`,
      changed_by: userId,
    });

    this.markResourcesStale(['customers', 'parcels', 'boxes', 'couriers', 'kpi']);
    return {
      targetCustomer: target,
      parcelsMovedCount: (movedParcels || []).length,
      subNamesMovedCount: (movedSubs || []).length,
    };
  }

  // --------------------------------------------------------------------------
  // Customer Sub Names
  // --------------------------------------------------------------------------
  async getSubNamesByCustomerId(customerId: string): Promise<CustomerSubName[]> {
    const { data, error } = await this.sb
      .from('customer_sub_names')
      .select(COLS.SUB_NAME)
      .eq('customer_id', customerId);

    if (error) throw new Error(error.message);
    return (data || []) as CustomerSubName[];
  }

  async createSubName(customerId: string, name: string): Promise<CustomerSubName> {
    const trimmed = name.trim();
    const existing = await this.getSubNamesByCustomerId(customerId);
    const match = existing.find((s) => s.name.toLowerCase() === trimmed.toLowerCase());
    if (match) return match;

    const { data, error } = await this.sb
      .from('customer_sub_names')
      .insert({ customer_id: customerId, name: trimmed })
      .select(COLS.SUB_NAME)
      .single();

    if (error) throw new Error(error.message);
    return data as CustomerSubName;
  }

  // --------------------------------------------------------------------------
  // Single-Request PostgREST Nested Parcel Mapper (Zero N+1, 1 Batch Sign)
  // --------------------------------------------------------------------------
  private mapNestedParcelSync(
    raw: RawNestedParcel,
    photoMode: PhotoSignMode,
    signedMap: Map<string, string>
  ): ParcelWithDetails {
    const p: Parcel = {
      id: raw.id,
      parcel_code: raw.parcel_code,
      customer_id: raw.customer_id,
      received_at: raw.received_at,
      total_qty: toNum(raw.total_qty),
      total_weight_kg: toNum(raw.total_weight_kg),
      status: raw.status,
      created_by: raw.created_by,
      created_at: raw.created_at,
    };

    const customer = unwrapOne(raw.customer) || undefined;
    const pItems = asArray(raw.parcel_items)
      .map((row) => ({
        ...row,
        qty: toNum(row.qty),
        weight_per_piece_kg: toNum(row.weight_per_piece_kg),
        weight_kg: toNum(row.weight_kg),
        length_cm: toNum(row.length_cm),
        width_cm: toNum(row.width_cm),
        height_cm: toNum(row.height_cm),
      }))
      .sort((a, b) => (a.item_index || 0) - (b.item_index || 0));

    const pPhotos = asArray(raw.parcel_photos);
    const pBoxItems = asArray(raw.box_items);
    const pLooseItems = asArray(raw.courier_loose_items);

    const enrichedItems: ParcelItemWithDetails[] = [];
    const locations: ParcelStatusLocation[] = [];

    let totalStored = 0;
    let totalPacked = 0;
    let totalInTransit = 0;
    let totalDelivered = 0;

    for (const it of pItems) {
      const subName = unwrapOne(it.sub_name);
      const itemPhotos = pPhotos.filter((ph) => ph.parcel_item_id === it.id);

      const photoObjects: ParcelItemPhoto[] =
        photoMode === 'none'
          ? []
          : itemPhotos.map((ph) => {
              const thumbKey = ph.thumbnail_path || ph.storage_path;
              const thumbUrl = signedMap.get(thumbKey) || '';
              const fullUrl = photoMode === 'full' ? signedMap.get(ph.storage_path) || thumbUrl : thumbUrl;
              return {
                id: ph.id,
                url: fullUrl,
                thumbnail_url: thumbUrl,
                storage_path: ph.storage_path,
                thumbnail_path: ph.thumbnail_path || undefined,
              };
            });

      const itemBoxRows = pBoxItems.filter((bi) => !bi.parcel_item_id || bi.parcel_item_id === it.id);
      const itemLooseRows = pLooseItems.filter((li) => !li.parcel_item_id || li.parcel_item_id === it.id);

      let itemPacked = 0;
      let itemInTransit = 0;
      let itemDelivered = 0;
      const itemLocations: ParcelStatusLocation[] = [];

      for (const bi of itemBoxRows) {
        const box = unwrapOne(bi.box);
        if (!box) continue;
        const qty = toNum(bi.qty);
        let status: 'packed' | 'in_transit' | 'delivered' = 'packed';
        let courierLabel = '';

        const courier = unwrapOne(box.courier);
        if (courier) {
          courierLabel = ` • Truck: ${courier.truck_no}`;
          if (courier.status === 'in_transit') status = 'in_transit';
          else if (courier.status === 'delivered') status = 'delivered';
        } else if (box.status === 'in_transit') {
          status = 'in_transit';
        } else if (box.status === 'delivered') {
          status = 'delivered';
        }

        if (status === 'packed') itemPacked += qty;
        else if (status === 'in_transit') itemInTransit += qty;
        else if (status === 'delivered') itemDelivered += qty;

        const loc: ParcelStatusLocation = {
          type: 'box',
          id: box.id,
          code: box.box_code,
          label: `${box.box_code}${courierLabel}`,
          item_name: it.item_name || it.name_on_parcel,
          qty,
          status,
        };
        locations.push(loc);
        itemLocations.push(loc);
      }

      for (const li of itemLooseRows) {
        const courier = unwrapOne(li.courier);
        if (!courier) continue;
        const qty = toNum(li.qty);
        let status: 'packed' | 'in_transit' | 'delivered' = 'packed';
        if (courier.status === 'in_transit') status = 'in_transit';
        else if (courier.status === 'delivered') status = 'delivered';

        if (status === 'packed') itemPacked += qty;
        else if (status === 'in_transit') itemInTransit += qty;
        else if (status === 'delivered') itemDelivered += qty;

        const loc: ParcelStatusLocation = {
          type: 'courier',
          id: courier.id,
          code: courier.courier_code,
          label: `Truck: ${courier.truck_no}`,
          item_name: it.item_name || it.name_on_parcel,
          qty,
          status,
        };
        locations.push(loc);
        itemLocations.push(loc);
      }

      const isReturned = p.status === 'to_be_returned' || p.status === 'returned';
      const itemStored = isReturned
        ? 0
        : Math.max(0, (it.qty || 1) - (itemPacked + itemInTransit + itemDelivered));

      totalStored += itemStored;
      totalPacked += itemPacked;
      totalInTransit += itemInTransit;
      totalDelivered += itemDelivered;

      enrichedItems.push({
        id: it.id,
        parcel_id: it.parcel_id,
        item_index: it.item_index,
        item_name: it.item_name || '',
        sub_name_id: it.sub_name_id,
        name_on_parcel: it.name_on_parcel,
        qty: it.qty,
        weight_per_piece_kg: it.weight_per_piece_kg,
        weight_kg: it.weight_kg,
        length_cm: it.length_cm,
        width_cm: it.width_cm,
        height_cm: it.height_cm,
        created_at: it.created_at,
        sub_name: subName,
        photos_count: itemPhotos.length,
        photo_urls: photoObjects.map((po) => po.url),
        thumbnail_urls: photoObjects.map((po) => po.thumbnail_url || po.url),
        photos: photoObjects,
        stored_qty: itemStored,
        packed_qty: itemPacked,
        in_transit_qty: itemInTransit,
        delivered_qty: itemDelivered,
        locations: itemLocations,
      });
    }

    const calculatedTotalQty = p.total_qty ?? pItems.reduce((s, it) => s + (it.qty || 0), 0);
    const calculatedTotalWeight = p.total_weight_kg ?? pItems.reduce((s, it) => s + (it.weight_kg || 0), 0);

    const breakdown: ParcelStatusBreakdown = {
      stored_qty: totalStored,
      packed_qty: totalPacked,
      in_transit_qty: totalInTransit,
      delivered_qty: totalDelivered,
      locations,
    };

    let primaryStatus: ParcelStatus = p.status || 'stored';
    if (p.status === 'to_be_returned' || p.status === 'returned') {
      primaryStatus = p.status;
    } else if (breakdown.delivered_qty === calculatedTotalQty && calculatedTotalQty > 0) {
      primaryStatus = 'delivered';
    } else if (breakdown.in_transit_qty > 0) {
      primaryStatus = 'in_transit';
    } else if (breakdown.packed_qty > 0) {
      primaryStatus = 'packed';
    } else {
      primaryStatus = 'stored';
    }

    return {
      ...p,
      total_qty: calculatedTotalQty,
      total_weight_kg: Number(calculatedTotalWeight.toFixed(2)),
      status: primaryStatus,
      customer,
      items: enrichedItems,
      photos_count: pPhotos.length,
      breakdown,
    };
  }

  private async hydrateNestedParcels(
    rows: RawNestedParcel[],
    photoMode: PhotoSignMode
  ): Promise<ParcelWithDetails[]> {
    if (rows.length === 0) return [];
    const pathsToSign: string[] = [];
    if (photoMode !== 'none') {
      for (const row of rows) {
        collectPhotoPaths(asArray(row.parcel_photos), photoMode, pathsToSign);
      }
    }
    const signedMap =
      pathsToSign.length > 0 ? await this.signPathsBatch(pathsToSign) : new Map<string, string>();
    return rows.map((r) => this.mapNestedParcelSync(r, photoMode, signedMap));
  }

  // --------------------------------------------------------------------------
  // Parcels
  // --------------------------------------------------------------------------
  async getParcels(filters?: ParcelFilters): Promise<ParcelWithDetails[]> {
    const res = await this.getParcelsPaginated({
      ...filters,
      limit: filters?.limit ?? 1000,
      offset: filters?.offset ?? 0,
    });
    return res.items;
  }

  async getParcelsPaginated(filters?: ParcelFilters): Promise<PaginatedParcelsResult> {
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 15;
    const offset = filters?.offset && filters.offset > 0 ? filters.offset : 0;
    const q = filters?.query?.trim().toLowerCase() || '';
    const date = filters?.date || 'all';
    const status = filters?.status;
    const customerId = filters?.customerId;

    const cacheKey = getParcelsPageCacheKey({ customerId, date, status, query: q, limit, offset });
    const cached = dataQueryCache.get<PaginatedParcelsResult>(cacheKey);
    if (cached) return cached;

    return dataQueryCache.dedupe(cacheKey, async () => {
      // 1 SINGLE PostgREST nested query fetches parcels + customers + items + photos + box/courier links!
      let query = this.sb
        .from('parcels')
        .select(SELECT_PARCEL_WITH_PHOTOS)
        .order(customerId ? 'received_at' : 'created_at', { ascending: false });

      if (customerId) {
        query = query.eq('customer_id', customerId);
      }

      // Apply Postgres date window filter when searching is empty and a specific date is selected
      if (!q && date !== 'all') {
        const start = new Date(`${date}T00:00:00`);
        const end = new Date(`${date}T23:59:59.999`);
        if (!isNaN(start.getTime()) && !isNaN(end.getTime())) {
          query = query.gte('received_at', start.toISOString()).lte('received_at', end.toISOString());
        }
      }

      const { data: rawRows, error } = await query;
      if (error) throw new Error(error.message);

      const nestedRows = (rawRows || []) as unknown as RawNestedParcel[];
      const rawById = new Map<string, RawNestedParcel>(nestedRows.map((r) => [r.id, r]));
      const emptySigned = new Map<string, string>();

      // Compute metadata, breakdowns, search & exact tab counts synchronously in memory (0 extra DB calls!)
      let candidates = nestedRows.map((r) => this.mapNestedParcelSync(r, 'none', emptySigned));

      if (q) {
        candidates = candidates.filter((p) => {
          const codeMatch = p.parcel_code.toLowerCase().includes(q);
          const custMatch = p.customer?.name.toLowerCase().includes(q);
          const custCodeMatch = p.customer?.code.toLowerCase().includes(q);
          const phoneMatch = p.customer?.phone?.toLowerCase().includes(q);
          const itemMatch = p.items?.some(
            (it) =>
              it.item_name?.toLowerCase().includes(q) ||
              it.name_on_parcel.toLowerCase().includes(q)
          );

          let statusMatch = false;
          if (q === 'stored' && ((p.breakdown?.stored_qty ?? 0) > 0 || p.status === 'stored')) {
            statusMatch = true;
          } else if (q === 'packed' && ((p.breakdown?.packed_qty ?? 0) > 0 || p.status === 'packed')) {
            statusMatch = true;
          } else if (
            (q === 'transit' || q === 'in transit') &&
            ((p.breakdown?.in_transit_qty ?? 0) > 0 || p.status === 'in_transit')
          ) {
            statusMatch = true;
          } else if (
            q === 'delivered' &&
            (p.status === 'delivered' || (p.breakdown?.delivered_qty ?? 0) > 0)
          ) {
            statusMatch = true;
          } else if (
            (q === 'return' || q === 'returned' || q === 'to return' || q === 'to be returned') &&
            (p.status === 'to_be_returned' || p.status === 'returned')
          ) {
            statusMatch = true;
          } else if (p.status.toLowerCase().includes(q)) {
            statusMatch = true;
          }

          return codeMatch || custMatch || custCodeMatch || phoneMatch || itemMatch || statusMatch;
        });
      }

      const counts: ParcelTabCounts = {
        all: candidates.length,
        stored: 0,
        packed: 0,
        in_transit: 0,
        delivered: 0,
        to_be_returned: 0,
        returned: 0,
      };

      for (const p of candidates) {
        if (
          ((p.breakdown?.stored_qty ?? 0) > 0 || p.status === 'stored') &&
          p.status !== 'to_be_returned' &&
          p.status !== 'returned'
        ) {
          counts.stored += 1;
        }
        if ((p.breakdown?.packed_qty ?? 0) > 0 || p.status === 'packed') counts.packed += 1;
        if ((p.breakdown?.in_transit_qty ?? 0) > 0 || p.status === 'in_transit') counts.in_transit += 1;
        if (p.status === 'delivered' || (p.breakdown?.delivered_qty ?? 0) > 0) counts.delivered += 1;
        if (p.status === 'to_be_returned') counts.to_be_returned += 1;
        if (p.status === 'returned') counts.returned += 1;
      }

      let matched = candidates;
      if (status) {
        matched = candidates.filter((p) => {
          if (status === 'to_be_returned') return p.status === 'to_be_returned';
          if (status === 'returned') return p.status === 'returned';
          if (status === 'stored') {
            return (
              ((p.breakdown?.stored_qty ?? 0) > 0 || p.status === 'stored') &&
              p.status !== 'to_be_returned' &&
              p.status !== 'returned'
            );
          }
          if (status === 'packed') return (p.breakdown?.packed_qty ?? 0) > 0 || p.status === 'packed';
          if (status === 'in_transit') return (p.breakdown?.in_transit_qty ?? 0) > 0 || p.status === 'in_transit';
          if (status === 'delivered') return p.status === 'delivered' || (p.breakdown?.delivered_qty ?? 0) > 0;
          return p.status === status;
        });
      }

      const total = matched.length;
      const totalPieces = matched.reduce((sum, p) => sum + (p.total_qty || 0), 0);
      const totalWeightKg = Number(
        matched.reduce((sum, p) => sum + (p.total_weight_kg || 0), 0).toFixed(2)
      );

      // Sign ONLY thumbnail URLs for the <= 15 parcels on this page in ONE batch call (0 calls if cached!)
      const pageRaw = matched
        .slice(offset, offset + limit)
        .map((p) => rawById.get(p.id)!)
        .filter(Boolean);
      const items = await this.hydrateNestedParcels(pageRaw, 'thumbnail');

      return {
        items,
        total,
        hasMore: offset + items.length < total,
        counts,
        totalPieces,
        totalWeightKg,
      };
    });
  }

  async getParcelById(id: string): Promise<ParcelWithDetails | null> {
    const { data, error } = await this.sb
      .from('parcels')
      .select(SELECT_PARCEL_WITH_PHOTOS)
      .eq('id', id)
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) return null;

    // Detail view: 1 nested DB query + batch-sign FULL resolution photos on demand
    const hydrated = await this.hydrateNestedParcels([data as unknown as RawNestedParcel], 'full');
    return hydrated[0] || null;
  }

  async getParcelByCode(code: string): Promise<ParcelWithDetails | null> {
    const { data, error } = await this.sb
      .from('parcels')
      .select(SELECT_PARCEL_WITH_PHOTOS)
      .eq('parcel_code', code.trim().toUpperCase())
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) return null;
    const hydrated = await this.hydrateNestedParcels([data as unknown as RawNestedParcel], 'full');
    return hydrated[0] || null;
  }

  async createParcel(input: CreateParcelInput, userId: string): Promise<ParcelWithDetails> {
    if (!input.items || input.items.length === 0) {
      throw new Error('A parcel must contain at least 1 package item.');
    }

    const totalPhotos = input.items.reduce((sum, it) => sum + (it.photos?.length || 0), 0);
    if (totalPhotos > MAX_PHOTOS_PER_PARCEL) {
      throw new Error(`Maximum ${MAX_PHOTOS_PER_PARCEL} photos allowed per parcel.`);
    }

    const parcelCode = await this.getNextParcelCode();
    const parcelId = crypto.randomUUID();
    const now = new Date().toISOString();

    let totalQty = 0;
    let totalWeight = 0;
    const itemRows: Array<Record<string, unknown>> = [];
    const itemPhotoJobs: Array<{ itemId: string; blob: Blob }> = [];

    for (let i = 0; i < input.items.length; i++) {
      const itemIn = input.items[i];
      const itemId = crypto.randomUUID();
      const qty = Math.max(1, itemIn.qty || 1);
      const wPerPiece = itemIn.weight_per_piece_kg || 0;
      const wTotal = itemIn.weight_kg ?? Number((qty * wPerPiece).toFixed(2));
      totalQty += qty;
      totalWeight += wTotal;

      itemRows.push({
        id: itemId,
        parcel_id: parcelId,
        item_index: i + 1,
        item_name: itemIn.item_name?.trim() || '',
        sub_name_id: itemIn.sub_name_id || null,
        name_on_parcel: itemIn.name_on_parcel.trim(),
        qty,
        weight_per_piece_kg: wPerPiece,
        weight_kg: wTotal,
        length_cm: itemIn.length_cm || 0,
        width_cm: itemIn.width_cm || 0,
        height_cm: itemIn.height_cm || 0,
        created_at: now,
      });

      if (itemIn.photos && itemIn.photos.length > 0) {
        for (const blob of itemIn.photos) {
          itemPhotoJobs.push({ itemId, blob });
        }
      }
    }

    const initialStatus: ParcelStatus = input.status || 'stored';

    const { error: pErr } = await this.sb.from('parcels').insert({
      id: parcelId,
      parcel_code: parcelCode,
      customer_id: input.customer_id,
      received_at: input.received_at || now,
      total_qty: totalQty,
      total_weight_kg: Number(totalWeight.toFixed(2)),
      status: initialStatus,
      created_by: userId,
      created_at: now,
    });
    if (pErr) throw new Error(pErr.message);

    // Batch insert ALL package items in ONE request
    const { error: itErr } = await this.sb.from('parcel_items').insert(itemRows);
    if (itErr) {
      await this.sb.from('parcels').delete().eq('id', parcelId);
      throw new Error(itErr.message);
    }

    // Upload photos + thumbnails to private storage & batch insert photo path rows
    if (itemPhotoJobs.length > 0) {
      const uploadedRows: Array<Record<string, unknown>> = [];
      for (const job of itemPhotoJobs) {
        const uploaded = await this.uploadPhotoWithThumbnail(`parcels/${parcelId}`, job.blob);
        uploadedRows.push({
          id: crypto.randomUUID(),
          parcel_id: parcelId,
          parcel_item_id: job.itemId,
          storage_path: uploaded.storage_path,
          thumbnail_path: uploaded.thumbnail_path,
          created_at: now,
        });
      }
      const { error: phErr } = await this.sb.from('parcel_photos').insert(uploadedRows);
      if (phErr) throw new Error(phErr.message);
    }

    await this.logStatusChange({
      entity_type: 'parcel',
      entity_id: parcelId,
      from_status: null,
      to_status: initialStatus,
      note: `Received ${input.items.length} pkg (${totalQty} pcs)`,
      changed_by: userId,
    });

    this.markResourcesStale(['parcels', 'customers', 'kpi']);
    return (await this.getParcelById(parcelId))!;
  }

  async createParcelBatch(inputs: CreateParcelInput[], userId: string): Promise<ParcelWithDetails[]> {
    const results: ParcelWithDetails[] = [];
    for (const input of inputs) {
      results.push(await this.createParcel(input, userId));
    }
    return results;
  }

  async addPackageItemToParcel(
    parcelId: string,
    itemIn: CreatePackageItemInput,
    userId: string
  ): Promise<ParcelWithDetails> {
    const { data: existingItems, error: iErr } = await this.sb
      .from('parcel_items')
      .select('id, item_index, qty, weight_kg')
      .eq('parcel_id', parcelId);
    if (iErr) throw new Error(iErr.message);

    const maxIdx = (existingItems || []).reduce((m, r) => Math.max(m, toNum(r.item_index)), 0);
    const nextIdx = maxIdx + 1;
    const itemId = crypto.randomUUID();
    const qty = Math.max(1, itemIn.qty || 1);
    const wPerPiece = itemIn.weight_per_piece_kg || 0;
    const wTotal = itemIn.weight_kg ?? Number((qty * wPerPiece).toFixed(2));
    const now = new Date().toISOString();

    const { error: insErr } = await this.sb.from('parcel_items').insert({
      id: itemId,
      parcel_id: parcelId,
      item_index: nextIdx,
      item_name: itemIn.item_name?.trim() || '',
      sub_name_id: itemIn.sub_name_id || null,
      name_on_parcel: itemIn.name_on_parcel.trim(),
      qty,
      weight_per_piece_kg: wPerPiece,
      weight_kg: wTotal,
      length_cm: itemIn.length_cm || 0,
      width_cm: itemIn.width_cm || 0,
      height_cm: itemIn.height_cm || 0,
      created_at: now,
    });
    if (insErr) throw new Error(insErr.message);

    if (itemIn.photos && itemIn.photos.length > 0) {
      for (const blob of itemIn.photos) {
        await this.addParcelPhoto(parcelId, itemId, blob);
      }
    }

    const totalQty = (existingItems || []).reduce((s, r) => s + toNum(r.qty), 0) + qty;
    const totalWeight = (existingItems || []).reduce((s, r) => s + toNum(r.weight_kg), 0) + wTotal;

    await this.sb
      .from('parcels')
      .update({ total_qty: totalQty, total_weight_kg: Number(totalWeight.toFixed(2)) })
      .eq('id', parcelId);

    await this.logStatusChange({
      entity_type: 'parcel',
      entity_id: parcelId,
      from_status: null,
      to_status: 'updated',
      note: `Added package #${nextIdx}`,
      changed_by: userId,
    });

    this.markResourcesStale(['parcels', 'customers', 'kpi']);
    return (await this.getParcelById(parcelId))!;
  }

  async updateParcelStatus(
    parcelId: string,
    toStatus: ParcelStatus,
    userId: string,
    note?: string
  ): Promise<ParcelWithDetails> {
    const existing = await this.getParcelById(parcelId);
    if (!existing) throw new Error('Parcel not found');

    if (toStatus === 'to_be_returned' || toStatus === 'returned') {
      if (
        existing.status !== 'stored' &&
        existing.status !== 'to_be_returned' &&
        existing.status !== 'returned'
      ) {
        throw new Error('Only parcels in stored warehouse status can be marked as returned.');
      }
      if (existing.breakdown.packed_qty > 0 || existing.breakdown.in_transit_qty > 0) {
        throw new Error(
          'Cannot return parcel while items are packed in a Big Box or on a truck. Unpack them first.'
        );
      }
    }

    const { error } = await this.sb.from('parcels').update({ status: toStatus }).eq('id', parcelId);
    if (error) throw new Error(error.message);

    await this.logStatusChange({
      entity_type: 'parcel',
      entity_id: parcelId,
      from_status: existing.status,
      to_status: toStatus,
      note: note || null,
      changed_by: userId,
    });

    this.markResourcesStale(['parcels', 'customers', 'kpi']);
    return (await this.getParcelById(parcelId))!;
  }

  async markParcelAsReturned(parcelId: string, userId: string, note?: string): Promise<ParcelWithDetails> {
    return this.updateParcelStatus(
      parcelId,
      'returned',
      userId,
      note || 'Marked as Returned by Admin'
    );
  }

  async deleteParcel(
    parcelId: string,
    deleteCustomerIfUnused: boolean = false
  ): Promise<{ parcelDeleted: boolean; customerDeleted: boolean }> {
    const { data: parcel, error: pErr } = await this.sb
      .from('parcels')
      .select('id, customer_id')
      .eq('id', parcelId)
      .maybeSingle();

    if (pErr) throw new Error(pErr.message);
    if (!parcel) return { parcelDeleted: false, customerDeleted: false };

    // Remove photo objects from Storage first (zero orphans!)
    const { data: photoRows } = await this.sb
      .from('parcel_photos')
      .select('storage_path, thumbnail_path')
      .eq('parcel_id', parcelId);

    const paths = (photoRows || []).flatMap((r) => [r.storage_path, r.thumbnail_path]);
    await this.removeStoragePaths(paths);

    const { error: delErr } = await this.sb.from('parcels').delete().eq('id', parcelId);
    if (delErr) throw new Error(delErr.message);

    let customerDeleted = false;
    if (deleteCustomerIfUnused && parcel.customer_id) {
      const { count } = await this.sb
        .from('parcels')
        .select('id', { count: 'exact', head: true })
        .eq('customer_id', parcel.customer_id);
      if ((count ?? 0) === 0) {
        const { error: cDelErr } = await this.sb.from('customers').delete().eq('id', parcel.customer_id);
        if (!cDelErr) customerDeleted = true;
      }
    }

    this.markResourcesStale(['parcels', 'customers', 'kpi']);
    return { parcelDeleted: true, customerDeleted };
  }

  async updateParcelDetails(
    parcelId: string,
    data: { customer_id?: string; received_at?: string; status?: ParcelStatus },
    userId: string
  ): Promise<ParcelWithDetails> {
    const existing = await this.getParcelById(parcelId);
    if (!existing) throw new Error('Parcel not found');

    const updates: Record<string, unknown> = {};
    if (data.customer_id !== undefined) updates.customer_id = data.customer_id;
    if (data.received_at !== undefined) updates.received_at = data.received_at;
    if (data.status !== undefined) updates.status = data.status;

    if (Object.keys(updates).length > 0) {
      const { error } = await this.sb.from('parcels').update(updates).eq('id', parcelId);
      if (error) throw new Error(error.message);

      await this.logStatusChange({
        entity_type: 'parcel',
        entity_id: parcelId,
        from_status: existing.status,
        to_status: data.status || existing.status,
        note: 'Parcel details updated',
        changed_by: userId,
      });
    }

    this.markResourcesStale(['parcels', 'customers', 'boxes', 'couriers', 'kpi']);
    return (await this.getParcelById(parcelId))!;
  }

  async updateParcelItemDetails(
    itemId: string,
    data: {
      item_name?: string;
      sub_name_id?: string | null;
      name_on_parcel?: string;
      qty?: number;
      weight_per_piece_kg?: number;
      weight_kg?: number;
      length_cm?: number;
      width_cm?: number;
      height_cm?: number;
      new_photos?: Blob[];
    },
    userId: string
  ): Promise<ParcelWithDetails> {
    const { data: item, error: fErr } = await this.sb
      .from('parcel_items')
      .select(COLS.PARCEL_ITEM)
      .eq('id', itemId)
      .single();
    if (fErr || !item) throw new Error('Parcel item not found');

    const nextQty = data.qty !== undefined ? Math.max(1, data.qty) : toNum(item.qty);
    const nextWpp =
      data.weight_per_piece_kg !== undefined
        ? data.weight_per_piece_kg
        : toNum(item.weight_per_piece_kg);
    const nextWeight =
      data.weight_kg !== undefined ? data.weight_kg : Number((nextQty * nextWpp).toFixed(2));

    const updates: Record<string, unknown> = {
      qty: nextQty,
      weight_per_piece_kg: nextWpp,
      weight_kg: nextWeight,
    };
    if (data.item_name !== undefined) updates.item_name = data.item_name.trim();
    if (data.sub_name_id !== undefined) updates.sub_name_id = data.sub_name_id;
    if (data.name_on_parcel !== undefined) updates.name_on_parcel = data.name_on_parcel.trim();
    if (data.length_cm !== undefined) updates.length_cm = data.length_cm;
    if (data.width_cm !== undefined) updates.width_cm = data.width_cm;
    if (data.height_cm !== undefined) updates.height_cm = data.height_cm;

    const { error: uErr } = await this.sb.from('parcel_items').update(updates).eq('id', itemId);
    if (uErr) throw new Error(uErr.message);

    if (data.new_photos && data.new_photos.length > 0) {
      for (const blob of data.new_photos) {
        await this.addParcelPhoto(item.parcel_id as string, itemId, blob);
      }
    }

    // Recalculate parent parcel totals
    const { data: allItems } = await this.sb
      .from('parcel_items')
      .select('qty, weight_kg')
      .eq('parcel_id', item.parcel_id);
    const totalQty = (allItems || []).reduce((s, r) => s + toNum(r.qty), 0);
    const totalWeight = (allItems || []).reduce((s, r) => s + toNum(r.weight_kg), 0);

    await this.sb
      .from('parcels')
      .update({ total_qty: totalQty, total_weight_kg: Number(totalWeight.toFixed(2)) })
      .eq('id', item.parcel_id);

    await this.logStatusChange({
      entity_type: 'parcel',
      entity_id: item.parcel_id as string,
      from_status: null,
      to_status: 'updated',
      note: `Updated package #${item.item_index}`,
      changed_by: userId,
    });

    this.markResourcesStale(['parcels', 'customers', 'boxes', 'couriers', 'kpi']);
    return (await this.getParcelById(item.parcel_id as string))!;
  }

  async getNextParcelCode(): Promise<string> {
    const { data, error } = await this.sb
      .from('parcels')
      .select('parcel_code')
      .order('parcel_code', { ascending: false })
      .limit(25);

    if (error) throw new Error(error.message);
    let max = 0;
    for (const row of data || []) {
      const m = String(row.parcel_code || '').match(/P-?(\d+)/i);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > max) max = n;
      }
    }
    return `P-${String(max + 1).padStart(4, '0')}`;
  }

  // --------------------------------------------------------------------------
  // Parcel Photos
  // --------------------------------------------------------------------------
  async getPhotosByParcelId(parcelId: string): Promise<ParcelPhoto[]> {
    const { data, error } = await this.sb
      .from('parcel_photos')
      .select(COLS.PARCEL_PHOTO)
      .eq('parcel_id', parcelId);

    if (error) throw new Error(error.message);
    return ((data || []) as RawPhotoRow[]).map((r) => ({
      id: r.id,
      parcel_id: r.parcel_id || parcelId,
      parcel_item_id: r.parcel_item_id || null,
      blob: new Blob(),
      storage_path: r.storage_path,
      thumbnail_path: r.thumbnail_path || undefined,
      created_at: r.created_at,
    }));
  }

  async addParcelPhoto(
    parcelId: string,
    parcelItemId: string | null,
    blob: Blob
  ): Promise<ParcelPhoto> {
    const { count } = await this.sb
      .from('parcel_photos')
      .select('id', { count: 'exact', head: true })
      .eq('parcel_id', parcelId);

    if ((count ?? 0) >= MAX_PHOTOS_PER_PARCEL) {
      throw new Error(`Maximum ${MAX_PHOTOS_PER_PARCEL} photos allowed per parcel.`);
    }

    const uploaded = await this.uploadPhotoWithThumbnail(`parcels/${parcelId}`, blob);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    const { error } = await this.sb.from('parcel_photos').insert({
      id,
      parcel_id: parcelId,
      parcel_item_id: parcelItemId,
      storage_path: uploaded.storage_path,
      thumbnail_path: uploaded.thumbnail_path,
      created_at: now,
    });
    if (error) {
      await this.removeStoragePaths([uploaded.storage_path, uploaded.thumbnail_path]);
      throw new Error(error.message);
    }

    this.markResourcesStale(['parcels', 'boxes', 'couriers']);
    return {
      id,
      parcel_id: parcelId,
      parcel_item_id: parcelItemId,
      blob,
      storage_path: uploaded.storage_path,
      thumbnail_path: uploaded.thumbnail_path || undefined,
      created_at: now,
    };
  }

  async deleteParcelPhoto(photoId: string): Promise<void> {
    const { data: row } = await this.sb
      .from('parcel_photos')
      .select('storage_path, thumbnail_path')
      .eq('id', photoId)
      .maybeSingle();

    if (row) {
      await this.removeStoragePaths([row.storage_path, row.thumbnail_path]);
    }
    const { error } = await this.sb.from('parcel_photos').delete().eq('id', photoId);
    if (error) throw new Error(error.message);
    this.markResourcesStale(['parcels', 'boxes', 'couriers']);
  }

  // --------------------------------------------------------------------------
  // Boxes (Repacking) — Single-Request PostgREST Nested Joins
  // --------------------------------------------------------------------------
  private buildEmbeddedParcelAndItem(
    rawParcel: (Parcel & { customer?: Customer | Customer[] | null }) | null,
    rawItem: RawNestedParcelItem | null,
    qty: number,
    photoMode: PhotoSignMode,
    signedMap: Map<string, string>
  ): { parcel: ParcelWithDetails; item: ParcelItemWithDetails; weightKg: number } | null {
    if (!rawParcel || !rawItem) return null;
    const customer = unwrapOne(rawParcel.customer) || undefined;
    const subName = unwrapOne(rawItem.sub_name);
    const itemPhotos = asArray(rawItem.parcel_photos);

    const photoObjects: ParcelItemPhoto[] =
      photoMode === 'none'
        ? []
        : itemPhotos.map((ph) => {
            const thumbKey = ph.thumbnail_path || ph.storage_path;
            const thumbUrl = signedMap.get(thumbKey) || '';
            const fullUrl = photoMode === 'full' ? signedMap.get(ph.storage_path) || thumbUrl : thumbUrl;
            return {
              id: ph.id,
              url: fullUrl,
              thumbnail_url: thumbUrl,
              storage_path: ph.storage_path,
              thumbnail_path: ph.thumbnail_path || undefined,
            };
          });

    const weightPerPiece = toNum(rawItem.weight_per_piece_kg);
    const enrichedItem: ParcelItemWithDetails = {
      id: rawItem.id,
      parcel_id: rawItem.parcel_id,
      item_index: rawItem.item_index,
      item_name: rawItem.item_name || '',
      sub_name_id: rawItem.sub_name_id,
      name_on_parcel: rawItem.name_on_parcel,
      qty: toNum(rawItem.qty),
      weight_per_piece_kg: weightPerPiece,
      weight_kg: toNum(rawItem.weight_kg),
      length_cm: toNum(rawItem.length_cm),
      width_cm: toNum(rawItem.width_cm),
      height_cm: toNum(rawItem.height_cm),
      created_at: rawItem.created_at,
      sub_name: subName,
      photos_count: itemPhotos.length,
      photo_urls: photoObjects.map((po) => po.url),
      thumbnail_urls: photoObjects.map((po) => po.thumbnail_url || po.url),
      photos: photoObjects,
      stored_qty: 0,
      packed_qty: qty,
      in_transit_qty: 0,
      delivered_qty: 0,
      locations: [],
    };

    const parcel: ParcelWithDetails = {
      id: rawParcel.id,
      parcel_code: rawParcel.parcel_code,
      customer_id: rawParcel.customer_id,
      received_at: rawParcel.received_at,
      total_qty: toNum(rawParcel.total_qty),
      total_weight_kg: toNum(rawParcel.total_weight_kg),
      status: rawParcel.status,
      created_by: rawParcel.created_by,
      created_at: rawParcel.created_at,
      customer,
      items: [enrichedItem],
      photos_count: itemPhotos.length,
      breakdown: {
        stored_qty: 0,
        packed_qty: qty,
        in_transit_qty: 0,
        delivered_qty: 0,
        locations: [],
      },
    };

    return {
      parcel,
      item: enrichedItem,
      weightKg: Number((qty * weightPerPiece).toFixed(2)),
    };
  }

  private collectBoxPhotoPaths(row: RawNestedBox, photoMode: PhotoSignMode, out: string[]): void {
    if (photoMode === 'none') return;
    collectPhotoPaths(asArray(row.box_photos), photoMode, out);
    for (const bi of asArray(row.box_items)) {
      const it = unwrapOne(bi.item);
      if (it) collectPhotoPaths(asArray(it.parcel_photos), photoMode, out);
    }
  }

  private mapNestedBoxSync(
    raw: RawNestedBox,
    photoMode: PhotoSignMode,
    signedMap: Map<string, string>,
    overrideCourier?: Courier | null
  ): BoxWithDetails {
    const courier = overrideCourier !== undefined ? overrideCourier : unwrapOne(raw.courier);
    const bItems = asArray(raw.box_items);
    const bPhotos = asArray(raw.box_photos);

    const items: BoxItemWithParcel[] = [];
    let totalPieces = 0;
    let totalWeight = 0;

    for (const bi of bItems) {
      const qty = toNum(bi.qty);
      const built = this.buildEmbeddedParcelAndItem(
        unwrapOne(bi.parcel),
        unwrapOne(bi.item),
        qty,
        photoMode,
        signedMap
      );
      if (!built) continue;
      totalPieces += qty;
      totalWeight += built.weightKg;

      items.push({
        id: bi.id,
        parcel_id: built.parcel.id,
        parcel_item_id: built.item.id,
        parcel: built.parcel,
        item: built.item,
        qty,
        weight_kg: built.weightKg,
      });
    }

    const photoObjs: BoxPhotoWithUrl[] =
      photoMode === 'none'
        ? []
        : bPhotos.map((ph) => {
            const thumbUrl = signedMap.get(ph.thumbnail_path || ph.storage_path) || '';
            const fullUrl = photoMode === 'full' ? signedMap.get(ph.storage_path) || thumbUrl : thumbUrl;
            return {
              id: ph.id,
              box_id: raw.id,
              blob: new Blob(),
              created_at: ph.created_at,
              url: fullUrl,
              thumbnail_url: thumbUrl,
            };
          });

    return {
      id: raw.id,
      box_code: raw.box_code,
      status: raw.status,
      courier_id: raw.courier_id,
      created_by: raw.created_by,
      created_at: raw.created_at,
      courier,
      items,
      parcels_count: items.length,
      total_pieces: totalPieces,
      total_weight_kg: Number(totalWeight.toFixed(2)),
      photos: photoObjs,
      photo_urls: photoObjs.map((p) => p.url),
      thumbnail_urls: photoObjs.map((p) => p.thumbnail_url || p.url),
    };
  }

  private async hydrateNestedBoxes(
    rows: RawNestedBox[],
    photoMode: PhotoSignMode
  ): Promise<BoxWithDetails[]> {
    if (rows.length === 0) return [];
    const pathsToSign: string[] = [];
    if (photoMode !== 'none') {
      for (const row of rows) this.collectBoxPhotoPaths(row, photoMode, pathsToSign);
    }
    const signedMap =
      pathsToSign.length > 0 ? await this.signPathsBatch(pathsToSign) : new Map<string, string>();
    return rows.map((r) => this.mapNestedBoxSync(r, photoMode, signedMap));
  }

  async getBoxes(): Promise<BoxWithDetails[]> {
    const res = await this.getBoxesPaginated({ date: 'all', limit: 1000, offset: 0 });
    return res.items;
  }

  async getBoxesPaginated(filters?: BoxFilters): Promise<PaginatedResult<BoxWithDetails>> {
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 15;
    const offset = filters?.offset && filters.offset > 0 ? filters.offset : 0;
    const q = filters?.query?.trim().toLowerCase() || '';
    const date = filters?.date || 'all';

    const cacheKey = getBoxesPageCacheKey({ date, query: q, limit, offset });
    const cached = dataQueryCache.get<PaginatedResult<BoxWithDetails>>(cacheKey);
    if (cached) return cached;

    return dataQueryCache.dedupe(cacheKey, async () => {
      // 1 SINGLE PostgREST nested query fetches boxes + courier + box_photos + box_items + parcels + customers + items + item photos!
      let query = this.sb
        .from('boxes')
        .select(SELECT_BOX_WITH_PHOTOS)
        .order('created_at', { ascending: false });

      if (!q && date !== 'all') {
        const start = new Date(`${date}T00:00:00`);
        const end = new Date(`${date}T23:59:59.999`);
        if (!isNaN(start.getTime()) && !isNaN(end.getTime())) {
          query = query.gte('created_at', start.toISOString()).lte('created_at', end.toISOString());
        }
      }

      const { data: rawRows, error } = await query;
      if (error) throw new Error(error.message);
      const nestedRows = (rawRows || []) as unknown as RawNestedBox[];

      if (!q) {
        const total = nestedRows.length;
        const pageRaw = nestedRows.slice(offset, offset + limit);
        const items = await this.hydrateNestedBoxes(pageRaw, 'thumbnail');
        return { items, total, hasMore: offset + items.length < total };
      }

      const rawById = new Map<string, RawNestedBox>(nestedRows.map((b) => [b.id, b]));
      const emptySigned = new Map<string, string>();
      const allMeta = nestedRows.map((b) => this.mapNestedBoxSync(b, 'none', emptySigned));

      const matched = allMeta.filter((b) => {
        const matchesCode = b.box_code.toLowerCase().includes(q);
        const matchesCourier =
          b.courier?.truck_no?.toLowerCase().includes(q) ||
          b.courier?.courier_code?.toLowerCase().includes(q);
        const matchesItem = (b.items || []).some((it) => {
          const pCode = it.parcel?.parcel_code?.toLowerCase() || '';
          const cName = it.parcel?.customer?.name?.toLowerCase() || '';
          const cCode = it.parcel?.customer?.code?.toLowerCase() || '';
          const itName = it.item?.item_name?.toLowerCase() || '';
          const rName = it.item?.name_on_parcel?.toLowerCase() || '';
          return (
            pCode.includes(q) ||
            cName.includes(q) ||
            cCode.includes(q) ||
            itName.includes(q) ||
            rName.includes(q)
          );
        });
        return matchesCode || matchesCourier || matchesItem;
      });

      const total = matched.length;
      const pageRaw = matched
        .slice(offset, offset + limit)
        .map((b) => rawById.get(b.id)!)
        .filter(Boolean);
      const items = await this.hydrateNestedBoxes(pageRaw, 'thumbnail');
      return { items, total, hasMore: offset + items.length < total };
    });
  }

  async getBoxById(id: string): Promise<BoxWithDetails | null> {
    const { data, error } = await this.sb
      .from('boxes')
      .select(SELECT_BOX_WITH_PHOTOS)
      .eq('id', id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
    const hydrated = await this.hydrateNestedBoxes([data as unknown as RawNestedBox], 'full');
    return hydrated[0] || null;
  }

  async getBoxByCode(code: string): Promise<BoxWithDetails | null> {
    const { data, error } = await this.sb
      .from('boxes')
      .select(SELECT_BOX_WITH_PHOTOS)
      .eq('box_code', code.trim().toUpperCase())
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
    const hydrated = await this.hydrateNestedBoxes([data as unknown as RawNestedBox], 'full');
    return hydrated[0] || null;
  }

  async createBox(userId: string): Promise<BoxWithDetails> {
    const code = await this.getNextBoxCode();
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    const { error } = await this.sb.from('boxes').insert({
      id,
      box_code: code,
      status: 'active',
      courier_id: null,
      created_by: userId,
      created_at: createdAt,
    });
    if (error) throw new Error(error.message);

    await this.logStatusChange({
      entity_type: 'box',
      entity_id: id,
      from_status: null,
      to_status: 'active',
      note: `Created big box ${code}`,
      changed_by: userId,
    });

    this.markResourcesStale(['boxes']);
    return {
      id,
      box_code: code,
      status: 'active',
      courier_id: null,
      created_by: userId,
      created_at: createdAt,
      courier: null,
      items: [],
      parcels_count: 0,
      total_pieces: 0,
      total_weight_kg: 0,
      photos: [],
      photo_urls: [],
      thumbnail_urls: [],
    };
  }

  async addParcelItemPiecesToBox(
    boxId: string,
    parcelId: string,
    parcelItemId: string,
    qty: number,
    userId: string
  ): Promise<void> {
    // 1-RTT lightweight availability check (zero customers, photos, or full parcel hydration!)
    const [
      { data: box, error: bErr },
      { data: parcelRow, error: pErr },
      { data: itemRow, error: itErr },
      { data: itemBoxRows },
      { data: itemLooseRows },
    ] = await Promise.all([
      this.sb.from('boxes').select('id, box_code, status, courier_id').eq('id', boxId).maybeSingle(),
      this.sb.from('parcels').select('id, status').eq('id', parcelId).maybeSingle(),
      this.sb.from('parcel_items').select('id, qty').eq('id', parcelItemId).maybeSingle(),
      this.sb.from('box_items').select('id, box_id, qty').eq('parcel_item_id', parcelItemId),
      this.sb.from('courier_loose_items').select('qty').eq('parcel_item_id', parcelItemId),
    ]);

    if (bErr) throw new Error(bErr.message);
    if (!box) throw new Error('Big box not found');
    if (box.courier_id || box.status !== 'active') {
      throw new Error('Cannot modify a big box while loaded on a courier truck. Unload it from the courier first.');
    }

    if (pErr) throw new Error(pErr.message);
    if (!parcelRow) throw new Error('Parcel not found');
    if (itErr) throw new Error(itErr.message);
    if (!itemRow) throw new Error('Package item not found');

    const isReturned = parcelRow.status === 'to_be_returned' || parcelRow.status === 'returned';
    const allocatedInBoxes = (itemBoxRows || []).reduce((s, r) => s + toNum(r.qty), 0);
    const allocatedLoose = (itemLooseRows || []).reduce((s, r) => s + toNum(r.qty), 0);
    const storedQty = isReturned ? 0 : Math.max(0, toNum(itemRow.qty) - (allocatedInBoxes + allocatedLoose));

    if (qty <= 0 || qty > storedQty) {
      throw new Error(`Invalid quantity. Available in storage: ${storedQty} pcs`);
    }

    const existing = (itemBoxRows || []).find((r) => r.box_id === boxId);
    if (existing) {
      const { error } = await this.sb
        .from('box_items')
        .update({ qty: toNum(existing.qty) + qty })
        .eq('id', existing.id);
      if (error) throw new Error(error.message);
    } else {
      const { error } = await this.sb.from('box_items').insert({
        box_id: boxId,
        parcel_id: parcelId,
        parcel_item_id: parcelItemId,
        qty,
      });
      if (error) throw new Error(error.message);
    }

    await this.syncParcelStatusesBatch([parcelId], userId, `Packed ${qty} pcs into ${box.box_code}`);
    this.markResourcesStale(['boxes', 'parcels', 'kpi']);
  }

  async removeParcelItemPiecesFromBox(boxId: string, boxItemId: string, userId: string): Promise<void> {
    const [{ data: box, error: bErr }, { data: row }] = await Promise.all([
      this.sb.from('boxes').select('id, box_code, status, courier_id').eq('id', boxId).maybeSingle(),
      this.sb.from('box_items').select('id, parcel_id, qty').eq('id', boxItemId).maybeSingle(),
    ]);
    if (bErr) throw new Error(bErr.message);
    if (!box) throw new Error('Big box not found');
    if (box.courier_id || box.status !== 'active') {
      throw new Error('Cannot modify a big box while loaded on a courier truck. Unload it from the courier first.');
    }

    if (!row) return;
    const { error } = await this.sb.from('box_items').delete().eq('id', boxItemId);
    if (error) throw new Error(error.message);
    await this.syncParcelStatusesBatch([row.parcel_id as string], userId, `Unpacked ${row.qty} pcs from ${box.box_code}`);
    this.markResourcesStale(['boxes', 'parcels', 'kpi']);
  }

  async deleteBox(boxId: string, userId: string): Promise<void> {
    const [{ data: box }, { data: itemRows }, { data: photoRows }] = await Promise.all([
      this.sb.from('boxes').select('id, box_code, courier_id').eq('id', boxId).maybeSingle(),
      this.sb.from('box_items').select('parcel_id').eq('box_id', boxId),
      this.sb.from('box_photos').select('storage_path, thumbnail_path').eq('box_id', boxId),
    ]);

    if (!box) throw new Error('Big box not found');
    if (box.courier_id) {
      throw new Error('Cannot delete big box while loaded on a courier truck. Unload it first.');
    }

    const affectedParcelIds = Array.from(new Set((itemRows || []).map((it) => it.parcel_id as string)));

    await this.removeStoragePaths(
      (photoRows || []).flatMap((r) => [r.storage_path, r.thumbnail_path])
    );

    const { error } = await this.sb.from('boxes').delete().eq('id', boxId);
    if (error) throw new Error(error.message);

    if (affectedParcelIds.length > 0) {
      await this.syncParcelStatusesBatch(affectedParcelIds, userId, `Box ${box.box_code} deleted`);
    }

    this.markResourcesStale(['boxes', 'parcels', 'kpi']);
  }

  async getNextBoxCode(): Promise<string> {
    const { data, error } = await this.sb
      .from('boxes')
      .select('box_code')
      .order('box_code', { ascending: false })
      .limit(25);
    if (error) throw new Error(error.message);

    let max = 0;
    for (const row of data || []) {
      const m = String(row.box_code || '').match(/B-?(\d+)/i);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > max) max = n;
      }
    }
    return `B-${String(max + 1).padStart(3, '0')}`;
  }

  async addBoxPhotos(boxId: string, photos: Blob[]): Promise<BoxWithDetails> {
    const rows: Array<Record<string, unknown>> = [];
    for (const blob of photos) {
      const uploaded = await this.uploadPhotoWithThumbnail(`boxes/${boxId}`, blob);
      rows.push({
        id: crypto.randomUUID(),
        box_id: boxId,
        storage_path: uploaded.storage_path,
        thumbnail_path: uploaded.thumbnail_path,
      });
    }
    if (rows.length > 0) {
      const { error } = await this.sb.from('box_photos').insert(rows);
      if (error) throw new Error(error.message);
    }
    this.markResourcesStale(['boxes', 'couriers']);
    return (await this.getBoxById(boxId))!;
  }

  async deleteBoxPhoto(photoId: string): Promise<void> {
    const { data: row } = await this.sb
      .from('box_photos')
      .select('storage_path, thumbnail_path')
      .eq('id', photoId)
      .maybeSingle();
    if (row) {
      await this.removeStoragePaths([row.storage_path, row.thumbnail_path]);
    }
    const { error } = await this.sb.from('box_photos').delete().eq('id', photoId);
    if (error) throw new Error(error.message);
    this.markResourcesStale(['boxes', 'couriers']);
  }

  // --------------------------------------------------------------------------
  // Couriers — Single-Request PostgREST Nested Joins
  // --------------------------------------------------------------------------
  private mapNestedCourierSync(
    raw: RawNestedCourier,
    photoMode: PhotoSignMode,
    signedMap: Map<string, string>
  ): CourierWithDetails {
    const courierObj: Courier = {
      id: raw.id,
      courier_code: raw.courier_code,
      truck_no: raw.truck_no,
      dispatch_date: raw.dispatch_date,
      status: raw.status,
      created_by: raw.created_by,
      created_at: raw.created_at,
    };

    const cBoxes = asArray(raw.boxes).map((b) =>
      this.mapNestedBoxSync(b, photoMode, signedMap, courierObj)
    );
    const cLooseRows = asArray(raw.courier_loose_items);
    const cPhotos = asArray(raw.courier_photos);

    let totalPieces = 0;
    let totalWeight = 0;
    for (const b of cBoxes) {
      totalPieces += b.total_pieces;
      totalWeight += b.total_weight_kg;
    }

    const looseItems: CourierLooseItemWithParcel[] = [];
    for (const li of cLooseRows) {
      const qty = toNum(li.qty);
      const built = this.buildEmbeddedParcelAndItem(
        unwrapOne(li.parcel),
        unwrapOne(li.item),
        qty,
        photoMode,
        signedMap
      );
      if (!built) continue;
      totalPieces += qty;
      totalWeight += built.weightKg;

      looseItems.push({
        id: li.id,
        parcel_id: built.parcel.id,
        parcel_item_id: built.item.id,
        parcel: built.parcel,
        item: built.item,
        qty,
        weight_kg: built.weightKg,
      });
    }

    const photoObjs: CourierPhotoWithUrl[] =
      photoMode === 'none'
        ? []
        : cPhotos.map((ph) => {
            const thumbUrl = signedMap.get(ph.thumbnail_path || ph.storage_path) || '';
            const fullUrl = photoMode === 'full' ? signedMap.get(ph.storage_path) || thumbUrl : thumbUrl;
            return {
              id: ph.id,
              courier_id: raw.id,
              blob: new Blob(),
              created_at: ph.created_at,
              url: fullUrl,
              thumbnail_url: thumbUrl,
            };
          });

    return {
      ...courierObj,
      boxes: cBoxes,
      loose_items: looseItems,
      total_boxes_count: cBoxes.length,
      total_pieces_count: totalPieces,
      total_weight_kg: Number(totalWeight.toFixed(2)),
      photos: photoObjs,
      photo_urls: photoObjs.map((p) => p.url),
      thumbnail_urls: photoObjs.map((p) => p.thumbnail_url || p.url),
    };
  }

  private async hydrateNestedCouriers(
    rows: RawNestedCourier[],
    photoMode: PhotoSignMode
  ): Promise<CourierWithDetails[]> {
    if (rows.length === 0) return [];
    const pathsToSign: string[] = [];
    if (photoMode !== 'none') {
      for (const row of rows) {
        collectPhotoPaths(asArray(row.courier_photos), photoMode, pathsToSign);
        for (const b of asArray(row.boxes)) {
          this.collectBoxPhotoPaths(b, photoMode, pathsToSign);
        }
        for (const li of asArray(row.courier_loose_items)) {
          const it = unwrapOne(li.item);
          if (it) collectPhotoPaths(asArray(it.parcel_photos), photoMode, pathsToSign);
        }
      }
    }
    const signedMap =
      pathsToSign.length > 0 ? await this.signPathsBatch(pathsToSign) : new Map<string, string>();
    return rows.map((r) => this.mapNestedCourierSync(r, photoMode, signedMap));
  }

  async getCouriers(): Promise<CourierWithDetails[]> {
    const res = await this.getCouriersPaginated({ date: 'all', limit: 1000, offset: 0 });
    return res.items;
  }

  async getCouriersPaginated(filters?: CourierFilters): Promise<PaginatedCouriersResult> {
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 15;
    const offset = filters?.offset && filters.offset > 0 ? filters.offset : 0;
    const q = filters?.query?.trim().toLowerCase() || '';
    const date = filters?.date || 'all';
    const status = filters?.status;

    const cacheKey = getCouriersPageCacheKey({ date, status, query: q, limit, offset });
    const cached = dataQueryCache.get<PaginatedCouriersResult>(cacheKey);
    if (cached) return cached;

    return dataQueryCache.dedupe(cacheKey, async () => {
      // 1 SINGLE PostgREST nested query fetches couriers + photos + boxes + box contents + loose cargo!
      const { data: rawRows, error } = await this.sb
        .from('couriers')
        .select(SELECT_COURIER_WITH_PHOTOS)
        .order('created_at', { ascending: false });

      if (error) throw new Error(error.message);
      let nestedRows = (rawRows || []) as unknown as RawNestedCourier[];

      if (!q) {
        if (date !== 'all') {
          nestedRows = nestedRows.filter(
            (c) => formatLocalDate(c.dispatch_date || c.created_at) === date
          );
        }

        const counts: CourierTabCounts = {
          all: nestedRows.length,
          draft: nestedRows.filter((c) => c.status === 'draft').length,
          in_transit: nestedRows.filter((c) => c.status === 'in_transit').length,
          delivered: nestedRows.filter((c) => c.status === 'delivered').length,
        };

        const filteredRaw = status ? nestedRows.filter((c) => c.status === status) : nestedRows;
        const total = filteredRaw.length;
        const pageRaw = filteredRaw.slice(offset, offset + limit);
        const items = await this.hydrateNestedCouriers(pageRaw, 'thumbnail');

        return {
          items,
          total,
          hasMore: offset + items.length < total,
          counts,
        };
      }

      const rawById = new Map<string, RawNestedCourier>(nestedRows.map((c) => [c.id, c]));
      const emptySigned = new Map<string, string>();
      const allMeta = nestedRows.map((c) => this.mapNestedCourierSync(c, 'none', emptySigned));

      const searchMatched = allMeta.filter((c) => {
        const matchesCode = c.courier_code?.toLowerCase().includes(q);
        const matchesTruck = c.truck_no?.toLowerCase().includes(q);
        const isDraft = c.status === 'draft';
        const isTransit = c.status === 'in_transit';
        const isDelivered = c.status === 'delivered';

        const matchesStatus =
          c.status.toLowerCase().includes(q) ||
          (isDraft && (q === 'loading' || q === 'load' || q === 'draft')) ||
          (isTransit && (q === 'transit' || q === 'in transit' || q === 'in_transit' || q === 'on the road')) ||
          (isDelivered && (q === 'delivered' || q === 'deliver'));

        const matchesBox = (c.boxes || []).some((b) => {
          if (b.box_code?.toLowerCase().includes(q)) return true;
          return (b.items || []).some((bi) => {
            const pCode = bi.parcel?.parcel_code?.toLowerCase() || '';
            const cName = bi.parcel?.customer?.name?.toLowerCase() || '';
            const cCode = bi.parcel?.customer?.code?.toLowerCase() || '';
            const itName = bi.item?.item_name?.toLowerCase() || '';
            const rName = bi.item?.name_on_parcel?.toLowerCase() || '';
            return (
              pCode.includes(q) ||
              cName.includes(q) ||
              cCode.includes(q) ||
              itName.includes(q) ||
              rName.includes(q)
            );
          });
        });

        const matchesLoose = (c.loose_items || []).some((li) => {
          const pCode = li.parcel?.parcel_code?.toLowerCase() || '';
          const cName = li.parcel?.customer?.name?.toLowerCase() || '';
          const cCode = li.parcel?.customer?.code?.toLowerCase() || '';
          const itName = li.item?.item_name?.toLowerCase() || '';
          const rName = li.item?.name_on_parcel?.toLowerCase() || '';
          return (
            pCode.includes(q) ||
            cName.includes(q) ||
            cCode.includes(q) ||
            itName.includes(q) ||
            rName.includes(q)
          );
        });

        return matchesCode || matchesTruck || matchesStatus || matchesBox || matchesLoose;
      });

      const counts: CourierTabCounts = {
        all: searchMatched.length,
        draft: searchMatched.filter((c) => c.status === 'draft').length,
        in_transit: searchMatched.filter((c) => c.status === 'in_transit').length,
        delivered: searchMatched.filter((c) => c.status === 'delivered').length,
      };

      const statusMatched = status ? searchMatched.filter((c) => c.status === status) : searchMatched;
      const total = statusMatched.length;
      const pageRaw = statusMatched
        .slice(offset, offset + limit)
        .map((c) => rawById.get(c.id)!)
        .filter(Boolean);
      const items = await this.hydrateNestedCouriers(pageRaw, 'thumbnail');

      return {
        items,
        total,
        hasMore: offset + items.length < total,
        counts,
      };
    });
  }

  async getCourierById(id: string): Promise<CourierWithDetails | null> {
    const { data, error } = await this.sb
      .from('couriers')
      .select(SELECT_COURIER_WITH_PHOTOS)
      .eq('id', id)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return null;
    const hydrated = await this.hydrateNestedCouriers([data as unknown as RawNestedCourier], 'full');
    return hydrated[0] || null;
  }

  async createCourier(
    data: { truck_no: string; dispatch_date?: string },
    userId: string
  ): Promise<CourierWithDetails> {
    const code = await this.getNextCourierCode();
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const truckNo = data.truck_no.trim();
    const dispatchDate = data.dispatch_date || '';

    const { error } = await this.sb.from('couriers').insert({
      id,
      courier_code: code,
      truck_no: truckNo,
      dispatch_date: dispatchDate,
      status: 'draft',
      created_by: userId,
      created_at: createdAt,
    });
    if (error) throw new Error(error.message);

    await this.logStatusChange({
      entity_type: 'courier',
      entity_id: id,
      from_status: null,
      to_status: 'draft',
      note: `Created truck run ${truckNo} (${code})`,
      changed_by: userId,
    });

    this.markResourcesStale(['couriers', 'kpi']);
    return {
      id,
      courier_code: code,
      truck_no: truckNo,
      dispatch_date: dispatchDate,
      status: 'draft',
      created_by: userId,
      created_at: createdAt,
      boxes: [],
      loose_items: [],
      total_boxes_count: 0,
      total_pieces_count: 0,
      total_weight_kg: 0,
      photos: [],
      photo_urls: [],
      thumbnail_urls: [],
    };
  }

  async updateCourierTruckNo(
    courierId: string,
    truckNo: string,
    userId: string
  ): Promise<CourierWithDetails> {
    const trimmed = truckNo.trim();
    if (!trimmed) throw new Error('Truck number cannot be empty.');

    const { error } = await this.sb
      .from('couriers')
      .update({ truck_no: trimmed })
      .eq('id', courierId);
    if (error) throw new Error(error.message);

    await this.logStatusChange({
      entity_type: 'courier',
      entity_id: courierId,
      from_status: null,
      to_status: 'updated',
      note: `Truck number changed to ${trimmed}`,
      changed_by: userId,
    });

    this.markResourcesStale(['couriers', 'boxes', 'parcels', 'kpi']);
    return (await this.getCourierById(courierId))!;
  }

  async deleteCourier(courierId: string, userId: string): Promise<void> {
    const [{ data: courier }, { data: boxesData }, { data: looseData }, { data: photoRows }] =
      await Promise.all([
        this.sb.from('couriers').select('id, status, truck_no').eq('id', courierId).maybeSingle(),
        this.sb.from('boxes').select('id').eq('courier_id', courierId),
        this.sb.from('courier_loose_items').select('parcel_id').eq('courier_id', courierId),
        this.sb.from('courier_photos').select('storage_path, thumbnail_path').eq('courier_id', courierId),
      ]);

    if (!courier) throw new Error('Courier not found');
    if (courier.status === 'in_transit') {
      throw new Error('Cannot delete courier truck while in transit. Revert to Loading first.');
    }
    if (courier.status === 'delivered') {
      throw new Error('Cannot delete a delivered courier truck run.');
    }

    const boxIds = (boxesData || []).map((b) => b.id as string);
    const { data: boxItemsData } =
      boxIds.length > 0
        ? await this.sb.from('box_items').select('parcel_id').in('box_id', boxIds)
        : { data: [] };

    const affectedParcelIds = Array.from(
      new Set([
        ...(boxItemsData || []).map((bi) => bi.parcel_id as string),
        ...(looseData || []).map((li) => li.parcel_id as string),
      ])
    );

    await Promise.all([
      this.sb.from('boxes').update({ courier_id: null, status: 'active' }).eq('courier_id', courierId),
      this.removeStoragePaths((photoRows || []).flatMap((r) => [r.storage_path, r.thumbnail_path])),
    ]);

    const { error } = await this.sb.from('couriers').delete().eq('id', courierId);
    if (error) throw new Error(error.message);

    if (affectedParcelIds.length > 0) {
      await this.syncParcelStatusesBatch(affectedParcelIds, userId, `Deleted truck ${courier.truck_no}`);
    }

    this.markResourcesStale(['couriers', 'boxes', 'parcels', 'kpi']);
  }

  async addBoxToCourier(courierId: string, boxId: string, userId: string): Promise<void> {
    const { data: courier } = await this.sb
      .from('couriers')
      .select('id, status, truck_no')
      .eq('id', courierId)
      .maybeSingle();
    if (!courier) throw new Error('Courier not found');
    if (courier.status !== 'draft') {
      throw new Error('Can only load cargo while courier is in Loading (draft) status.');
    }

    const [{ error }] = await Promise.all([
      this.sb.from('boxes').update({ courier_id: courierId }).eq('id', boxId),
      this.logStatusChange({
        entity_type: 'courier',
        entity_id: courierId,
        from_status: null,
        to_status: 'loaded_box',
        note: `Loaded box onto ${courier.truck_no}`,
        changed_by: userId,
      }),
    ]);
    if (error) throw new Error(error.message);

    this.markResourcesStale(['couriers', 'boxes', 'parcels', 'kpi']);
  }

  async removeBoxFromCourier(courierId: string, boxId: string, userId: string): Promise<void> {
    const { data: courier } = await this.sb
      .from('couriers')
      .select('id, status, truck_no')
      .eq('id', courierId)
      .maybeSingle();
    if (!courier) throw new Error('Courier not found');
    if (courier.status !== 'draft') {
      throw new Error('Can only unload cargo while courier is in Loading (draft) status.');
    }

    const [{ error }] = await Promise.all([
      this.sb.from('boxes').update({ courier_id: null, status: 'active' }).eq('id', boxId),
      this.logStatusChange({
        entity_type: 'courier',
        entity_id: courierId,
        from_status: null,
        to_status: 'unloaded_box',
        note: `Unloaded box from ${courier.truck_no}`,
        changed_by: userId,
      }),
    ]);
    if (error) throw new Error(error.message);

    this.markResourcesStale(['couriers', 'boxes', 'parcels', 'kpi']);
  }

  async addLooseParcelItemPiecesToCourier(
    courierId: string,
    parcelId: string,
    parcelItemId: string,
    qty: number,
    userId: string
  ): Promise<void> {
    // 1-RTT lightweight availability check (zero customers, photos, or full parcel hydration!)
    const [
      { data: courier, error: cErr },
      { data: parcelRow, error: pErr },
      { data: itemRow, error: itErr },
      { data: itemBoxRows },
      { data: itemLooseRows },
    ] = await Promise.all([
      this.sb.from('couriers').select('id, status, truck_no').eq('id', courierId).maybeSingle(),
      this.sb.from('parcels').select('id, status').eq('id', parcelId).maybeSingle(),
      this.sb.from('parcel_items').select('id, qty').eq('id', parcelItemId).maybeSingle(),
      this.sb.from('box_items').select('qty').eq('parcel_item_id', parcelItemId),
      this.sb.from('courier_loose_items').select('id, courier_id, qty').eq('parcel_item_id', parcelItemId),
    ]);

    if (cErr) throw new Error(cErr.message);
    if (!courier) throw new Error('Courier not found');
    if (courier.status !== 'draft') {
      throw new Error('Can only load cargo while courier is in Loading (draft) status.');
    }
    if (pErr) throw new Error(pErr.message);
    if (!parcelRow) throw new Error('Parcel not found');
    if (itErr) throw new Error(itErr.message);
    if (!itemRow) throw new Error('Package item not found');

    const isReturned = parcelRow.status === 'to_be_returned' || parcelRow.status === 'returned';
    const allocatedInBoxes = (itemBoxRows || []).reduce((s, r) => s + toNum(r.qty), 0);
    const allocatedLoose = (itemLooseRows || []).reduce((s, r) => s + toNum(r.qty), 0);
    const storedQty = isReturned ? 0 : Math.max(0, toNum(itemRow.qty) - (allocatedInBoxes + allocatedLoose));

    if (qty <= 0 || qty > storedQty) {
      throw new Error(`Invalid quantity. Available in storage: ${storedQty} pcs`);
    }

    const existing = (itemLooseRows || []).find((r) => r.courier_id === courierId);
    if (existing) {
      const { error } = await this.sb
        .from('courier_loose_items')
        .update({ qty: toNum(existing.qty) + qty })
        .eq('id', existing.id);
      if (error) throw new Error(error.message);
    } else {
      const { error } = await this.sb.from('courier_loose_items').insert({
        courier_id: courierId,
        parcel_id: parcelId,
        parcel_item_id: parcelItemId,
        qty,
      });
      if (error) throw new Error(error.message);
    }

    await this.syncParcelStatusesBatch([parcelId], userId, `Loaded ${qty} loose pcs onto ${courier.truck_no}`);
    this.markResourcesStale(['couriers', 'parcels', 'kpi']);
  }

  async removeLooseParcelItemPiecesFromCourier(
    courierId: string,
    itemId: string,
    userId: string
  ): Promise<void> {
    const [{ data: courier }, { data: row }] = await Promise.all([
      this.sb.from('couriers').select('id, status, truck_no').eq('id', courierId).maybeSingle(),
      this.sb.from('courier_loose_items').select('id, parcel_id, qty').eq('id', itemId).maybeSingle(),
    ]);
    if (!courier) throw new Error('Courier not found');
    if (courier.status !== 'draft') {
      throw new Error('Can only unload cargo while courier is in Loading (draft) status.');
    }
    if (!row) return;

    const { error } = await this.sb.from('courier_loose_items').delete().eq('id', itemId);
    if (error) throw new Error(error.message);
    await this.syncParcelStatusesBatch(
      [row.parcel_id as string],
      userId,
      `Unloaded ${row.qty} loose pcs from ${courier.truck_no}`
    );
    this.markResourcesStale(['couriers', 'parcels', 'kpi']);
  }

  async updateCourierStatus(
    courierId: string,
    toStatus: CourierStatus,
    userId: string,
    note?: string,
    dispatchDate?: string
  ): Promise<CourierWithDetails> {
    // 1. Lightweight single-RTT parallel fetch (zero photo signing!)
    const [{ data: courier, error: cErr }, { data: loadedBoxes }, { data: looseRows }] =
      await Promise.all([
        this.sb.from('couriers').select(COLS.COURIER).eq('id', courierId).maybeSingle(),
        this.sb.from('boxes').select('id').eq('courier_id', courierId),
        this.sb.from('courier_loose_items').select('parcel_id').eq('courier_id', courierId),
      ]);

    if (cErr) throw new Error(cErr.message);
    if (!courier) throw new Error('Courier not found');

    if (toStatus === 'delivered' || courier.status === 'delivered') {
      const current = await this.getCurrentUser();
      if (current && current.role !== 'admin') {
        throw new Error('Permission denied: Only administrators can update courier delivery status.');
      }
    }

    const updates: Record<string, unknown> = { status: toStatus };
    if (toStatus === 'in_transit') {
      if (dispatchDate && dispatchDate.trim()) {
        updates.dispatch_date = dispatchDate.trim();
      } else if (!courier.dispatch_date) {
        updates.dispatch_date = getTodayIsoDate();
      }
    }

    const boxStatus =
      toStatus === 'delivered' ? 'delivered' : toStatus === 'in_transit' ? 'in_transit' : 'active';
    const historyNote =
      note ||
      (toStatus === 'in_transit' && updates.dispatch_date
        ? `Dispatched on ${updates.dispatch_date}`
        : null);

    const boxIds = (loadedBoxes || []).map((b) => b.id as string);

    // 2. Parallel write (courier + boxes + audit log) AND fetch box parcel IDs in ONE RTT!
    const [{ error: uErr }, , , boxItemsRes] = await Promise.all([
      this.sb.from('couriers').update(updates).eq('id', courierId),
      boxIds.length > 0
        ? this.sb.from('boxes').update({ status: boxStatus }).eq('courier_id', courierId)
        : Promise.resolve({ error: null }),
      this.logStatusChange({
        entity_type: 'courier',
        entity_id: courierId,
        from_status: courier.status as string,
        to_status: toStatus,
        note: historyNote,
        changed_by: userId,
      }),
      boxIds.length > 0
        ? this.sb.from('box_items').select('parcel_id').in('box_id', boxIds)
        : Promise.resolve({ data: [] }),
    ]);
    if (uErr) throw new Error(uErr.message);

    // 3. Batch-sync ALL affected parcels in 2 parallel RTTs (instead of N*5 sequential calls!)
    const affectedParcelIds = Array.from(
      new Set([
        ...((boxItemsRes?.data || []) as Array<{ parcel_id: string }>).map((bi) => bi.parcel_id),
        ...(looseRows || []).map((li) => li.parcel_id as string),
      ])
    );

    if (affectedParcelIds.length > 0) {
      await this.syncParcelStatusesBatch(
        affectedParcelIds,
        userId,
        `Truck ${courier.truck_no} (${courier.courier_code}) -> ${toStatus}`
      );
    }

    this.markResourcesStale(['couriers', 'boxes', 'parcels', 'kpi']);
    return (await this.getCourierById(courierId))!;
  }

  async getNextCourierCode(): Promise<string> {
    const currentYearShort = String(new Date().getFullYear()).slice(-2);
    const { data, error } = await this.sb
      .from('couriers')
      .select('courier_code, created_at')
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw new Error(error.message);

    let max = 0;
    for (const c of data || []) {
      const code = String(c.courier_code || '');
      const yearMatch = code.match(/^SK(\d+)\/(\d{2})$/i);
      if (yearMatch) {
        if (yearMatch[2] === currentYearShort) {
          const num = parseInt(yearMatch[1], 10);
          if (num > max) max = num;
        }
      } else {
        const createdYearShort = c.created_at
          ? String(new Date(c.created_at as string).getFullYear()).slice(-2)
          : currentYearShort;
        if (createdYearShort === currentYearShort) {
          const legacyMatch = code.match(/(?:SK|CR-?)(\d+)/i);
          if (legacyMatch) {
            const num = parseInt(legacyMatch[1], 10);
            if (num > max) max = num;
          }
        }
      }
    }
    return `SK${String(max + 1).padStart(4, '0')}/${currentYearShort}`;
  }

  async addCourierPhotos(courierId: string, photos: Blob[]): Promise<CourierWithDetails> {
    const rows: Array<Record<string, unknown>> = [];
    for (const blob of photos) {
      const uploaded = await this.uploadPhotoWithThumbnail(`couriers/${courierId}`, blob);
      rows.push({
        id: crypto.randomUUID(),
        courier_id: courierId,
        storage_path: uploaded.storage_path,
        thumbnail_path: uploaded.thumbnail_path,
      });
    }
    if (rows.length > 0) {
      const { error } = await this.sb.from('courier_photos').insert(rows);
      if (error) throw new Error(error.message);
    }
    this.markResourcesStale(['couriers']);
    return (await this.getCourierById(courierId))!;
  }

  async deleteCourierPhoto(photoId: string): Promise<void> {
    const { data: row } = await this.sb
      .from('courier_photos')
      .select('storage_path, thumbnail_path')
      .eq('id', photoId)
      .maybeSingle();
    if (row) {
      await this.removeStoragePaths([row.storage_path, row.thumbnail_path]);
    }
    const { error } = await this.sb.from('courier_photos').delete().eq('id', photoId);
    if (error) throw new Error(error.message);
    this.markResourcesStale(['couriers']);
  }

  private async syncParcelStatusesBatch(
    parcelIds: string[],
    userId: string,
    note: string
  ): Promise<void> {
    const uniqueIds = Array.from(new Set(parcelIds.filter(Boolean)));
    if (uniqueIds.length === 0) return;

    // 1 SINGLE lightweight nested select — zero customers, items, sub_names, or photos!
    const { data: rawRows, error } = await this.sb
      .from('parcels')
      .select(SELECT_PARCEL_STATUS_SYNC)
      .in('id', uniqueIds);

    if (error) throw new Error(error.message);

    interface SyncBox {
      status: string;
      courier?: { status: string } | Array<{ status: string }> | null;
    }
    interface SyncParcelRow {
      id: string;
      status: ParcelStatus;
      total_qty: number;
      box_items?: Array<{ qty: number; box?: SyncBox | SyncBox[] | null }> | null;
      courier_loose_items?: Array<{ qty: number; courier?: { status: string } | Array<{ status: string }> | null }> | null;
    }

    const rows = (rawRows || []) as unknown as SyncParcelRow[];
    const now = new Date().toISOString();
    const updatePromises: PromiseLike<unknown>[] = [];
    const historyRows: StatusHistory[] = [];

    for (const row of rows) {
      if (row.status === 'to_be_returned' || row.status === 'returned') continue;
      const totalQty = toNum(row.total_qty);

      let packedQty = 0;
      let inTransitQty = 0;
      let deliveredQty = 0;

      for (const bi of asArray(row.box_items)) {
        const box = unwrapOne(bi.box);
        if (!box) continue;
        const qty = toNum(bi.qty);
        const courier = unwrapOne(box.courier);
        let st: 'packed' | 'in_transit' | 'delivered' = 'packed';
        if (courier?.status === 'delivered' || box.status === 'delivered') st = 'delivered';
        else if (courier?.status === 'in_transit' || box.status === 'in_transit') st = 'in_transit';

        if (st === 'delivered') deliveredQty += qty;
        else if (st === 'in_transit') inTransitQty += qty;
        else packedQty += qty;
      }

      for (const li of asArray(row.courier_loose_items)) {
        const courier = unwrapOne(li.courier);
        if (!courier) continue;
        const qty = toNum(li.qty);
        if (courier.status === 'delivered') deliveredQty += qty;
        else if (courier.status === 'in_transit') inTransitQty += qty;
        else packedQty += qty;
      }

      let nextStatus: ParcelStatus = 'stored';
      if (deliveredQty >= totalQty && totalQty > 0) nextStatus = 'delivered';
      else if (inTransitQty > 0) nextStatus = 'in_transit';
      else if (packedQty > 0) nextStatus = 'packed';

      if (nextStatus !== row.status) {
        updatePromises.push(
          this.sb.from('parcels').update({ status: nextStatus }).eq('id', row.id)
        );
        historyRows.push({
          id: crypto.randomUUID(),
          entity_type: 'parcel',
          entity_id: row.id,
          from_status: row.status,
          to_status: nextStatus,
          note,
          changed_by: userId,
          changed_at: now,
        });
      }
    }

    if (updatePromises.length > 0) {
      await Promise.all([
        ...updatePromises,
        historyRows.length > 0
          ? this.sb.from('status_history').insert(historyRows)
          : Promise.resolve(),
      ]);
    }
  }

  // --------------------------------------------------------------------------
  // Status History & Audit Logs (Filtered directly in Postgres query!)
  // --------------------------------------------------------------------------
  async getStatusHistory(
    entityType: 'parcel' | 'box' | 'courier' | 'customer',
    entityId: string
  ): Promise<StatusHistory[]> {
    const { data, error } = await this.sb
      .from('status_history')
      .select(COLS.HISTORY)
      .eq('entity_type', entityType)
      .eq('entity_id', entityId)
      .order('changed_at', { ascending: false })
      .limit(100);

    if (error) throw new Error(error.message);
    return (data || []) as StatusHistory[];
  }

  async getAllStatusHistory(filters?: {
    entityType?: string;
    staffId?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
  }): Promise<EnrichedStatusHistory[]> {
    const limit = filters?.limit || 100;

    let query = this.sb
      .from('status_history')
      .select(COLS.HISTORY)
      .order('changed_at', { ascending: false })
      .limit(limit);

    if (filters?.entityType && filters.entityType !== 'all') {
      query = query.eq('entity_type', filters.entityType);
    }
    if (filters?.staffId && filters.staffId !== 'all') {
      query = query.eq('changed_by', filters.staffId);
    }
    if (filters?.dateFrom) {
      const start = new Date(`${filters.dateFrom}T00:00:00`);
      if (!isNaN(start.getTime())) query = query.gte('changed_at', start.toISOString());
    }
    if (filters?.dateTo) {
      const end = new Date(`${filters.dateTo}T23:59:59.999`);
      if (!isNaN(end.getTime())) query = query.lte('changed_at', end.toISOString());
    }

    const { data: logs, error } = await query;
    if (error) throw new Error(error.message);
    const rows = (logs || []) as StatusHistory[];
    if (rows.length === 0) return [];

    // Resolve staff names & entity codes in batch (zero N+1)
    const staffIds = Array.from(new Set(rows.map((r) => r.changed_by).filter(Boolean)));
    const parcelIds = Array.from(new Set(rows.filter((r) => r.entity_type === 'parcel').map((r) => r.entity_id)));
    const boxIds = Array.from(new Set(rows.filter((r) => r.entity_type === 'box').map((r) => r.entity_id)));
    const courierIds = Array.from(new Set(rows.filter((r) => r.entity_type === 'courier').map((r) => r.entity_id)));
    const custIds = Array.from(new Set(rows.filter((r) => r.entity_type === 'customer').map((r) => r.entity_id)));

    const [
      { data: staffData },
      { data: parcelData },
      { data: boxData },
      { data: courierData },
      { data: custData },
    ] = await Promise.all([
      staffIds.length > 0
        ? this.sb.from('staff_users').select('id, name').in('id', staffIds)
        : Promise.resolve({ data: [] }),
      parcelIds.length > 0
        ? this.sb.from('parcels').select('id, parcel_code').in('id', parcelIds)
        : Promise.resolve({ data: [] }),
      boxIds.length > 0
        ? this.sb.from('boxes').select('id, box_code').in('id', boxIds)
        : Promise.resolve({ data: [] }),
      courierIds.length > 0
        ? this.sb.from('couriers').select('id, courier_code, truck_no').in('id', courierIds)
        : Promise.resolve({ data: [] }),
      custIds.length > 0
        ? this.sb.from('customers').select('id, name, code').in('id', custIds)
        : Promise.resolve({ data: [] }),
    ]);

    const staffMap = new Map<string, string>((staffData || []).map((s) => [s.id as string, s.name as string]));
    const parcelMap = new Map<string, string>((parcelData || []).map((p) => [p.id as string, p.parcel_code as string]));
    const boxMap = new Map<string, string>((boxData || []).map((b) => [b.id as string, b.box_code as string]));
    const courierMap = new Map<string, string>(
      (courierData || []).map((c) => [c.id as string, `Truck ${c.truck_no} (${c.courier_code})`])
    );
    const custMap = new Map<string, string>(
      (custData || []).map((c) => [c.id as string, `${c.name} (${c.code})`])
    );

    return rows.map((r) => {
      let entityLabel = r.entity_id.slice(0, 8);
      if (r.entity_type === 'parcel') entityLabel = parcelMap.get(r.entity_id) || entityLabel;
      else if (r.entity_type === 'box') entityLabel = boxMap.get(r.entity_id) || entityLabel;
      else if (r.entity_type === 'courier') entityLabel = courierMap.get(r.entity_id) || entityLabel;
      else if (r.entity_type === 'customer') entityLabel = custMap.get(r.entity_id) || entityLabel;

      return {
        ...r,
        changed_by_name: staffMap.get(r.changed_by) || 'Staff',
        entity_label: entityLabel,
      };
    });
  }

  async logStatusChange(entry: Omit<StatusHistory, 'id' | 'changed_at'>): Promise<StatusHistory> {
    const id = crypto.randomUUID();
    const changed_at = new Date().toISOString();
    const row: StatusHistory = {
      id,
      ...entry,
      changed_at,
    };
    const { error } = await this.sb.from('status_history').insert(row);
    if (error) {
      console.error('Failed to write status_history:', error.message);
    }
    return row;
  }

  // --------------------------------------------------------------------------
  // Admin Dashboard KPIs (Zero photo URL signing!)
  // --------------------------------------------------------------------------
  async getAdminKPIs(dateRange?: { from?: string; to?: string }): Promise<AdminKPIData> {
    const cacheKey = getAdminKpiCacheKey(dateRange);
    const cached = dataQueryCache.get<AdminKPIData>(cacheKey);
    if (cached) return cached;

    return dataQueryCache.dedupe(cacheKey, async () => {
      // 1 SINGLE parallel roundtrip using nested selects (zero photos signed, zero waterfalls!)
      const [{ data: rawParcels, error: pErr }, { data: rawActiveCouriers, error: cErr }, { data: rawInTransitBoxes }] =
        await Promise.all([
          this.sb.from('parcels').select(SELECT_PARCEL_BASE),
          this.sb
            .from('couriers')
            .select(SELECT_COURIER_BASE)
            .in('status', ['draft', 'in_transit'])
            .order('created_at', { ascending: false }),
          this.sb.from('boxes').select('id').eq('status', 'in_transit'),
        ]);

      if (pErr) throw new Error(pErr.message);
      if (cErr) throw new Error(cErr.message);

      const emptySigned = new Map<string, string>();
      const parcels = ((rawParcels || []) as unknown as RawNestedParcel[]).map((r) =>
        this.mapNestedParcelSync(r, 'none', emptySigned)
      );
      const activeCouriers = ((rawActiveCouriers || []) as unknown as RawNestedCourier[]).map((r) =>
        this.mapNestedCourierSync(r, 'none', emptySigned)
      );
      const boxes = ((rawInTransitBoxes || []) as Array<{ id: string }>).map((b) => ({
        ...b,
        status: 'in_transit' as const,
      }));
      const customerMap = new Map<string, { id: string; name: string; code: string }>();
      for (const p of parcels) {
        if (p.customer) {
          customerMap.set(p.customer.id, {
            id: p.customer.id,
            name: p.customer.name,
            code: p.customer.code,
          });
        }
      }

    const from = dateRange?.from;
    const to = dateRange?.to;

    const inRangeParcels = parcels.filter((p) => {
      const d = formatLocalDate(p.received_at);
      if (from && d < from) return false;
      if (to && d > to) return false;
      return true;
    });

    let intakePieces = 0;
    let intakeWeightKg = 0;
    let storedParcelsCount = 0;
    let storedPieces = 0;
    let storedWeightKg = 0;
    let inTransitParcelsCount = 0;
    let inTransitWeightKg = 0;
    let deliveredParcelsCount = 0;
    let deliveredPieces = 0;
    let deliveredWeightKg = 0;
    let toBeReturnedCount = 0;
    let toBeReturnedPieces = 0;
    let toBeReturnedWeightKg = 0;
    let returnedCount = 0;
    let returnedPieces = 0;
    let returnedWeightKg = 0;

    const trendMap = new Map<string, DailyVolumeTrend>();
    const custAgg = new Map<string, { parcelsCount: number; piecesCount: number; totalWeightKg: number }>();

    // 1. LIVE "Right now" KPIs (Warehouse Stock & In Transit) — NEVER affected by date filter!
    for (const p of parcels) {
      if (p.status === 'to_be_returned' || p.status === 'returned') continue;
      const qty = p.total_qty || 0;
      const totalWeight = p.total_weight_kg || 0;

      if ((p.breakdown?.stored_qty ?? 0) > 0) {
        storedParcelsCount += 1;
        storedPieces += p.breakdown.stored_qty;
        let w = 0;
        if (p.items && p.items.length > 0) {
          for (const it of p.items) {
            const unitW = it.weight_per_piece_kg || (it.qty > 0 ? it.weight_kg / it.qty : 0);
            w += (it.stored_qty || 0) * unitW;
          }
        }
        if (w === 0 && qty > 0) {
          w = totalWeight * (p.breakdown.stored_qty / qty);
        }
        storedWeightKg += w;
      }
      if ((p.breakdown?.in_transit_qty ?? 0) > 0 || p.status === 'in_transit') {
        inTransitParcelsCount += 1;
        let w = 0;
        if (p.items && p.items.length > 0) {
          for (const it of p.items) {
            const unitW = it.weight_per_piece_kg || (it.qty > 0 ? it.weight_kg / it.qty : 0);
            w += (it.in_transit_qty || 0) * unitW;
          }
        }
        if (w === 0 && qty > 0) {
          const transitQty = p.breakdown?.in_transit_qty || qty;
          w = totalWeight * (transitQty / qty);
        }
        inTransitWeightKg += w;
      }
    }

    // 2. Date-filtered Period KPIs (Intake, Delivered, Returned, Trends, Top Customers)
    for (const p of inRangeParcels) {
      const qty = p.total_qty || 0;
      const weight = p.total_weight_kg || 0;
      intakePieces += qty;
      intakeWeightKg += weight;

      const d = formatLocalDate(p.received_at);
      if (d) {
        const dt = new Date(`${d}T12:00:00`);
        const displayDate = dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const cur = trendMap.get(d) || {
          date: d,
          displayDate,
          pieces: 0,
          weightKg: 0,
          lotsCount: 0,
          deliveredPieces: 0,
          deliveredWeightKg: 0,
          deliveredLotsCount: 0,
          returnedPieces: 0,
          returnedWeightKg: 0,
          returnedCount: 0,
        };
        cur.pieces += qty;
        cur.weightKg = Number((cur.weightKg + weight).toFixed(2));
        cur.lotsCount += 1;
        if (p.status === 'delivered') {
          cur.deliveredPieces = (cur.deliveredPieces || 0) + qty;
          cur.deliveredWeightKg = Number(((cur.deliveredWeightKg || 0) + weight).toFixed(2));
          cur.deliveredLotsCount = (cur.deliveredLotsCount || 0) + 1;
        }
        if (p.status === 'to_be_returned' || p.status === 'returned') {
          cur.returnedPieces = (cur.returnedPieces || 0) + qty;
          cur.returnedWeightKg = Number(((cur.returnedWeightKg || 0) + weight).toFixed(2));
          cur.returnedCount = (cur.returnedCount || 0) + 1;
        }
        trendMap.set(d, cur);
      }

      const ca = custAgg.get(p.customer_id) || { parcelsCount: 0, piecesCount: 0, totalWeightKg: 0 };
      ca.parcelsCount += 1;
      ca.piecesCount += qty;
      ca.totalWeightKg = Number((ca.totalWeightKg + weight).toFixed(2));
      custAgg.set(p.customer_id, ca);

      if (p.status === 'to_be_returned') {
        toBeReturnedCount += 1;
        toBeReturnedPieces += qty;
        toBeReturnedWeightKg += weight;
      } else if (p.status === 'returned') {
        returnedCount += 1;
        returnedPieces += qty;
        returnedWeightKg += weight;
      } else {
        if ((p.breakdown?.delivered_qty ?? 0) > 0 || p.status === 'delivered') {
          deliveredParcelsCount += 1;
          deliveredPieces += p.breakdown?.delivered_qty || qty;
          const ratio = qty > 0 ? (p.breakdown?.delivered_qty || qty) / qty : 1;
          deliveredWeightKg += weight * ratio;
        }
      }
    }

    const dailyTrends = Array.from(trendMap.values()).sort((a, b) => a.date.localeCompare(b.date));
    const topCustomers = Array.from(custAgg.entries())
      .map(([cid, agg]) => {
        const c = customerMap.get(cid);
        return {
          id: cid,
          name: c?.name || 'Customer',
          code: c?.code || '',
          ...agg,
        };
      })
      .sort((a, b) => b.totalWeightKg - a.totalWeightKg)
      .slice(0, 5);

    const inTransitBoxesCount = boxes.filter((b) => b.status === 'in_transit').length;

    return {
      intakeCount: inRangeParcels.length,
      intakePieces,
      intakeWeightKg: Number(intakeWeightKg.toFixed(2)),
      storedParcelsCount,
      storedPieces,
      storedWeightKg: Number(storedWeightKg.toFixed(2)),
      inTransitParcelsCount,
      inTransitBoxesCount,
      inTransitWeightKg: Number(inTransitWeightKg.toFixed(2)),
      activeTrucksCount: activeCouriers.filter((c) => c.status === 'in_transit').length,
      deliveredParcelsCount,
      deliveredPieces,
      deliveredWeightKg: Number(deliveredWeightKg.toFixed(2)),
      toBeReturnedCount,
      toBeReturnedPieces,
      toBeReturnedWeightKg: Number(toBeReturnedWeightKg.toFixed(2)),
      returnedCount,
      returnedPieces,
      returnedWeightKg: Number(returnedWeightKg.toFixed(2)),
      dailyTrends,
      topCustomers,
      activeCouriers,
    };
    });
  }

  // --------------------------------------------------------------------------
  // Maintenance (No-ops in Production Supabase)
  // --------------------------------------------------------------------------
  async seedInitialData(): Promise<void> {
    // Production Supabase manages data in Postgres; never auto-seed sample data.
  }

  async resetDatabase(): Promise<void> {
    throw new Error('Reset database is disabled on production Supabase.');
  }

  async resetToSampleData(): Promise<void> {
    throw new Error('Reset to sample data is disabled on production Supabase.');
  }
}
