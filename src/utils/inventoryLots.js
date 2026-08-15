// utils/inventoryLots.js
// ─── محرّك تتبّع دفعات المخزون (Inventory Lots) — أساس تتبّع المورد ───
//
// هذا الملف مسؤوليته الوحيدة: الإجابة على سؤالين طول الوقت —
//   1) لما توريد يدخل المخزن: "سجّل دفعة جديدة (كمية + مورد + تكلفة)"
//   2) لما بيع يخصم من المخزون: "مين المورد اللي جات منه القطعة اللي اتباعت
//      فعلياً؟" (باستخدام FIFO: أقدم دفعة متاحة تتاكل أولاً)
//
// كل الدوال هنا لازم تتنادى *جوه* نفس transaction() اللي بيحصل فيها تعديل
// جدول inventory نفسه (نفس صف يتقفل FOR UPDATE) — وإلا ممكن يحصل تعارض
// بين رقم inventory.quantity الإجمالي ومجموع inventory_lots.qty_remaining
// تحت أي تزامن حقيقي.
const { run, get, all, insert } = require('../db/database');
const { round2 } = require('./money');

// ─── تسجيل دفعة جديدة عند استلام بضاعة من مورد (أو أي دخول مخزون آخر) ───
async function createLot({
  productId, locationId, quantity, unitCost,
  supplierId = null, poId = null, receiptId = null, receiptItemId = null,
  sourceType = 'purchase_receipt', receivedDate = null, notes = null,
}) {
  if (!quantity || quantity <= 0) return null;
  return insert(`
    INSERT INTO inventory_lots
      (product_id, location_id, supplier_id, po_id, receipt_id, receipt_item_id,
       source_type, qty_received, qty_remaining, unit_cost, received_date, notes)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [productId, locationId, supplierId, poId, receiptId, receiptItemId,
     sourceType, quantity, quantity, unitCost || 0,
     receivedDate || new Date().toISOString().split('T')[0], notes]
  );
}

// ─── استهلاك FIFO: بيوزّع كمية بيع معينة على أقدم الدفعات المتاحة أولاً ───
// بترجع مصفوفة [{ lot_id, supplier_id, quantity, unit_cost }] — ممكن تكون
// أكتر من دفعة لو أقدم دفعة كميتها متكفيش. لو مفيش دفعات متتبَّعة كفاية
// (مخزون قديم قبل هذا التحديث، أو تعديل يدوي بدون دفعة)، بترجع الباقي
// كـ "دفعة مجهولة المصدر" (lot_id: null) — النظام بيفضل يشتغل عادي.
async function allocateFIFO(productId, locationId, quantity) {
  const allocations = [];
  let remaining = round2(quantity);
  if (remaining <= 0) return allocations;

  // FOR UPDATE: يمنع عمليتي بيع متزامنتين ياكلوا نفس الدفعة مرتين
  const lots = await all(`
    SELECT id, supplier_id, qty_remaining, unit_cost
    FROM inventory_lots
    WHERE product_id=? AND location_id=? AND qty_remaining > 0
    ORDER BY received_date ASC, id ASC
    FOR UPDATE`, [productId, locationId]);

  for (const lot of lots) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, lot.qty_remaining);
    if (take <= 0) continue;
    await run(`UPDATE inventory_lots SET qty_remaining = qty_remaining - ? WHERE id=?`, [take, lot.id]);
    allocations.push({ lot_id: lot.id, supplier_id: lot.supplier_id, quantity: round2(take), unit_cost: lot.unit_cost });
    remaining = round2(remaining - take);
  }

  // لو فضل جزء من الكمية من غير دفعة معروفة (توافقية مع مخزون قديم) —
  // بنسجله بمصدر مجهول عشان مجموع الكميات المخصصة يفضل مطابق لكمية البيع
  if (remaining > 0) {
    allocations.push({ lot_id: null, supplier_id: null, quantity: remaining, unit_cost: 0 });
  }
  return allocations;
}

// ─── تسجيل تخصيصات دفعات لبند فاتورة (يُستدعى بعد allocateFIFO مباشرة) ───
async function recordInvoiceItemAllocations(invoiceItemId, allocations) {
  for (const a of allocations) {
    await insert(`
      INSERT INTO invoice_item_lot_allocations (invoice_item_id, lot_id, supplier_id, quantity, unit_cost)
      VALUES (?,?,?,?,?)`,
      [invoiceItemId, a.lot_id, a.supplier_id, a.quantity, a.unit_cost]);
  }
}

// ─── مين المورد (أو الموردون) اللي جات منهم كمية معينة من بند فاتورة؟ ───
// بيُستخدم لحظة إنشاء مرتجع عميل: "العميل بيرجع 1 من 3 قطع اشتراهم —
// أنهي مورد المفروض ياخد القطعة دي بالظبط؟" — بيوزّع بنفس منطق FIFO
// (أقدم تخصيص يتاخد منه أولاً) عشان يكون متسق مع نفس ترتيب البيع الأصلي.
async function resolveSuppliersForReturn(invoiceItemId, returnQuantity) {
  const allocations = await all(`
    SELECT id, lot_id, supplier_id, quantity, unit_cost
    FROM invoice_item_lot_allocations
    WHERE invoice_item_id=?
    ORDER BY id ASC`, [invoiceItemId]);

  const result = [];
  let remaining = round2(returnQuantity);
  for (const a of allocations) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, a.quantity);
    if (take <= 0) continue;
    result.push({ lot_id: a.lot_id, supplier_id: a.supplier_id, quantity: round2(take), unit_cost: a.unit_cost });
    remaining = round2(remaining - take);
  }
  if (remaining > 0) {
    // مفيش سجل تخصيص كفاية (بيع قبل تفعيل هذا النظام) — مورد غير معروف
    result.push({ lot_id: null, supplier_id: null, quantity: remaining, unit_cost: 0 });
  }
  return result;
}

// ─── إعادة كمية لدفعة موجودة (مرتجع عميل بيرجع للمخزون القابل للبيع) ───
// بترجعها لنفس الدفعة الأصلية لو معروفة — عشان لو اتباعت تاني واترجعت
// تاني، يفضل التتبع صحيح لنفس المصدر. لو الدفعة مش معروفة (null)، من غير
// فعل — مفيش داعي نخلق دفعة وهمية بدون مورد.
async function restoreToLot(lotId, quantity) {
  if (!lotId || !quantity || quantity <= 0) return;
  await run(`UPDATE inventory_lots SET qty_remaining = qty_remaining + ? WHERE id=?`, [quantity, lotId]);
}

// ─── إنشاء دفعة استبدال من المورد (Vendor RMA → Replacement) ───
async function createReplacementLot({ productId, locationId, supplierId, quantity, unitCost, notes }) {
  return createLot({
    productId, locationId, supplierId, quantity, unitCost,
    sourceType: 'supplier_replacement', notes,
  });
}

module.exports = {
  createLot,
  allocateFIFO,
  recordInvoiceItemAllocations,
  resolveSuppliersForReturn,
  restoreToLot,
  createReplacementLot,
};
