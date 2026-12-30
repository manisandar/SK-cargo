import { db } from './db';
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
  CourierCheckpoint,
  COURIER_CHECKPOINTS,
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
  BoxItem,
  CourierLooseItem,
  PackageContentWithDetails,
} from '../types';
import { checkPackageEdit, contentWeight, contentsWeight, isLegacyItem, migrateLegacyItem, migrateLegacyLink, normalizeContents, packageState, RETURN_STATES } from './packageModel';
import {
  SEED_USERS,
  SEED_CUSTOMERS,
  SEED_SUB_NAMES,
  SEED_BOXES,
  SEED_COURIERS,
  SEED_PARCELS,
  ITEMS, LINKS, LOOSE, HISTORY,
  PHOTO_PLAN, BOX_PHOTO_PLAN, COURIER_PHOTO_PLAN, DEMO_SEED_VERSION,
} from './seedData';
import { getTodayIsoDate, formatLocalDate } from '../utils/date';

// SSR / Node safe localStorage / sessionStorage helper supporting Remember Me
const safeStorage = {
  getItem: (key: string): string | null => {
    if (typeof window !== 'undefined') {
      return window.localStorage?.getItem(key) || window.sessionStorage?.getItem(key) || null;
    }
    return null;
  },
  setItem: (key: string, value: string, remember: boolean = true): void => {
    if (typeof window !== 'undefined') {
      if (remember) {
        window.localStorage?.setItem(key, value);
        window.sessionStorage?.removeItem(key);
      } else {
        window.sessionStorage?.setItem(key, value);
        window.localStorage?.removeItem(key);
      }
    }
  },
  removeItem: (key: string): void => {
    if (typeof window !== 'undefined') {
      window.localStorage?.removeItem(key);
      window.sessionStorage?.removeItem(key);
    }
  },
};

const CHECKPOINT_NAME: Record<CourierCheckpoint, string> = { ranong: 'Ranong', mae_sot: 'Mae Sot', payathonzu: 'Payathonzu' };

/** Audit row for something deleted. Call inside a transaction that includes db.status_history. */
async function logDeleted(type: StatusHistory['entity_type'], id: string, label: string, note: string, userId?: string) {
  await db.status_history.add({
    id: crypto.randomUUID(),
    entity_type: type,
    entity_id: id,
    from_status: null,
    to_status: 'deleted',
    note,
    entity_label: label,
    changed_by: userId || 'system',
    changed_at: new Date().toISOString(),
  });
}

/** Weight of everything of this parcel that sits at a place with one of these statuses. */
function locationsWeight(p: ParcelWithDetails, statuses: ParcelStatusLocation['status'][]): number {
  return p.breakdown.locations.filter((l) => statuses.includes(l.status)).reduce((sum, l) => sum + (l.weight_kg || 0), 0);
}

/** What a box / truck entry weighs: the rest of the package, or `qty` pieces of one item line. */
function linkWeight(item: ParcelItemWithDetails, link: { content_id?: string | null; qty: number }) {
  const content = link.content_id ? (item.contents.find((c) => c.id === link.content_id) ?? null) : null;
  if (!content) return { content: null, weight_kg: item.remaining_weight_kg, known: true };
  const kg = contentWeight(content, link.qty);
  return { content, weight_kg: kg ?? 0, known: kg != null };
}

/** Throws if the package / item pieces are not in the warehouse. Returns a short note for the log. */
function checkMovable(item: ParcelItemWithDetails, contentId: string | null, qty: number): string {
  const pkg = item.item_name?.trim() || `Package ${item.item_index}`;
  if (!contentId) {
    if (item.stored_qty < 1) throw new Error(`${pkg} is no longer in the warehouse.`);
    return `package ${pkg}`;
  }
  const line = item.contents.find((c) => c.id === contentId);
  if (!line) throw new Error('Item not found in this package');
  if (qty < 1 || qty > line.stored_qty) throw new Error(`Only ${line.stored_qty} pcs of ${line.name || pkg} left in the warehouse.`);
  return `${qty} × ${line.name || 'items'} from ${pkg}`;
}

/**
 * Keep one entry per package where possible, after something of `item` was put in a box / on a truck:
 * - a whole-package entry already means "everything of the package not elsewhere", so item lines of the
 *   same package in the same box / truck are folded into it;
 * - if every item line of the package is now fully in this one box / truck and nothing of the package is
 *   anywhere else, the lines become one whole-package entry.
 * Returns true if anything was merged.
 */
async function consolidatePackage(
  kind: 'box' | 'courier',
  containerId: string,
  item: Pick<ParcelItem, 'id' | 'contents'>
): Promise<boolean> {
  const boxLinks = await db.box_items.where('parcel_item_id').equals(item.id).toArray();
  const looseLinks = await db.courier_loose_items.where('parcel_item_id').equals(item.id).toArray();
  const here = kind === 'box' ? boxLinks.filter((l) => l.box_id === containerId) : looseLinks.filter((l) => l.courier_id === containerId);
  const elsewhere = boxLinks.length + looseLinks.length - here.length;
  const table = kind === 'box' ? db.box_items : db.courier_loose_items;

  const whole = here.find((l) => !l.content_id);
  const lines = here.filter((l) => l.content_id);
  if (whole) {
    if (lines.length === 0) return false;
    await table.bulkDelete(lines.map((l) => l.id));
    return true;
  }

  const contents = item.contents || [];
  if (elsewhere > 0 || contents.length === 0 || lines.length === 0) return false;
  const inHere = new Map<string, number>();
  for (const l of lines) inHere.set(l.content_id!, (inHere.get(l.content_id!) || 0) + l.qty);
  if (!contents.every((c) => (inHere.get(c.id) || 0) >= c.qty)) return false;

  const [keep, ...rest] = lines;
  await table.update(keep.id, { content_id: null, qty: 1 });
  if (rest.length) await table.bulkDelete(rest.map((l) => l.id));
  return true;
}

