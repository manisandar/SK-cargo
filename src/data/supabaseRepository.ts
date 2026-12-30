import {
  IRepository,
  CreateParcelInput,
  CreatePackageItemInput,
  CreatePackageContentInput,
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
  CourierCheckpoint,
  StaffUser,
  CreateStaffUserInput,
  UpdateStaffUserInput,
  EnrichedStatusHistory,
  AdminKPIData,
  CustomerMergeResult,
  ParcelStatusBreakdown,
  ParcelStatusLocation,
  DailyVolumeTrend,
  PackageContent,
} from '../types';
import {
  clearSupabaseLocalSession,
  getSupabaseClient,
  setSessionPersistence,
} from './supabaseClient';
import { checkPackageEdit, contentWeight, contentsWeight, normalizeContents, RETURN_STATES } from './packageModel';
import { getTodayIsoDate } from '../utils/date';
import { generateThumbnail } from '../utils/imageCompression';
import { drainPendingStorageCleanup, removeStoragePathsWithAck } from '../utils/storageCleanup';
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
const SIGNED_URL_EXPIRY_SEC = 3600; // 1 hour expiry (reused in memory for 50 min)
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024; // 2 MB hard guard (client compresses to <= 250 KB)
const MAX_PHOTOS_PER_ITEM = 30; // per package (parcel item), same as the database trigger
const MAX_PHOTOS_PER_BOX = 10;
const MAX_PHOTOS_PER_COURIER = 10;
const EXPORT_RANGE_BATCH_SIZE = 1000;

