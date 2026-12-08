import 'fake-indexeddb/auto';
import { LocalRepository } from '../localRepository';
import { buildVoucherShareText } from '../../utils/voucherGenerator';

async function runTests() {
  console.log('🧪 Starting Repository Tests...');
  const repo = new LocalRepository();

  // Test 1: Clean Initial Data
  console.log('Test 1: Seeding initial data (staff users only, no sample parcels)...');
  await repo.resetDatabase();
  const parcels = await repo.getParcels();
  console.assert(parcels.length === 0, `Expected 0 sample parcels, got ${parcels.length}`);
  const boxes = await repo.getBoxes();
  console.assert(boxes.length === 0, `Expected 0 sample boxes, got ${boxes.length}`);
  const couriers = await repo.getCouriers();
  console.assert(couriers.length === 0, `Expected 0 sample couriers, got ${couriers.length}`);
  console.log('✅ Test 1 Passed: Database starts completely clean with 0 sample records.');

  // Test 2: Auth & Staff Users
  console.log('Test 2: Testing Staff Users and Login (by email or username)...');
  const users = await repo.getStaffUsers();
  console.assert(users.length >= 3, `Expected >= 3 staff users, got ${users.length}`);
  const logged = await repo.login('staff1@skcargo.com', 'staff123', true);
  console.assert(logged.username === 'staff1', 'Username should match staff1');
  const loggedByUsername = await repo.login('staff1', 'staff123', false);
  console.assert(loggedByUsername.username === 'staff1', 'Login by username should also work');
  console.log('✅ Test 2 Passed: Staff auth functional.');

  // Test 3: Customer Creation & Exact Case-Insensitive Match (Allows similar names like Johnny & John)
  console.log('Test 3: Testing Customer Creation and Exact Case-Insensitive Match...');
  const nextCustCode = await repo.getNextCustomerCode();
  console.assert(nextCustCode.startsWith('C'), `Code should start with C, got ${nextCustCode}`);

  const newCust = await repo.createCustomer({
    name: 'Aung Kyaw Thu',
    phone: '099-888-7766',
    alt_name: 'AKT Cargo Yangon',
  });
  console.assert(newCust.code === nextCustCode, `Expected code ${nextCustCode}, got ${newCust.code}`);

  const partialMatch = await repo.findSimilarCustomers('aung kyaw');
  console.assert(partialMatch.length === 0, 'Partial/similar name (like Johnny vs John) should NOT block or match');

  const exactCaseInsensitive = await repo.findSimilarCustomers('aung kyaw thu');
  console.assert(exactCaseInsensitive.length === 1, 'Exact case-insensitive name should match existing customer');
  console.log('✅ Test 3 Passed: Customer creation allows similar names and detects exact case-insensitive matches.');

  // Test 4: Sub-names
  console.log('Test 4: Customer Sub-names...');
  const sub1 = await repo.createSubName(newCust.id, 'Sub Branch North');
  const subs = await repo.getSubNamesByCustomerId(newCust.id);
  console.assert(subs.some((s) => s.name === 'Sub Branch North'), 'Sub name should be listed');
  console.log('✅ Test 4 Passed: Sub-names functional.');

  // Test 5: Parcel Lot Creation with Multiple Package Items (Starts as Stored)
  console.log('Test 5: Parcel Lot Creation with Multiple Package Items...');
  const createdParcel = await repo.createParcel(
    {
      customer_id: newCust.id,
      received_at: new Date().toISOString(),
      status: 'stored',
      items: [
        {
          item_name: 'Books',
          sub_name_id: sub1.id,
          name_on_parcel: 'Sub Branch North',
          qty: 100,
          weight_per_piece_kg: 2.0,
          weight_kg: 200.0,
          length_cm: 25,
          width_cm: 20,
          height_cm: 15,
          photos: [new Blob(['dummy-image-content'], { type: 'image/jpeg' })],
        },
        {
          item_name: 'Shirts',
          sub_name_id: null,
          name_on_parcel: newCust.name,
          qty: 1,
          weight_per_piece_kg: 5.2,
          weight_kg: 5.2,
          length_cm: 35,
          width_cm: 25,
          height_cm: 20,
          photos: [],
        },
      ],
    },
    logged.id
  );

  console.assert(createdParcel.total_qty === 101, `Parcel should have 101 total pieces, got ${createdParcel.total_qty}`);
  console.assert(createdParcel.items.length === 2, `Parcel should have 2 package items, got ${createdParcel.items.length}`);
  console.assert(createdParcel.status === 'stored', 'New parcel should start as stored');
  console.assert(createdParcel.items[0].item_name === 'Books', 'First item should have item_name Books');
  console.assert(createdParcel.items[0].qty === 100, 'First item should have qty 100');
  console.assert(createdParcel.items[0].stored_qty === 100, 'All 100 pieces of item 0 should be stored');

  // Test updating item details and adding a new photo
  await repo.updateParcelItemDetails(
    createdParcel.items[0].id,
    {
      item_name: 'Textbooks',
      new_photos: [new Blob(['second-image-content'], { type: 'image/jpeg' })],
    },
    logged.id
  );
  const updatedParcel = await repo.getParcelById(createdParcel.id);
  console.assert(updatedParcel?.items[0].item_name === 'Textbooks', 'Updated item_name should be Textbooks');
  console.assert(updatedParcel?.items[0].photos_count === 2, `Expected 2 photos on item[0], got ${updatedParcel?.items[0].photos_count}`);
  const allPhotos = await repo.getPhotosByParcelId(createdParcel.id);
  console.assert(allPhotos.length === 2, `Expected 2 total photos on parcel, got ${allPhotos.length}`);

  // Test deleting a photo
  await repo.deleteParcelPhoto(allPhotos[0].id);
  const photosAfterDelete = await repo.getPhotosByParcelId(createdParcel.id);
  console.assert(photosAfterDelete.length === 1, `Expected 1 photo after deletion, got ${photosAfterDelete.length}`);
  const parcelAfterPhotoDelete = await repo.getParcelById(createdParcel.id);
  console.assert(parcelAfterPhotoDelete?.items[0].photos_count === 1, `Expected item[0] to have 1 photo, got ${parcelAfterPhotoDelete?.items[0].photos_count}`);
  console.assert(parcelAfterPhotoDelete?.items[0].photos?.length === 1, `Expected item[0].photos to have length 1, got ${parcelAfterPhotoDelete?.items[0].photos?.length}`);

  console.log('✅ Test 5 Passed: Parcel lot creation with multiple items, item_name, adding and deleting photos functional.');

  // Test 6: Repacking Pieces into Big Box WITHOUT Parcel Splitting
  console.log('Test 6: Repacking Pieces into Big Box (Single Parcel, No Split)...');
  const newBox = await repo.createBox(logged.id);
  console.assert(newBox.box_code.startsWith('B-'), 'Box code should start with B-');

  // Pack 40 out of 100 pcs of createdParcel.items[0] into newBox
  await repo.addParcelItemPiecesToBox(newBox.id, createdParcel.id, createdParcel.items[0].id, 40, logged.id);

  // Parcel count in DB should STILL BE EXACTLY 1 (NO SPLIT ROW CREATED!)
  const allParcelsAfterPack = await repo.getParcels();
  console.assert(allParcelsAfterPack.length === 1, `Expected 1 parcel in DB, got ${allParcelsAfterPack.length}`);

  // Inspect the parcel: should remain ONE single parcel with 101 pcs total, 61 stored, 40 packed
  const packedParcel = await repo.getParcelById(createdParcel.id);
  console.assert(packedParcel?.total_qty === 101, `Expected total qty 101, got ${packedParcel?.total_qty}`);
  console.assert(packedParcel?.breakdown.stored_qty === 61, `Expected 61 stored pcs, got ${packedParcel?.breakdown.stored_qty}`);
  console.assert(packedParcel?.breakdown.packed_qty === 40, `Expected 40 packed pcs, got ${packedParcel?.breakdown.packed_qty}`);
  console.assert(packedParcel?.breakdown.locations.length === 1, 'Should have 1 box location');
  console.assert(packedParcel?.breakdown.locations[0].code === newBox.box_code, 'Location code should match box');

  // The box should hold 40 pcs
  const boxWithParcels = await repo.getBoxById(newBox.id);
  console.assert(boxWithParcels?.total_pieces === 40, `Expected 40 pieces in box, got ${boxWithParcels?.total_pieces}`);
  console.assert(boxWithParcels?.total_weight_kg === 80, `Expected 80 kg in box, got ${boxWithParcels?.total_weight_kg}`);

  // Verify that getParcels({ status: 'stored' }) still includes this parcel because 61 pcs are still stored in warehouse
  const storedFilterResult = await repo.getParcels({ status: 'stored' });
  console.assert(storedFilterResult.some((p) => p.id === createdParcel.id), 'Stored filter should include parcel with 61 remaining stored pcs');

  // Verify that getParcels({ status: 'packed' }) includes this parcel because 40 pcs are packed in a box
  const packedFilterResult = await repo.getParcels({ status: 'packed' });
  console.assert(packedFilterResult.some((p) => p.id === createdParcel.id), 'Packed filter should include parcel with 40 packed pcs');

  console.log('✅ Test 6 Passed: Repacking pieces into big box without parcel splitting functional.');

  // Test 7: Couriers (Truck No, Dispatch Date, Big Boxes + Loose Pieces, Status Cascade)
  console.log('Test 7: Courier Dispatch with Truck No, Date & Status Cascade...');
  const courier = await repo.createCourier(
    {
      truck_no: '7D-9999 (Express Line)',
      dispatch_date: '2026-11-06',
    },
    logged.id
  );

  const expectedYearSuffix = String(new Date().getFullYear()).slice(-2);
  console.assert(
    new RegExp(`^SK\\d{4}/${expectedYearSuffix}$`).test(courier.courier_code),
    `Courier code should match SK0001/${expectedYearSuffix} format, got ${courier.courier_code}`
  );
  console.assert(courier.truck_no === '7D-9999 (Express Line)', 'Truck no should match');

  // Add the big box to courier
  await repo.addBoxToCourier(courier.id, newBox.id, logged.id);

  // Add 20 loose pieces from the 60 remaining stored pieces of item[0] directly to courier
  await repo.addLooseParcelItemPiecesToCourier(courier.id, createdParcel.id, createdParcel.items[0].id, 20, logged.id);

  const courierAfterLoad = await repo.getCourierById(courier.id);
  console.assert(courierAfterLoad?.total_boxes_count === 1, 'Should have 1 box loaded');
  console.assert(courierAfterLoad?.loose_items.length === 1, 'Should have 1 loose parcel item loaded');
  console.assert(
    courierAfterLoad?.total_pieces_count === 60,
    `Expected 60 total pieces (40 box + 20 loose), got ${courierAfterLoad?.total_pieces_count}`
  );

  // Dispatch courier to in_transit
  await repo.updateCourierStatus(courier.id, 'in_transit', logged.id, 'Truck departed');
  const boxAfterDispatch = await repo.getBoxById(newBox.id);
  console.assert(boxAfterDispatch?.status === 'in_transit', 'Box should cascade to in_transit');

  // Check parcel status breakdown during in_transit:
  // Total: 101 pcs. Stored: 41 pcs, In Transit: 60 pcs (40 in box + 20 loose)!
  const parcelInTransit = await repo.getParcelById(createdParcel.id);
  console.assert(parcelInTransit?.breakdown.stored_qty === 41, `Expected 41 stored, got ${parcelInTransit?.breakdown.stored_qty}`);
  console.assert(parcelInTransit?.breakdown.in_transit_qty === 60, `Expected 60 in transit, got ${parcelInTransit?.breakdown.in_transit_qty}`);
  console.assert(parcelInTransit?.status === 'in_transit', 'Primary status should be in_transit');

  // Verify that getParcels({ status: 'stored' }) STILL includes this parcel because 41 pcs are still stored in warehouse
  const storedAfterDispatch = await repo.getParcels({ status: 'stored' });
  console.assert(storedAfterDispatch.some((p) => p.id === createdParcel.id), 'Stored filter should still include parcel with 41 remaining stored pcs');

  // Verify that getParcels({ status: 'in_transit' }) includes this parcel because 60 pcs are on truck
  const transitFilterResult = await repo.getParcels({ status: 'in_transit' });
  console.assert(transitFilterResult.some((p) => p.id === createdParcel.id), 'In-transit filter should include parcel with pieces on truck');

  // Permission check: Staff member attempting to deliver courier must throw error
  let caughtStaffDeliveryError = false;
  try {
    await repo.updateCourierStatus(courier.id, 'delivered', logged.id, 'Staff trying to deliver');
  } catch (err: unknown) {
    caughtStaffDeliveryError = true;
    console.assert(
      err instanceof Error && err.message.includes('Only administrators'),
      `Expected admin permission error, got: ${(err as Error).message}`
    );
  }
  console.assert(caughtStaffDeliveryError, 'Staff user must NOT be allowed to update courier to delivered');

  // Admin logs in and delivers courier
  const adminUser = await repo.login('yethiha@skcargo.com', 'admin123');
  await repo.updateCourierStatus(courier.id, 'delivered', adminUser.id, 'Admin marked truck arrived');
  const boxAfterDeliver = await repo.getBoxById(newBox.id);
  console.assert(boxAfterDeliver?.status === 'delivered', 'Box should cascade to delivered');

  const parcelDelivered = await repo.getParcelById(createdParcel.id);
  console.assert(parcelDelivered?.breakdown.delivered_qty === 60, `Expected 60 delivered, got ${parcelDelivered?.breakdown.delivered_qty}`);
  console.assert(parcelDelivered?.breakdown.stored_qty === 41, `Expected 41 stored, got ${parcelDelivered?.breakdown.stored_qty}`);

  // Permission check: Staff member attempting to revert delivered courier must throw error
  let caughtStaffRevertError = false;
  try {
    await repo.updateCourierStatus(courier.id, 'in_transit', logged.id, 'Staff revert attempt');
  } catch (err: unknown) {
    caughtStaffRevertError = true;
    console.assert(
      err instanceof Error && err.message.includes('Only administrators'),
      `Expected admin permission error, got: ${(err as Error).message}`
    );
  }
  console.assert(caughtStaffRevertError, 'Staff user must NOT be allowed to revert delivered courier');

  // Admin reverts from delivered back to in_transit (to fix mistakes)
  await repo.updateCourierStatus(courier.id, 'in_transit', adminUser.id, 'Reverting delivery mistake');
  const boxAfterRevert = await repo.getBoxById(newBox.id);
  console.assert(boxAfterRevert?.status === 'in_transit', 'Box should revert to in_transit');

  const parcelReverted = await repo.getParcelById(createdParcel.id);
  console.assert(parcelReverted?.breakdown.delivered_qty === 0, `Expected 0 delivered after revert, got ${parcelReverted?.breakdown.delivered_qty}`);
  console.assert(parcelReverted?.breakdown.in_transit_qty === 60, `Expected 60 in transit after revert, got ${parcelReverted?.breakdown.in_transit_qty}`);
  console.assert(parcelReverted?.status === 'in_transit', 'Parcel status should revert to in_transit');

  // Admin re-delivers courier
  await repo.updateCourierStatus(courier.id, 'delivered', adminUser.id, 'Admin truck confirmed arrived');
  const parcelReDelivered = await repo.getParcelById(createdParcel.id);
  console.assert(parcelReDelivered?.breakdown.delivered_qty === 60, `Expected 60 delivered after re-delivery, got ${parcelReDelivered?.breakdown.delivered_qty}`);

  console.log('✅ Test 7 Passed: Courier dispatch run with boxes, loose pieces, and status cascades functional.');

  // Test 8: Customer Management (Address, Notes, Update, Deletion) & Parcel Lot Deletion
  console.log('Test 8: Customer Profile Management & Safe Deletion...');
  const testCust = await repo.createCustomer({
    name: 'Temporary Typo Customer',
    phone: '091-234-5678',
    address: 'No. 5, Inya Road, Yangon',
    notes: 'Fragile shipments only',
  });
  console.assert(testCust.address === 'No. 5, Inya Road, Yangon', 'Address should be saved');
  console.assert(testCust.notes === 'Fragile shipments only', 'Notes should be saved');

  // Update customer
  const updatedCust = await repo.updateCustomer(testCust.id, {
    name: 'Corrected Customer Name',
    phone: '091-999-0000',
    address: 'No. 10, Hledan Road, Yangon',
    notes: 'Updated customer notes',
  });
  console.assert(updatedCust.name === 'Corrected Customer Name', 'Name should be updated');
  console.assert(updatedCust.phone === '091-999-0000', 'Phone should be updated');

  // Create a mistaken parcel lot for this customer
  const wrongParcel = await repo.createParcel(
    {
      customer_id: testCust.id,
      received_at: new Date().toISOString(),
      status: 'stored',
      items: [
        {
          item_name: 'Mistaken Item',
          sub_name_id: null,
          name_on_parcel: 'Wrong Recipient',
          qty: 5,
          weight_per_piece_kg: 1.0,
          weight_kg: 5.0,
          length_cm: 10,
          width_cm: 10,
          height_cm: 10,
          photos: [],
        },
      ],
    },
    logged.id
  );
  console.assert(wrongParcel.status === 'stored', 'Wrong parcel created in stored status');

  // Delete wrong parcel with deleteCustomerIfUnused = true
  const deleteResult = await repo.deleteParcel(wrongParcel.id, true);
  console.assert(deleteResult.parcelDeleted === true, 'Parcel should be deleted');
  console.assert(deleteResult.customerDeleted === true, 'Unused typo customer should also be deleted');

  const checkParcel = await repo.getParcelById(wrongParcel.id);
  console.assert(checkParcel === null, 'Deleted parcel should not exist');
  const checkCustomer = await repo.getCustomerById(testCust.id);
  console.assert(checkCustomer === null, 'Deleted customer should not exist');

  console.log('✅ Test 8 Passed: Customer profile update, parcel lot deletion, and cleanup of unused customer functional.');

  // Test 9: Add Package Item to Existing Parcel Lot & Date Update
  console.log('Test 9: Adding Package Item to Existing Parcel Lot and Updating Received Date...');
  const newDate = '2026-11-12';
  const updatedDateParcel = await repo.updateParcelDetails(
    createdParcel.id,
    { received_at: newDate },
    logged.id
  );
  console.assert(updatedDateParcel.received_at === newDate, 'Received date should be updated');

  const beforeItemCount = createdParcel.items.length;
  const beforeTotalQty = createdParcel.total_qty;
  const parcelWithNewItem = await repo.addPackageItemToParcel(
    createdParcel.id,
    {
      item_name: 'Bonus Jacket',
      sub_name_id: null,
      name_on_parcel: 'Ma Thida Oo',
      qty: 15,
      weight_per_piece_kg: 2.0,
      weight_kg: 30.0,
      length_cm: 20,
      width_cm: 20,
      height_cm: 20,
      photos: [],
    },
    logged.id
  );

  console.assert(
    parcelWithNewItem.items.length === beforeItemCount + 1,
    `Expected items length ${beforeItemCount + 1}, got ${parcelWithNewItem.items.length}`
  );
  console.assert(
    parcelWithNewItem.total_qty === beforeTotalQty + 15,
    `Expected total qty ${beforeTotalQty + 15}, got ${parcelWithNewItem.total_qty}`
  );
  const newlyAdded = parcelWithNewItem.items.find((it) => it.item_name === 'Bonus Jacket');
  console.assert(newlyAdded !== undefined, 'Newly added item should be present');
  console.assert(newlyAdded?.item_index === 3, 'Newly added item index should be 3');
  console.log('✅ Test 9 Passed: Adding package item and updating date functional.');

  // Test 10: Box Photos and Courier Photos Management
  console.log('Test 10: Box and Courier Photos Upload and Deletion...');
  const testBox = await repo.createBox(logged.id);
  const dummyBlob1 = new Blob(['box-photo-content'], { type: 'image/jpeg' });
  const boxWithPhoto = await repo.addBoxPhotos(testBox.id, [dummyBlob1]);
  console.assert(boxWithPhoto.photos && boxWithPhoto.photos.length === 1, 'Box should have 1 photo');
  const boxPhotoId = boxWithPhoto.photos![0].id;
  await repo.deleteBoxPhoto(boxPhotoId);
  const boxAfterDelete = await repo.getBoxById(testBox.id);
  console.assert(!boxAfterDelete?.photos || boxAfterDelete.photos.length === 0, 'Box photo should be deleted');

  const testCourier = await repo.createCourier({ truck_no: '9A-9999', dispatch_date: '2026-11-09' }, logged.id);
  const dummyBlob2 = new Blob(['courier-truck-photo'], { type: 'image/jpeg' });
  const courierWithPhoto = await repo.addCourierPhotos(testCourier.id, [dummyBlob2]);
  console.assert(courierWithPhoto.photos && courierWithPhoto.photos.length === 1, 'Courier should have 1 photo');
  const courierPhotoId = courierWithPhoto.photos![0].id;
  await repo.deleteCourierPhoto(courierPhotoId);
  const courierAfterDelete = await repo.getCourierById(testCourier.id);
  console.assert(!courierAfterDelete?.photos || courierAfterDelete.photos.length === 0, 'Courier photo should be deleted');
  console.log('✅ Test 10 Passed: Box and Courier photo upload and deletion functional.');

  // Test 11: Guard preventing modifying or deleting Big Box loaded on Courier (even in draft/Loading stage)
  console.log('Test 11: Guard against modifying or deleting Big Box loaded on Courier...');
  const loadedBox = await repo.createBox(logged.id);
  // Pack 2 pieces into loadedBox before loading onto draft truck
  await repo.addParcelItemPiecesToBox(loadedBox.id, createdParcel.id, newlyAdded!.id, 2, logged.id);
  const loadedBoxBeforeTruck = await repo.getBoxById(loadedBox.id);
  const packedBoxItemId = loadedBoxBeforeTruck!.items[0].id;
  await repo.addBoxToCourier(testCourier.id, loadedBox.id, logged.id);

  // Adding items to a box loaded on a draft courier must throw
  let caughtAddLoadedError = false;
  try {
    await repo.addParcelItemPiecesToBox(loadedBox.id, createdParcel.id, newlyAdded!.id, 1, logged.id);
  } catch (err: unknown) {
    caughtAddLoadedError = true;
    console.assert(
      err instanceof Error && err.message.includes('loaded on a courier'),
      `Expected loaded box add error, got: ${(err as Error).message}`
    );
  }
  console.assert(caughtAddLoadedError, 'Adding items to a box loaded on a draft courier must throw an error');

  // Removing items from a box loaded on a draft courier must throw
  let caughtRemoveLoadedError = false;
  try {
    await repo.removeParcelItemPiecesFromBox(loadedBox.id, packedBoxItemId, logged.id);
  } catch (err: unknown) {
    caughtRemoveLoadedError = true;
    console.assert(
      err instanceof Error && err.message.includes('loaded on a courier'),
      `Expected loaded box remove error, got: ${(err as Error).message}`
    );
  }
  console.assert(caughtRemoveLoadedError, 'Removing items from a box loaded on a draft courier must throw an error');

  // Deleting a box loaded on a draft courier must throw
  let caughtError = false;
  try {
    await repo.deleteBox(loadedBox.id, logged.id);
  } catch (err: unknown) {
    caughtError = true;
    console.assert(
      err instanceof Error && err.message.includes('Cannot delete this big box while loaded'),
      `Expected loaded box error message, got: ${(err as Error).message}`
    );
  }
  console.assert(caughtError, 'Deleting a big box loaded on a courier must throw an error');

  // Unload box and now modifying and deleting should succeed
  await repo.removeBoxFromCourier(testCourier.id, loadedBox.id, logged.id);
  await repo.removeParcelItemPiecesFromBox(loadedBox.id, packedBoxItemId, logged.id);
  await repo.deleteBox(loadedBox.id, logged.id);
  const deletedBoxCheck = await repo.getBoxById(loadedBox.id);
  console.assert(deletedBoxCheck === null, 'Unloaded box should be successfully deleted');
  console.log('✅ Test 11 Passed: Loaded big box modification & deletion guards functional.');

  // Test 12: resetToSampleData across at least 3 dates from today
  console.log('Test 12: Reset to sample data across multiple dates from today...');
  await repo.resetToSampleData();
  const sampleCusts = await repo.getCustomers();
  console.assert(sampleCusts.length === 5, `Expected 5 sample customers, got ${sampleCusts.length}`);
  console.assert(!sampleCusts.some((c) => c.alt_name), 'No legacy alt_name tags should exist');

  const sampleBoxes = await repo.getBoxes();
  console.assert(sampleBoxes.length === 3, `Expected 3 sample boxes, got ${sampleBoxes.length}`);
  console.assert(sampleBoxes.some((b) => b.photos && b.photos.length > 0), 'Sample boxes should include repacked box photos');

  const sampleCouriers = await repo.getCouriers();
  console.assert(sampleCouriers.length === 3, `Expected 3 sample couriers, got ${sampleCouriers.length}`);
  console.assert(sampleCouriers.some((c) => c.photos && c.photos.length > 0), 'Sample couriers should include truck photos');

  const sampleParcels = await repo.getParcels();
  console.assert(sampleParcels.length === 8, `Expected 8 sample parcels, got ${sampleParcels.length}`);
  const parcelDates = new Set(sampleParcels.map((p) => p.received_at?.split('T')[0]));
  console.assert(
    parcelDates.size >= 3,
    `Sample parcels must span at least 3 distinct dates, got ${parcelDates.size}: ${Array.from(parcelDates).join(', ')}`
  );
  console.log(`✅ Test 12 Passed: Fresh sample data spanning ${parcelDates.size} dates with photos successfully populated.`);

  // Test 13: Courier Truck Number Editing & Delete Guards
  console.log('Test 13: Courier Truck No Editing & Delete Guards...');
  const newRun = await repo.createCourier({ truck_no: 'TR-INIT' }, logged.id);
  console.assert(newRun.truck_no === 'TR-INIT', 'Truck number should be TR-INIT');
  console.assert(!newRun.dispatch_date, 'New courier run should not have dispatch_date until dispatched');

  // Edit truck number in draft
  const updatedRun = await repo.updateCourierTruckNo(newRun.id, 'TR-EDITED', logged.id);
  console.assert(updatedRun.truck_no === 'TR-EDITED', 'Truck number should be updated to TR-EDITED');

  // Dispatch run with explicit chosen dispatch_date (allowed for all roles including staff)
  const dispatched = await repo.updateCourierStatus(newRun.id, 'in_transit', logged.id, undefined, '2026-11-28');
  console.assert(dispatched.status === 'in_transit', 'Status should be in_transit');
  console.assert(
    dispatched.dispatch_date === '2026-11-28',
    `Dispatch date should match chosen date 2026-11-28, got ${dispatched.dispatch_date}`
  );

  // Edit truck number while in_transit (allowed in all stages)
  const editedInTransit = await repo.updateCourierTruckNo(newRun.id, 'TR-TRANSIT-EDIT', logged.id);
  console.assert(editedInTransit.truck_no === 'TR-TRANSIT-EDIT', 'Truck number can be edited while in transit');

  // Attempt delete while in_transit -> must throw error
  let caughtDeleteError = false;
  try {
    await repo.deleteCourier(newRun.id, logged.id);
  } catch (err: unknown) {
    caughtDeleteError = true;
    console.assert(
      err instanceof Error && err.message.includes('Cannot delete courier truck while in transit'),
      `Expected in transit delete error, got: ${(err as Error).message}`
    );
  }
  console.assert(caughtDeleteError, 'Deleting an in_transit courier must throw error');

  // Revert back to draft and delete should now succeed
  await repo.updateCourierStatus(newRun.id, 'draft', logged.id);
  await repo.deleteCourier(newRun.id, logged.id);
  const checkDeleted = await repo.getCourierById(newRun.id);
  console.assert(checkDeleted === null, 'Courier should be successfully deleted in draft status');
  console.log('✅ Test 13 Passed: Truck number editing and deletion guards verified.');

  // ==========================================
  // Test 14: Return Flow & KPI Tracking
  // ==========================================
  console.log('Test 14: Testing Admin Return Flow and Return KPIs...');
  const retCustomer = await repo.createCustomer({ name: 'Return Test Customer' });
  const retParcel = await repo.createParcel(
    {
      customer_id: retCustomer.id,
      received_at: '2026-11-11',
      items: [
        {
          item_name: 'Wrong Shoes',
          sub_name_id: null,
          name_on_parcel: 'Return Test Customer',
          qty: 2,
          weight_per_piece_kg: 1.5,
          weight_kg: 3.0,
          length_cm: 20,
          width_cm: 20,
          height_cm: 20,
        },
      ],
    },
    logged.id
  );

  // Admin marks as to_be_returned
  const flagged = await repo.updateParcelStatus(retParcel.id, 'to_be_returned', logged.id, 'Wrong sizing arrived');
  console.assert(flagged.status === 'to_be_returned', 'Parcel status should be to_be_returned');

  // Verify KPI reflects to_be_returned
  let kpis = await repo.getAdminKPIs();
  console.assert(kpis.toBeReturnedCount >= 1, 'KPI must track to_be_returned parcels');

  // Staff marks as returned
  const returned = await repo.markParcelAsReturned(retParcel.id, logged.id);
  console.assert(returned.status === 'returned', 'Parcel status should be returned');

  // Verify KPI reflects returned
  kpis = await repo.getAdminKPIs();
  console.assert(kpis.returnedCount >= 1, 'KPI must track returned parcels');
  console.log('✅ Test 14 Passed: Return lifecycle and KPI tracking verified.');

  // ==========================================
  // Test 15: Customer Merging
  // ==========================================
  console.log('Test 15: Testing Customer Merging...');
  const targetCust = await repo.createCustomer({ name: 'Primary Target Cust' });
  const sourceCust = await repo.createCustomer({ name: 'Duplicate Source Cust' });
  const pMoved = await repo.createParcel(
    {
      customer_id: sourceCust.id,
      received_at: '2026-11-11',
      items: [
        {
          item_name: 'Moved Item',
          sub_name_id: null,
          name_on_parcel: 'Duplicate Source Cust',
          qty: 1,
          weight_per_piece_kg: 5.0,
          weight_kg: 5.0,
          length_cm: 10,
          width_cm: 10,
          height_cm: 10,
        },
      ],
    },
    logged.id
  );

  const mergeRes = await repo.mergeCustomers(sourceCust.id, targetCust.id, logged.id);
  console.assert(mergeRes.parcelsMovedCount === 1, 'Should move 1 parcel');

  const checkSourceDeleted = await repo.getCustomerById(sourceCust.id);
  console.assert(checkSourceDeleted === null, 'Source customer should be deleted');

  const checkMovedParcel = await repo.getParcelById(pMoved.id);
  console.assert(checkMovedParcel?.customer_id === targetCust.id, 'Parcel must belong to target customer');
  console.log('✅ Test 15 Passed: Customer merging verified.');

  // ==========================================
  // Test 16: Staff User Management CRUD & Owner Security Guards
  // ==========================================
  console.log('Test 16: Testing Staff User Management CRUD & Owner Security Guards...');
  const ownerUser = await repo.login('yethiha@skcargo.com', 'admin123');
  console.assert(ownerUser.is_owner === true, 'Owner user must have is_owner: true');

  // Guard: Owner cannot be demoted
  let caughtOwnerDemoteError = false;
  try {
    await repo.updateStaffUser(ownerUser.id, { role: 'staff' });
  } catch (err: unknown) {
    caughtOwnerDemoteError = true;
    console.assert((err as Error).message.includes('System Owner cannot be demoted'), 'Correct error message');
  }
  console.assert(caughtOwnerDemoteError, 'System Owner must never be demoted');

  const newStaff = await repo.createStaffUser({
    email: 'intern@skcargo.com',
    name: 'Intern Tommy',
    role: 'staff',
    password: 'secret_password',
  });
  console.assert(newStaff.email === 'intern@skcargo.com', 'Email matches');
  console.assert(newStaff.username === 'intern', 'Username auto-derived from email prefix');
  console.assert(newStaff.role === 'staff', 'Role matches');

  // Owner promotes staff to admin
  const updatedStaff = await repo.updateStaffUser(newStaff.id, {
    name: 'Senior Tommy',
    role: 'admin',
  });
  console.assert(updatedStaff.name === 'Senior Tommy', 'Name updated');
  console.assert(updatedStaff.role === 'admin', 'Role updated to admin');

  // Peer Admin Guard: Tommy logs in as an admin, but cannot demote Ye Thiha (Owner)
  await repo.login('intern@skcargo.com', 'secret_password');

  // Secondary admin CANNOT see owner account in the staff listing
  const tommysStaffList = await repo.getStaffUsers();
  console.assert(!tommysStaffList.some((u) => u.is_owner), 'Secondary admin must NOT see owner account in staff list');

  let caughtPeerDemoteError = false;
  try {
    await repo.updateStaffUser(ownerUser.id, { role: 'staff' });
  } catch (err: unknown) {
    caughtPeerDemoteError = true;
  }
  console.assert(caughtPeerDemoteError, 'Secondary admin cannot demote System Owner');

  let caughtOwnerModifyError = false;
  try {
    await repo.updateStaffUser(ownerUser.id, { name: 'Hacked Owner' });
  } catch (err: unknown) {
    caughtOwnerModifyError = true;
  }
  console.assert(caughtOwnerModifyError, 'Secondary admin cannot modify System Owner account');

  // Secondary admin CANNOT create another Admin account
  let caughtCreateAdminError = false;
  try {
    await repo.createStaffUser({
      email: 'rogue_admin@skcargo.com',
      name: 'Rogue Admin',
      role: 'admin',
      password: 'password123',
    });
  } catch (err: unknown) {
    caughtCreateAdminError = true;
  }
  console.assert(caughtCreateAdminError, 'Secondary admin must NOT be able to create Admin accounts');

  // Owner creates a second peer admin; Tommy (non-owner admin) CANNOT change peer admin password/profile
  await repo.login('yethiha@skcargo.com', 'admin123');
  const peerAdmin = await repo.createStaffUser({
    email: 'peer_admin@skcargo.com',
    name: 'Peer Admin',
    role: 'admin',
    password: 'password123',
  });
  await repo.login('intern@skcargo.com', 'secret_password');
  let caughtPeerCredError = false;
  try {
    await repo.updateStaffUser(peerAdmin.id, { password: 'hijacked_password' });
  } catch (err: unknown) {
    caughtPeerCredError = true;
  }
  console.assert(caughtPeerCredError, 'Secondary admin must NOT be able to change peer Admin credentials');

  // Owner logs back in and cleans up
  await repo.login('yethiha@skcargo.com', 'admin123');
  const ownersStaffList = await repo.getStaffUsers();
  console.assert(ownersStaffList.some((u) => u.is_owner), 'System Owner must see owner account in staff list');

  await repo.deleteStaffUser(peerAdmin.id);
  await repo.deleteStaffUser(newStaff.id);
  const staffUsers = await repo.getStaffUsers();
  console.assert(!staffUsers.some((u) => u.id === newStaff.id), 'Deleted staff should not exist');
  console.log('✅ Test 16 Passed: Staff user CRUD & Owner security verified.');

  // ==========================================
  // Test 17: System Audit Logs Stream
  // ==========================================
  console.log('Test 17: Testing System Audit Logs Stream...');
  const auditLogs = await repo.getAllStatusHistory({ limit: 50 });
  console.assert(auditLogs.length > 0, 'Audit logs should contain activity entries');
  console.assert(auditLogs[0].changed_by_name !== undefined, 'Enriched staff name should be present');
  console.log('✅ Test 17 Passed: Audit logs stream verified.');

  // ==========================================
  // Test 18: Paginated Queries (Parcels, Boxes, Couriers, Customers)
  // ==========================================
  console.log('Test 18: Testing Paginated Queries & Exact Status Counts...');
  const pPage1 = await repo.getParcelsPaginated({ date: 'all', limit: 2, offset: 0 });
  console.assert(pPage1.items.length === 2, `Expected 2 parcels on page 1, got ${pPage1.items.length}`);
  console.assert(pPage1.total >= 3, `Expected total >= 3 parcels, got ${pPage1.total}`);
  console.assert(pPage1.hasMore === true, 'Expected hasMore=true on page 1');
  console.assert(pPage1.counts.all === pPage1.total, 'counts.all must match total for all-status query');

  const pPage2 = await repo.getParcelsPaginated({ date: 'all', limit: 2, offset: 2 });
  console.assert(pPage2.items.length > 0, 'Expected items on page 2');
  console.assert(pPage2.items[0].id !== pPage1.items[0].id, 'Page 2 must not repeat page 1 items');

  const bPage1 = await repo.getBoxesPaginated({ date: 'all', limit: 1, offset: 0 });
  console.assert(bPage1.items.length === 1, 'Expected 1 box on page 1');
  console.assert(bPage1.total >= 1, 'Expected total >= 1 boxes');

  const cPage1 = await repo.getCouriersPaginated({ date: 'all', limit: 2, offset: 0 });
  console.assert(cPage1.items.length === 2, 'Expected 2 couriers on page 1');
  console.assert(cPage1.counts.all === cPage1.total, 'Courier counts.all must match total');
  console.assert(cPage1.hasMore === (cPage1.total > 2), 'Courier hasMore flag accurate');

  const custPage1 = await repo.getCustomersPaginated({ sort: 'shipments', limit: 2, offset: 0 });
  console.assert(custPage1.items.length === 2, 'Expected 2 customers on page 1');
  console.assert(custPage1.total >= 3, 'Expected total >= 3 customers');
  console.assert(typeof custPage1.items[0].shipment_count === 'number', 'Customer stats must include shipment_count');
  console.assert(typeof custPage1.items[0].total_weight_kg === 'number', 'Customer stats must include total_weight_kg');
  console.log('✅ Test 18 Passed: All 4 paginated query endpoints & counts verified.');

  // Test 19: Strict photo status locks across Parcels, Big Boxes, and Couriers
  console.log('Test 19: Strict photo add/delete locks (Stored-only parcels, Active-unloaded boxes, Draft-only couriers)...');
  const lockCust = await repo.createCustomer({ name: 'Photo Lock Test Cust' });
  const lockBlob = new Blob(['photo-lock-test'], { type: 'image/jpeg' });
  const lockParcel = await repo.createParcel(
    {
      customer_id: lockCust.id,
      received_at: new Date().toISOString(),
      items: [
        {
          item_name: 'Lock Test Item',
          sub_name_id: null,
          name_on_parcel: 'Photo Lock Test Cust',
          qty: 2,
          weight_per_piece_kg: 1,
          weight_kg: 2,
          length_cm: 10,
          width_cm: 10,
          height_cm: 10,
          photos: [lockBlob],
        },
      ],
    },
    logged.id
  );
  const lockItemId = lockParcel.items[0].id;
  const lockParcelPhotoId = lockParcel.items[0].photos![0].id;

  // Pack 1 piece into a Big Box -> parcel is no longer strictly Stored
  const lockBox = await repo.createBox(logged.id);
  const lockBoxWithPhoto = await repo.addBoxPhotos(lockBox.id, [lockBlob]);
  const lockBoxPhotoId = lockBoxWithPhoto.photos![0].id;
  await repo.addParcelItemPiecesToBox(lockBox.id, lockParcel.id, lockItemId, 1, logged.id);

  let blockedParcelAdd = false;
  try {
    await repo.addParcelPhoto(lockParcel.id, lockItemId, lockBlob);
  } catch {
    blockedParcelAdd = true;
  }
  console.assert(blockedParcelAdd, 'Adding photo to packed parcel must be rejected');

  let blockedParcelDel = false;
  try {
    await repo.deleteParcelPhoto(lockParcelPhotoId);
  } catch {
    blockedParcelDel = true;
  }
  console.assert(blockedParcelDel, 'Deleting photo from packed parcel must be rejected');

  // Load Big Box onto a draft courier -> Big Box photos become locked
  const lockCourier = await repo.createCourier({ truck_no: 'LOCK-01', dispatch_date: '2026-12-06' }, logged.id);
  const lockCourierWithPhoto = await repo.addCourierPhotos(lockCourier.id, [lockBlob]);
  const lockCourierPhotoId = lockCourierWithPhoto.photos![0].id;
  await repo.addBoxToCourier(lockCourier.id, lockBox.id, logged.id);

  let blockedBoxAdd = false;
  try {
    await repo.addBoxPhotos(lockBox.id, [lockBlob]);
  } catch {
    blockedBoxAdd = true;
  }
  console.assert(blockedBoxAdd, 'Adding photo to box loaded on truck must be rejected');

  let blockedBoxDel = false;
  try {
    await repo.deleteBoxPhoto(lockBoxPhotoId);
  } catch {
    blockedBoxDel = true;
  }
  console.assert(blockedBoxDel, 'Deleting photo from box loaded on truck must be rejected');

  // Dispatch courier -> Courier truck photos become locked (in_transit)
  await repo.updateCourierStatus(lockCourier.id, 'in_transit', logged.id, undefined, '2026-12-06');

  let blockedCourierAdd = false;
  try {
    await repo.addCourierPhotos(lockCourier.id, [lockBlob]);
  } catch {
    blockedCourierAdd = true;
  }
  console.assert(blockedCourierAdd, 'Adding photo to in_transit courier must be rejected');

  let blockedCourierDel = false;
  try {
    await repo.deleteCourierPhoto(lockCourierPhotoId);
  } catch {
    blockedCourierDel = true;
  }
  console.assert(blockedCourierDel, 'Deleting photo from in_transit courier must be rejected');
  console.log('✅ Test 19 Passed: Strict photo status locks verified across Parcels, Boxes, and Couriers.');

  // ==========================================
  // Test 20: Courier 'in_ygn' Status & Admin-Only Enforcement
  // ==========================================
  console.log('Test 20: Testing Courier in_ygn Status & Admin-Only Role Enforcement...');
  const staffMember = await repo.createStaffUser({
    email: 'ygnstaff@skcargo.com',
    name: 'YGN Test Staff',
    role: 'staff',
    password: 'password123',
  });
  const adminMember = await repo.createStaffUser({
    email: 'ygnadmin@skcargo.com',
    name: 'YGN Test Admin',
    role: 'admin',
    password: 'password123',
  });

  // Staff CAN dispatch draft -> in_transit
  const ygnCust = await repo.createCustomer({ name: 'YGN Hub Customer', phone: '09799810999' });
  const ygnParcel = await repo.createParcel(
    {
      customer_id: ygnCust.id,
      received_at: '2026-12-07',
      items: [
        {
          item_name: 'Face Mask Pack',
          sub_name_id: null,
          name_on_parcel: 'YGN Hub Customer',
          qty: 2,
          weight_per_piece_kg: 0.55,
          weight_kg: 1.1,
          length_cm: 0,
          width_cm: 0,
          height_cm: 0,
        },
      ],
    },
    staffMember.id
  );
  const ygnCourier = await repo.createCourier({ truck_no: '9D/1643', dispatch_date: '2026-12-07' }, staffMember.id);
  await repo.addLooseParcelItemPiecesToCourier(
    ygnCourier.id,
    ygnParcel.id,
    ygnParcel.items[0].id,
    2,
    staffMember.id
  );

  // Staff dispatches to in_transit -> OK
  const dispatchedYgn = await repo.updateCourierStatus(ygnCourier.id, 'in_transit', staffMember.id);
  if (dispatchedYgn.status !== 'in_transit') {
    throw new Error('Staff must be allowed to dispatch draft -> in_transit');
  }

  // Staff tries in_transit -> in_ygn -> MUST BE REJECTED
  let staffInYgnBlocked = false;
  try {
    await repo.updateCourierStatus(ygnCourier.id, 'in_ygn', staffMember.id);
  } catch {
    staffInYgnBlocked = true;
  }
  if (!staffInYgnBlocked) {
    throw new Error('Staff must NOT be allowed to mark courier as in_ygn');
  }

  // Staff tries in_transit -> delivered -> MUST BE REJECTED
  let staffDeliverBlocked = false;
  try {
    await repo.updateCourierStatus(ygnCourier.id, 'delivered', staffMember.id);
  } catch {
    staffDeliverBlocked = true;
  }
  if (!staffDeliverBlocked) {
    throw new Error('Staff must NOT be allowed to mark courier as delivered');
  }

  // Admin marks in_transit -> in_ygn -> OK
  const arrivedYgn = await repo.updateCourierStatus(ygnCourier.id, 'in_ygn', adminMember.id);
  if (arrivedYgn.status !== 'in_ygn') {
    throw new Error('Admin must be allowed to mark courier as in_ygn');
  }

  // Deleting an in_ygn courier must be rejected
  let deleteInYgnBlocked = false;
  try {
    await repo.deleteCourier(ygnCourier.id, adminMember.id);
  } catch {
    deleteInYgnBlocked = true;
  }
  if (!deleteInYgnBlocked) {
    throw new Error('Deleting an in_ygn courier must be rejected');
  }

  // Staff tries reverting in_ygn -> in_transit -> MUST BE REJECTED
  let staffRevertYgnBlocked = false;
  try {
    await repo.updateCourierStatus(ygnCourier.id, 'in_transit', staffMember.id);
  } catch {
    staffRevertYgnBlocked = true;
  }
  if (!staffRevertYgnBlocked) {
    throw new Error('Staff must NOT be allowed to revert an in_ygn courier');
  }

  // Verify parcel breakdown keeps in_ygn cargo in dispatched/in_transit (never regressed to packed) & shows in_ygn location
  const parcelWhileInYgn = await repo.getParcelById(ygnParcel.id);
  if (
    !parcelWhileInYgn ||
    parcelWhileInYgn.status !== 'in_transit' ||
    parcelWhileInYgn.breakdown.in_transit_qty !== 2 ||
    parcelWhileInYgn.breakdown.locations[0]?.status !== 'in_ygn'
  ) {
    throw new Error('Parcel on in_ygn truck must stay in_transit with in_ygn location');
  }

  // Verify courier pagination counts & search for 'ygn'
  const ygnPage = await repo.getCouriersPaginated({ date: 'all', status: 'in_ygn', query: 'ygn' });
  if (ygnPage.counts.in_ygn < 1 || !ygnPage.items.some((c) => c.id === ygnCourier.id)) {
    throw new Error('getCouriersPaginated must count and search in_ygn couriers');
  }

  // Verify Admin KPIs still include in_ygn truck in activeCouriers & activeTrucksCount
  const kpiInYgn = await repo.getAdminKPIs();
  if (!kpiInYgn.activeCouriers.some((c) => c.id === ygnCourier.id)) {
    throw new Error('Admin KPIs activeCouriers must include in_ygn couriers');
  }

  // Admin marks in_ygn -> delivered -> OK
  const deliveredYgn = await repo.updateCourierStatus(ygnCourier.id, 'delivered', adminMember.id);
  if (deliveredYgn.status !== 'delivered') {
    throw new Error('Admin must be allowed to mark in_ygn courier as delivered');
  }

  // Admin can revert delivered -> in_ygn -> OK
  const revertedToYgn = await repo.updateCourierStatus(ygnCourier.id, 'in_ygn', adminMember.id);
  if (revertedToYgn.status !== 'in_ygn') {
    throw new Error('Admin must be allowed to revert delivered -> in_ygn');
  }
  console.log('✅ Test 20 Passed: Courier in_ygn workflow, propagation, and Admin-only RBAC verified.');

  // ==========================================
  // Test 21: Parcel Creator Name & Voucher Share Text
  // ==========================================
  console.log('Test 21: Testing Parcel Creator Name & Voucher Share Text...');
  if (parcelWhileInYgn.created_by_name !== 'YGN Test Staff') {
    throw new Error(`Expected created_by_name "YGN Test Staff", got "${parcelWhileInYgn.created_by_name}"`);
  }
  const shareText = buildVoucherShareText(parcelWhileInYgn, parcelWhileInYgn.created_by_name);
  if (
    !shareText.includes(`Inv No: ${parcelWhileInYgn.parcel_code}`) ||
    !shareText.includes('Face Mask Pack') ||
    !shareText.includes('2 pcs') ||
    !shareText.includes('1.10 kg') ||
    !shareText.includes('Sign: YGN Test Staff') ||
    shareText.toLowerCase().includes('rate') ||
    shareText.toLowerCase().includes('amount')
  ) {
    throw new Error(`Voucher share text did not match expected format:\n${shareText}`);
  }
  console.log('✅ Test 21 Passed: Parcel creator signature and voucher share text verified.');

  console.log('🎉 ALL REPOSITORY TESTS PASSED SUCCESSFULLY!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
