// utils/supplierReturnEngine.js
// ─── الجسر التلقائي بين مرتجعات العملاء ومردودات الموردين ───
// مسؤوليته الوحيدة: لما مرتجع عميل يُوافَق عليه، ويحتوي على أصناف محتاجة
// ترجع للمورد (سواء للإصلاح أو لأنها تالفة تماماً)، ينشئ تلقائياً سجل(ات)
// "مردود مورد" (Supplier Return / Vendor RMA) المرتبطة — مقسّمة حسب المورد
// الفعلي لكل قطعة (باستخدام تتبّع الدفعات FIFO)، لأن نفس فاتورة العميل ممكن
// تحتوي قطع من موردين مختلفين لنفس المنتج بالظبط.
const { get, all, run, insert, transaction } = require('../db/database');
const { nextDocumentNumber } = require('./sequenceGenerator');
const { resolveSuppliersForReturn } = require('./inventoryLots');
const { logAction } = require('./auditLog');
const eventBus = require('./eventBus');

async function genSupplierReturnNumber() {
  return nextDocumentNumber('supplier_return_number_seq', 'SRMA', 5, async () => {
    const r = await get(`SELECT COUNT(*) as c FROM supplier_returns`);
    return (r?.c || 0) + 1;
  });
}

// items: [{ id (sales_return_item_id), invoice_item_id, product_id, quantity, unit_price, condition }]
// kind: 'repair' | 'defective'
// دالة القلب — بتحسب التجميع حسب المورد الفعلي فقط، من غير أي كتابة على
// قاعدة البيانات. بتُستخدم في مكانين: المعاينة (preview، read-only) وفعل
// الإنشاء (create) — عشان نضمن نفس منطق التجميع بالظبط في الحالتين.
async function groupItemsBySupplier(items, kind) {
  const bySupplier = new Map(); // supplier_id(or 'unknown') -> { supplier_id, entries: [] }
  for (const item of items) {
    const resolved = await resolveSuppliersForReturn(item.invoice_item_id, item.quantity);
    for (const r of resolved) {
      const key = r.supplier_id || 'unknown';
      if (!bySupplier.has(key)) bySupplier.set(key, { supplier_id: r.supplier_id, entries: [] });
      bySupplier.get(key).entries.push({
        product_id: item.product_id, lot_id: r.lot_id, sales_return_item_id: item.id,
        quantity: r.quantity, unit_cost: r.unit_cost || item.unit_price,
        condition: kind === 'repair' ? 'needs_repair' : 'defective',
      });
    }
  }
  return bySupplier;
}

// معاينة فقط — بدون أي كتابة. بتُستخدم في شاشة "مردود مورد جديد" عشان
// تعرض تلقائياً "المورد X عنده الأصناف كذا، المورد Y عنده كذا" قبل
// ما المستخدم يأكّد الإنشاء.
async function previewSupplierGroups(items, kind) {
  const bySupplier = await groupItemsBySupplier(items, kind);
  const groups = [];
  for (const [key, group] of bySupplier) {
    if (key === 'unknown' || !group.supplier_id) {
      groups.push({ supplier_id: null, unknown: true, entries: group.entries });
      continue;
    }
    const supplier = await get(`SELECT id, name, phone, contact_person, contact_phone, email FROM suppliers WHERE id=?`, [group.supplier_id]);
    groups.push({ supplier_id: group.supplier_id, supplier, unknown: false, entries: group.entries });
  }
  return groups;
}

// يُستدعى *جوه* نفس transaction() الخاصة بموافقة مرتجع العميل (أو أي
// transaction تانية — الدالة نفسها ما بتفتحش transaction جديدة).
async function autoCreateSupplierReturns({ salesReturn, items, kind, userId, plannedResolutionType = null, expectedReturnDate = null }) {
  if (!items?.length) return [];
  const bySupplier = await groupItemsBySupplier(items, kind);

  const created = [];
  for (const [key, group] of bySupplier) {
    // مافيش مورد معروف (مخزون قديم بدون تتبّع دفعات) — منقدرش ننشئ RMA
    // بدون مورد. نسجّل هذه الحالة في audit log للمراجعة اليدوية ونكمل.
    if (key === 'unknown' || !group.supplier_id) {
      await logAction(userId, 'supplier_return_skipped_unknown_supplier', 'sales_return', salesReturn.id,
        { reason: 'تعذّر تحديد المورد الأصلي لهذه القطعة (مخزون بدون تتبّع دفعات)', items: group.entries });
      continue;
    }

    const returnNumber = await genSupplierReturnNumber();
    const supplierReturnId = await insert(`
      INSERT INTO supplier_returns
        (return_number, supplier_id, location_id, sales_return_id, status, return_kind, resolution_type,
         reason, customer_reference, expected_return_date, user_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [returnNumber, group.supplier_id, salesReturn.location_id, salesReturn.id,
       'pending_pickup', kind, kind === 'defective' ? plannedResolutionType : null,
       kind === 'repair' ? 'مرتجع عميل — يحتاج إصلاح من المورد' : 'مرتجع عميل — تالف تماماً، بديل/استرداد من المورد',
       salesReturn.return_number, kind === 'repair' ? expectedReturnDate : null, userId]
    );

    for (const e of group.entries) {
      await insert(`
        INSERT INTO supplier_return_items
          (supplier_return_id, product_id, lot_id, sales_return_item_id, quantity, unit_cost, condition)
        VALUES (?,?,?,?,?,?,?)`,
        [supplierReturnId, e.product_id, e.lot_id, e.sales_return_item_id, e.quantity, e.unit_cost, e.condition]);
    }

    await logAction(userId, 'auto_create', 'supplier_return', supplierReturnId,
      { sales_return_id: salesReturn.id, supplier_id: group.supplier_id, kind });

    created.push(supplierReturnId);
  }

  return created;
}

module.exports = { autoCreateSupplierReturns, previewSupplierGroups, genSupplierReturnNumber };
