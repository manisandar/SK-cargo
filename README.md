# SK Cargo - Warehouse Logistics & Parcel Management PWA

Mobile-first Progressive Web Application (PWA) for warehouse staff and administrators to manage cargo receiving, barcode/QR generation, parcel lot tracking, big box repacking, courier dispatch runs, customer profile management, return workflows, and system audit logging.

---

## Architecture & Technology Stack

- Frontend: React 19, TypeScript, Vite, Tailwind CSS
- PWA & Offline Support: vite-plugin-pwa, Service Workers, Web App Manifest
- Local Database & Repository Pattern: Dexie.js (IndexedDB) with schema mapped 1:1 to PostgreSQL tables (UUIDs, snake_case column names)
- Centralized UI Strings: All user-facing labels and messages are maintained in `src/strings.ts`
- Icons: Lucide React
- Routing: React Router v7 with role-based routing (Admin vs Staff)

---

## Features

### 1. Parcel Intake & Label Generation
- Record incoming parcel lots with customer association and fuzzy customer matching.
- Multi-package item entry with piece counts, weight per piece, and total weight calculations.
- Camera photo capture with client-side image compression.
- Printable high-resolution QR codes for individual items and batch parcel lots.
- Date navigation bar with single-day and all-dates filtering.

### 2. Big Box Repacking & Consolidation
- Consolidate loose stored parcel items into master big boxes.
- Track box dimensions, piece counts, and total weights.
- Upload and manage master box photos.
- Prevent modifying or deleting boxes once loaded onto a truck or delivered.

### 3. Courier Truck Runs & Dispatch
- Create and manage courier truck runs.
- Load packed master boxes and loose cargo lots.
- Automatic status cascade across all loaded cargo upon dispatch (In Transit) and delivery (Delivered).
- Edit truck identifiers and track courier run photos.

### 4. Admin Portal & Warehouse KPIs
- High-level KPI metrics: Intake, Warehouse Stock, In Transit, Delivered, and Returned.
- Date range filtering: Today, This Week, This Month, All Time, and Custom date ranges.
- Active courier truck monitoring with responsive mobile cards.
- Top customers ranking with toggles for sorting by Weight (kg) or by Shipment count.

### 5. Return Workflow
- Admin-controlled status overrides to flag incorrect shipments as To Be Returned or Returned.
- Strictly restricted to parcels in stored warehouse stock (not packed in a box or on a truck).
- Staff handover action to mark items as Returned upon physical return.

### 6. Customer Management & Profile Merging
- Search and browse customer profiles with total shipments and total weight tracking.
- Merge duplicate customer profiles into a primary account with automatic reassignment of all parcel lots, sub-names, and history.

### 7. User Management & Security
- Admin management of staff accounts, roles, and credentials.
- Soft-deactivation support: inactive accounts are immediately blocked from logging in while preserving audit trail attribution.

### 8. System Audit Logs
- Chronological activity stream tracking state transitions, timestamps, staff member attributions, and remarks across all entities (Parcels, Boxes, Couriers, Customers).
- Filter by staff member, entity type, and date range, with CSV export support.

---

## Local Development & Setup

### 1. Install Dependencies
```bash
npm install
```

### 2. Run Local Development Server
```bash
npm run dev
```
Open `http://localhost:5173` in your browser. Use mobile device emulation (such as 390px width) for mobile testing.

### 3. Type Check
```bash
./node_modules/.bin/tsc --noEmit -p .
```

### 4. Build for Production
```bash
npm run build
npm run preview
```

---

## Default User Accounts

| Username | Password | Role | Display Name |
| :--- | :--- | :--- | :--- |
| staff1 | staff123 | Staff | Aung Ko |
| staff2 | staff123 | Staff | May Zin |
| admin | admin123 | Admin | Supervisor Dave |

---

## Supabase Integration

The application uses an abstract repository interface (`IRepository`). Switching from local IndexedDB storage to a remote Supabase backend requires implementing `SupabaseRepository` against `IRepository` and swapping the instance in `src/data/index.tsx`, with zero modifications to React components.

### Package model (December 2026 upgrade)

- One `parcel_items` row is one carton (package): `qty` is always 1 and `weight_kg` is the received kg.
- The goods inside a package are item lines in `parcel_items.contents` (jsonb: `id`, `name`, `qty`, `weight_per_piece_kg`).
- A Big Box or truck entry holds either a whole package (`content_id` NULL, `qty` 1) or some pieces of one item line (`content_id` = the line id).
- The received kg is the truth. A re-weigh (`reweigh_kg`) is only a note, so the stage weights always add up to intake.
- Dashboard "Delivered" counts on the day the truck was marked Delivered, not the day the parcel was received.
- Deleted parcels, customers, boxes, trucks and staff keep their name in `status_history.entity_label`, so the audit log can still show them.

### Database migrations

The live project has no CLI migration history, so never run a plain `supabase db push` against it.
Apply each file on its own, always naming the project:

```bash
supabase db query --remote=<project-ref> -f supabase/migrations/007_package_model.sql
supabase db query --remote=<project-ref> -f supabase/migrations/008_convert_packages.sql
supabase db query --remote=<project-ref> -f supabase/migrations/009_truck_codes_3digit.sql
supabase functions deploy manage-staff --remote=<project-ref> --use-api
```

- `007_package_model.sql` adds the new columns, views and RPCs.
- `008_convert_packages.sql` converts old items with `qty > 1` into one package with one item line, keeping every weight and status.
- `009_truck_codes_3digit.sql` shortens old truck codes to 3 digits (`SK0003/26` becomes `SK003/26`), including in the audit log.
- Take a `pg_dump` backup before running them on live.