// Explicit column projections — NEVER use select('*')
const COLS = {
  STAFF: 'id, email, username, name, role, is_owner, is_active, created_at',
  CUSTOMER: 'id, code, name, phone, alt_name, address, notes, created_at',
  SUB_NAME: 'id, customer_id, name',
  PARCEL: 'id, parcel_code, customer_id, received_at, total_qty, total_weight_kg, status, created_by, created_at',
  PARCEL_ITEM:
    'id, parcel_id, item_index, item_name, sub_name_id, name_on_parcel, qty, weight_per_piece_kg, weight_kg, length_cm, width_cm, height_cm, size_note, contents, reweigh_kg, created_at',
  PARCEL_PHOTO: 'id, parcel_id, parcel_item_id, content_id, storage_path, thumbnail_path, created_at',
  BOX: 'id, box_code, status, courier_id, weight_kg, length_cm, width_cm, height_cm, size_note, created_by, created_at',
  BOX_ITEM: 'id, box_id, parcel_id, parcel_item_id, content_id, qty, created_at',
  BOX_PHOTO: 'id, box_id, storage_path, thumbnail_path, created_at',
  COURIER: 'id, courier_code, truck_no, dispatch_date, status, checkpoint, checkpoint_at, created_by, created_at',
  COURIER_LOOSE: 'id, courier_id, parcel_id, parcel_item_id, content_id, qty, created_at',
  COURIER_PHOTO: 'id, courier_id, storage_path, thumbnail_path, created_at',
  HISTORY: 'id, entity_type, entity_id, from_status, to_status, note, entity_label, changed_by, changed_at',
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

const SELECT_BOX_BASE = [
  COLS.BOX,
  `courier:couriers!boxes_courier_id_fkey(${COLS.COURIER})`,
  `box_items:box_items!box_items_box_id_fkey(${SELECT_BOX_ITEM_BASE})`,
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
  content_id?: string | null;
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
  content_id?: string | null;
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
  content_id?: string | null;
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

/** Item lines as stored in parcel_items.contents (jsonb), cleaned up. */
function parseContents(raw: unknown): PackageContent[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string')
    .map((c) => ({
      id: String(c.id),
      name: typeof c.name === 'string' ? c.name : '',
      qty: Math.max(1, Math.floor(toNum(c.qty) || 1)),
      weight_per_piece_kg: c.weight_per_piece_kg == null || c.weight_per_piece_kg === '' ? null : toNum(c.weight_per_piece_kg),
    }));
}

type PhotoJob = { itemId: string; blob: Blob; contentId: string | null };

/** A new package row from the Receive / Add package form (one carton: qty 1, weight = scale reading). */
function packageRow(input: CreatePackageItemInput, base: { id: string; parcel_id: string; item_index: number; created_at: string }) {
  const weight = Number((Number(input.weight_kg) || 0).toFixed(2));
  return {
    ...base,
    item_name: input.item_name?.trim() || '',
    sub_name_id: input.sub_name_id || null,
    name_on_parcel: input.name_on_parcel.trim(),
    qty: 1,
    weight_per_piece_kg: weight,
    weight_kg: weight,
    length_cm: Number(input.length_cm) || 0,
    width_cm: Number(input.width_cm) || 0,
    height_cm: Number(input.height_cm) || 0,
    size_note: input.size_note?.trim() || null,
    contents: normalizeContents(input.contents, undefined, true),
    reweigh_kg: null,
  };
}

/** Photos of a new package, each with the item line it shows (only ids that exist in the package). */
function photoJobs(itemId: string, input: CreatePackageItemInput, contents: PackageContent[]): PhotoJob[] {
  const ids = new Set(contents.map((c) => c.id));
  return (input.photos || []).map((blob, k) => {
    const tag = input.photo_content_ids?.[k] ?? null;
    return { itemId, blob, contentId: tag && ids.has(tag) ? tag : null };
  });
}

/** What a box / truck entry weighs: the rest of the package, or `qty` pieces of one item line. */
function linkWeight(item: ParcelItemWithDetails, link: { content_id?: string | null; qty: number }) {
  const content = link.content_id ? (item.contents.find((c) => c.id === link.content_id) ?? null) : null;
  if (!content) return { content: null, weight_kg: item.remaining_weight_kg, known: true };
  const kg = contentWeight(content, link.qty);
  return { content, weight_kg: kg ?? 0, known: kg != null };
}

function getExtensionFromMime(mime: string): string {
  const lower = (mime || '').toLowerCase();
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('png')) return 'png';
  return 'jpg';
}

export class SupabaseRepository implements IRepository {
  private hasDrainedCleanupQueue = false;
  private cleanupDrainInFlight = false;
  private staffNameCache = new Map<string, string>();

  private get sb() {
    return getSupabaseClient();
  }

  private async resolveStaffDisplayName(userId: string | null | undefined): Promise<string | undefined> {
    if (!userId) return undefined;
    const cached = this.staffNameCache.get(userId);
    if (cached) return cached;

    try {
      const { data, error } = await this.sb.rpc('rpc_get_staff_display_name', {
        p_user_id: userId,
      });
      if (!error && typeof data === 'string' && data.trim()) {
        const name = data.trim();
        if (this.staffNameCache.size >= 200) this.staffNameCache.clear();
        this.staffNameCache.set(userId, name);
        return name;
      }
    } catch {
      // Fallback below if migration 006 has not been applied yet
    }

    try {
      const { data } = await this.sb
        .from('staff_users')
        .select('name')
        .eq('id', userId)
        .maybeSingle();
      if (data && typeof data.name === 'string' && data.name.trim()) {
        const name = data.name.trim();
        if (this.staffNameCache.size >= 200) this.staffNameCache.clear();
        this.staffNameCache.set(userId, name);
        return name;
      }
    } catch {
      // Ignore RLS-restricted lookup fallback
    }
    return undefined;
  }

  private enrichUser(user: StaffUser): StaffUser {
    return {
      ...user,
      is_owner: Boolean(user.is_owner),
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

    const expectedGen = signedUrlCache.getGeneration();
    const { data, error } = await this.sb.storage
      .from(STORAGE_BUCKET)
      .createSignedUrls(missing, SIGNED_URL_EXPIRY_SEC);

    // If session changed / user logged out while signing was in flight, drop results completely!
    if (signedUrlCache.getGeneration() !== expectedGen) {
      return new Map();
    }

    if (error) {
      if (import.meta.env.DEV) {
        console.error('Failed to batch sign storage URLs:', error.message);
      }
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
      signedUrlCache.setBatch(newlySigned, undefined, expectedGen);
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
    await removeStoragePathsWithAck(this.sb, STORAGE_BUCKET, paths, {
      retryDelayMs: 300,
      onDevError: (msg) => {
        if (import.meta.env.DEV) {
          console.error('Failed to remove storage objects after retry:', msg);
        }
      },
    });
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

  async login(identifier: string, password?: string, rememberMe: boolean = true): Promise<StaffUser> {
    const cleanEmail = identifier.trim().toLowerCase();
    if (!cleanEmail || !password) {
      throw new Error('Email and password are required.');
    }

    this.hasDrainedCleanupQueue = false;
    this.cleanupDrainInFlight = false;
    clearAllClientCaches();
    setSessionPersistence(rememberMe !== false);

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
      await this.logout();
      throw new Error('Staff profile not found. Please contact the System Owner.');
    }

    if (profile.is_active === false) {
      await this.logout();
      throw new Error('This account has been deactivated. Please contact an administrator.');
    }

    return this.enrichUser(profile as StaffUser);
  }

  async logout(): Promise<void> {
    this.hasDrainedCleanupQueue = false;
    this.cleanupDrainInFlight = false;
    this.staffNameCache.clear();
    clearAllClientCaches();
    try {
      await this.sb.auth.signOut({ scope: 'local' });
    } catch {
      // Even when offline or revocation fails, local session is deterministically wiped below
    } finally {
      clearAllClientCaches();
      clearSupabaseLocalSession();
    }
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
      // Server-side Postgres aggregation + pagination (SECURITY INVOKER — RLS intact, zero 1,000-row cap)
      const { data, error } = await this.sb.rpc('rpc_customers_page', {
        p_search: q || null,
        p_sort: sort,
        p_limit: limit,
        p_offset: offset,
      });
      if (error) throw new Error(error.message);

      const payload = (data || {}) as { total?: number; items?: CustomerWithStats[] };
      const total = toNum(payload.total);
      const items: CustomerWithStats[] = (payload.items || []).map((row) => ({
        ...row,
        shipment_count: toNum(row.shipment_count),
        total_weight_kg: Number(toNum(row.total_weight_kg).toFixed(2)),
      }));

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
    _userId: string
  ): Promise<CustomerMergeResult> {
    if (sourceCustomerId === targetCustomerId) {
      throw new Error('Source and target customers must be different.');
    }

    const { data, error } = await this.sb.rpc('rpc_merge_customers', {
      p_source_customer_id: sourceCustomerId,
      p_target_customer_id: targetCustomerId,
    });
    if (error) throw new Error(error.message);

    const target = await this.getCustomerById(targetCustomerId);
    if (!target) throw new Error('Target customer not found.');

    const res = (data || {}) as { parcels_moved_count?: number; sub_names_moved_count?: number };
    this.markResourcesStale(['customers', 'parcels', 'boxes', 'couriers', 'kpi']);
    return {
      targetCustomer: target,
      parcelsMovedCount: toNum(res.parcels_moved_count),
      subNamesMovedCount: toNum(res.sub_names_moved_count),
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
        reweigh_kg: row.reweigh_kg == null ? null : toNum(row.reweigh_kg),
        contents: parseContents(row.contents),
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

    const isReturnedState = p.status === 'to_be_returned' || p.status === 'returned';
    const placeOf = (courier: Courier | null, box?: Box | null): ParcelStatusLocation['status'] => {
      const s = courier ? courier.status : box?.status;
      if (s === 'in_transit' || s === 'in_ygn' || s === 'delivered') return s;
      return 'packed';
    };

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
                content_id: ph.content_id ?? null,
                url: fullUrl,
                thumbnail_url: thumbUrl,
                storage_path: ph.storage_path,
                thumbnail_path: ph.thumbnail_path || undefined,
              };
            });

      const contents = it.contents;
      const packageName = it.item_name || it.name_on_parcel;

      // Where this package (or some of its items) went
      const links: { link: { qty: number; content_id?: string | null }; type: 'box' | 'courier'; loc: Omit<ParcelStatusLocation, 'item_name' | 'qty' | 'status'>; status: ParcelStatusLocation['status'] }[] = [];
      for (const bi of pBoxItems.filter((r) => r.parcel_item_id === it.id)) {
        const box = unwrapOne(bi.box);
        if (!box) continue;
        const courier = unwrapOne(box.courier);
        links.push({
          link: { qty: toNum(bi.qty), content_id: bi.content_id ?? null },
          type: 'box',
          loc: { type: 'box', id: box.id, code: box.box_code, label: `${box.box_code}${courier ? ` • Truck: ${courier.truck_no}` : ''}` },
          status: placeOf(courier, box),
        });
      }
      for (const li of pLooseItems.filter((r) => r.parcel_item_id === it.id)) {
        const courier = unwrapOne(li.courier);
        if (!courier) continue;
        links.push({
          link: { qty: toNum(li.qty), content_id: li.content_id ?? null },
          type: 'courier',
          loc: { type: 'courier', id: courier.id, code: courier.courier_code, label: `Truck: ${courier.truck_no}` },
          status: placeOf(courier),
        });
      }

      let wholeMoved = false;
      let anyPacked = false;
      let anyInTransit = false;
      let anyDelivered = false;
      let movedKg = 0;
      const movedByLine = new Map<string, number>();
      const lineLocations = new Map<string, ParcelStatusLocation[]>();
      const itemLocations: ParcelStatusLocation[] = [];

      for (const { link, loc, status } of links) {
        if (status === 'packed') anyPacked = true;
        else if (status === 'delivered') anyDelivered = true;
        else anyInTransit = true;

        const line = link.content_id ? contents.find((c) => c.id === link.content_id) : undefined;
        const locEntry: ParcelStatusLocation = {
          ...loc,
          item_name: packageName,
          content_name: line ? line.name : undefined,
          qty: line ? link.qty : 1,
          weight_kg: line ? (contentWeight(line, link.qty) ?? 0) : undefined,
          status,
        };
        if (line) {
          movedByLine.set(line.id, (movedByLine.get(line.id) || 0) + link.qty);
          movedKg += contentWeight(line, link.qty) ?? 0;
          lineLocations.set(line.id, [...(lineLocations.get(line.id) || []), locEntry]);
        } else {
          wholeMoved = true;
        }
        locations.push(locEntry);
        itemLocations.push(locEntry);
      }

      const enrichedContents = contents.map((c) => ({
        ...c,
        stored_qty: wholeMoved || isReturnedState ? 0 : Math.max(0, c.qty - (movedByLine.get(c.id) || 0)),
        locations: lineLocations.get(c.id) || [],
      }));
      const allLinesOut = contents.length > 0 && enrichedContents.every((c) => c.stored_qty === 0) && movedByLine.size > 0;

      // Counts are in packages: a package is "stored" while it (or what is left of it) is in the warehouse
      const itemStored = isReturnedState || wholeMoved || allLinesOut ? 0 : 1;
      const itemPacked = anyPacked ? 1 : 0;
      const itemInTransit = anyInTransit ? 1 : 0;
      const itemDelivered = anyDelivered ? 1 : 0;
      totalStored += itemStored;
      totalPacked += itemPacked;
      totalInTransit += itemInTransit;
      totalDelivered += itemDelivered;

      // The received weight is the truth: a re-weigh is only a note, so the stages always add up to intake
      const remaining = Math.max(0, (it.weight_kg || 0) - movedKg);
      for (const loc of itemLocations) if (loc.weight_kg === undefined) loc.weight_kg = Number(remaining.toFixed(2));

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
        reweigh_kg: it.reweigh_kg,
        length_cm: it.length_cm,
        width_cm: it.width_cm,
        height_cm: it.height_cm,
        size_note: it.size_note ?? null,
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
        contents: enrichedContents,
        contents_weight_kg: contentsWeight(contents),
        opened: movedByLine.size > 0,
        remaining_weight_kg: Number(remaining.toFixed(2)),
      });
    }

    // Totals: number of packages and their measured weights
    const calculatedTotalQty = pItems.length || p.total_qty;
    const calculatedTotalWeight = pItems.length ? pItems.reduce((s, it) => s + (it.weight_kg || 0), 0) : p.total_weight_kg;

    const breakdown: ParcelStatusBreakdown = {
      stored_qty: totalStored,
      packed_qty: totalPacked,
      in_transit_qty: totalInTransit,
      delivered_qty: totalDelivered,
      locations,
    };

    let primaryStatus: ParcelStatus = p.status || 'stored';
    if (isReturnedState) {
      primaryStatus = p.status;
    } else if (totalStored === 0 && totalPacked === 0 && totalInTransit === 0 && totalDelivered > 0) {
      primaryStatus = 'delivered';
    } else if (totalInTransit > 0) {
      primaryStatus = 'in_transit';
    } else if (totalPacked > 0) {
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
    if (photoMode === 'thumbnail') {
      // List & picker views only display 1 thumbnail per item — never sign unseen photos #2..#12
      for (const row of rows) {
        const seenItems = new Set<string>();
        for (const ph of asArray(row.parcel_photos)) {
          const itemKey = `${ph.parcel_item_id || '__parcel__'}:${ph.content_id || ''}`;
          if (seenItems.has(itemKey)) continue;
          seenItems.add(itemKey);
          const thumbKey = ph.thumbnail_path || ph.storage_path;
          if (thumbKey) pathsToSign.push(thumbKey);
        }
      }
    } else if (photoMode === 'full') {
      for (const row of rows) {
        collectPhotoPaths(asArray(row.parcel_photos), 'full', pathsToSign);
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
    if (filters?.status || filters?.query || filters?.date || filters?.limit) {
      const res = await this.getParcelsPaginated({
        ...filters,
        limit: filters?.limit ?? 500,
        offset: filters?.offset ?? 0,
      });
      return res.items;
    }

    // Complete range-paginated fetch (no 1,000-row truncation, zero photo signing) for CSV export & merge checks
    const allRaw: RawNestedParcel[] = [];
    let from = 0;
    while (true) {
      let query = this.sb
        .from('parcels')
        .select(SELECT_PARCEL_BASE)
        .order(filters?.customerId ? 'received_at' : 'created_at', { ascending: false })
        .range(from, from + EXPORT_RANGE_BATCH_SIZE - 1);

      if (filters?.customerId) {
        query = query.eq('customer_id', filters.customerId);
      }

      const { data, error } = await query;
      if (error) throw new Error(error.message);
      const batch = (data || []) as unknown as RawNestedParcel[];
      allRaw.push(...batch);
      if (batch.length < EXPORT_RANGE_BATCH_SIZE) break;
      from += EXPORT_RANGE_BATCH_SIZE;
    }

    const emptySigned = new Map<string, string>();
    return allRaw.map((r) => this.mapNestedParcelSync(r, 'none', emptySigned));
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
      // Step 1: Server-side Postgres filter, search, split-parcel breakdown, counts & page IDs (zero 1,000-row cap!)
      const { data: rpcData, error: rpcErr } = await this.sb.rpc('rpc_parcels_page', {
        p_date: date,
        p_status: status || null,
        p_search: q || null,
        p_customer_id: customerId || null,
        p_limit: limit,
        p_offset: offset,
        p_tz_offset_minutes: new Date().getTimezoneOffset(),
      });
      if (rpcErr) throw new Error(rpcErr.message);

      const payload = (rpcData || {}) as {
        ids?: string[];
        total?: number;
        totalPieces?: number;
        totalWeightKg?: number;
        counts?: ParcelTabCounts;
      };

      const ids = Array.isArray(payload.ids) ? payload.ids : [];
      const total = toNum(payload.total);
      const totalPieces = toNum(payload.totalPieces);
      const totalWeightKg = Number(toNum(payload.totalWeightKg).toFixed(2));
      const counts: ParcelTabCounts = {
        all: toNum(payload.counts?.all),
        stored: toNum(payload.counts?.stored),
        packed: toNum(payload.counts?.packed),
        in_transit: toNum(payload.counts?.in_transit),
        delivered: toNum(payload.counts?.delivered),
        to_be_returned: toNum(payload.counts?.to_be_returned),
        returned: toNum(payload.counts?.returned),
      };

      if (ids.length === 0) {
        return {
          items: [],
          total,
          hasMore: false,
          counts,
          totalPieces,
          totalWeightKg,
        };
      }

      // Step 2: Hydrate ONLY the <= limit parcel rows for this page + 1 batch call for visible thumbnails
      const { data: rawRows, error } = await this.sb
        .from('parcels')
        .select(SELECT_PARCEL_WITH_PHOTOS)
        .in('id', ids);
      if (error) throw new Error(error.message);

      const rawById = new Map<string, RawNestedParcel>(
        ((rawRows || []) as unknown as RawNestedParcel[]).map((r) => [r.id, r])
      );
      const orderedRaw = ids.map((id) => rawById.get(id)).filter((r): r is RawNestedParcel => Boolean(r));
      const items = await this.hydrateNestedParcels(orderedRaw, 'thumbnail');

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

    // Detail view: 1 nested DB query + batch-sign FULL resolution photos + creator name on demand
    const rawParcel = data as unknown as RawNestedParcel;
    const [hydrated, createdByName] = await Promise.all([
      this.hydrateNestedParcels([rawParcel], 'full'),
      this.resolveStaffDisplayName(rawParcel.created_by),
    ]);
    if (!hydrated[0]) return null;
    return {
      ...hydrated[0],
      created_by_name: createdByName,
    };
  }

  async getParcelByCode(code: string): Promise<ParcelWithDetails | null> {
    const { data, error } = await this.sb
      .from('parcels')
      .select(SELECT_PARCEL_WITH_PHOTOS)
      .eq('parcel_code', code.trim().toUpperCase())
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) return null;
    const rawParcel = data as unknown as RawNestedParcel;
    const [hydrated, createdByName] = await Promise.all([
      this.hydrateNestedParcels([rawParcel], 'full'),
      this.resolveStaffDisplayName(rawParcel.created_by),
    ]);
    if (!hydrated[0]) return null;
    return {
      ...hydrated[0],
      created_by_name: createdByName,
    };
  }

  async createParcel(input: CreateParcelInput, userId: string): Promise<ParcelWithDetails> {
    if (!input.items || input.items.length === 0) {
      throw new Error('A parcel must contain at least 1 package item.');
    }

    if (input.items.some((it) => (it.photos?.length || 0) > MAX_PHOTOS_PER_ITEM)) {
      throw new Error(`Maximum ${MAX_PHOTOS_PER_ITEM} photos allowed per package.`);
    }

    const parcelCode = await this.getNextParcelCode();
    const parcelId = crypto.randomUUID();
    const now = new Date().toISOString();

    let totalQty = 0;
    let totalWeight = 0;
    const itemRows: Array<Record<string, unknown>> = [];
    const itemPhotoJobs: PhotoJob[] = [];

    for (let i = 0; i < input.items.length; i++) {
      const itemIn = input.items[i];
      const itemId = crypto.randomUUID();
      const row = packageRow(itemIn, { id: itemId, parcel_id: parcelId, item_index: i + 1, created_at: now });
      totalQty += 1;
      totalWeight += row.weight_kg;
      itemRows.push(row);
      itemPhotoJobs.push(...photoJobs(itemId, itemIn, row.contents));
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

    // Upload photos + thumbnails to private storage & batch insert photo path rows (with orphan cleanup on failure)
    if (itemPhotoJobs.length > 0) {
      const uploadedRows: Array<Record<string, unknown>> = [];
      const uploadedPaths: Array<string | null> = [];
      try {
        for (const job of itemPhotoJobs) {
          const uploaded = await this.uploadPhotoWithThumbnail(`parcels/${parcelId}`, job.blob);
          uploadedPaths.push(uploaded.storage_path, uploaded.thumbnail_path);
          uploadedRows.push({
            id: crypto.randomUUID(),
            parcel_id: parcelId,
            parcel_item_id: job.itemId,
            content_id: job.contentId,
            storage_path: uploaded.storage_path,
            thumbnail_path: uploaded.thumbnail_path,
            created_at: now,
          });
        }
        const { error: phErr } = await this.sb.from('parcel_photos').insert(uploadedRows);
        if (phErr) throw new Error(phErr.message);
      } catch (err) {
        await this.removeStoragePaths(uploadedPaths);
        throw err;
      }
    }

    // Audit entry is written authoritatively by Postgres trigger `trg_audit_parcels`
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
    _userId: string
  ): Promise<ParcelWithDetails> {
    const [{ data: parcelRow, error: pErr }, { data: existingItems, error: iErr }] = await Promise.all([
      this.sb.from('parcels').select('id, status').eq('id', parcelId).maybeSingle(),
      this.sb.from('parcel_items').select('id, item_index, weight_kg').eq('parcel_id', parcelId),
    ]);
    if (pErr) throw new Error(pErr.message);
    if (iErr) throw new Error(iErr.message);
    if (!parcelRow) throw new Error('Parcel not found.');
    if (parcelRow.status === 'delivered' || RETURN_STATES.includes(parcelRow.status)) {
      throw new Error('Packages can no longer be added to this parcel.');
    }
    if ((itemIn.photos?.length || 0) > MAX_PHOTOS_PER_ITEM) {
      throw new Error(`Maximum ${MAX_PHOTOS_PER_ITEM} photos allowed per package.`);
    }

    const maxIdx = (existingItems || []).reduce((m, r) => Math.max(m, toNum(r.item_index)), 0);
    const itemId = crypto.randomUUID();
    const now = new Date().toISOString();
    const row = packageRow(itemIn, { id: itemId, parcel_id: parcelId, item_index: maxIdx + 1, created_at: now });

    const { error: insErr } = await this.sb.from('parcel_items').insert(row);
    if (insErr) throw new Error(insErr.message);

    await this.uploadItemPhotos(parcelId, photoJobs(itemId, itemIn, row.contents), now);

    const totalQty = (existingItems || []).length + 1;
    const totalWeight = (existingItems || []).reduce((s, r) => s + toNum(r.weight_kg), 0) + row.weight_kg;
    await this.sb
      .from('parcels')
      .update({ total_qty: totalQty, total_weight_kg: Number(totalWeight.toFixed(2)) })
      .eq('id', parcelId);

    this.markResourcesStale(['parcels', 'customers', 'kpi']);
    return (await this.getParcelById(parcelId))!;
  }

  /** Upload package photos (with their item-line tag) and add their rows; removes uploads if the insert fails. */
  private async uploadItemPhotos(parcelId: string, jobs: PhotoJob[], now: string): Promise<void> {
    if (jobs.length === 0) return;
    const rows: Array<Record<string, unknown>> = [];
    const paths: Array<string | null> = [];
    try {
      for (const job of jobs) {
        const uploaded = await this.uploadPhotoWithThumbnail(`parcels/${parcelId}`, job.blob);
        paths.push(uploaded.storage_path, uploaded.thumbnail_path);
        rows.push({
          id: crypto.randomUUID(),
          parcel_id: parcelId,
          parcel_item_id: job.itemId,
          content_id: job.contentId,
          storage_path: uploaded.storage_path,
          thumbnail_path: uploaded.thumbnail_path,
          created_at: now,
        });
      }
      const { error } = await this.sb.from('parcel_photos').insert(rows);
      if (error) throw new Error(error.message);
    } catch (err) {
      await this.removeStoragePaths(paths);
      throw err;
    }
  }

  async updateParcelStatus(
    parcelId: string,
    toStatus: ParcelStatus,
    _userId: string,
    note?: string
  ): Promise<ParcelWithDetails> {
    const { error } = await this.sb.rpc('rpc_admin_set_parcel_return_status', {
      p_parcel_id: parcelId,
      p_to_status: toStatus,
      p_note: note || null,
    });
    if (error) throw new Error(error.message);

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

  async removePackage(itemId: string, _userId: string): Promise<ParcelWithDetails> {
    const { data: row, error: fErr } = await this.sb.from('parcel_items').select('parcel_id').eq('id', itemId).maybeSingle();
    if (fErr) throw new Error(fErr.message);
    if (!row) throw new Error('Package not found.');
    const { data: photoRows } = await this.sb.from('parcel_photos').select('storage_path, thumbnail_path').eq('parcel_item_id', itemId);
    // Server checks: nothing moved, at least one package stays, return lock; renumbers and logs it
    const { error } = await this.sb.rpc('rpc_remove_package', { p_item_id: itemId });
    if (error) throw new Error(error.message);
    await this.removeStoragePaths((photoRows || []).flatMap((p) => [p.storage_path, p.thumbnail_path]));
    this.markResourcesStale(['parcels', 'customers', 'kpi']);
    return (await this.getParcelById(row.parcel_id as string))!;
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

    // Capture photo paths before DB delete, then delete DB row FIRST so rejected deletes
    // (e.g. packed/delivered parcel) never remove live Storage objects.
    // On DB delete success, `trg_parcel_photos_enqueue_cleanup` authorizes & queues cleanup.
    const { data: photoRows } = await this.sb
      .from('parcel_photos')
      .select('storage_path, thumbnail_path')
      .eq('parcel_id', parcelId);

    const paths = (photoRows || []).flatMap((r) => [r.storage_path, r.thumbnail_path]);

    const { error: delErr } = await this.sb.from('parcels').delete().eq('id', parcelId);
    if (delErr) throw new Error(delErr.message);

    await this.removeStoragePaths(paths);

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
    _userId: string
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
      size_note?: string | null;
      new_photos?: Blob[];
      contents?: CreatePackageContentInput[];
      reweigh_kg?: number | null;
    },
    _userId: string
  ): Promise<ParcelWithDetails> {
    const { data: itemRow, error: fErr } = await this.sb.from('parcel_items').select('id, parcel_id').eq('id', itemId).maybeSingle();
    if (fErr || !itemRow) throw new Error('Parcel item not found');
    const parcelId = itemRow.parcel_id as string;

    // Same edit rules as the screens: return lock, moved items keep their kg, weight locked once opened
    const [enriched, me] = await Promise.all([this.getParcelById(parcelId), this.getCurrentUser()]);
    const current = enriched?.items.find((x) => x.id === itemId);
    if (enriched && RETURN_STATES.includes(enriched.status) && me?.role !== 'admin') {
      throw new Error('This parcel is flagged for return and is locked.');
    }
    if (enriched && current) checkPackageEdit(current, enriched.status, me?.role, data);

    const updates: Record<string, unknown> = {};
    if (data.item_name !== undefined) updates.item_name = data.item_name.trim();
    if (data.sub_name_id !== undefined) updates.sub_name_id = data.sub_name_id;
    if (data.name_on_parcel !== undefined) updates.name_on_parcel = data.name_on_parcel.trim();
    // One package = one carton: its weight is the scale reading
    if (data.weight_kg !== undefined) {
      const w = Number(Number(data.weight_kg).toFixed(2));
      updates.weight_kg = w;
      updates.weight_per_piece_kg = w;
      updates.qty = 1;
    }
    if (data.contents !== undefined) updates.contents = normalizeContents(data.contents, current?.contents);
    if (data.reweigh_kg !== undefined) updates.reweigh_kg = data.reweigh_kg;
    if (data.length_cm !== undefined) updates.length_cm = Number(data.length_cm) || 0;
    if (data.width_cm !== undefined) updates.width_cm = Number(data.width_cm) || 0;
    if (data.height_cm !== undefined) updates.height_cm = Number(data.height_cm) || 0;
    if (data.size_note !== undefined) updates.size_note = data.size_note?.trim() || null;

    if (Object.keys(updates).length > 0) {
      const { error: uErr } = await this.sb.from('parcel_items').update(updates).eq('id', itemId);
      if (uErr) throw new Error(uErr.message);
    }

    if (data.new_photos && data.new_photos.length > 0) {
      for (const blob of data.new_photos) {
        await this.addParcelPhoto(parcelId, itemId, blob);
      }
    }

    // Parent totals: number of packages and their measured weights
    const { data: allItems } = await this.sb.from('parcel_items').select('weight_kg').eq('parcel_id', parcelId);
    const totalWeight = (allItems || []).reduce((s, r) => s + toNum(r.weight_kg), 0);
    await this.sb
      .from('parcels')
      .update({ total_qty: (allItems || []).length, total_weight_kg: Number(totalWeight.toFixed(2)) })
      .eq('id', parcelId);

    this.markResourcesStale(['parcels', 'customers', 'boxes', 'couriers', 'kpi']);
    return (await this.getParcelById(parcelId))!;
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
      content_id: r.content_id ?? null,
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
    const [{ data: parcelRow }, { count: boxRefCount }, { count: looseRefCount }, { count }] = await Promise.all([
      this.sb.from('parcels').select('id, status').eq('id', parcelId).maybeSingle(),
      this.sb.from('box_items').select('id', { count: 'exact', head: true }).eq('parcel_id', parcelId),
      this.sb.from('courier_loose_items').select('id', { count: 'exact', head: true }).eq('parcel_id', parcelId),
      parcelItemId
        ? this.sb.from('parcel_photos').select('id', { count: 'exact', head: true }).eq('parcel_id', parcelId).eq('parcel_item_id', parcelItemId)
        : this.sb.from('parcel_photos').select('id', { count: 'exact', head: true }).eq('parcel_id', parcelId).is('parcel_item_id', null),
    ]);

    if (!parcelRow) throw new Error('Parcel not found.');
    if (parcelRow.status !== 'stored' || (boxRefCount ?? 0) > 0 || (looseRefCount ?? 0) > 0) {
      throw new Error('Parcel photos can only be added while the parcel is in Stored status.');
    }

    if ((count ?? 0) >= MAX_PHOTOS_PER_ITEM) {
      throw new Error(`Maximum ${MAX_PHOTOS_PER_ITEM} photos allowed per package.`);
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

    // Delete DB row FIRST so rejected deletes never leave broken photo links
    const { error } = await this.sb.from('parcel_photos').delete().eq('id', photoId);
    if (error) throw new Error(error.message);

    if (row) {
      await this.removeStoragePaths([row.storage_path, row.thumbnail_path]);
    }
    this.markResourcesStale(['parcels', 'boxes', 'couriers']);
  }

  async setParcelPhotoContent(photoId: string, contentId: string | null): Promise<void> {
    const { error } = await this.sb.rpc('rpc_set_photo_content', { p_photo_id: photoId, p_content_id: contentId });
    if (error) throw new Error(error.message);
    this.markResourcesStale(['parcels', 'boxes', 'couriers']);
  }

  // --------------------------------------------------------------------------
  // Boxes (Repacking) — Single-Request PostgREST Nested Joins
  // --------------------------------------------------------------------------
  /** Fully worked-out parcels (all their box / truck entries) for the given ids, so packages and weights match the parcel pages. */
  private async fetchParcelMap(parcelIds: string[], photoMode: PhotoSignMode): Promise<Map<string, ParcelWithDetails>> {
    const ids = Array.from(new Set(parcelIds.filter(Boolean)));
    const map = new Map<string, ParcelWithDetails>();
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const { data, error } = await this.sb
        .from('parcels')
        .select(photoMode === 'none' ? SELECT_PARCEL_BASE : SELECT_PARCEL_WITH_PHOTOS)
        .in('id', chunk);
      if (error) throw new Error(error.message);
      const parcels = await this.hydrateNestedParcels((data || []) as unknown as RawNestedParcel[], photoMode);
      for (const p of parcels) map.set(p.id, p);
    }
    return map;
  }

  /** One box / truck entry, built from its worked-out parcel. */
  private buildLinkEntry(
    link: { id: string; parcel_id: string; parcel_item_id: string; content_id?: string | null; qty: number },
    parcelMap: Map<string, ParcelWithDetails>
  ): BoxItemWithParcel | null {
    const parcel = parcelMap.get(link.parcel_id);
    if (!parcel) return null;
    const item = parcel.items.find((it) => it.id === link.parcel_item_id);
    if (!item) return null;
    const qty = toNum(link.qty);
    const w = linkWeight(item, { content_id: link.content_id ?? null, qty });
    return {
      id: link.id,
      parcel_id: parcel.id,
      parcel_item_id: item.id,
      parcel,
      item,
      content: w.content,
      qty,
      weight_kg: w.weight_kg,
      weight_known: w.known,
    };
  }

  private collectBoxPhotoPaths(
    row: RawNestedBox,
    photoMode: PhotoSignMode,
    out: string[],
    maxCount?: number
  ): void {
    if (photoMode === 'none') return;
    if (photoMode === 'thumbnail' && maxCount !== undefined) {
      let remaining = maxCount;
      for (const ph of asArray(row.box_photos)) {
        if (remaining <= 0) return;
        const key = ph.thumbnail_path || ph.storage_path;
        if (key) {
          out.push(key);
          remaining -= 1;
        }
      }
      for (const bi of asArray(row.box_items)) {
        if (remaining <= 0) return;
        const it = unwrapOne(bi.item);
        if (!it) continue;
        for (const ph of asArray(it.parcel_photos)) {
          if (remaining <= 0) return;
          const key = ph.thumbnail_path || ph.storage_path;
          if (key) {
            out.push(key);
            remaining -= 1;
          }
        }
      }
      return;
    }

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
    parcelMap: Map<string, ParcelWithDetails>,
    overrideCourier?: Courier | null
  ): BoxWithDetails {
    const courier = overrideCourier !== undefined ? overrideCourier : unwrapOne(raw.courier);
    const bItems = asArray(raw.box_items);
    const bPhotos = asArray(raw.box_photos);

    const items: BoxItemWithParcel[] = [];
    let totalPieces = 0;
    let contentPieces = 0;
    let totalWeight = 0;

    for (const bi of bItems) {
      const entry = this.buildLinkEntry(bi, parcelMap);
      if (!entry) continue;
      if (entry.content) contentPieces += entry.qty;
      else totalPieces += 1;
      totalWeight += entry.weight_kg;
      items.push(entry);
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
      weight_kg: raw.weight_kg == null ? null : toNum(raw.weight_kg),
      length_cm: raw.length_cm == null ? null : toNum(raw.length_cm),
      width_cm: raw.width_cm == null ? null : toNum(raw.width_cm),
      height_cm: raw.height_cm == null ? null : toNum(raw.height_cm),
      size_note: raw.size_note ?? null,
      created_by: raw.created_by,
      created_at: raw.created_at,
      courier,
      items,
      parcels_count: items.length,
      content_pieces: contentPieces,
      contents_weight_kg: Number(totalWeight.toFixed(2)),
      total_pieces: totalPieces,
      // A weighed box counts its scale reading (carton included), else what is inside
      total_weight_kg: raw.weight_kg != null && toNum(raw.weight_kg) > 0 ? toNum(raw.weight_kg) : Number(totalWeight.toFixed(2)),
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
    if (photoMode === 'thumbnail') {
      // Box cards render at most 3 thumbnails — sign only those 3 per box on list load
      for (const row of rows) this.collectBoxPhotoPaths(row, 'thumbnail', pathsToSign, 3);
    } else if (photoMode === 'full') {
      for (const row of rows) this.collectBoxPhotoPaths(row, 'full', pathsToSign);
    }
    const [signedMap, parcelMap] = await Promise.all([
      pathsToSign.length > 0 ? this.signPathsBatch(pathsToSign) : Promise.resolve(new Map<string, string>()),
      this.fetchParcelMap(rows.flatMap((r) => asArray(r.box_items).map((bi) => bi.parcel_id)), photoMode),
    ]);
    return rows.map((r) => this.mapNestedBoxSync(r, photoMode, signedMap, parcelMap));
  }

  async getBoxes(): Promise<BoxWithDetails[]> {
    // Complete range-paginated fetch (no 1,000-row truncation, zero photo signing) for CSV export
    const allRaw: RawNestedBox[] = [];
    let from = 0;
    while (true) {
      const { data, error } = await this.sb
        .from('boxes')
        .select(SELECT_BOX_BASE)
        .order('created_at', { ascending: false })
        .range(from, from + EXPORT_RANGE_BATCH_SIZE - 1);
      if (error) throw new Error(error.message);
      const batch = (data || []) as unknown as RawNestedBox[];
      allRaw.push(...batch);
      if (batch.length < EXPORT_RANGE_BATCH_SIZE) break;
      from += EXPORT_RANGE_BATCH_SIZE;
    }
    return this.hydrateNestedBoxes(allRaw, 'none');
  }

  async getBoxesPaginated(filters?: BoxFilters): Promise<PaginatedResult<BoxWithDetails>> {
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 15;
    const offset = filters?.offset && filters.offset > 0 ? filters.offset : 0;
    const q = filters?.query?.trim().toLowerCase() || '';
    const date = filters?.date || 'all';
    const unassignedOnly = Boolean(filters?.unassignedOnly);

    const cacheKey = getBoxesPageCacheKey({ date, query: q, unassignedOnly, limit, offset });
    const cached = dataQueryCache.get<PaginatedResult<BoxWithDetails>>(cacheKey);
    if (cached) return cached;

    return dataQueryCache.dedupe(cacheKey, async () => {
      // Step 1: Server-side Postgres search, date & unassigned filter + page IDs (zero 1,000-row cap!)
      const { data: rpcData, error: rpcErr } = await this.sb.rpc('rpc_boxes_page', {
        p_date: date,
        p_search: q || null,
        p_unassigned_only: unassignedOnly,
        p_limit: limit,
        p_offset: offset,
        p_tz_offset_minutes: new Date().getTimezoneOffset(),
      });
      if (rpcErr) throw new Error(rpcErr.message);

      const payload = (rpcData || {}) as { ids?: string[]; total?: number };
      const ids = Array.isArray(payload.ids) ? payload.ids : [];
      const total = toNum(payload.total);

      if (ids.length === 0) {
        return { items: [], total, hasMore: false };
      }

      // Step 2: Hydrate ONLY the <= limit box rows for this page + visible thumbnails
      const { data: rawRows, error } = await this.sb
        .from('boxes')
        .select(SELECT_BOX_WITH_PHOTOS)
        .in('id', ids);
      if (error) throw new Error(error.message);

      const rawById = new Map<string, RawNestedBox>(
        ((rawRows || []) as unknown as RawNestedBox[]).map((r) => [r.id, r])
      );
      const orderedRaw = ids.map((id) => rawById.get(id)).filter((r): r is RawNestedBox => Boolean(r));
      const items = await this.hydrateNestedBoxes(orderedRaw, 'thumbnail');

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

    // Audit entry is written authoritatively by Postgres trigger `trg_audit_boxes`
    this.markResourcesStale(['boxes']);
    return {
      id,
      box_code: code,
      status: 'active',
      courier_id: null,
      created_by: userId,
      created_at: createdAt,
      courier: null,
      content_pieces: 0,
      contents_weight_kg: 0,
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
    _userId: string,
    contentId?: string | null
  ): Promise<void> {
    // 1 SINGLE atomic, row-locked Postgres RPC (validates box lock, prevents over-allocation, merges entries, updates parcel status & audit log!)
    const { error } = await this.sb.rpc('rpc_pack_item_to_box', {
      p_box_id: boxId,
      p_parcel_id: parcelId,
      p_parcel_item_id: parcelItemId,
      p_qty: contentId ? qty : 1,
      p_content_id: contentId || null,
    });
    if (error) throw new Error(error.message);
    this.markResourcesStale(['boxes', 'parcels', 'kpi']);
  }

  async removeParcelItemPiecesFromBox(boxId: string, boxItemId: string, _userId: string): Promise<void> {
    const { error } = await this.sb.rpc('rpc_unpack_item_from_box', {
      p_box_id: boxId,
      p_box_item_id: boxItemId,
    });
    if (error) throw new Error(error.message);
    this.markResourcesStale(['boxes', 'parcels', 'kpi']);
  }

  async updateBoxDetails(
    boxId: string,
    data: { weight_kg?: number | null; length_cm?: number | null; width_cm?: number | null; height_cm?: number | null; size_note?: string | null },
    _userId: string
  ): Promise<BoxWithDetails> {
    const { error } = await this.sb.rpc('rpc_update_box_details', {
      p_box_id: boxId,
      p_weight_kg: data.weight_kg ?? null,
      p_length_cm: data.length_cm ?? null,
      p_width_cm: data.width_cm ?? null,
      p_height_cm: data.height_cm ?? null,
      p_size_note: data.size_note ?? null,
    });
    if (error) throw new Error(error.message);
    this.markResourcesStale(['boxes', 'couriers', 'kpi']);
    return (await this.getBoxById(boxId))!;
  }

  async deleteBox(boxId: string, _userId: string): Promise<void> {
    // Atomic server-side RPC deletes box_items + box, resyncs parcels, writes audit log,
    // and returns deleted box photo paths so Storage removal runs ONLY AFTER DB commit.
    const { data, error } = await this.sb.rpc('rpc_delete_box', { p_box_id: boxId });
    if (error) throw new Error(error.message);

    const photoPaths = Array.isArray(data) ? (data as string[]) : [];
    if (photoPaths.length > 0) {
      await this.removeStoragePaths(photoPaths);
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
    if (photos.length === 0) {
      return (await this.getBoxById(boxId))!;
    }
    const [{ data: boxRow }, { count }] = await Promise.all([
      this.sb.from('boxes').select('id, status, courier_id').eq('id', boxId).maybeSingle(),
      this.sb.from('box_photos').select('id', { count: 'exact', head: true }).eq('box_id', boxId),
    ]);
    if (!boxRow) throw new Error('Big Box not found.');
    if (boxRow.courier_id || boxRow.status !== 'active') {
      throw new Error('Big Box photos can only be modified while the box is stored in warehouse (not loaded on a truck).');
    }
    if ((count ?? 0) + photos.length > MAX_PHOTOS_PER_BOX) {
      throw new Error(`Maximum ${MAX_PHOTOS_PER_BOX} photos allowed per Big Box.`);
    }

    const rows: Array<Record<string, unknown>> = [];
    const uploadedPaths: Array<string | null> = [];
    try {
      for (const blob of photos) {
        const uploaded = await this.uploadPhotoWithThumbnail(`boxes/${boxId}`, blob);
        uploadedPaths.push(uploaded.storage_path, uploaded.thumbnail_path);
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
    } catch (err) {
      await this.removeStoragePaths(uploadedPaths);
      throw err;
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

    // Delete DB row FIRST so rejected deletes (e.g. locked box) never leave broken photo links
    const { error } = await this.sb.from('box_photos').delete().eq('id', photoId);
    if (error) throw new Error(error.message);

    if (row) {
      await this.removeStoragePaths([row.storage_path, row.thumbnail_path]);
    }
    this.markResourcesStale(['boxes', 'couriers']);
  }

  // --------------------------------------------------------------------------
  // Couriers — Single-Request PostgREST Nested Joins
  // --------------------------------------------------------------------------
  private mapNestedCourierSync(
    raw: RawNestedCourier,
    photoMode: PhotoSignMode,
    signedMap: Map<string, string>,
    parcelMap: Map<string, ParcelWithDetails>
  ): CourierWithDetails {
    const courierObj: Courier = {
      id: raw.id,
      courier_code: raw.courier_code,
      truck_no: raw.truck_no,
      dispatch_date: raw.dispatch_date,
      status: raw.status,
      checkpoint: raw.checkpoint ?? null,
      checkpoint_at: raw.checkpoint_at ?? null,
      created_by: raw.created_by,
      created_at: raw.created_at,
    };

    const cBoxes = asArray(raw.boxes).map((b) =>
      this.mapNestedBoxSync(b, photoMode, signedMap, parcelMap, courierObj)
    );
    const cLooseRows = asArray(raw.courier_loose_items);
    const cPhotos = asArray(raw.courier_photos);

    let totalPieces = 0;
    let totalWeight = 0;
    // A weighed box counts its scale reading (carton included), otherwise its items' kg
    for (const b of cBoxes) {
      totalPieces += b.total_pieces;
      totalWeight += b.total_weight_kg;
    }

    const looseItems: CourierLooseItemWithParcel[] = [];
    for (const li of cLooseRows) {
      const entry = this.buildLinkEntry(li, parcelMap);
      if (!entry) continue;
      if (!entry.content) totalPieces += 1;
      totalWeight += entry.weight_kg;
      looseItems.push(entry);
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
    if (photoMode === 'thumbnail') {
      // Courier cards render at most 3 thumbnails — sign only those 3 per courier on list load
      for (const row of rows) {
        let remaining = 3;
        for (const ph of asArray(row.courier_photos)) {
          if (remaining <= 0) break;
          const key = ph.thumbnail_path || ph.storage_path;
          if (key) {
            pathsToSign.push(key);
            remaining -= 1;
          }
        }
        if (remaining > 0) {
          for (const b of asArray(row.boxes)) {
            if (remaining <= 0) break;
            const before = pathsToSign.length;
            this.collectBoxPhotoPaths(b, 'thumbnail', pathsToSign, remaining);
            remaining -= pathsToSign.length - before;
          }
        }
        if (remaining > 0) {
          for (const li of asArray(row.courier_loose_items)) {
            if (remaining <= 0) break;
            const it = unwrapOne(li.item);
            if (!it) continue;
            for (const ph of asArray(it.parcel_photos)) {
              if (remaining <= 0) break;
              const key = ph.thumbnail_path || ph.storage_path;
              if (key) {
                pathsToSign.push(key);
                remaining -= 1;
              }
            }
          }
        }
      }
    } else if (photoMode === 'full') {
      for (const row of rows) {
        collectPhotoPaths(asArray(row.courier_photos), 'full', pathsToSign);
        for (const b of asArray(row.boxes)) {
          this.collectBoxPhotoPaths(b, 'full', pathsToSign);
        }
        for (const li of asArray(row.courier_loose_items)) {
          const it = unwrapOne(li.item);
          if (it) collectPhotoPaths(asArray(it.parcel_photos), 'full', pathsToSign);
        }
      }
    }
    const parcelIds = rows.flatMap((r) => [
      ...asArray(r.courier_loose_items).map((li) => li.parcel_id),
      ...asArray(r.boxes).flatMap((b) => asArray(b.box_items).map((bi) => bi.parcel_id)),
    ]);
    const [signedMap, parcelMap] = await Promise.all([
      pathsToSign.length > 0 ? this.signPathsBatch(pathsToSign) : Promise.resolve(new Map<string, string>()),
      this.fetchParcelMap(parcelIds, photoMode),
    ]);
    return rows.map((r) => this.mapNestedCourierSync(r, photoMode, signedMap, parcelMap));
  }

  async getCouriers(): Promise<CourierWithDetails[]> {
    // Complete range-paginated fetch (no 1,000-row truncation, zero photo signing) for CSV export
    const allRaw: RawNestedCourier[] = [];
    let from = 0;
    while (true) {
      const { data, error } = await this.sb
        .from('couriers')
        .select(SELECT_COURIER_BASE)
        .order('created_at', { ascending: false })
        .range(from, from + EXPORT_RANGE_BATCH_SIZE - 1);
      if (error) throw new Error(error.message);
      const batch = (data || []) as unknown as RawNestedCourier[];
      allRaw.push(...batch);
      if (batch.length < EXPORT_RANGE_BATCH_SIZE) break;
      from += EXPORT_RANGE_BATCH_SIZE;
    }
    return this.hydrateNestedCouriers(allRaw, 'none');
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
      // Step 1: Server-side Postgres filter, search, exact counts & page IDs (zero 1,000-row cap!)
      const { data: rpcData, error: rpcErr } = await this.sb.rpc('rpc_couriers_page', {
        p_date: date,
        p_status: status || null,
        p_search: q || null,
        p_limit: limit,
        p_offset: offset,
        p_tz_offset_minutes: new Date().getTimezoneOffset(),
      });
      if (rpcErr) throw new Error(rpcErr.message);

      const payload = (rpcData || {}) as {
        ids?: string[];
        total?: number;
        counts?: CourierTabCounts;
      };
      const ids = Array.isArray(payload.ids) ? payload.ids : [];
      const total = toNum(payload.total);
      const counts: CourierTabCounts = {
        all: toNum(payload.counts?.all),
        draft: toNum(payload.counts?.draft),
        in_transit: toNum(payload.counts?.in_transit),
        in_ygn: toNum(payload.counts?.in_ygn),
        delivered: toNum(payload.counts?.delivered),
      };

      if (ids.length === 0) {
        return { items: [], total, hasMore: false, counts };
      }

      // Step 2: Hydrate ONLY the <= limit courier rows for this page + visible thumbnails
      const { data: rawRows, error } = await this.sb
        .from('couriers')
        .select(SELECT_COURIER_WITH_PHOTOS)
        .in('id', ids);
      if (error) throw new Error(error.message);

      const rawById = new Map<string, RawNestedCourier>(
        ((rawRows || []) as unknown as RawNestedCourier[]).map((r) => [r.id, r])
      );
      const orderedRaw = ids.map((id) => rawById.get(id)).filter((r): r is RawNestedCourier => Boolean(r));
      const items = await this.hydrateNestedCouriers(orderedRaw, 'thumbnail');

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

    // Audit entry is written authoritatively by Postgres trigger `trg_audit_couriers`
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
    _userId: string
  ): Promise<CourierWithDetails> {
    const trimmed = truckNo.trim();
    if (!trimmed) throw new Error('Truck number cannot be empty.');

    const { error } = await this.sb
      .from('couriers')
      .update({ truck_no: trimmed })
      .eq('id', courierId);
    if (error) throw new Error(error.message);

    // Audit entry is written authoritatively by Postgres trigger `trg_audit_couriers`
    this.markResourcesStale(['couriers', 'boxes', 'parcels', 'kpi']);
    return (await this.getCourierById(courierId))!;
  }

  async deleteCourier(courierId: string, _userId: string): Promise<void> {
    // Atomic server-side RPC detaches boxes, deletes loose items + courier, resyncs parcels,
    // writes audit log, and returns photo paths so Storage removal runs ONLY AFTER DB commit.
    const { data, error } = await this.sb.rpc('rpc_delete_courier', { p_courier_id: courierId });
    if (error) throw new Error(error.message);

    const photoPaths = Array.isArray(data) ? (data as string[]) : [];
    if (photoPaths.length > 0) {
      await this.removeStoragePaths(photoPaths);
    }

    this.markResourcesStale(['couriers', 'boxes', 'parcels', 'kpi']);
  }

  async addBoxToCourier(courierId: string, boxId: string, _userId: string): Promise<void> {
    const { error } = await this.sb.rpc('rpc_load_box_to_courier', {
      p_courier_id: courierId,
      p_box_id: boxId,
    });
    if (error) throw new Error(error.message);

    this.markResourcesStale(['couriers', 'boxes', 'parcels', 'kpi']);
  }

  async removeBoxFromCourier(courierId: string, boxId: string, _userId: string): Promise<void> {
    const { error } = await this.sb.rpc('rpc_unload_box_from_courier', {
      p_courier_id: courierId,
      p_box_id: boxId,
    });
    if (error) throw new Error(error.message);

    this.markResourcesStale(['couriers', 'boxes', 'parcels', 'kpi']);
  }

  async addLooseParcelItemPiecesToCourier(
    courierId: string,
    parcelId: string,
    parcelItemId: string,
    qty: number,
    _userId: string,
    contentId?: string | null
  ): Promise<void> {
    // 1 SINGLE atomic, row-locked Postgres RPC (validates draft status, prevents over-allocation, merges entries, updates parcel status & audit log!)
    const { error } = await this.sb.rpc('rpc_load_loose_item_to_courier', {
      p_courier_id: courierId,
      p_parcel_id: parcelId,
      p_parcel_item_id: parcelItemId,
      p_qty: contentId ? qty : 1,
      p_content_id: contentId || null,
    });
    if (error) throw new Error(error.message);
    this.markResourcesStale(['couriers', 'parcels', 'kpi']);
  }

  async removeLooseParcelItemPiecesFromCourier(
    courierId: string,
    itemId: string,
    _userId: string
  ): Promise<void> {
    const { error } = await this.sb.rpc('rpc_unload_loose_item_from_courier', {
      p_courier_id: courierId,
      p_loose_item_id: itemId,
    });
    if (error) throw new Error(error.message);
    this.markResourcesStale(['couriers', 'parcels', 'kpi']);
  }

  async setCourierCheckpoint(courierId: string, checkpoint: CourierCheckpoint | null, _userId: string): Promise<CourierWithDetails> {
    // Server checks the truck is in transit and writes the audit row
    const { error } = await this.sb.rpc('rpc_set_courier_checkpoint', { p_courier_id: courierId, p_checkpoint: checkpoint });
    if (error) throw new Error(error.message);
    this.markResourcesStale(['couriers', 'kpi']);
    return (await this.getCourierById(courierId))!;
  }

  async updateCourierStatus(
    courierId: string,
    toStatus: CourierStatus,
    _userId: string,
    note?: string,
    dispatchDate?: string
  ): Promise<CourierWithDetails> {
    // 1 SINGLE atomic Postgres RPC enforces Admin-only Delivered/Revert, updates courier + boxes + all affected parcels + audit logs!
    const { error } = await this.sb.rpc('rpc_transition_courier_status', {
      p_courier_id: courierId,
      p_to_status: toStatus,
      p_note: note || null,
      p_dispatch_date: dispatchDate || (toStatus === 'in_transit' ? getTodayIsoDate() : null),
    });
    if (error) throw new Error(error.message);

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
    return `SK${String(max + 1).padStart(3, '0')}/${currentYearShort}`;
  }

  async addCourierPhotos(courierId: string, photos: Blob[]): Promise<CourierWithDetails> {
    if (photos.length === 0) {
      return (await this.getCourierById(courierId))!;
    }
    const [{ data: courierRow }, { count }] = await Promise.all([
      this.sb.from('couriers').select('id, status').eq('id', courierId).maybeSingle(),
      this.sb.from('courier_photos').select('id', { count: 'exact', head: true }).eq('courier_id', courierId),
    ]);
    if (!courierRow) throw new Error('Courier not found.');
    if (courierRow.status !== 'draft') {
      throw new Error('Truck photos can only be modified while the courier is in Loading (draft) status.');
    }
    if ((count ?? 0) + photos.length > MAX_PHOTOS_PER_COURIER) {
      throw new Error(`Maximum ${MAX_PHOTOS_PER_COURIER} photos allowed per courier truck.`);
    }

    const rows: Array<Record<string, unknown>> = [];
    const uploadedPaths: Array<string | null> = [];
    try {
      for (const blob of photos) {
        const uploaded = await this.uploadPhotoWithThumbnail(`couriers/${courierId}`, blob);
        uploadedPaths.push(uploaded.storage_path, uploaded.thumbnail_path);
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
    } catch (err) {
      await this.removeStoragePaths(uploadedPaths);
      throw err;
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

    // Delete DB row FIRST so rejected deletes never leave broken photo links
    const { error } = await this.sb.from('courier_photos').delete().eq('id', photoId);
    if (error) throw new Error(error.message);

    if (row) {
      await this.removeStoragePaths([row.storage_path, row.thumbnail_path]);
    }
    this.markResourcesStale(['couriers']);
  }

  // --------------------------------------------------------------------------
  // Status History & Audit Logs (Server-authored via Postgres triggers/RPCs)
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
    const requestedLimit = filters?.limit || 100;
    const rows: StatusHistory[] = [];
    let from = 0;

    while (rows.length < requestedLimit) {
      const remaining = requestedLimit - rows.length;
      const batchSize = Math.min(EXPORT_RANGE_BATCH_SIZE, remaining);

      let query = this.sb
        .from('status_history')
        .select(COLS.HISTORY)
        .order('changed_at', { ascending: false })
        .range(from, from + batchSize - 1);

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
      const batch = (logs || []) as StatusHistory[];
      rows.push(...batch);
      if (batch.length < batchSize) break;
      from += batchSize;
    }

    if (rows.length === 0) return [];

    // Resolve staff names & entity codes in bounded chunks (zero N+1, safe past 1,000 rows)
    const fetchInChunks = async <T extends Record<string, unknown>>(
      table: string,
      cols: string,
      ids: string[]
    ): Promise<T[]> => {
      const out: T[] = [];
      for (let i = 0; i < ids.length; i += 200) {
        const slice = ids.slice(i, i + 200);
        const { data } = await this.sb.from(table).select(cols).in('id', slice);
        if (data) out.push(...(data as unknown as T[]));
      }
      return out;
    };

    const staffIds = Array.from(new Set(rows.map((r) => r.changed_by).filter(Boolean)));
    const parcelIds = Array.from(new Set(rows.filter((r) => r.entity_type === 'parcel').map((r) => r.entity_id)));
    const boxIds = Array.from(new Set(rows.filter((r) => r.entity_type === 'box').map((r) => r.entity_id)));
    const courierIds = Array.from(new Set(rows.filter((r) => r.entity_type === 'courier').map((r) => r.entity_id)));
    const custIds = Array.from(new Set(rows.filter((r) => r.entity_type === 'customer').map((r) => r.entity_id)));

    const [staffData, parcelData, boxData, courierData, custData] = await Promise.all([
      staffIds.length > 0 ? fetchInChunks<{ id: string; name: string }>('staff_users', 'id, name', staffIds) : Promise.resolve([]),
      parcelIds.length > 0 ? fetchInChunks<{ id: string; parcel_code: string }>('parcels', 'id, parcel_code', parcelIds) : Promise.resolve([]),
      boxIds.length > 0 ? fetchInChunks<{ id: string; box_code: string }>('boxes', 'id, box_code', boxIds) : Promise.resolve([]),
      courierIds.length > 0 ? fetchInChunks<{ id: string; courier_code: string; truck_no: string }>('couriers', 'id, courier_code, truck_no', courierIds) : Promise.resolve([]),
      custIds.length > 0 ? fetchInChunks<{ id: string; name: string; code: string }>('customers', 'id, name, code', custIds) : Promise.resolve([]),
    ]);

    const staffMap = new Map<string, string>(staffData.map((s) => [s.id, s.name]));
    const parcelMap = new Map<string, string>(parcelData.map((p) => [p.id, p.parcel_code]));
    const boxMap = new Map<string, string>(boxData.map((b) => [b.id, b.box_code]));
    const courierMap = new Map<string, string>(
      courierData.map((c) => [c.id, `Truck ${c.truck_no} (${c.courier_code})`])
    );
    const custMap = new Map<string, string>(
      custData.map((c) => [c.id, `${c.name} (${c.code})`])
    );

    // Deleted records keep the label saved with their audit row; their older rows reuse it
    const savedLabels = new Map<string, string>();
    for (const r of rows) if (r.entity_label) savedLabels.set(r.entity_id, r.entity_label);

    return rows.map((r) => {
      let entityLabel = r.entity_label || savedLabels.get(r.entity_id) || r.entity_id.slice(0, 8);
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
    // Audit history is strictly server-authored by Postgres triggers & SECURITY DEFINER RPCs
    // (direct client INSERT on status_history is revoked).
    return {
      id: crypto.randomUUID(),
      ...entry,
      changed_at: new Date().toISOString(),
    };
  }

  // --------------------------------------------------------------------------
  // Admin Dashboard KPIs (Zero photo URL signing!)
  // --------------------------------------------------------------------------
  async getAdminKPIs(dateRange?: { from?: string; to?: string }): Promise<AdminKPIData> {
    // Free-Tier-friendly background queue drain: runs without blocking UI, and only marks
    // done when confirmed empty (if a batch fails or >20 items remain, next Dashboard visit retries).
    if (!this.hasDrainedCleanupQueue && !this.cleanupDrainInFlight) {
      this.cleanupDrainInFlight = true;
      void drainPendingStorageCleanup(this.sb, STORAGE_BUCKET, 20, {
        retryDelayMs: 300,
        onDevError: (msg) => {
          if (import.meta.env.DEV) {
            console.error('Background storage cleanup drain failed:', msg);
          }
        },
      })
        .then((res) => {
          if (res.ok && !res.hasMore) {
            this.hasDrainedCleanupQueue = true;
          }
        })
        .finally(() => {
          this.cleanupDrainInFlight = false;
        });
    }

    const cacheKey = getAdminKpiCacheKey(dateRange);
    const cached = dataQueryCache.get<AdminKPIData>(cacheKey);
    if (cached) return cached;

    return dataQueryCache.dedupe(cacheKey, async () => {
      // Server-side Postgres KPI aggregation across ALL rows (zero 1,000-row cap, zero photo signing!)
      // paired in parallel with compact activeCouriers list (draft/in_transit trucks only).
      const [{ data: kpiData, error: kpiErr }, { data: rawActiveCouriers, error: cErr }] =
        await Promise.all([
          this.sb.rpc('rpc_admin_kpis', {
            p_from_date: dateRange?.from || null,
            p_to_date: dateRange?.to || null,
            p_tz_offset_minutes: new Date().getTimezoneOffset(),
          }),
          this.sb
            .from('couriers')
            .select(SELECT_COURIER_BASE)
            .in('status', ['draft', 'in_transit', 'in_ygn'])
            .order('created_at', { ascending: false }),
        ]);

      if (kpiErr) throw new Error(kpiErr.message);
      if (cErr) throw new Error(cErr.message);

      const activeCouriers = await this.hydrateNestedCouriers((rawActiveCouriers || []) as unknown as RawNestedCourier[], 'none');

      const k = (kpiData || {}) as Partial<AdminKPIData>;

      return {
        intakeCount: toNum(k.intakeCount),
        intakePieces: toNum(k.intakePieces),
        intakeWeightKg: Number(toNum(k.intakeWeightKg).toFixed(2)),
        storedParcelsCount: toNum(k.storedParcelsCount),
        storedPieces: toNum(k.storedPieces),
        storedWeightKg: Number(toNum(k.storedWeightKg).toFixed(2)),
        storedBoxesCount: toNum(k.storedBoxesCount),
        packingWeightKg: Number(toNum(k.packingWeightKg).toFixed(2)),
        inTransitParcelsCount: toNum(k.inTransitParcelsCount),
        inTransitBoxesCount: toNum(k.inTransitBoxesCount),
        inTransitWeightKg: Number(toNum(k.inTransitWeightKg).toFixed(2)),
        activeTrucksCount: toNum(k.activeTrucksCount),
        deliveredParcelsCount: toNum(k.deliveredParcelsCount),
        deliveredPieces: toNum(k.deliveredPieces),
        deliveredWeightKg: Number(toNum(k.deliveredWeightKg).toFixed(2)),
        toBeReturnedCount: toNum(k.toBeReturnedCount),
        toBeReturnedPieces: toNum(k.toBeReturnedPieces),
        toBeReturnedWeightKg: Number(toNum(k.toBeReturnedWeightKg).toFixed(2)),
        returnedCount: toNum(k.returnedCount),
        returnedPieces: toNum(k.returnedPieces),
        returnedWeightKg: Number(toNum(k.returnedWeightKg).toFixed(2)),
        dailyTrends: Array.isArray(k.dailyTrends) ? (k.dailyTrends as DailyVolumeTrend[]) : [],
        topCustomers: Array.isArray(k.topCustomers) ? k.topCustomers : [],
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