/** A new package record from the Receive / Add package form. */
function buildPackage(input: CreatePackageItemInput, base: Pick<ParcelItem, 'id' | 'parcel_id' | 'item_index' | 'created_at'>): ParcelItem {
  const weight = Number((Number(input.weight_kg) || 0).toFixed(2));
  return {
    ...base,
    item_name: input.item_name?.trim() || '',
    sub_name_id: input.sub_name_id,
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

export class LocalRepository implements IRepository {
  private currentUserId: string | null = null;

  constructor() {
    this.currentUserId = safeStorage.getItem('sk_cargo_user_id');
  }

  private enrichUser(user: StaffUser): StaffUser {
    const isOwner = Boolean(user.is_owner || user.email?.toLowerCase() === 'yethiha@skcargo.com');
    return {
      ...user,
      is_owner: isOwner,
    };
  }

  // ----------------------------------------------------
  // Auth
  // ----------------------------------------------------
  async getCurrentUser(): Promise<StaffUser | null> {
    if (!this.currentUserId) return null;
    const user = await db.staff_users.get(this.currentUserId);
    return user ? this.enrichUser(user) : null;
  }

  async login(identifier: string, password?: string, rememberMe: boolean = true): Promise<StaffUser> {
    const cleanId = identifier.trim().toLowerCase();
    const allUsers = await db.staff_users.toArray();
    const user = allUsers.find(
      (u) =>
        (u.email && u.email.toLowerCase() === cleanId) ||
        u.username.toLowerCase() === cleanId
    );
    if (!user) {
      throw new Error('User not found');
    }
    if (user.password && password && user.password !== password) {
      throw new Error('Invalid credentials');
    }
    if (user.is_active === false) {
      throw new Error('This account has been deactivated. Please contact an administrator.');
    }

    this.currentUserId = user.id;
    safeStorage.setItem('sk_cargo_user_id', user.id, rememberMe);
    return this.enrichUser(user);
  }

  async logout(): Promise<void> {
    this.currentUserId = null;
    safeStorage.removeItem('sk_cargo_user_id');
  }

  async getStaffUsers(): Promise<StaffUser[]> {
    const users = await db.staff_users.toArray();
    const enriched = users.map((u) => this.enrichUser(u));

    const rawActor = this.currentUserId ? await db.staff_users.get(this.currentUserId) : null;
    const actor = rawActor ? this.enrichUser(rawActor) : null;

    // Hide owner account from staff list when queried by any non-owner user
    if (actor && !actor.is_owner) {
      return enriched.filter((u) => !u.is_owner);
    }

    return enriched;
  }

  async createStaffUser(input: CreateStaffUserInput): Promise<StaffUser> {
    const email = input.email ? input.email.trim().toLowerCase() : '';
    const username = (input.username || (email ? email.split('@')[0] : '')).trim().toLowerCase();
    if (!email && !username) {
      throw new Error('Email address is required.');
    }

    const allUsers = await db.staff_users.toArray();
    const existing = allUsers.find(
      (u) =>
        (email && u.email?.toLowerCase() === email) ||
        u.username.toLowerCase() === username
    );
    if (existing) {
      throw new Error(`Account "${email || username}" already exists.`);
    }

    const rawActor = this.currentUserId ? await db.staff_users.get(this.currentUserId) : null;
    const actor = rawActor ? this.enrichUser(rawActor) : null;
    if (input.role === 'admin' && actor && !actor.is_owner) {
      throw new Error('Permission denied: Only the System Owner can create Administrator accounts.');
    }

    const newUser: StaffUser = {
      id: crypto.randomUUID(),
      email: email || username,
      username: username,
      name: input.name.trim(),
      role: input.role,
      password: input.password || 'staff123',
      is_active: true,
      created_at: new Date().toISOString(),
    };

    await db.staff_users.add(newUser);
    return newUser;
  }

  async updateStaffUser(id: string, input: UpdateStaffUserInput): Promise<StaffUser> {
    const rawUser = await db.staff_users.get(id);
    if (!rawUser) throw new Error('Staff user not found');

    const user = this.enrichUser(rawUser);
    const rawActor = this.currentUserId ? await db.staff_users.get(this.currentUserId) : null;
    const actor = rawActor ? this.enrichUser(rawActor) : null;

    // 1. Owner Immunity Protection: Only the Owner can modify the Owner account
    if (user.is_owner) {
      if (actor && !actor.is_owner) {
        throw new Error('Permission denied: Non-owner administrators cannot modify the System Owner account.');
      }
      if (input.role && input.role !== 'admin') {
        throw new Error('Permission denied: The System Owner cannot be demoted.');
      }
      if (input.is_active === false) {
        throw new Error('Permission denied: The System Owner account cannot be deactivated.');
      }
    }

    // 2. Non-owner Admin Protection: Only System Owner can edit peer Admins or promote to Admin
    if (actor && !actor.is_owner) {
      const isSelf = user.id === actor.id;
      if (user.role === 'admin' && !isSelf) {
        throw new Error('Permission denied: Only the System Owner can modify Administrator accounts.');
      }
      if (input.role && input.role !== user.role) {
        throw new Error('Permission denied: Only the System Owner can change Administrator roles.');
      }
      if (isSelf && typeof input.is_active === 'boolean' && input.is_active !== user.is_active) {
        throw new Error('Permission denied: You cannot deactivate your own Administrator account.');
      }
    }

    // 3. Last Admin Guard: System must always maintain at least one active Admin
    if (user.role === 'admin' && (input.role === 'staff' || input.is_active === false)) {
      const allStaff = await db.staff_users.toArray();
      const remainingAdmins = allStaff.filter(
        (u) => u.id !== id && u.role === 'admin' && u.is_active !== false
      );
      if (remainingAdmins.length === 0) {
        throw new Error('Action blocked: The system must have at least one active Administrator.');
      }
    }

    const email = input.email !== undefined ? input.email.trim().toLowerCase() : user.email;
    const username = input.username !== undefined ? input.username.trim().toLowerCase() : user.username;

    if (email || username) {
      const allUsers = await db.staff_users.toArray();
      const existing = allUsers.find(
        (u) =>
          u.id !== id &&
          ((email && u.email?.toLowerCase() === email) ||
            u.username.toLowerCase() === username)
      );
      if (existing) {
        throw new Error(`Account "${email || username}" is already in use by another user.`);
      }
    }

    const updates: Partial<StaffUser> = {};
    if (input.email !== undefined) updates.email = input.email.trim().toLowerCase();
    if (input.username !== undefined) updates.username = input.username.trim().toLowerCase();
    if (input.name) updates.name = input.name.trim();
    if (input.role) updates.role = input.role;
    if (input.password) updates.password = input.password;
    if (typeof input.is_active === 'boolean') updates.is_active = input.is_active;

    await db.staff_users.update(id, updates);
    return this.enrichUser((await db.staff_users.get(id))!);
  }

  async deleteStaffUser(id: string): Promise<void> {
    if (id === this.currentUserId) {
      throw new Error('Cannot delete your own currently logged-in account.');
    }
    const rawUser = await db.staff_users.get(id);
    if (!rawUser) throw new Error('Staff user not found');

    const user = this.enrichUser(rawUser);
    if (user.is_owner) {
      throw new Error('Permission denied: The System Owner account cannot be deleted.');
    }

    const rawActor = this.currentUserId ? await db.staff_users.get(this.currentUserId) : null;
    const actor = rawActor ? this.enrichUser(rawActor) : null;
    if (user.role === 'admin' && actor && !actor.is_owner) {
      throw new Error('Permission denied: Only the System Owner can delete an Administrator account.');
    }

    const allUsers = await db.staff_users.toArray();
    const remainingAdmins = allUsers.filter(
      (u) => u.id !== id && u.role === 'admin' && u.is_active !== false
    );
    if (remainingAdmins.length === 0) {
      throw new Error('Action blocked: Cannot delete the last remaining active Administrator.');
    }

    await db.transaction('rw', [db.staff_users, db.status_history], async () => {
      await db.staff_users.delete(id);
      const roleName = user.role === 'admin' ? 'admin' : 'staff';
      await logDeleted('staff', id, user.name, `Deleted ${roleName} account ${user.name}${user.email ? ` (${user.email})` : ''}`, this.currentUserId || undefined);
    });
  }

  // ----------------------------------------------------
  // Customers
  // ----------------------------------------------------
  async getCustomers(): Promise<Customer[]> {
    return db.customers.orderBy('created_at').reverse().toArray();
  }

  async getCustomersPaginated(filters?: CustomerFilters): Promise<PaginatedResult<CustomerWithStats>> {
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 15;
    const offset = filters?.offset && filters.offset > 0 ? filters.offset : 0;
    const sort = filters?.sort || 'shipments';
    const q = filters?.query?.trim().toLowerCase() || '';

    const [allCustomers, allParcels] = await Promise.all([
      db.customers.toArray(),
      db.parcels.toArray(),
    ]);

    // Lightweight aggregate per customer (zero photo or item reads)
    const statsMap = new Map<string, { count: number; weight: number }>();
    for (const p of allParcels) {
      const existing = statsMap.get(p.customer_id);
      if (existing) {
        existing.count += 1;
        existing.weight += p.total_weight_kg || 0;
      } else {
        statsMap.set(p.customer_id, { count: 1, weight: p.total_weight_kg || 0 });
      }
    }

    let list: CustomerWithStats[] = allCustomers.map((c) => {
      const stats = statsMap.get(c.id);
      return {
        ...c,
        shipment_count: stats?.count || 0,
        total_weight_kg: Number((stats?.weight || 0).toFixed(2)),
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
  }

  async getCustomerById(id: string): Promise<Customer | null> {
    const customer = await db.customers.get(id);
    return customer || null;
  }

  async findSimilarCustomers(query: string): Promise<Customer[]> {
    const cleaned = query.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!cleaned) return [];

    const all = await db.customers.toArray();
    return all.filter((c) => {
      const target = c.name.trim().toLowerCase().replace(/\s+/g, ' ');
      return target === cleaned;
    });
  }

  async createCustomer(data: CreateCustomerInput): Promise<Customer> {
    const code = await this.getNextCustomerCode();
    const customer: Customer = {
      id: crypto.randomUUID(),
      code,
      name: data.name.trim(),
      phone: data.phone?.trim() || null,
      alt_name: data.alt_name?.trim() || null,
      address: data.address?.trim() || null,
      notes: data.notes?.trim() || null,
      created_at: new Date().toISOString(),
    };
    await db.customers.add(customer);
    return customer;
  }

  async updateCustomer(id: string, data: UpdateCustomerInput): Promise<Customer> {
    const customer = await db.customers.get(id);
    if (!customer) throw new Error('Customer not found');

    const updated: Customer = {
      ...customer,
      name: data.name !== undefined ? data.name.trim() : customer.name,
      phone: data.phone !== undefined ? (data.phone?.trim() || null) : customer.phone,
      alt_name: data.alt_name !== undefined ? (data.alt_name?.trim() || null) : customer.alt_name,
      address: data.address !== undefined ? (data.address?.trim() || null) : customer.address,
      notes: data.notes !== undefined ? (data.notes?.trim() || null) : customer.notes,
    };
    await db.customers.put(updated);
    return updated;
  }

  async deleteCustomer(id: string, userId?: string): Promise<void> {
    const parcels = await db.parcels.where('customer_id').equals(id).toArray();
    if (parcels.length > 0) {
      throw new Error('Cannot delete customer with active parcel shipments');
    }
    const customer = await db.customers.get(id);
    await db.transaction('rw', [db.customers, db.customer_sub_names, db.status_history], async () => {
      await db.customer_sub_names.where('customer_id').equals(id).delete();
      await db.customers.delete(id);
      if (customer) await logDeleted('customer', id, `${customer.name} (${customer.code})`, `Deleted customer ${customer.name} (${customer.code})`, userId);
    });
  }

  async getNextCustomerCode(): Promise<string> {
    const customers = await db.customers.toArray();
    let max = 0;
    for (const c of customers) {
      const match = c.code.match(/(?:C|SK-?)(\d+)/i);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > max) max = num;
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
      throw new Error('Cannot merge a customer into itself.');
    }

    const source = await db.customers.get(sourceCustomerId);
    const target = await db.customers.get(targetCustomerId);
    if (!source || !target) {
      throw new Error('One or both customers not found.');
    }

    // 1. Move all parcels from source to target
    const sourceParcels = await db.parcels.where('customer_id').equals(sourceCustomerId).toArray();
    for (const p of sourceParcels) {
      await db.parcels.update(p.id, { customer_id: targetCustomerId });
    }

    // 2. Move sub-names from source to target
    const sourceSubNames = await db.customer_sub_names.where('customer_id').equals(sourceCustomerId).toArray();
    for (const sn of sourceSubNames) {
      const targetHas = await db.customer_sub_names
        .where('customer_id')
        .equals(targetCustomerId)
        .filter((t) => t.name.toLowerCase() === sn.name.toLowerCase())
        .first();
      if (!targetHas) {
        await db.customer_sub_names.update(sn.id, { customer_id: targetCustomerId });
      } else {
        const itemsWithOldSub = await db.parcel_items.where('sub_name_id').equals(sn.id).toArray();
        for (const item of itemsWithOldSub) {
          await db.parcel_items.update(item.id, { sub_name_id: targetHas.id });
        }
        await db.customer_sub_names.delete(sn.id);
      }
    }

    // 3. Append notes if source had notes
    if (source.notes && source.notes.trim()) {
      const mergedNotes = target.notes
        ? `${target.notes}\n[Merged from ${source.name} (${source.code})]: ${source.notes}`
        : `[Merged from ${source.name} (${source.code})]: ${source.notes}`;
      await db.customers.update(targetCustomerId, { notes: mergedNotes });
    }

    // 4. Log in status_history
    const now = new Date().toISOString();
    await db.status_history.add({
      id: crypto.randomUUID(),
      entity_type: 'customer',
      entity_id: targetCustomerId,
      from_status: source.code,
      to_status: target.code,
      note: `Merged duplicate customer "${source.name}" (${source.code}) into "${target.name}" (${target.code}). Moved ${sourceParcels.length} parcels.`,
      changed_by: userId,
      changed_at: now,
    });

    // 5. Delete source customer
    await db.customers.delete(sourceCustomerId);

    const updatedTarget = (await db.customers.get(targetCustomerId))!;
    return {
      targetCustomer: updatedTarget,
      parcelsMovedCount: sourceParcels.length,
      subNamesMovedCount: sourceSubNames.length,
    };
  }

  // ----------------------------------------------------
  // Sub Names
  // ----------------------------------------------------
  async getSubNamesByCustomerId(customerId: string): Promise<CustomerSubName[]> {
    return db.customer_sub_names.where('customer_id').equals(customerId).toArray();
  }

  async createSubName(customerId: string, name: string): Promise<CustomerSubName> {
    const trimmed = name.trim();
    const existing = await db.customer_sub_names
      .where('customer_id')
      .equals(customerId)
      .filter((s) => s.name.toLowerCase() === trimmed.toLowerCase())
      .first();

    if (existing) return existing;

    const subName: CustomerSubName = {
      id: crypto.randomUUID(),
      customer_id: customerId,
      name: trimmed,
    };
    await db.customer_sub_names.add(subName);
    return subName;
  }

  // ----------------------------------------------------
  // Parcels Enrichment Helper
  // ----------------------------------------------------
  /** Convert packages saved the old way (and their box / truck links) to the new shape, once. */
  private async ensureItemsMigrated(items: ParcelItem[]): Promise<ParcelItem[]> {
    if (!items.some(isLegacyItem)) return items;
    const out: ParcelItem[] = [];
    for (const it of items) {
      if (!isLegacyItem(it)) {
        out.push(it);
        continue;
      }
      const oldQty = Math.max(1, it.qty || 1);
      const migrated = migrateLegacyItem(it);
      await db.parcel_items.put(migrated);
      for (const table of [db.box_items, db.courier_loose_items] as const) {
        const links = await (table as typeof db.box_items).where('parcel_item_id').equals(it.id).toArray();
        for (const l of links) await (table as typeof db.box_items).put(migrateLegacyLink(l, oldQty, migrated));
      }
      out.push(migrated);
    }
    return out;
  }

  private async enrichParcel(
    p: Parcel,
    options: { includePhotos?: boolean } = {}
  ): Promise<ParcelWithDetails> {
    const includePhotos = options.includePhotos !== false;
    const customer = await db.customers.get(p.customer_id);
    let rawItems = await db.parcel_items.where('parcel_id').equals(p.id).sortBy('item_index');

    // Auto-migrate legacy parcel if it has no items in parcel_items table
    if (rawItems.length === 0) {
      const legacyQty = p.total_qty || (p as unknown as { qty?: number }).qty || 1;
      const legacyWeight = p.total_weight_kg ?? (p as unknown as { weight_kg?: number }).weight_kg ?? 0;
      const legacyPerPiece =
        (p as unknown as { weight_per_piece_kg?: number }).weight_per_piece_kg ||
        (legacyQty > 0 ? Number((legacyWeight / legacyQty).toFixed(2)) : legacyWeight);

      const synthItem: ParcelItem = {
        id: crypto.randomUUID(),
        parcel_id: p.id,
        item_index: 1,
        sub_name_id: (p as unknown as { sub_name_id?: string | null }).sub_name_id || null,
        name_on_parcel:
          (p as unknown as { name_on_parcel?: string }).name_on_parcel ||
          customer?.name ||
          p.parcel_code,
        qty: legacyQty,
        weight_per_piece_kg: legacyPerPiece,
        weight_kg: legacyWeight,
        length_cm: (p as unknown as { length_cm?: number }).length_cm || 0,
        width_cm: (p as unknown as { width_cm?: number }).width_cm || 0,
        height_cm: (p as unknown as { height_cm?: number }).height_cm || 0,
        created_at: p.created_at || new Date().toISOString(),
      };

      try {
        await db.parcel_items.add(synthItem);
        p.total_qty = legacyQty;
        p.total_weight_kg = legacyWeight;
        await db.parcels.update(p.id, {
          total_qty: legacyQty,
          total_weight_kg: legacyWeight,
        });
      } catch (err) {
        console.warn('Could not persist synthetic item migration:', err);
      }
      rawItems = [synthItem];
    }

    const photos = includePhotos
      ? await db.parcel_photos.where('parcel_id').equals(p.id).toArray()
      : [];

    const enrichedItems: ParcelItemWithDetails[] = [];
    const locations: ParcelStatusLocation[] = [];

    let totalStored = 0;
    let totalPacked = 0;
    let totalInTransit = 0;
    let totalDelivered = 0;

    // Older records (qty × kg per piece) are converted the first time they are read.
    rawItems = await this.ensureItemsMigrated(rawItems);

    const isReturnedState = p.status === 'to_be_returned' || p.status === 'returned';

    for (const it of rawItems) {
      let subName: CustomerSubName | null = null;
      if (it.sub_name_id) {
        subName = (await db.customer_sub_names.get(it.sub_name_id)) || null;
      }

      const itemPhotos = includePhotos ? photos.filter((ph) => ph.parcel_item_id === it.id) : [];
      const photoObjects = includePhotos
        ? itemPhotos.map((ph) => {
            const fullUrl = URL.createObjectURL(ph.blob);
            return {
              id: ph.id,
              content_id: ph.content_id ?? null,
              url: fullUrl,
              thumbnail_url: ph.thumbnail_blob ? URL.createObjectURL(ph.thumbnail_blob) : fullUrl,
            };
          })
        : [];
      const photoUrls = photoObjects.map((po) => po.url);
      const thumbnailUrls = photoObjects.map((po) => po.thumbnail_url || po.url);

      const contents = it.contents || [];
      const packageName = it.item_name || it.name_on_parcel;

      // Where this package (or some of its items) went
      const links: { link: BoxItem | CourierLooseItem; type: 'box' | 'courier' }[] = [
        ...(await db.box_items.where('parcel_id').equals(p.id).filter((bi) => !bi.parcel_item_id || bi.parcel_item_id === it.id).toArray()).map(
          (link) => ({ link, type: 'box' as const })
        ),
        ...(await db.courier_loose_items.where('parcel_id').equals(p.id).filter((cli) => !cli.parcel_item_id || cli.parcel_item_id === it.id).toArray()).map(
          (link) => ({ link, type: 'courier' as const })
        ),
      ];

      let wholeMoved = false;
      let anyPacked = false;
      let anyInTransit = false;
      let anyDelivered = false;
      let movedKg = 0;
      const movedByLine = new Map<string, number>();
      const lineLocations = new Map<string, ParcelStatusLocation[]>();
      const itemLocations: ParcelStatusLocation[] = [];

      for (const { link, type } of links) {
        let status: 'packed' | 'in_transit' | 'in_ygn' | 'delivered' = 'packed';
        let code = '';
        let label = '';
        let locId = '';
        if (type === 'box') {
          const box = await db.boxes.get((link as BoxItem).box_id);
          if (!box) continue;
          let courierLabel = '';
          if (box.courier_id) {
            const courier = await db.couriers.get(box.courier_id);
            if (courier) {
              courierLabel = ` • Truck: ${courier.truck_no}`;
              if (courier.status === 'in_transit') status = 'in_transit';
              else if (courier.status === 'in_ygn') status = 'in_ygn';
              else if (courier.status === 'delivered') status = 'delivered';
            }
          } else if (box.status === 'in_transit') status = 'in_transit';
          else if (box.status === 'in_ygn') status = 'in_ygn';
          else if (box.status === 'delivered') status = 'delivered';
          code = box.box_code;
          label = `${box.box_code}${courierLabel}`;
          locId = box.id;
        } else {
          const courier = await db.couriers.get((link as CourierLooseItem).courier_id);
          if (!courier) continue;
          if (courier.status === 'in_transit') status = 'in_transit';
          else if (courier.status === 'in_ygn') status = 'in_ygn';
          else if (courier.status === 'delivered') status = 'delivered';
          code = courier.courier_code;
          label = `Truck: ${courier.truck_no}`;
          locId = courier.id;
        }

        if (status === 'packed') anyPacked = true;
        else if (status === 'delivered') anyDelivered = true;
        else anyInTransit = true;

        const line = link.content_id ? contents.find((c) => c.id === link.content_id) : undefined;
        const locEntry: ParcelStatusLocation = {
          type,
          id: locId,
          code,
          label,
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

      const enrichedContents: PackageContentWithDetails[] = contents.map((c) => ({
        ...c,
        stored_qty: wholeMoved || isReturnedState ? 0 : Math.max(0, c.qty - (movedByLine.get(c.id) || 0)),
        locations: lineLocations.get(c.id) || [],
      }));
      const allLinesOut = contents.length > 0 && enrichedContents.every((c) => c.stored_qty === 0) && movedByLine.size > 0;
      const opened = movedByLine.size > 0;

      // Counts are in packages: a package is "stored" while it (or what is left of it) is in the warehouse.
      const itemStored = isReturnedState || wholeMoved || allLinesOut ? 0 : 1;
      const itemPacked = anyPacked ? 1 : 0;
      const itemInTransit = anyInTransit ? 1 : 0;
      const itemDelivered = anyDelivered ? 1 : 0;

      totalStored += itemStored;
      totalPacked += itemPacked;
      totalInTransit += itemInTransit;
      totalDelivered += itemDelivered;

      // The received weight is the truth: a re-weigh is only a note, so the stages always add up to intake.
      const remaining = Math.max(0, (it.weight_kg || 0) - movedKg);
      for (const loc of itemLocations) if (loc.weight_kg === undefined) loc.weight_kg = Number(remaining.toFixed(2));

      enrichedItems.push({
        ...it,
        item_name: it.item_name || '',
        sub_name: subName,
        photos_count: itemPhotos.length,
        photo_urls: photoUrls,
        thumbnail_urls: thumbnailUrls,
        photos: photoObjects,
        stored_qty: itemStored,
        packed_qty: itemPacked,
        in_transit_qty: itemInTransit,
        delivered_qty: itemDelivered,
        locations: itemLocations,
        contents: enrichedContents,
        contents_weight_kg: contentsWeight(contents),
        opened,
        remaining_weight_kg: Number(remaining.toFixed(2)),
      });
    }

    // Totals: number of packages and their measured weights
    const calculatedTotalQty = rawItems.length;
    const calculatedTotalWeight = rawItems.reduce((sum, it) => sum + (it.weight_kg || 0), 0);

    const breakdown: ParcelStatusBreakdown = {
      stored_qty: totalStored,
      packed_qty: totalPacked,
      in_transit_qty: totalInTransit,
      delivered_qty: totalDelivered,
      locations,
    };

    // Primary status representation
    let primaryStatus: ParcelStatus = p.status || 'stored';
    if (isReturnedState) {
      primaryStatus = p.status;
    } else if (totalStored === 0 && totalPacked === 0 && totalInTransit === 0 && totalDelivered > 0) {
      primaryStatus = 'delivered';
    } else if (breakdown.in_transit_qty > 0) {
      primaryStatus = 'in_transit';
    } else if (breakdown.packed_qty > 0) {
      primaryStatus = 'packed';
    } else {
      primaryStatus = 'stored';
    }

    const creator = p.created_by ? await db.staff_users.get(p.created_by) : undefined;

    return {
      ...p,
      total_qty: calculatedTotalQty,
      total_weight_kg: Number(calculatedTotalWeight.toFixed(2)),
      status: primaryStatus,
      customer: customer || undefined,
      created_by_name: creator?.name || undefined,
      items: enrichedItems,
      photos_count: photos.length,
      breakdown,
    };
  }

  // ----------------------------------------------------
  // Parcels Methods
  // ----------------------------------------------------
  async getParcels(filters?: ParcelFilters): Promise<ParcelWithDetails[]> {
    let parcels = await db.parcels.orderBy('created_at').reverse().toArray();

    if (filters?.customerId) {
      parcels = parcels.filter((p) => p.customer_id === filters.customerId);
    }

    let enriched = await Promise.all(parcels.map((p) => this.enrichParcel(p)));

    if (filters?.status) {
      const s = filters.status;
      enriched = enriched.filter((p) => {
        if (s === 'to_be_returned') return p.status === 'to_be_returned';
        if (s === 'returned') return p.status === 'returned';
        if (s === 'stored') {
          return (
            ((p.breakdown?.stored_qty ?? 0) > 0 || p.status === 'stored') &&
            p.status !== 'to_be_returned' &&
            p.status !== 'returned'
          );
        }
        if (s === 'packed') {
          return (p.breakdown?.packed_qty ?? 0) > 0 || p.status === 'packed';
        }
        if (s === 'in_transit') {
          return (p.breakdown?.in_transit_qty ?? 0) > 0 || p.status === 'in_transit';
        }
        if (s === 'delivered') {
          return (
            p.status === 'delivered' ||
            (p.breakdown?.delivered_qty ?? 0) > 0
          );
        }
        return p.status === s;
      });
    }

    if (filters?.query) {
      const q = filters.query.toLowerCase().trim();
      enriched = enriched.filter(
        (p) =>
          p.parcel_code.toLowerCase().includes(q) ||
          (p.customer && p.customer.name.toLowerCase().includes(q)) ||
          p.items.some((it) => it.name_on_parcel.toLowerCase().includes(q))
      );
    }

    if (filters?.offset && filters.offset > 0) {
      enriched = enriched.slice(filters.offset);
    }
    if (filters?.limit && filters.limit > 0) {
      enriched = enriched.slice(0, filters.limit);
    }

    return enriched;
  }

  async getParcelsPaginated(filters?: ParcelFilters): Promise<PaginatedParcelsResult> {
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 15;
    const offset = filters?.offset && filters.offset > 0 ? filters.offset : 0;
    const q = filters?.query?.trim().toLowerCase() || '';

    let rawParcels = await db.parcels.orderBy('created_at').reverse().toArray();

    if (filters?.customerId) {
      rawParcels = rawParcels.filter((p) => p.customer_id === filters.customerId);
      // Sort customer history by received_at desc, then created_at desc
      rawParcels.sort((a, b) => {
        const dateDiff = (b.received_at || '').localeCompare(a.received_at || '');
        if (dateDiff !== 0) return dateDiff;
        return (b.created_at || '').localeCompare(a.created_at || '');
      });
    }

    // Apply date filter BEFORE enrichment when search query is empty
    if (!q && filters?.date && filters.date !== 'all') {
      rawParcels = rawParcels.filter((p) => formatLocalDate(p.received_at) === filters.date);
    }

    // Lightweight enrichment WITHOUT decoding photo blobs
    const rawMap = new Map<string, Parcel>(rawParcels.map((p) => [p.id, p]));
    let candidates = await Promise.all(
      rawParcels.map((p) => this.enrichParcel(p, { includePhotos: false }))
    );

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

    // Compute exact counts across all status tabs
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
      if ((p.breakdown?.packed_qty ?? 0) > 0 || p.status === 'packed') {
        counts.packed += 1;
      }
      if ((p.breakdown?.in_transit_qty ?? 0) > 0 || p.status === 'in_transit') {
        counts.in_transit += 1;
      }
      if (p.status === 'delivered' || (p.breakdown?.delivered_qty ?? 0) > 0) {
        counts.delivered += 1;
      }
      if (p.status === 'to_be_returned') counts.to_be_returned += 1;
      if (p.status === 'returned') counts.returned += 1;
    }

    // Filter by active status tab
    let matched = candidates;
    if (filters?.status) {
      const s = filters.status;
      matched = candidates.filter((p) => {
        if (s === 'to_be_returned') return p.status === 'to_be_returned';
        if (s === 'returned') return p.status === 'returned';
        if (s === 'stored') {
          return (
            ((p.breakdown?.stored_qty ?? 0) > 0 || p.status === 'stored') &&
            p.status !== 'to_be_returned' &&
            p.status !== 'returned'
          );
        }
        if (s === 'packed') return (p.breakdown?.packed_qty ?? 0) > 0 || p.status === 'packed';
        if (s === 'in_transit') return (p.breakdown?.in_transit_qty ?? 0) > 0 || p.status === 'in_transit';
        if (s === 'delivered') return p.status === 'delivered' || (p.breakdown?.delivered_qty ?? 0) > 0;
        return p.status === s;
      });
    }

    const total = matched.length;
    const totalPieces = matched.reduce((sum, p) => sum + (p.total_qty || 0), 0);
    const totalWeightKg = Number(
      matched.reduce((sum, p) => sum + (p.total_weight_kg || 0), 0).toFixed(2)
    );
    const pageSlice = matched.slice(offset, offset + limit);

    // Hydrate photos ONLY for the current page slice (max 15 parcels)
    const items = await Promise.all(
      pageSlice.map((p) => {
        const raw = rawMap.get(p.id);
        return raw ? this.enrichParcel(raw, { includePhotos: true }) : Promise.resolve(p);
      })
    );

    return {
      items,
      total,
      hasMore: offset + items.length < total,
      counts,
      totalPieces,
      totalWeightKg,
    };
  }

  async getParcelById(id: string): Promise<ParcelWithDetails | null> {
    const parcel = await db.parcels.get(id);
    if (!parcel) return null;
    return this.enrichParcel(parcel);
  }

  async getParcelByCode(code: string): Promise<ParcelWithDetails | null> {
    const parcel = await db.parcels.where('parcel_code').equals(code.trim().toUpperCase()).first();
    if (!parcel) return null;
    return this.enrichParcel(parcel);
  }

  async createParcel(input: CreateParcelInput, userId: string): Promise<ParcelWithDetails> {
    const parcelCode = await this.getNextParcelCode();
    const parcelId = crypto.randomUUID();
    const now = new Date().toISOString();

    let totalQty = 0;
    let totalWeight = 0;

    for (const item of input.items) {
      totalQty += 1;
      totalWeight += Number(item.weight_kg) || 0;
    }

    const parcel: Parcel = {
      id: parcelId,
      parcel_code: parcelCode,
      customer_id: input.customer_id,
      received_at: input.received_at || getTodayIsoDate(),
      total_qty: totalQty,
      total_weight_kg: Number(totalWeight.toFixed(2)),
      status: 'stored',
      created_by: userId,
      created_at: now,
    };

    await db.transaction('rw', [db.parcels, db.parcel_items, db.parcel_photos, db.status_history], async () => {
      await db.parcels.add(parcel);

      let itemIndex = 1;
      for (const itemInput of input.items) {
        const itemId = crypto.randomUUID();
        const parcelItem = buildPackage(itemInput, { id: itemId, parcel_id: parcelId, item_index: itemIndex++, created_at: now });

        await db.parcel_items.add(parcelItem);

        if (itemInput.photos && itemInput.photos.length > 0) {
          const lineIds = new Set((parcelItem.contents || []).map((c) => c.id));
          for (const [k, photoBlob] of itemInput.photos.entries()) {
            const tag = itemInput.photo_content_ids?.[k];
            await db.parcel_photos.add({
              id: crypto.randomUUID(),
              parcel_id: parcelId,
              parcel_item_id: itemId,
              content_id: tag && lineIds.has(tag) ? tag : null,
              blob: photoBlob,
              created_at: now,
            });
          }
        }
      }

      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'parcel',
        entity_id: parcelId,
        from_status: null,
        to_status: 'stored',
        note: `Received ${input.items.length} package(s), ${Number(totalWeight.toFixed(2))} kg`,
        changed_by: userId,
        changed_at: now,
      });
    });

    return this.enrichParcel(parcel);
  }

  async createParcelBatch(inputs: CreateParcelInput[], userId: string): Promise<ParcelWithDetails[]> {
    const results: ParcelWithDetails[] = [];
    for (const input of inputs) {
      const p = await this.createParcel(input, userId);
      results.push(p);
    }
    return results;
  }

  async addPackageItemToParcel(
    parcelId: string,
    itemInput: CreatePackageItemInput,
    userId: string
  ): Promise<ParcelWithDetails> {
    const parcel = await db.parcels.get(parcelId);
    if (!parcel) throw new Error('Parcel not found');
    const status = (await this.enrichParcel(parcel)).status;
    if (status === 'delivered' || RETURN_STATES.includes(status)) throw new Error('Packages can no longer be added to this parcel.');

    const existingItems = await db.parcel_items.where('parcel_id').equals(parcelId).toArray();
    const nextItemIndex = existingItems.length > 0 ? Math.max(...existingItems.map((i) => i.item_index)) + 1 : 1;

    const itemId = crypto.randomUUID();
    const now = new Date().toISOString();
    const parcelItem = buildPackage(itemInput, { id: itemId, parcel_id: parcelId, item_index: nextItemIndex, created_at: now });

    await db.transaction('rw', [db.parcels, db.parcel_items, db.parcel_photos, db.status_history], async () => {
      await db.parcel_items.add(parcelItem);

      if (itemInput.photos && itemInput.photos.length > 0) {
        const lineIds = new Set((parcelItem.contents || []).map((c) => c.id));
        for (const [k, photoBlob] of itemInput.photos.entries()) {
          const tag = itemInput.photo_content_ids?.[k];
          await db.parcel_photos.add({
            id: crypto.randomUUID(),
            parcel_id: parcelId,
            parcel_item_id: itemId,
            content_id: tag && lineIds.has(tag) ? tag : null,
            blob: photoBlob,
            created_at: now,
          });
        }
      }

      // Recompute parcel totals
      const allItems = await db.parcel_items.where('parcel_id').equals(parcelId).toArray();
      let totalQty = 0;
      let totalWeight = 0;
      for (const it of allItems) {
        totalQty += 1;
        totalWeight += it.weight_kg;
      }

      await db.parcels.update(parcelId, {
        total_qty: totalQty,
        total_weight_kg: Number(totalWeight.toFixed(2)),
      });

      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'parcel',
        entity_id: parcelId,
        from_status: null,
        to_status: 'updated',
        note: `Added package item #${nextItemIndex} by staff`,
        changed_by: userId,
        changed_at: now,
      });
    });

    const updated = await db.parcels.get(parcelId);
    return this.enrichParcel(updated!);
  }

  async updateParcelStatus(
    parcelId: string,
    toStatus: ParcelStatus,
    userId: string,
    note?: string
  ): Promise<ParcelWithDetails> {
    const parcel = await db.parcels.get(parcelId);
    if (!parcel) throw new Error('Parcel not found');

    if (toStatus === 'to_be_returned' || toStatus === 'returned') {
      const enriched = await this.enrichParcel(parcel);
      if (
        enriched.status !== 'stored' &&
        enriched.status !== 'to_be_returned' &&
        enriched.status !== 'returned'
      ) {
        throw new Error('Only parcels in stored warehouse status can be marked as returned.');
      }
      if (enriched.breakdown.packed_qty > 0 || enriched.breakdown.in_transit_qty > 0) {
        throw new Error('Cannot return parcel while items are packed in a Big Box or on a truck. Unpack them first.');
      }
    }

    const fromStatus = parcel.status;
    const now = new Date().toISOString();

    await db.transaction('rw', [db.parcels, db.status_history], async () => {
      await db.parcels.update(parcelId, { status: toStatus });

      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'parcel',
        entity_id: parcelId,
        from_status: fromStatus,
        to_status: toStatus,
        note: note || null,
        changed_by: userId,
        changed_at: now,
      });
    });

    const updated = await db.parcels.get(parcelId);
    return this.enrichParcel(updated!);
  }

  async markParcelAsReturned(
    parcelId: string,
    userId: string,
    note?: string
  ): Promise<ParcelWithDetails> {
    const parcel = await db.parcels.get(parcelId);
    if (!parcel) throw new Error('Parcel not found');

    const enriched = await this.enrichParcel(parcel);
    if (enriched.breakdown.packed_qty > 0 || enriched.breakdown.in_transit_qty > 0) {
      throw new Error('Cannot return parcel while items are packed in a Big Box or on a truck. Unpack them first.');
    }

    const fromStatus = parcel.status;
    const now = new Date().toISOString();

    await db.transaction('rw', [db.parcels, db.status_history], async () => {
      await db.parcels.update(parcelId, { status: 'returned' });

      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'parcel',
        entity_id: parcelId,
        from_status: fromStatus,
        to_status: 'returned',
        note: note || 'Physically returned / handed back to sender or driver',
        changed_by: userId,
        changed_at: now,
      });
    });

    const updated = await db.parcels.get(parcelId);
    return this.enrichParcel(updated!);
  }

  async updateParcelDetails(
    parcelId: string,
    data: {
      customer_id?: string;
      received_at?: string;
      status?: ParcelStatus;
    },
    userId: string
  ): Promise<ParcelWithDetails> {
    const parcel = await db.parcels.get(parcelId);
    if (!parcel) throw new Error('Parcel not found');

    const updates: Partial<Parcel> = {};
    if (data.customer_id !== undefined) updates.customer_id = data.customer_id;
    if (data.received_at !== undefined) updates.received_at = data.received_at;
    if (data.status !== undefined) updates.status = data.status;

    await db.transaction('rw', [db.parcels, db.status_history], async () => {
      await db.parcels.update(parcelId, updates);

      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'parcel',
        entity_id: parcelId,
        from_status: parcel.status,
        to_status: updates.status || parcel.status,
        note: 'Parcel details updated by staff',
        changed_by: userId,
        changed_at: new Date().toISOString(),
      });
    });

    const updated = await db.parcels.get(parcelId);
    return this.enrichParcel(updated!);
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
    userId: string
  ): Promise<ParcelWithDetails> {
    const item = await db.parcel_items.get(itemId);
    if (!item) throw new Error('Parcel item not found');
    {
      const parcel = await db.parcels.get(item.parcel_id);
      const enriched = parcel ? await this.enrichParcel(parcel) : null;
      const current = enriched?.items.find((x) => x.id === itemId);
      const role = (await db.staff_users.get(userId))?.role;
      if (enriched && RETURN_STATES.includes(enriched.status) && role !== 'admin') throw new Error('This parcel is flagged for return and is locked.');
      if (enriched && current) checkPackageEdit(current, enriched.status, role, data);
    }

    const updates: Partial<ParcelItem> = {};
    if (data.item_name !== undefined) updates.item_name = data.item_name.trim();
    if (data.sub_name_id !== undefined) updates.sub_name_id = data.sub_name_id;
    if (data.name_on_parcel !== undefined) updates.name_on_parcel = data.name_on_parcel.trim();
    // One package = one carton: its weight is the scale reading
    if (data.weight_kg !== undefined) {
      updates.weight_kg = Number(data.weight_kg);
      updates.weight_per_piece_kg = updates.weight_kg;
      updates.qty = 1;
    }
    if (data.contents !== undefined) updates.contents = normalizeContents(data.contents, item.contents);
    if (data.reweigh_kg !== undefined) updates.reweigh_kg = data.reweigh_kg;
    if (data.length_cm !== undefined) updates.length_cm = Number(data.length_cm);
    if (data.width_cm !== undefined) updates.width_cm = Number(data.width_cm);
    if (data.height_cm !== undefined) updates.height_cm = Number(data.height_cm);
    if (data.size_note !== undefined) updates.size_note = data.size_note?.trim() || null;

    const now = new Date().toISOString();

    await db.transaction(
      'rw',
      [db.parcel_items, db.parcels, db.parcel_photos, db.status_history],
      async () => {
        await db.parcel_items.update(itemId, updates);

        if (data.new_photos && data.new_photos.length > 0) {
          for (const photoBlob of data.new_photos) {
            await db.parcel_photos.add({
              id: crypto.randomUUID(),
              parcel_id: item.parcel_id,
              parcel_item_id: itemId,
              blob: photoBlob,
              created_at: now,
            });
          }
        }

        // Recompute parcel totals
        const allItems = await db.parcel_items.where('parcel_id').equals(item.parcel_id).toArray();
        let totalQty = 0;
        let totalWeight = 0;
        for (const it of allItems) {
          totalQty += 1;
          totalWeight += it.weight_kg;
        }

        await db.parcels.update(item.parcel_id, {
          total_qty: totalQty,
          total_weight_kg: Number(totalWeight.toFixed(2)),
        });

        await db.status_history.add({
          id: crypto.randomUUID(),
          entity_type: 'parcel',
          entity_id: item.parcel_id,
          from_status: null,
          to_status: 'updated',
          note: `Package item #${item.item_index} updated by staff`,
          changed_by: userId,
          changed_at: now,
        });
      }
    );

    const updatedParcel = await db.parcels.get(item.parcel_id);
    return this.enrichParcel(updatedParcel!);
  }

  async removePackage(itemId: string, userId: string): Promise<ParcelWithDetails> {
    const item = await db.parcel_items.get(itemId);
    if (!item) throw new Error('Package not found');
    const parcel = await db.parcels.get(item.parcel_id);
    if (!parcel) throw new Error('Parcel not found');
    const enriched = await this.enrichParcel(parcel);
    const current = enriched.items.find((x) => x.id === itemId);
    const role = (await db.staff_users.get(userId))?.role;
    if (RETURN_STATES.includes(enriched.status) && role !== 'admin') throw new Error('This parcel is flagged for return and is locked.');
    if (enriched.items.length < 2) throw new Error('A parcel needs at least one package. Delete the parcel instead.');
    if (!current || packageState(current) !== 'untouched') throw new Error('Only a package nothing was moved from can be removed.');
    const pkg = current.item_name?.trim() || `Package ${current.item_index}`;

    await db.transaction('rw', [db.parcels, db.parcel_items, db.parcel_photos, db.status_history], async () => {
      await db.parcel_photos.where('parcel_item_id').equals(itemId).delete();
      await db.parcel_items.delete(itemId);
      // Renumber so the packages stay Package 1, 2, 3 …
      const rest = (await db.parcel_items.where('parcel_id').equals(parcel.id).toArray()).sort((a, b) => a.item_index - b.item_index);
      for (const [i, it] of rest.entries()) if (it.item_index !== i + 1) await db.parcel_items.update(it.id, { item_index: i + 1 });
      await db.parcels.update(parcel.id, {
        total_qty: rest.length,
        total_weight_kg: Number(rest.reduce((n, it) => n + (it.weight_kg || 0), 0).toFixed(2)),
      });
      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'parcel',
        entity_id: parcel.id,
        from_status: null,
        to_status: 'package_removed',
        note: `Removed ${pkg} (${current.weight_kg.toFixed(2)} kg) from ${parcel.parcel_code}`,
        changed_by: userId,
        changed_at: new Date().toISOString(),
      });
    });
    return this.enrichParcel((await db.parcels.get(parcel.id))!);
  }

  async deleteParcel(
    parcelId: string,
    deleteCustomerIfUnused: boolean = false,
    userId?: string
  ): Promise<{ parcelDeleted: boolean; customerDeleted: boolean }> {
    const parcel = await db.parcels.get(parcelId);
    if (!parcel) throw new Error('Parcel not found');

    const enriched = await this.enrichParcel(parcel);
    // Anything packed, on a truck or delivered keeps the parcel: box and truck records point to it
    if (enriched.breakdown.locations.length > 0 || enriched.breakdown.delivered_qty > 0 || enriched.status === 'delivered') {
      throw new Error('Cannot delete a parcel once anything from it is packed, on a truck or delivered.');
    }

    const customerId = parcel.customer_id;
    let customerDeleted = false;

    await db.transaction(
      'rw',
      [
        db.parcels,
        db.parcel_items,
        db.parcel_photos,
        db.status_history,
        db.customers,
        db.customer_sub_names,
      ],
      async () => {
        // Delete all photos associated with this parcel
        await db.parcel_photos.where('parcel_id').equals(parcelId).delete();

        // Delete all package items
        await db.parcel_items.where('parcel_id').equals(parcelId).delete();

        // Keep its history for the audit log, and add a row saying who deleted it
        await db.parcels.delete(parcelId);
        const who = enriched.customer ? ` · ${enriched.customer.name} (${enriched.customer.code})` : '';
        await logDeleted(
          'parcel',
          parcelId,
          parcel.parcel_code,
          `Deleted parcel ${parcel.parcel_code}${who} · ${enriched.total_qty} pkg · ${enriched.total_weight_kg.toFixed(2)} kg`,
          userId
        );

        // Optional: delete customer if unused
        if (deleteCustomerIfUnused && customerId) {
          const remainingParcels = await db.parcels
            .where('customer_id')
            .equals(customerId)
            .count();
          if (remainingParcels === 0) {
            const cust = await db.customers.get(customerId);
            await db.customer_sub_names.where('customer_id').equals(customerId).delete();
            await db.customers.delete(customerId);
            customerDeleted = true;
            if (cust) await logDeleted('customer', customerId, `${cust.name} (${cust.code})`, `Deleted customer ${cust.name} (${cust.code}) with its last parcel`, userId);
          }
        }
      }
    );

    return { parcelDeleted: true, customerDeleted };
  }

  async getNextParcelCode(): Promise<string> {
    const parcels = await db.parcels.toArray();
    let max = 0;
    for (const p of parcels) {
      const match = p.parcel_code.match(/P-(\d+)/);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > max) max = num;
      }
    }
    return `P-${String(max + 1).padStart(4, '0')}`;
  }

  // ----------------------------------------------------
  // Photos
  // ----------------------------------------------------
  async getPhotosByParcelId(parcelId: string): Promise<ParcelPhoto[]> {
    return db.parcel_photos.where('parcel_id').equals(parcelId).toArray();
  }

  private async assertParcelPhotoEditable(parcelId: string): Promise<void> {
    const parcel = await db.parcels.get(parcelId);
    if (!parcel) throw new Error('Parcel not found.');
    const [boxItemCount, looseItemCount] = await Promise.all([
      db.box_items.where('parcel_id').equals(parcelId).count(),
      db.courier_loose_items.where('parcel_id').equals(parcelId).count(),
    ]);
    if (parcel.status !== 'stored' || boxItemCount > 0 || looseItemCount > 0) {
      throw new Error('Parcel photos can only be added or deleted while the parcel is in Stored status.');
    }
  }

  async addParcelPhoto(parcelId: string, parcelItemId: string | null, blob: Blob): Promise<ParcelPhoto> {
    await this.assertParcelPhotoEditable(parcelId);
    const photo: ParcelPhoto = {
      id: crypto.randomUUID(),
      parcel_id: parcelId,
      parcel_item_id: parcelItemId,
      blob,
      created_at: new Date().toISOString(),
    };
    await db.parcel_photos.add(photo);
    return photo;
  }

  async deleteParcelPhoto(photoId: string): Promise<void> {
    const existing = await db.parcel_photos.get(photoId);
    if (existing) {
      await this.assertParcelPhotoEditable(existing.parcel_id);
    }
    await db.parcel_photos.delete(photoId);
  }

  async setParcelPhotoContent(photoId: string, contentId: string | null): Promise<void> {
    const photo = await db.parcel_photos.get(photoId);
    if (!photo) throw new Error('Photo not found.');
    if (contentId) {
      const item = photo.parcel_item_id ? await db.parcel_items.get(photo.parcel_item_id) : undefined;
      if (!item?.contents?.some((c) => c.id === contentId)) throw new Error('Item not found in this package.');
    }
    // Only a label: allowed at any time, also after some items have left the warehouse
    await db.parcel_photos.update(photoId, { content_id: contentId });
  }

  // ----------------------------------------------------
  // Boxes (Repacking - Single Big Boxes, No Separate Open/Sealed)
  // ----------------------------------------------------
  async getBoxes(): Promise<BoxWithDetails[]> {
    const boxes = await db.boxes.orderBy('created_at').reverse().toArray();
    return Promise.all(boxes.map((b) => this.enrichBox(b)));
  }

  async getBoxesPaginated(filters?: BoxFilters): Promise<PaginatedResult<BoxWithDetails>> {
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 15;
    const offset = filters?.offset && filters.offset > 0 ? filters.offset : 0;
    const q = filters?.query?.trim().toLowerCase() || '';

    let rawBoxes = await db.boxes.orderBy('created_at').reverse().toArray();
    if (filters?.unassignedOnly) {
      rawBoxes = rawBoxes.filter((b) => !b.courier_id && b.status === 'active');
    }

    // Fast path: no search query -> date filter + slice BEFORE enriching items/photos
    if (!q) {
      if (filters?.date && filters.date !== 'all') {
        rawBoxes = rawBoxes.filter((b) => formatLocalDate(b.created_at) === filters.date);
      }
      const total = rawBoxes.length;
      const pageRaw = rawBoxes.slice(offset, offset + limit);
      const items = await Promise.all(pageRaw.map((b) => this.enrichBox(b)));
      return {
        items,
        total,
        hasMore: offset + items.length < total,
      };
    }

    // Search path across all dates
    const allEnriched = await Promise.all(rawBoxes.map((b) => this.enrichBox(b)));
    const matched = allEnriched.filter((b) => {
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
    const items = matched.slice(offset, offset + limit);
    return {
      items,
      total,
      hasMore: offset + items.length < total,
    };
  }

  async getBoxById(id: string): Promise<BoxWithDetails | null> {
    const box = await db.boxes.get(id);
    if (!box) return null;
    return this.enrichBox(box);
  }

  async getBoxByCode(code: string): Promise<BoxWithDetails | null> {
    const box = await db.boxes.where('box_code').equals(code.trim().toUpperCase()).first();
    if (!box) return null;
    return this.enrichBox(box);
  }

  private async enrichBox(b: Box): Promise<BoxWithDetails> {
    const courier = b.courier_id ? await db.couriers.get(b.courier_id) : null;
    const boxItems = await db.box_items.where('box_id').equals(b.id).toArray();

    const items: BoxItemWithParcel[] = [];
    let totalPieces = 0;
    let contentPieces = 0;
    let totalWeight = 0;

    for (const bi of boxItems) {
      const p = await db.parcels.get(bi.parcel_id);
      if (!p) continue;
      const enrichedParcel = await this.enrichParcel(p);
      const specificItem =
        enrichedParcel.items.find((it) => it.id === bi.parcel_item_id) || enrichedParcel.items[0];
      if (!specificItem) continue;

      const w = linkWeight(specificItem, bi);
      if (w.content) contentPieces += bi.qty;
      else totalPieces += 1;
      totalWeight += w.weight_kg;

      items.push({
        id: bi.id,
        parcel_id: p.id,
        parcel_item_id: bi.parcel_item_id,
        parcel: enrichedParcel,
        item: specificItem,
        content: w.content,
        qty: bi.qty,
        weight_kg: w.weight_kg,
        weight_known: w.known,
      });
    }

    const boxPhotos = await db.box_photos.where('box_id').equals(b.id).toArray();
    const photosWithUrls: BoxPhotoWithUrl[] = boxPhotos.map((p) => ({
      ...p,
      url: URL.createObjectURL(p.blob),
    }));
    const photo_urls = photosWithUrls.map((p) => p.url);

    const contentsKg = Number(totalWeight.toFixed(2));
    return {
      ...b,
      parcels_count: items.length,
      total_pieces: totalPieces,
      content_pieces: contentPieces,
      contents_weight_kg: contentsKg,
      total_weight_kg: b.weight_kg != null && b.weight_kg > 0 ? b.weight_kg : contentsKg,
      courier: courier || null,
      items,
      photos: photosWithUrls,
      photo_urls,
    };
  }

  async createBox(userId: string): Promise<BoxWithDetails> {
    const code = await this.getNextBoxCode();
    const box: Box = {
      id: crypto.randomUUID(),
      box_code: code,
      status: 'active',
      courier_id: null,
      created_by: userId,
      created_at: new Date().toISOString(),
    };

    await db.boxes.add(box);
    return this.enrichBox(box);
  }

  async addParcelItemPiecesToBox(
    boxId: string,
    parcelId: string,
    parcelItemId: string,
    qty: number,
    userId: string,
    contentId: string | null = null
  ): Promise<void> {
    const box = await db.boxes.get(boxId);
    if (!box) throw new Error('Box not found');
    if (box.courier_id || box.status !== 'active') {
      throw new Error('Cannot modify big box while loaded on a courier truck. Unload it from the courier first.');
    }

    const parcel = await db.parcels.get(parcelId);
    if (!parcel) throw new Error('Parcel not found');

    const enrichedParcel = await this.enrichParcel(parcel);
    const item = enrichedParcel.items.find((it) => it.id === parcelItemId);
    if (!item) throw new Error('Parcel item not found');
    const what = checkMovable(item, contentId, qty);
    if (!contentId) qty = 1;

    const now = new Date().toISOString();

    await db.transaction('rw', [db.boxes, db.box_items, db.courier_loose_items, db.parcel_items, db.status_history], async () => {
      // Contents change: the old scale reading no longer fits, so the box counts its items' kg until weighed again
      if (box.weight_kg != null) await db.boxes.update(boxId, { weight_kg: null });
      // Same package / same item line already in this box: add to it
      const existingItem = await db.box_items
        .where('box_id')
        .equals(boxId)
        .filter((bi) => bi.parcel_item_id === parcelItemId && (bi.content_id || null) === contentId)
        .first();

      if (existingItem) {
        await db.box_items.update(existingItem.id, {
          qty: existingItem.qty + qty,
        });
      } else {
        await db.box_items.add({
          id: crypto.randomUUID(),
          box_id: boxId,
          parcel_id: parcelId,
          parcel_item_id: parcelItemId,
          content_id: contentId,
          qty,
          created_at: now,
        });
      }
      await consolidatePackage('box', boxId, item);

      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'box',
        entity_id: boxId,
        from_status: null,
        to_status: 'packed',
        note: `Packed ${what} of ${parcel.parcel_code}`,
        changed_by: userId,
        changed_at: now,
      });
    });
  }

  async removeParcelItemPiecesFromBox(
    boxId: string,
    boxItemId: string,
    userId: string
  ): Promise<void> {
    const box = await db.boxes.get(boxId);
    if (box && (box.courier_id || box.status !== 'active')) {
      throw new Error('Cannot modify big box while loaded on a courier truck. Unload it from the courier first.');
    }
    const item = await db.box_items.get(boxItemId);
    if (!item) return;

    await db.transaction('rw', [db.boxes, db.box_items, db.status_history], async () => {
      await db.box_items.delete(boxItemId);
      if (box?.weight_kg != null) await db.boxes.update(boxId, { weight_kg: null });

      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'box',
        entity_id: boxId,
        from_status: 'packed',
        to_status: 'stored',
        note: item.content_id ? `Removed ${item.qty} pcs from box` : 'Removed a package from box',
        changed_by: userId,
        changed_at: new Date().toISOString(),
      });
    });
  }

  async updateBoxDetails(
    boxId: string,
    data: { weight_kg?: number | null; length_cm?: number | null; width_cm?: number | null; height_cm?: number | null; size_note?: string | null },
    userId: string
  ): Promise<BoxWithDetails> {
    const box = await db.boxes.get(boxId);
    if (!box) throw new Error('Box not found');
    const clean = (v: number | null | undefined) => (v == null || Number.isNaN(Number(v)) || Number(v) <= 0 ? null : Number(v));
    const updates: Partial<Box> = {};
    for (const k of ['weight_kg', 'length_cm', 'width_cm', 'height_cm'] as const) {
      if (data[k] !== undefined) updates[k] = clean(data[k]);
    }
    if (data.size_note !== undefined) updates.size_note = data.size_note?.trim() || null;
    await db.transaction('rw', [db.boxes, db.status_history], async () => {
      await db.boxes.update(boxId, updates);
      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'box',
        entity_id: boxId,
        from_status: null,
        to_status: 'updated',
        note: updates.weight_kg != null ? `Box weighed: ${updates.weight_kg} kg` : 'Box weight / size updated',
        changed_by: userId,
        changed_at: new Date().toISOString(),
      });
    });
    return this.enrichBox((await db.boxes.get(boxId))!);
  }

  async deleteBox(boxId: string, userId: string): Promise<void> {
    const box = await db.boxes.get(boxId);
    if (!box) return;
    if (box.courier_id) {
      throw new Error('Cannot delete this big box while loaded on a courier truck. Please unload it first.');
    }

    await db.transaction('rw', [db.boxes, db.box_items, db.box_photos, db.status_history], async () => {
      await db.box_photos.where('box_id').equals(boxId).delete();
      await db.box_items.where('box_id').equals(boxId).delete();
      await db.boxes.delete(boxId);
      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'box',
        entity_id: boxId,
        from_status: null,
        to_status: 'deleted',
        note: `Deleted box ${box.box_code}`,
        entity_label: box.box_code,
        changed_by: userId,
        changed_at: new Date().toISOString(),
      });
    });
  }

  async getNextBoxCode(): Promise<string> {
    const boxes = await db.boxes.toArray();
    let max = 0;
    for (const b of boxes) {
      const match = b.box_code.match(/B-(\d+)/);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > max) max = num;
      }
    }
    return `B-${String(max + 1).padStart(3, '0')}`;
  }

  async addBoxPhotos(boxId: string, photos: Blob[], _userId?: string): Promise<BoxWithDetails> {
    const box = await db.boxes.get(boxId);
    if (!box) throw new Error(`Box ${boxId} not found`);
    if (box.courier_id || box.status !== 'active') {
      throw new Error('Big Box photos can only be modified while the box is stored in warehouse (not loaded on a truck).');
    }
    for (const blob of photos) {
      await db.box_photos.add({
        id: crypto.randomUUID(),
        box_id: boxId,
        blob,
        created_at: new Date().toISOString(),
      });
    }
    return this.enrichBox(box);
  }

  async deleteBoxPhoto(photoId: string): Promise<void> {
    const photo = await db.box_photos.get(photoId);
    if (photo) {
      const box = await db.boxes.get(photo.box_id);
      if (box && (box.courier_id || box.status !== 'active')) {
        throw new Error('Big Box photos can only be modified while the box is stored in warehouse (not loaded on a truck).');
      }
    }
    await db.box_photos.delete(photoId);
  }

  // ----------------------------------------------------
  // Couriers
  // ----------------------------------------------------
  async getCouriers(): Promise<CourierWithDetails[]> {
    const couriers = await db.couriers.orderBy('created_at').reverse().toArray();
    return Promise.all(couriers.map((c) => this.enrichCourier(c)));
  }

  async getCouriersPaginated(filters?: CourierFilters): Promise<PaginatedCouriersResult> {
    const limit = filters?.limit && filters.limit > 0 ? filters.limit : 15;
    const offset = filters?.offset && filters.offset > 0 ? filters.offset : 0;
    const q = filters?.query?.trim().toLowerCase() || '';

    let rawCouriers = await db.couriers.orderBy('created_at').reverse().toArray();

    // Fast path: no search query -> date filter + count + status filter + slice BEFORE enriching
    if (!q) {
      if (filters?.date && filters.date !== 'all') {
        rawCouriers = rawCouriers.filter(
          (c) => formatLocalDate(c.dispatch_date || c.created_at) === filters.date
        );
      }

      const counts: CourierTabCounts = {
        all: rawCouriers.length,
        draft: rawCouriers.filter((c) => c.status === 'draft').length,
        in_transit: rawCouriers.filter((c) => c.status === 'in_transit').length,
        in_ygn: rawCouriers.filter((c) => c.status === 'in_ygn').length,
        delivered: rawCouriers.filter((c) => c.status === 'delivered').length,
      };

      const filteredRaw = filters?.status
        ? rawCouriers.filter((c) => c.status === filters.status)
        : rawCouriers;

      const total = filteredRaw.length;
      const pageRaw = filteredRaw.slice(offset, offset + limit);
      const items = await Promise.all(pageRaw.map((c) => this.enrichCourier(c)));

      return {
        items,
        total,
        hasMore: offset + items.length < total,
        counts,
      };
    }

    // Search path across all dates
    const allEnriched = await Promise.all(rawCouriers.map((c) => this.enrichCourier(c)));
    const searchMatched = allEnriched.filter((c) => {
      const matchesCode = c.courier_code?.toLowerCase().includes(q);
      const matchesTruck = c.truck_no?.toLowerCase().includes(q);
      const isDraft = c.status === 'draft';
      const isTransit = c.status === 'in_transit';
      const isInYgn = c.status === 'in_ygn';
      const isDelivered = c.status === 'delivered';

      const matchesStatus =
        c.status.toLowerCase().includes(q) ||
        (isDraft && (q === 'loading' || q === 'load' || q === 'draft')) ||
        (isTransit && (q === 'transit' || q === 'in transit' || q === 'in_transit' || q === 'on the road')) ||
        (isInYgn && (q === 'ygn' || q === 'in ygn' || q === 'in_ygn' || q === 'yangon')) ||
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
      in_ygn: searchMatched.filter((c) => c.status === 'in_ygn').length,
      delivered: searchMatched.filter((c) => c.status === 'delivered').length,
    };

    const statusMatched = filters?.status
      ? searchMatched.filter((c) => c.status === filters.status)
      : searchMatched;

    const total = statusMatched.length;
    const items = statusMatched.slice(offset, offset + limit);
    return {
      items,
      total,
      hasMore: offset + items.length < total,
      counts,
    };
  }

  async getCourierById(id: string): Promise<CourierWithDetails | null> {
    const courier = await db.couriers.get(id);
    if (!courier) return null;
    return this.enrichCourier(courier);
  }

  private async enrichCourier(c: Courier): Promise<CourierWithDetails> {
    const loadedBoxes = await db.boxes.where('courier_id').equals(c.id).toArray();
    const enrichedBoxes = await Promise.all(loadedBoxes.map((b) => this.enrichBox(b)));

    const looseItems = await db.courier_loose_items.where('courier_id').equals(c.id).toArray();
    const enrichedLooseItems: CourierLooseItemWithParcel[] = [];

    let totalPieces = 0;
    let totalWeight = 0;

    // A weighed box counts its scale reading (carton included), otherwise its items' kg
    for (const b of enrichedBoxes) {
      totalPieces += b.total_pieces;
      totalWeight += b.total_weight_kg;
    }

    for (const li of looseItems) {
      const p = await db.parcels.get(li.parcel_id);
      if (!p) continue;
      const enrichedParcel = await this.enrichParcel(p);
      const specificItem =
        enrichedParcel.items.find((it) => it.id === li.parcel_item_id) || enrichedParcel.items[0];
      if (!specificItem) continue;

      const w = linkWeight(specificItem, li);
      if (!w.content) totalPieces += 1;
      totalWeight += w.weight_kg;

      enrichedLooseItems.push({
        id: li.id,
        parcel_id: p.id,
        parcel_item_id: li.parcel_item_id,
        parcel: enrichedParcel,
        item: specificItem,
        content: w.content,
        qty: li.qty,
        weight_kg: w.weight_kg,
        weight_known: w.known,
      });
    }

    const courierPhotos = await db.courier_photos.where('courier_id').equals(c.id).toArray();
    const photosWithUrls: CourierPhotoWithUrl[] = courierPhotos.map((p) => ({
      ...p,
      url: URL.createObjectURL(p.blob),
    }));
    const photo_urls = photosWithUrls.map((p) => p.url);

    return {
      ...c,
      boxes: enrichedBoxes,
      loose_items: enrichedLooseItems,
      total_boxes_count: enrichedBoxes.length,
      total_pieces_count: totalPieces,
      total_weight_kg: Number(totalWeight.toFixed(2)),
      photos: photosWithUrls,
      photo_urls,
    };
  }

  async createCourier(
    data: { truck_no: string; dispatch_date?: string },
    userId: string
  ): Promise<CourierWithDetails> {
    const code = await this.getNextCourierCode();
    const courier: Courier = {
      id: crypto.randomUUID(),
      courier_code: code,
      truck_no: data.truck_no.trim(),
      dispatch_date: data.dispatch_date || '',
      status: 'draft',
      created_by: userId,
      created_at: new Date().toISOString(),
    };

    await db.couriers.add(courier);
    return this.enrichCourier(courier);
  }

  async updateCourierTruckNo(
    courierId: string,
    truckNo: string,
    userId: string
  ): Promise<CourierWithDetails> {
    const courier = await db.couriers.get(courierId);
    if (!courier) throw new Error(`Courier ${courierId} not found`);

    const trimmed = truckNo.trim();
    if (!trimmed) throw new Error('Truck number cannot be empty');

    await db.couriers.update(courierId, { truck_no: trimmed });
    await db.status_history.add({
      id: crypto.randomUUID(),
      entity_type: 'courier',
      entity_id: courierId,
      from_status: null,
      to_status: courier.status,
      note: `Updated truck number to "${trimmed}"`,
      changed_by: userId,
      changed_at: new Date().toISOString(),
    });

    const updated = await db.couriers.get(courierId);
    return this.enrichCourier(updated!);
  }

  async deleteCourier(courierId: string, userId: string): Promise<void> {
    const courier = await db.couriers.get(courierId);
    if (!courier) throw new Error(`Courier ${courierId} not found`);

    if (courier.status !== 'draft') {
      throw new Error(
        `Cannot delete courier truck while ${courier.status === 'in_transit' ? 'in transit' : courier.status === 'in_ygn' ? 'in YGN' : 'delivered'}. Only loading trucks can be deleted.`
      );
    }

    await db.transaction(
      'rw',
      [db.couriers, db.boxes, db.courier_loose_items, db.courier_photos, db.status_history],
      async () => {
        // 1. Unassign all loaded boxes back to warehouse active inventory
        const loadedBoxes = await db.boxes.where('courier_id').equals(courierId).toArray();
        for (const b of loadedBoxes) {
          await db.boxes.update(b.id, { courier_id: null, status: 'active' });
        }

        // 2. Remove all loose items assigned to this truck (returns pieces to stored status)
        await db.courier_loose_items.where('courier_id').equals(courierId).delete();

        // 3. Remove truck photos
        await db.courier_photos.where('courier_id').equals(courierId).delete();

        // 4. Delete the courier
        await db.couriers.delete(courierId);

        await db.status_history.add({
          id: crypto.randomUUID(),
          entity_type: 'courier',
          entity_id: courierId,
          from_status: courier.status,
          to_status: 'deleted',
          note: `Deleted courier truck ${courier.truck_no} (${courier.courier_code})`,
          entity_label: `Truck ${courier.truck_no} (${courier.courier_code})`,
          changed_by: userId,
          changed_at: new Date().toISOString(),
        });
      }
    );
  }

  async addBoxToCourier(courierId: string, boxId: string, userId: string): Promise<void> {
    await db.transaction('rw', [db.boxes, db.status_history], async () => {
      await db.boxes.update(boxId, { courier_id: courierId });
      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'box',
        entity_id: boxId,
        from_status: null,
        to_status: 'loaded',
        note: `Loaded into courier run`,
        changed_by: userId,
        changed_at: new Date().toISOString(),
      });
    });
  }

  async removeBoxFromCourier(_courierId: string, boxId: string, userId: string): Promise<void> {
    await db.transaction('rw', [db.boxes, db.status_history], async () => {
      await db.boxes.update(boxId, { courier_id: null });
      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'box',
        entity_id: boxId,
        from_status: 'loaded',
        to_status: 'active',
        note: `Unloaded from courier`,
        changed_by: userId,
        changed_at: new Date().toISOString(),
      });
    });
  }

  async addLooseParcelItemPiecesToCourier(
    courierId: string,
    parcelId: string,
    parcelItemId: string,
    qty: number,
    userId: string,
    contentId: string | null = null
  ): Promise<void> {
    const parcel = await db.parcels.get(parcelId);
    if (!parcel) throw new Error('Parcel not found');

    const enrichedParcel = await this.enrichParcel(parcel);
    const item = enrichedParcel.items.find((it) => it.id === parcelItemId);
    if (!item) throw new Error('Parcel item not found');
    const what = checkMovable(item, contentId, qty);
    if (!contentId) qty = 1;

    const now = new Date().toISOString();

    await db.transaction('rw', [db.courier_loose_items, db.box_items, db.parcel_items, db.status_history], async () => {
      const existing = await db.courier_loose_items
        .where('courier_id')
        .equals(courierId)
        .filter((cli) => cli.parcel_item_id === parcelItemId && (cli.content_id || null) === contentId)
        .first();

      if (existing) {
        await db.courier_loose_items.update(existing.id, {
          qty: existing.qty + qty,
        });
      } else {
        await db.courier_loose_items.add({
          id: crypto.randomUUID(),
          courier_id: courierId,
          parcel_id: parcelId,
          parcel_item_id: parcelItemId,
          content_id: contentId,
          qty,
          created_at: now,
        });
      }
      await consolidatePackage('courier', courierId, item);

      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'courier',
        entity_id: courierId,
        from_status: null,
        to_status: 'loading',
        note: `Loaded ${what} of ${parcel.parcel_code} (loose)`,
        changed_by: userId,
        changed_at: now,
      });
    });
  }

  async removeLooseParcelItemPiecesFromCourier(
    courierId: string,
    itemId: string,
    userId: string
  ): Promise<void> {
    await db.transaction('rw', [db.courier_loose_items, db.status_history], async () => {
      await db.courier_loose_items.delete(itemId);
      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'courier',
        entity_id: courierId,
        from_status: 'loading',
        to_status: 'updated',
        note: `Removed loose item from courier`,
        changed_by: userId,
        changed_at: new Date().toISOString(),
      });
    });
  }

  async updateCourierStatus(
    courierId: string,
    toStatus: CourierStatus,
    userId: string,
    note?: string,
    dispatchDate?: string
  ): Promise<CourierWithDetails> {
    const courier = await db.couriers.get(courierId);
    if (!courier) throw new Error('Courier not found');

    const fromStatus = courier.status;

    // Strict permission guard: Only administrators can update to or from 'in_ygn' or 'delivered' status
    if (
      toStatus === 'in_ygn' ||
      toStatus === 'delivered' ||
      fromStatus === 'in_ygn' ||
      fromStatus === 'delivered'
    ) {
      const staffUser = await db.staff_users.get(userId);
      if (!staffUser || staffUser.role !== 'admin') {
        throw new Error('Permission denied: Only administrators can update In YGN or Delivered courier status.');
      }
    }

    const now = new Date().toISOString();

    await db.transaction('rw', [db.couriers, db.boxes, db.status_history], async () => {
      const updates: Partial<Courier> = { status: toStatus };
      // Back to loading: the trip starts over
      if (toStatus === 'draft') {
        updates.checkpoint = null;
        updates.checkpoint_at = null;
      }
      if (toStatus === 'in_transit') {
        if (dispatchDate && dispatchDate.trim()) {
          updates.dispatch_date = dispatchDate.trim();
        } else if (!courier.dispatch_date) {
          updates.dispatch_date = getTodayIsoDate();
        }
      }

      await db.couriers.update(courierId, updates);

      // Cascade status to loaded boxes
      const loadedBoxes = await db.boxes.where('courier_id').equals(courierId).toArray();
      for (const b of loadedBoxes) {
        const boxStatus =
          toStatus === 'delivered'
            ? 'delivered'
            : toStatus === 'in_ygn'
            ? 'in_ygn'
            : toStatus === 'in_transit'
            ? 'in_transit'
            : 'active';
        await db.boxes.update(b.id, { status: boxStatus });
      }

      const historyNote =
        note ||
        (toStatus === 'in_transit' && updates.dispatch_date
          ? `Dispatched on ${updates.dispatch_date}`
          : null);

      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'courier',
        entity_id: courierId,
        from_status: fromStatus,
        to_status: toStatus,
        note: historyNote,
        changed_by: userId,
        changed_at: now,
      });
    });

    // Cascade & synchronize status to all affected parcels in db.parcels
    const loadedBoxes = await db.boxes.where('courier_id').equals(courierId).toArray();
    const affectedParcelIds = new Set<string>();
    for (const b of loadedBoxes) {
      const bItems = await db.box_items.where('box_id').equals(b.id).toArray();
      for (const bi of bItems) affectedParcelIds.add(bi.parcel_id);
    }
    const looseItems = await db.courier_loose_items.where('courier_id').equals(courierId).toArray();
    for (const li of looseItems) affectedParcelIds.add(li.parcel_id);

    for (const pid of affectedParcelIds) {
      const rawParcel = await db.parcels.get(pid);
      if (rawParcel && rawParcel.status !== 'to_be_returned' && rawParcel.status !== 'returned') {
        const enriched = await this.enrichParcel(rawParcel);
        if (rawParcel.status !== enriched.status) {
          await db.parcels.update(pid, { status: enriched.status });
          await db.status_history.add({
            id: crypto.randomUUID(),
            entity_type: 'parcel',
            entity_id: pid,
            from_status: rawParcel.status,
            to_status: enriched.status,
            note: `Truck ${courier.truck_no} (${courier.courier_code}) status updated to ${toStatus}`,
            changed_by: userId,
            changed_at: now,
          });
        }
      }
    }

    const updated = await db.couriers.get(courierId);
    return this.enrichCourier(updated!);
  }

  async setCourierCheckpoint(courierId: string, checkpoint: CourierCheckpoint | null, userId: string): Promise<CourierWithDetails> {
    const courier = await db.couriers.get(courierId);
    if (!courier) throw new Error('Courier not found');
    if (courier.status !== 'in_transit') throw new Error('Only a truck in transit can reach a border town.');
    if (checkpoint && !COURIER_CHECKPOINTS.includes(checkpoint)) throw new Error('Unknown border town.');
    if ((courier.checkpoint || null) === checkpoint) return this.enrichCourier(courier);

    await db.transaction('rw', [db.couriers, db.status_history], async () => {
      await db.couriers.update(courierId, { checkpoint, checkpoint_at: checkpoint ? new Date().toISOString() : null });
      await db.status_history.add({
        id: crypto.randomUUID(),
        entity_type: 'courier',
        entity_id: courierId,
        from_status: courier.checkpoint || 'in_transit',
        to_status: checkpoint || 'in_transit',
        note: checkpoint ? `Reached ${CHECKPOINT_NAME[checkpoint]}` : 'Border town cleared',
        changed_by: userId,
        changed_at: new Date().toISOString(),
      });
    });
    return this.enrichCourier((await db.couriers.get(courierId))!);
  }

  async getNextCourierCode(): Promise<string> {
    const currentYearShort = String(new Date().getFullYear()).slice(-2);
    const couriers = await db.couriers.toArray();
    let max = 0;
    for (const c of couriers) {
      const yearMatch = c.courier_code.match(/^SK(\d+)\/(\d{2})$/i);
      if (yearMatch) {
        if (yearMatch[2] === currentYearShort) {
          const num = parseInt(yearMatch[1], 10);
          if (num > max) max = num;
        }
      } else {
        // Legacy format without year suffix (e.g. SK0001 or CR-0001) created in current year
        const createdYearShort = c.created_at
          ? String(new Date(c.created_at).getFullYear()).slice(-2)
          : currentYearShort;
        if (createdYearShort === currentYearShort) {
          const legacyMatch = c.courier_code.match(/(?:SK|CR-?)(\d+)/i);
          if (legacyMatch) {
            const num = parseInt(legacyMatch[1], 10);
            if (num > max) max = num;
          }
        }
      }
    }
    return `SK${String(max + 1).padStart(3, '0')}/${currentYearShort}`;
  }

  async addCourierPhotos(courierId: string, photos: Blob[], _userId?: string): Promise<CourierWithDetails> {
    const courier = await db.couriers.get(courierId);
    if (!courier) throw new Error(`Courier ${courierId} not found`);
    if (courier.status !== 'draft') {
      throw new Error('Truck photos can only be modified while the courier is in Loading (draft) status.');
    }
    for (const blob of photos) {
      await db.courier_photos.add({
        id: crypto.randomUUID(),
        courier_id: courierId,
        blob,
        created_at: new Date().toISOString(),
      });
    }
    return this.enrichCourier(courier);
  }

  async deleteCourierPhoto(photoId: string): Promise<void> {
    const photo = await db.courier_photos.get(photoId);
    if (photo) {
      const courier = await db.couriers.get(photo.courier_id);
      if (courier && courier.status !== 'draft') {
        throw new Error('Truck photos can only be modified while the courier is in Loading (draft) status.');
      }
    }
    await db.courier_photos.delete(photoId);
  }

  // ----------------------------------------------------
  // Status History & Audit Logs
  // ----------------------------------------------------
  async getStatusHistory(
    entityType: 'parcel' | 'box' | 'courier' | 'customer',
    entityId: string
  ): Promise<StatusHistory[]> {
    return db.status_history
      .where('[entity_type+entity_id]')
      .equals([entityType, entityId])
      .sortBy('changed_at');
  }

  async getAllStatusHistory(filters?: {
    entityType?: string;
    staffId?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
  }): Promise<EnrichedStatusHistory[]> {
    const history = await db.status_history.orderBy('changed_at').reverse().toArray();

    let filtered = history;

    if (filters?.entityType && filters.entityType !== 'all') {
      filtered = filtered.filter((h) => h.entity_type === filters.entityType);
    }

    if (filters?.staffId && filters.staffId !== 'all') {
      filtered = filtered.filter((h) => h.changed_by === filters.staffId);
    }

    if (filters?.dateFrom) {
      const fromIso = `${filters.dateFrom}T00:00:00`;
      filtered = filtered.filter((h) => h.changed_at >= fromIso);
    }

    if (filters?.dateTo) {
      const toIso = `${filters.dateTo}T23:59:59.999`;
      filtered = filtered.filter((h) => h.changed_at <= toIso);
    }

    const limit = filters?.limit || 200;
    const sliced = filtered.slice(0, limit);

    const users = await db.staff_users.toArray();
    const userMap = new Map<string, string>(users.map((u) => [u.id, u.name]));

    // Codes saved on delete rows name everything that is gone
    const savedLabels = new Map<string, string>();
    for (const h of history) if (h.entity_label) savedLabels.set(h.entity_id, h.entity_label);

    const enriched: EnrichedStatusHistory[] = [];
    for (const h of sliced) {
      let entityLabel = savedLabels.get(h.entity_id) || h.entity_id;
      if (h.entity_type === 'parcel') {
        const p = await db.parcels.get(h.entity_id);
        if (p) entityLabel = p.parcel_code;
      } else if (h.entity_type === 'box') {
        const b = await db.boxes.get(h.entity_id);
        if (b) entityLabel = b.box_code;
      } else if (h.entity_type === 'courier') {
        const c = await db.couriers.get(h.entity_id);
        if (c) entityLabel = `Truck ${c.truck_no} (${c.courier_code})`;
      } else if (h.entity_type === 'customer') {
        const cust = await db.customers.get(h.entity_id);
        if (cust) entityLabel = `${cust.name} (${cust.code})`;
      } else if (h.entity_type === 'staff') {
        const su = await db.staff_users.get(h.entity_id);
        if (su) entityLabel = su.name;
      }

      enriched.push({
        ...h,
        changed_by_name: userMap.get(h.changed_by) || 'Supervisor / Staff',
        entity_label: entityLabel,
      });
    }

    return enriched;
  }

  async logStatusChange(entry: Omit<StatusHistory, 'id' | 'changed_at'>): Promise<StatusHistory> {
    const record: StatusHistory = {
      ...entry,
      id: crypto.randomUUID(),
      changed_at: new Date().toISOString(),
    };
    await db.status_history.add(record);
    return record;
  }

  // ----------------------------------------------------
  // Admin Dashboard KPIs
  // ----------------------------------------------------
  async getAdminKPIs(dateRange?: { from?: string; to?: string }): Promise<AdminKPIData> {
    const allParcels = await this.getParcels();
    const allBoxes = await this.getBoxes();
    const allCouriers = await this.getCouriers();
    const allCustomers = await this.getCustomers();

    let intakeParcels = allParcels;
    if (dateRange?.from) {
      intakeParcels = intakeParcels.filter((p) => (p.received_at || '').split('T')[0] >= dateRange.from!);
    }
    if (dateRange?.to) {
      intakeParcels = intakeParcels.filter((p) => (p.received_at || '').split('T')[0] <= dateRange.to!);
    }

    let intakePieces = 0;
    let intakeWeightKg = 0;
    for (const p of intakeParcels) {
      intakePieces += p.total_qty;
      intakeWeightKg += p.total_weight_kg;
    }

    // 1. Operational Real-time Inventory: Warehouse Stock & In-Transit (ALWAYS "Right now")
    let storedParcelsCount = 0;
    let storedPieces = 0;
    let storedWeightKg = 0;

    let inTransitParcelsCount = 0;
    let inTransitWeightKg = 0;

    const customerStats = new Map<string, { parcels: number; pieces: number; weight: number }>();

    for (const p of allParcels) {
      if (p.status !== 'to_be_returned' && p.status !== 'returned') {
        // Warehouse Stock: Count any parcel that still has pieces stored in warehouse right now
        if (p.breakdown.stored_qty > 0) {
          storedParcelsCount++;
          storedPieces += p.breakdown.stored_qty;
          // Packages still here (an opened package counts with what is left in it)
          storedWeightKg += p.items.reduce((sum, it) => sum + (it.stored_qty ? it.remaining_weight_kg : 0), 0);
        }

        // In Transit: Count pieces currently on a truck in transit right now
        if (p.breakdown.in_transit_qty > 0 || p.status === 'in_transit') {
          inTransitParcelsCount++;
          inTransitWeightKg += locationsWeight(p, ['in_transit', 'in_ygn']);
        }
      }

      if (p.customer_id) {
        const existing = customerStats.get(p.customer_id) || { parcels: 0, pieces: 0, weight: 0 };
        existing.parcels += 1;
        existing.pieces += p.total_qty;
        existing.weight += p.total_weight_kg;
        customerStats.set(p.customer_id, existing);
      }
    }

    // 2. Performance Outcomes: Delivered & Returned linked with selected period/date
    let deliveredParcelsCount = 0;
    let deliveredPieces = 0;
    let deliveredWeightKg = 0;

    let toBeReturnedCount = 0;
    let toBeReturnedPieces = 0;
    let toBeReturnedWeightKg = 0;
    let returnedCount = 0;
    let returnedPieces = 0;
    let returnedWeightKg = 0;

    // Build daily intake, delivered & returned volume trends for the graph
    const dailyMap = new Map<
      string,
      {
        pieces: number;
        weight: number;
        count: number;
        deliveredPieces: number;
        deliveredWeightKg: number;
        deliveredLotsCount: number;
        returnedPieces: number;
        returnedWeightKg: number;
        returnedCount: number;
      }
    >();
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    const dayOf = (d: string) => {
      const prev = dailyMap.get(d) || {
        pieces: 0,
        weight: 0,
        count: 0,
        deliveredPieces: 0,
        deliveredWeightKg: 0,
        deliveredLotsCount: 0,
        returnedPieces: 0,
        returnedWeightKg: 0,
        returnedCount: 0,
      };
      dailyMap.set(d, prev);
      return prev;
    };
    const inRange = (d: string) => (!dateRange?.from || d >= dateRange.from) && (!dateRange?.to || d <= dateRange.to);

    for (const p of intakeParcels) {
      const prev = dayOf(p.received_at ? p.received_at.split('T')[0] : getTodayIsoDate());

      prev.pieces += p.total_qty || 0;
      prev.weight += p.total_weight_kg || 0;
      prev.count += 1;

      if (p.status === 'to_be_returned') {
        toBeReturnedCount++;
        toBeReturnedPieces += p.total_qty;
        toBeReturnedWeightKg += p.total_weight_kg;
        prev.returnedPieces += p.total_qty;
        prev.returnedWeightKg += p.total_weight_kg;
        prev.returnedCount += 1;
      } else if (p.status === 'returned') {
        returnedCount++;
        returnedPieces += p.total_qty;
        returnedWeightKg += p.total_weight_kg;
        prev.returnedPieces += p.total_qty;
        prev.returnedWeightKg += p.total_weight_kg;
        prev.returnedCount += 1;
      }
    }

    // Delivered counts on the day the truck was marked Delivered (not the day the parcel was received)
    const deliveredOn = new Map<string, string>(); // courier id -> YYYY-MM-DD (latest Delivered mark)
    (await db.status_history.toArray())
      .filter((h) => h.entity_type === 'courier' && h.to_status === 'delivered')
      .sort((a, b) => a.changed_at.localeCompare(b.changed_at))
      .forEach((h) => deliveredOn.set(h.entity_id, h.changed_at.split('T')[0]));
    const boxTruck = new Map(allBoxes.map((b) => [b.id, b.courier_id || '']));
    for (const p of allParcels) {
      if (p.status === 'to_be_returned' || p.status === 'returned') continue;
      const byDay = new Map<string, { qty: number; kg: number }>();
      for (const l of p.breakdown.locations) {
        if (l.status !== 'delivered') continue;
        const truckId = l.type === 'box' ? boxTruck.get(l.id) || '' : l.id;
        const d = deliveredOn.get(truckId) || (p.received_at || '').split('T')[0];
        const e = byDay.get(d) || { qty: 0, kg: 0 };
        e.qty += l.qty;
        e.kg += l.weight_kg || 0;
        byDay.set(d, e);
      }
      let counted = false;
      for (const [d, e] of byDay) {
        if (!inRange(d)) continue;
        if (!counted) deliveredParcelsCount++;
        counted = true;
        deliveredPieces += e.qty;
        deliveredWeightKg += e.kg;
        const day = dayOf(d);
        day.deliveredPieces += e.qty;
        day.deliveredWeightKg += e.kg;
        day.deliveredLotsCount += 1;
      }
    }

    // Boxes still in the warehouse count in stock at their box weight (scale reading if weighed, else items' kg)
    const warehouseBoxes = allBoxes.filter((b) => !b.courier_id);
    storedWeightKg += warehouseBoxes.reduce((n, b) => n + b.total_weight_kg, 0);
    // Live trucks carry the same box weights, so In transit matches the truck pages
    inTransitWeightKg = allCouriers.filter((c) => c.status === 'in_transit' || c.status === 'in_ygn').reduce((n, c) => n + c.total_weight_kg, 0);
    // Carton kg on top of the items, for weighed boxes that are still live (warehouse or a truck not yet delivered)
    const liveTruckIds = new Set(allCouriers.filter((c) => c.status !== 'delivered').map((c) => c.id));
    const packingWeightKg = allBoxes
      .filter((b) => b.weight_kg != null && b.weight_kg > 0 && (!b.courier_id || liveTruckIds.has(b.courier_id)))
      .reduce((n, b) => n + (b.total_weight_kg - b.contents_weight_kg), 0);

    const inTransitBoxesCount = allBoxes.filter((b) => b.status === 'in_transit' || b.status === 'in_ygn').length;
    const activeCouriers = allCouriers.filter(
      (c) => c.status === 'in_transit' || c.status === 'in_ygn' || c.status === 'draft'
    );
    const activeTrucksCount = allCouriers.filter(
      (c) => c.status === 'in_transit' || c.status === 'in_ygn'
    ).length;

    const topCustomers = Array.from(customerStats.entries())
      .map(([custId, stat]) => {
        const cust = allCustomers.find((c) => c.id === custId);
        return {
          id: custId,
          name: cust?.name || 'Unknown',
          code: cust?.code || '',
          parcelsCount: stat.parcels,
          piecesCount: stat.pieces,
          totalWeightKg: Number(stat.weight.toFixed(2)),
        };
      })
      .sort((a, b) => b.totalWeightKg - a.totalWeightKg)
      .slice(0, 20);

    // Check if dates in trends span multiple years
    const uniqueYears = new Set(Array.from(dailyMap.keys()).map((d) => d.split('-')[0]));
    const hasMultipleYears = uniqueYears.size > 1;

    const dailyTrends = Array.from(dailyMap.entries())
      .map(([date, data]) => {
        const parts = date.split('-');
        const y = parts[0];
        const m = parseInt(parts[1], 10) - 1;
        const d = parts[2];
        const displayDate = hasMultipleYears
          ? `${d} ${monthNames[m] || ''} '${y.slice(2)}`
          : `${d} ${monthNames[m] || ''}`;
        return {
          date,
          displayDate,
          pieces: data.pieces,
          weightKg: Number(data.weight.toFixed(2)),
          lotsCount: data.count,
          deliveredPieces: data.deliveredPieces,
          deliveredWeightKg: Number(data.deliveredWeightKg.toFixed(2)),
          deliveredLotsCount: data.deliveredLotsCount,
          returnedPieces: data.returnedPieces,
          returnedWeightKg: Number(data.returnedWeightKg.toFixed(2)),
          returnedCount: data.returnedCount,
        };
      })
      .sort((a, b) => a.date.localeCompare(b.date));

    return {
      intakeCount: intakeParcels.length,
      intakePieces,
      intakeWeightKg: Number(intakeWeightKg.toFixed(2)),
      storedParcelsCount,
      storedPieces,
      storedWeightKg: Number(storedWeightKg.toFixed(2)),
      storedBoxesCount: warehouseBoxes.filter((b) => b.items.length > 0).length,
      packingWeightKg: Number(packingWeightKg.toFixed(2)),
      inTransitParcelsCount,
      inTransitBoxesCount,
      inTransitWeightKg: Number(inTransitWeightKg.toFixed(2)),
      activeTrucksCount,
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
  }

  // ----------------------------------------------------
  // Database Seeding & Reset
  // ----------------------------------------------------
  /**
   * LOCAL DEMO ONLY: attach the photos named in seedData (files in /public/demo-photos/items).
   * Each photo shows the item the package holds. Runs once, after the demo data is loaded.
   */
  private async seedDemoPhotos(): Promise<void> {
    if (typeof window === 'undefined' || typeof fetch === 'undefined') return;
    const names = new Set<string>([
      ...PHOTO_PLAN.flatMap((p) => p.photos),
      ...BOX_PHOTO_PLAN.flatMap((p) => p.photos),
      ...COURIER_PHOTO_PLAN.flatMap((p) => p.photos),
    ]);
    const files = new Map<string, { blob: Blob; thumb: Blob }>();
    await Promise.all(
      [...names].map(async (name) => {
        try {
          const [full, thumb] = await Promise.all(
            [`/demo-photos/items/${name}.jpg`, `/demo-photos/items/${name}-thumb.jpg`].map(async (url) => {
              const r = await fetch(url);
              if (!r.ok) throw new Error(url);
              return r.blob();
            })
          );
          files.set(name, { blob: full, thumb });
        } catch {
          // A missing demo photo is skipped
        }
      })
    );
    const pick = (name: string) => files.get(name);
    const parcelRows: ParcelPhoto[] = [];
    for (const plan of PHOTO_PLAN) {
      plan.photos.forEach((name, k) => {
        const f = pick(name);
        if (f) parcelRows.push({ id: crypto.randomUUID(), parcel_id: plan.parcel_id, parcel_item_id: plan.parcel_item_id, content_id: plan.content_ids[k] ?? null, blob: f.blob, thumbnail_blob: f.thumb, created_at: plan.at });
      });
    }
    const boxRows = BOX_PHOTO_PLAN.flatMap((plan) =>
      plan.photos.map(pick).filter(Boolean).map((f) => ({ id: crypto.randomUUID(), box_id: plan.box_id, blob: f!.blob, created_at: plan.at }))
    );
    const courierRows = COURIER_PHOTO_PLAN.flatMap((plan) =>
      plan.photos.map(pick).filter(Boolean).map((f) => ({ id: crypto.randomUUID(), courier_id: plan.courier_id, blob: f!.blob, created_at: plan.at }))
    );
    await db.parcel_photos.bulkAdd(parcelRows);
    await db.box_photos.bulkAdd(boxRows);
    await db.courier_photos.bulkAdd(courierRows);
  }

  /**
   * LOCAL DEMO ONLY: load the demo data on first start, and again whenever DEMO_SEED_VERSION
   * changes (so everyone testing sees the same, current set). `force` reloads it now.
   */
  async seedInitialData(force = false): Promise<void> {
    const VERSION_KEY = 'sk_cargo_demo_seed_version';
    const stored = typeof window !== 'undefined' ? window.localStorage?.getItem(VERSION_KEY) : DEMO_SEED_VERSION;
    if (!force && stored === DEMO_SEED_VERSION && (await db.staff_users.count()) > 0) return;

    const tables = [
      db.customers, db.customer_sub_names, db.parcels, db.parcel_items, db.parcel_photos, db.boxes, db.box_items,
      db.box_photos, db.couriers, db.courier_loose_items, db.courier_photos, db.status_history, db.staff_users,
    ];
    await db.transaction('rw', tables, async () => {
      for (const t of tables) await t.clear();
      await db.staff_users.bulkAdd(SEED_USERS);
      await db.customers.bulkAdd(SEED_CUSTOMERS);
      await db.customer_sub_names.bulkAdd(SEED_SUB_NAMES);
      await db.couriers.bulkAdd(SEED_COURIERS);
      await db.boxes.bulkAdd(SEED_BOXES);
      await db.parcels.bulkAdd(SEED_PARCELS);
      await db.parcel_items.bulkAdd(ITEMS);
      await db.box_items.bulkAdd(LINKS);
      await db.courier_loose_items.bulkAdd(LOOSE);
      await db.status_history.bulkAdd(HISTORY);
    });
    await this.seedDemoPhotos();
    if (typeof window !== 'undefined') window.localStorage?.setItem(VERSION_KEY, DEMO_SEED_VERSION);
  }

  async resetDatabase(): Promise<void> {
    await this.seedInitialData(true);
  }

  async resetToSampleData(): Promise<void> {
    // Generate dates: today, -1d, -2d, -3d
    const now = new Date();
    const toIsoDate = (offsetDays: number) => {
      const d = new Date(now.getTime() - offsetDays * 86400000);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    };

    const dateToday = toIsoDate(0);
    const dateMinus1 = toIsoDate(1);
    const dateMinus2 = toIsoDate(2);
    const dateMinus3 = toIsoDate(3);

    const makeSvgBlob = (title: string, sub: string, bg: string) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400">
        <rect width="400" height="400" rx="28" fill="${bg}"/>
        <circle cx="200" cy="140" r="38" fill="white" opacity="0.15"/>
        <path d="M185 138 l14 14 l28 -28" stroke="white" stroke-width="5" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
        <text x="50%" y="235" text-anchor="middle" fill="#FFFFFF" font-family="-apple-system, system-ui, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="22" font-weight="800">${title}</text>
        <text x="50%" y="270" text-anchor="middle" fill="#FFFFFF" font-family="-apple-system, system-ui, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="13" font-weight="600" opacity="0.85">${sub}</text>
        <text x="50%" y="345" text-anchor="middle" fill="#FFFFFF" font-family="-apple-system, system-ui, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="10" font-weight="700" letter-spacing="1" opacity="0.5">SK CARGO • WAREHOUSE PWA</text>
      </svg>`;
      return new Blob([svg], { type: 'image/svg+xml' });
    };

    // 1. Clear all tables
    await db.customers.clear();
    await db.customer_sub_names.clear();
    await db.parcels.clear();
    await db.parcel_items.clear();
    await db.parcel_photos.clear();
    await db.boxes.clear();
    await db.box_items.clear();
    await db.box_photos.clear();
    await db.couriers.clear();
    await db.courier_loose_items.clear();
    await db.courier_photos.clear();
    await db.status_history.clear();
    await db.staff_users.clear();

    // 2. Add Users
    await db.staff_users.bulkAdd(SEED_USERS);

    // 3. Add Customers (5 realistic Myanmar customer accounts)
    const cust1: Customer = {
      id: 'c1111111-1111-4111-8111-111111111111',
      code: 'C0001',
      name: 'Kyaw Swar',
      phone: '092-500-1122',
      address: 'No. 45, Bogyoke Road, Yangon',
      notes: 'VIP customer - handle with care',
      created_at: new Date(now.getTime() - 10 * 86400000).toISOString(),
    };
    const cust2: Customer = {
      id: 'c2222222-2222-4222-8222-222222222222',
      code: 'C0002',
      name: 'Ma Thida Oo',
      phone: '089-876-5432',
      address: 'Room 3B, Pearl Condo, Bahan, Yangon',
      notes: 'Call recipient 30 mins before dispatch',
      created_at: new Date(now.getTime() - 9 * 86400000).toISOString(),
    };
    const cust3: Customer = {
      id: 'c3333333-3333-4333-8333-333333333333',
      code: 'C0003',
      name: 'Aung Myo Htet',
      phone: '094-201-9988',
      address: 'No. 12, Merchant Street, Kyauktada, Yangon',
      notes: 'Deliver to warehouse gate #2',
      created_at: new Date(now.getTime() - 8 * 86400000).toISOString(),
    };
    const cust4: Customer = {
      id: 'c4444444-4444-4444-8444-444444444444',
      code: 'C0004',
      name: 'Daw San San',
      phone: '085-555-7788',
      address: 'No. 88, Upper Pazundaung Road, Yangon',
      notes: 'Cash on delivery collection',
      created_at: new Date(now.getTime() - 7 * 86400000).toISOString(),
    };
    const cust5: Customer = {
      id: 'c5555555-5555-4555-8555-555555555555',
      code: 'C0005',
      name: 'Zayar Lin',
      phone: '097-900-3344',
      address: 'Industrial Zone 1, Hlaing Tharyar, Yangon',
      notes: 'Heavy machinery spare parts',
      created_at: new Date(now.getTime() - 6 * 86400000).toISOString(),
    };
    await db.customers.bulkAdd([cust1, cust2, cust3, cust4, cust5]);

    // 4. Add Couriers (across dates: Today, -1d, -3d)
    const sampleYearShort = String(now.getFullYear()).slice(-2);
    const cr1: Courier = {
      id: 'cr111111-1111-4111-8111-111111111111',
      courier_code: `SK0001/${sampleYearShort}`,
      truck_no: '7D-4521 (Yangon Line)',
      dispatch_date: dateMinus1,
      status: 'in_transit',
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
    };
    const cr2: Courier = {
      id: 'cr222222-2222-4222-8222-222222222222',
      courier_code: `SK0002/${sampleYearShort}`,
      truck_no: '3B-1189 (Mandalay Line)',
      dispatch_date: dateMinus3,
      status: 'delivered',
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
    };
    const cr3: Courier = {
      id: 'cr333333-3333-4333-8333-333333333333',
      courier_code: `SK0003/${sampleYearShort}`,
      truck_no: '1A-8899 (Express Daily)',
      dispatch_date: '',
      status: 'draft',
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: now.toISOString(),
    };
    await db.couriers.bulkAdd([cr1, cr2, cr3]);

    // Courier Photos
    await db.courier_photos.bulkAdd([
      {
        id: crypto.randomUUID(),
        courier_id: cr1.id,
        blob: makeSvgBlob('TRUCK 7D-4521', `SK0001/${sampleYearShort} In Transit Cargo`, '#2563EB'),
        created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        courier_id: cr2.id,
        blob: makeSvgBlob('TRUCK 3B-1189', 'SK0002 Delivered Cargo', '#059669'),
        created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
      },
    ]);

    // 5. Add Big Boxes (across dates)
    const b1: Box = {
      id: 'b1111111-1111-4111-8111-111111111111',
      box_code: 'B-001',
      status: 'active',
      courier_id: null, // stored in warehouse, ready to load
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
    };
    const b2: Box = {
      id: 'b2222222-2222-4222-8222-222222222222',
      box_code: 'B-002',
      status: 'in_transit',
      courier_id: cr1.id, // loaded on CR-001
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
    };
    const b3: Box = {
      id: 'b3333333-3333-4333-8333-333333333333',
      box_code: 'B-003',
      status: 'delivered',
      courier_id: cr2.id, // loaded on CR-002
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
    };
    await db.boxes.bulkAdd([b1, b2, b3]);

    // Box Photos (Repacked Box Photos!)
    await db.box_photos.bulkAdd([
      {
        id: crypto.randomUUID(),
        box_id: b1.id,
        blob: makeSvgBlob('BIG BOX B-001', 'Master Carton • Repacked', '#D9822B'),
        created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        box_id: b2.id,
        blob: makeSvgBlob('BIG BOX B-002', 'Master Carton • On Truck', '#4F46E5'),
        created_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        box_id: b3.id,
        blob: makeSvgBlob('BIG BOX B-003', 'Master Carton • Delivered', '#059669'),
        created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
      },
    ]);

    // 6. Add Parcels & Items across 4 dates
    // Parcel 1: Today (Ma Thida Oo - 2 package items)
    const p1Id = 'p1111111-1111-4111-8111-111111111111';
    const p1Item1Id = crypto.randomUUID();
    const p1Item2Id = crypto.randomUUID();
    const p1: Parcel = {
      id: p1Id,
      parcel_code: 'P-0001',
      customer_id: cust2.id,
      received_at: dateToday,
      status: 'stored',
      total_qty: 150,
      total_weight_kg: 55.0,
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: now.toISOString(),
    };
    const p1Items: ParcelItem[] = [
      {
        id: p1Item1Id,
        parcel_id: p1Id,
        item_index: 1,
        item_name: 'Silk Shirts',
        sub_name_id: null,
        name_on_parcel: 'Ma Thida Oo',
        qty: 100,
        weight_per_piece_kg: 0.25,
        weight_kg: 25.0,
        length_cm: 30,
        width_cm: 20,
        height_cm: 15,
        created_at: now.toISOString(),
      },
      {
        id: p1Item2Id,
        parcel_id: p1Id,
        item_index: 2,
        item_name: 'Denim Pants',
        sub_name_id: null,
        name_on_parcel: 'Ma Thida Oo',
        qty: 50,
        weight_per_piece_kg: 0.6,
        weight_kg: 30.0,
        length_cm: 40,
        width_cm: 30,
        height_cm: 20,
        created_at: now.toISOString(),
      },
    ];

    // Parcel 2: Today (Kyaw Swar)
    const p2Id = 'p2222222-2222-4222-8222-222222222222';
    const p2Item1Id = crypto.randomUUID();
    const p2: Parcel = {
      id: p2Id,
      parcel_code: 'P-0002',
      customer_id: cust1.id,
      received_at: dateToday,
      status: 'stored',
      total_qty: 200,
      total_weight_kg: 20.0,
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: now.toISOString(),
    };
    const p2Items: ParcelItem[] = [
      {
        id: p2Item1Id,
        parcel_id: p2Id,
        item_index: 1,
        item_name: 'Phone Accessories',
        sub_name_id: null,
        name_on_parcel: 'Kyaw Swar',
        qty: 200,
        weight_per_piece_kg: 0.1,
        weight_kg: 20.0,
        length_cm: 25,
        width_cm: 25,
        height_cm: 20,
        created_at: now.toISOString(),
      },
    ];

    // Parcel 3: Yesterday (Aung Myo Htet - packed in B-001)
    const p3Id = 'p3333333-3333-4333-8333-333333333333';
    const p3Item1Id = crypto.randomUUID();
    const p3: Parcel = {
      id: p3Id,
      parcel_code: 'P-0003',
      customer_id: cust3.id,
      received_at: dateMinus1,
      status: 'packed',
      total_qty: 80,
      total_weight_kg: 64.0,
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
    };
    const p3Items: ParcelItem[] = [
      {
        id: p3Item1Id,
        parcel_id: p3Id,
        item_index: 1,
        item_name: 'Cotton Bedsheets',
        sub_name_id: null,
        name_on_parcel: 'Aung Myo Htet',
        qty: 80,
        weight_per_piece_kg: 0.8,
        weight_kg: 64.0,
        length_cm: 50,
        width_cm: 40,
        height_cm: 30,
        created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
      },
    ];

    // Parcel 4: Yesterday (Daw San San - packed in B-001)
    const p4Id = 'p4444444-4444-4444-8444-444444444444';
    const p4Item1Id = crypto.randomUUID();
    const p4: Parcel = {
      id: p4Id,
      parcel_code: 'P-0004',
      customer_id: cust4.id,
      received_at: dateMinus1,
      status: 'packed',
      total_qty: 150,
      total_weight_kg: 30.0,
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
    };
    const p4Items: ParcelItem[] = [
      {
        id: p4Item1Id,
        parcel_id: p4Id,
        item_index: 1,
        item_name: 'Cosmetics & Skincare',
        sub_name_id: null,
        name_on_parcel: 'Daw San San',
        qty: 150,
        weight_per_piece_kg: 0.2,
        weight_kg: 30.0,
        length_cm: 35,
        width_cm: 25,
        height_cm: 20,
        created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
      },
    ];

    // Parcel 5: 2 Days Ago (Zayar Lin - packed in B-002, on CR-001)
    const p5Id = 'p5555555-5555-4555-8555-555555555555';
    const p5Item1Id = crypto.randomUUID();
    const p5: Parcel = {
      id: p5Id,
      parcel_code: 'P-0005',
      customer_id: cust5.id,
      received_at: dateMinus2,
      status: 'in_transit',
      total_qty: 20,
      total_weight_kg: 100.0,
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
    };
    const p5Items: ParcelItem[] = [
      {
        id: p5Item1Id,
        parcel_id: p5Id,
        item_index: 1,
        item_name: 'Electric Motors',
        sub_name_id: null,
        name_on_parcel: 'Zayar Lin',
        qty: 20,
        weight_per_piece_kg: 5.0,
        weight_kg: 100.0,
        length_cm: 40,
        width_cm: 35,
        height_cm: 30,
        created_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
      },
    ];

    // Parcel 6: 2 Days Ago (Kyaw Swar - loose on CR-001)
    const p6Id = 'p6666666-6666-4666-8666-666666666666';
    const p6Item1Id = crypto.randomUUID();
    const p6: Parcel = {
      id: p6Id,
      parcel_code: 'P-0006',
      customer_id: cust1.id,
      received_at: dateMinus2,
      status: 'in_transit',
      total_qty: 120,
      total_weight_kg: 36.0,
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
    };
    const p6Items: ParcelItem[] = [
      {
        id: p6Item1Id,
        parcel_id: p6Id,
        item_index: 1,
        item_name: 'Wireless Headphones',
        sub_name_id: null,
        name_on_parcel: 'Kyaw Swar',
        qty: 120,
        weight_per_piece_kg: 0.3,
        weight_kg: 36.0,
        length_cm: 30,
        width_cm: 30,
        height_cm: 20,
        created_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
      },
    ];

    // Parcel 7: 3 Days Ago (Ma Thida Oo - delivered via CR-002)
    const p7Id = 'p7777777-7777-4777-8777-777777777777';
    const p7Item1Id = crypto.randomUUID();
    const p7: Parcel = {
      id: p7Id,
      parcel_code: 'P-0007',
      customer_id: cust2.id,
      received_at: dateMinus3,
      status: 'delivered',
      total_qty: 60,
      total_weight_kg: 72.0,
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
    };
    const p7Items: ParcelItem[] = [
      {
        id: p7Item1Id,
        parcel_id: p7Id,
        item_index: 1,
        item_name: 'Winter Jackets',
        sub_name_id: null,
        name_on_parcel: 'Ma Thida Oo',
        qty: 60,
        weight_per_piece_kg: 1.2,
        weight_kg: 72.0,
        length_cm: 60,
        width_cm: 40,
        height_cm: 40,
        created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
      },
    ];

    // Parcel 8: 3 Days Ago (Daw San San - delivered via CR-002)
    const p8Id = 'p8888888-8888-4888-8888-888888888888';
    const p8Item1Id = crypto.randomUUID();
    const p8: Parcel = {
      id: p8Id,
      parcel_code: 'P-0008',
      customer_id: cust4.id,
      received_at: dateMinus3,
      status: 'delivered',
      total_qty: 40,
      total_weight_kg: 100.0,
      created_by: '11111111-1111-4111-8111-111111111111',
      created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
    };
    const p8Items: ParcelItem[] = [
      {
        id: p8Item1Id,
        parcel_id: p8Id,
        item_index: 1,
        item_name: 'Kitchenware Sets',
        sub_name_id: null,
        name_on_parcel: 'Daw San San',
        qty: 40,
        weight_per_piece_kg: 2.5,
        weight_kg: 100.0,
        length_cm: 50,
        width_cm: 50,
        height_cm: 40,
        created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
      },
    ];

    await db.parcels.bulkAdd([p1, p2, p3, p4, p5, p6, p7, p8]);
    await db.parcel_items.bulkAdd([
      ...p1Items,
      ...p2Items,
      ...p3Items,
      ...p4Items,
      ...p5Items,
      ...p6Items,
      ...p7Items,
      ...p8Items,
    ]);

    // Parcel Item Photos
    await db.parcel_photos.bulkAdd([
      {
        id: crypto.randomUUID(),
        parcel_id: p1Id,
        parcel_item_id: p1Item1Id,
        blob: makeSvgBlob('Silk Shirts', '100 pcs • Ma Thida Oo', '#0284C7'),
        created_at: now.toISOString(),
      },
      {
        id: crypto.randomUUID(),
        parcel_id: p1Id,
        parcel_item_id: p1Item2Id,
        blob: makeSvgBlob('Denim Pants', '50 pcs • Ma Thida Oo', '#1D4ED8'),
        created_at: now.toISOString(),
      },
      {
        id: crypto.randomUUID(),
        parcel_id: p2Id,
        parcel_item_id: p2Item1Id,
        blob: makeSvgBlob('Phone Accessories', '200 pcs • Kyaw Swar', '#7C3AED'),
        created_at: now.toISOString(),
      },
      {
        id: crypto.randomUUID(),
        parcel_id: p3Id,
        parcel_item_id: p3Item1Id,
        blob: makeSvgBlob('Cotton Bedsheets', '80 pcs • Aung Myo Htet', '#0D9488'),
        created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        parcel_id: p4Id,
        parcel_item_id: p4Item1Id,
        blob: makeSvgBlob('Cosmetics & Skincare', '150 pcs • Daw San San', '#DB2777'),
        created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        parcel_id: p5Id,
        parcel_item_id: p5Item1Id,
        blob: makeSvgBlob('Electric Motors', '20 pcs • Zayar Lin', '#EA580C'),
        created_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        parcel_id: p6Id,
        parcel_item_id: p6Item1Id,
        blob: makeSvgBlob('Wireless Headphones', '120 pcs • Kyaw Swar', '#4F46E5'),
        created_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        parcel_id: p7Id,
        parcel_item_id: p7Item1Id,
        blob: makeSvgBlob('Winter Jackets', '60 pcs • Ma Thida Oo', '#059669'),
        created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        parcel_id: p8Id,
        parcel_item_id: p8Item1Id,
        blob: makeSvgBlob('Kitchenware Sets', '40 pcs • Daw San San', '#0891B2'),
        created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
      },
    ]);

    // 7. Add Box Items (Packing contents)
    await db.box_items.bulkAdd([
      {
        id: crypto.randomUUID(),
        box_id: b1.id,
        parcel_id: p3Id,
        parcel_item_id: p3Item1Id,
        qty: 80,
        created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        box_id: b1.id,
        parcel_id: p4Id,
        parcel_item_id: p4Item1Id,
        qty: 150,
        created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        box_id: b2.id,
        parcel_id: p5Id,
        parcel_item_id: p5Item1Id,
        qty: 20,
        created_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        box_id: b3.id,
        parcel_id: p7Id,
        parcel_item_id: p7Item1Id,
        qty: 60,
        created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
      },
    ]);

    // 8. Add Loose Items on Couriers
    await db.courier_loose_items.bulkAdd([
      {
        id: crypto.randomUUID(),
        courier_id: cr1.id,
        parcel_id: p6Id,
        parcel_item_id: p6Item1Id,
        qty: 120,
        created_at: new Date(now.getTime() - 1 * 86400000).toISOString(),
      },
      {
        id: crypto.randomUUID(),
        courier_id: cr2.id,
        parcel_id: p8Id,
        parcel_item_id: p8Item1Id,
        qty: 40,
        created_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
      },
    ]);
  }
}

export const localRepository = new LocalRepository();
