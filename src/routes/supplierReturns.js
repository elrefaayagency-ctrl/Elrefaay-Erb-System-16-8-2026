// routes/supplierReturns.js
// ─── مردودات الموردين (Supplier Returns / Vendor RMA) ───
// دورة الحياة: pending_pickup → notified → picked_up → under_repair
//   → ready_for_return → returned_to_warehouse → closed
// مسارات بديلة (نهائية، تحتاج قرار يدوي): refused / lost / cancelled
//
// أغلب سجلات هذا الجدول تتولّد تلقائياً (شوف utils/supplierReturnEngine.js)
// لحظة موافقة مرتجع عميل من نوع "إصلاح" أو "تالف تماماً". هذا الملف بيدير
// دورة حياتها بعد كده، بالإضافة لإمكانية إنشاء مردود مورد يدوي مباشرة
// (بدون مرتجع عميل، مثلاً: بضاعة وصلت تالفة من الأساس).
const express = require('express');
const router  = express.Router();
const { all, get, run, insert, transaction } = require('../db/database');
const { authenticate, authorize }            = require('../middleware/auth');
const { logAction }                          = require('../utils/auditLog');
const { getAllowedLocationIds, buildLocationFilter } = require('../utils/locationPermissions');
const { round2 } = require('../utils/money');
const eventBus = require('../utils/eventBus');
const { genSupplierReturnNumber, previewSupplierGroups, autoCreateSupplierReturns } = require('../utils/supplierReturnEngine');
const { createReplacementLot } = require('../utils/inventoryLots');

router.use(authenticate);

const STATUS_LABELS = {
  pending_pickup: 'بانتظار استلام المورد', notified: 'تم إخطار المورد', picked_up: 'تم استلام المورد للمنتج',
  under_repair: 'قيد الإصلاح عند المورد', ready_for_return: 'جاهز للإرجاع من المورد',
  returned_to_warehouse: 'رجع للمستودع — بانتظار الفحص', closed: 'مغلق', refused: 'رفض المورد الاستلام',
  lost: 'مفقود', cancelled: 'ملغي',
};

const DETAIL_JOIN = `
  SELECT sr.*, s.name as supplier_name, s.phone as supplier_phone, s.contact_person, s.contact_phone, s.email as supplier_email,
         l.name as location_name, srn.return_number as sales_return_number, srn.customer_id as sales_return_customer_id,
         u.full_name as created_by
  FROM supplier_returns sr
  JOIN suppliers s ON sr.supplier_id = s.id
  JOIN locations l ON sr.location_id = l.id
  LEFT JOIN sales_returns srn ON sr.sales_return_id = srn.id
  LEFT JOIN users u ON sr.user_id = u.id
`;

// ═══ GET /api/supplier-returns — قائمة + فلاتر ═══
router.get('/', async (req, res) => {
  const { supplier_id, status, return_kind, overdue_only } = req.query;
  const allowedIds = await getAllowedLocationIds(req.user);
  const locFilter = buildLocationFilter(allowedIds, 'sr');

  let sql = `${DETAIL_JOIN} WHERE 1=1 ${locFilter}`;
  const params = [];
  if (supplier_id)  { sql += ` AND sr.supplier_id=?`;  params.push(supplier_id); }
  if (status)       { sql += ` AND sr.status=?`;       params.push(status); }
  if (return_kind)  { sql += ` AND sr.return_kind=?`;  params.push(return_kind); }
  if (overdue_only === 'true') {
    sql += ` AND sr.expected_return_date IS NOT NULL AND sr.expected_return_date < date('now') AND sr.status NOT IN ('closed','cancelled','refused','lost')`;
  }
  sql += ` ORDER BY sr.created_at DESC LIMIT 300`;

  const returns_ = await all(sql, params);
  res.json({ returns: returns_.map(r => ({ ...r, status_label: STATUS_LABELS[r.status] })), count: returns_.length });
});

// ═══ GET /api/supplier-returns/:id ═══
router.get('/:id', async (req, res) => {
  const r = await get(`${DETAIL_JOIN} WHERE sr.id=?`, [req.params.id]);
  if (!r) return res.status(404).json({ error: 'مردود المورد غير موجود' });

  const items = await all(`
    SELECT sri.*, p.name as product_name, p.sku, p.unit
    FROM supplier_return_items sri JOIN products p ON sri.product_id=p.id
    WHERE sri.supplier_return_id=?`, [r.id]);

  const auditTrail = await all(`
    SELECT al.*, u.full_name as user_name FROM audit_log al
    LEFT JOIN users u ON al.user_id = u.id
    WHERE al.entity_type='supplier_return' AND al.entity_id=?
    ORDER BY al.created_at ASC`, [r.id]);

  res.json({ return: { ...r, status_label: STATUS_LABELS[r.status] }, items, audit_trail: auditTrail });
});

// ═══ POST /api/supplier-returns — إنشاء يدوي (بدون مرتجع عميل) ═══
// مثال: بضاعة وصلت تالفة وقت الاستلام نفسه، أو منتج معطوب اتكتشف بعد فترة
// من غير أي علاقة بمرتجع عميل.
router.post('/', authorize('admin','manager','warehouse'), async (req, res) => {
  const { supplier_id, location_id, return_kind, resolution_type, reason, notes, expected_return_date, items } = req.body;
  if (!supplier_id || !location_id) return res.status(400).json({ error: 'المورد والمخزن مطلوبان' });
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'يجب تحديد منتج واحد على الأقل' });
  if (!['repair','defective'].includes(return_kind)) return res.status(400).json({ error: 'نوع المردود غير صحيح' });
  if (resolution_type && !['refund','replacement'].includes(resolution_type))
    return res.status(400).json({ error: 'نوع التسوية المخططة غير صحيح' });

  const supplier = await get(`SELECT * FROM suppliers WHERE id=?`, [supplier_id]);
  if (!supplier) return res.status(404).json({ error: 'المورد غير موجود' });

  const returnId = await transaction(async () => {
    const returnNumber = await genSupplierReturnNumber();
    const id = await insert(`
      INSERT INTO supplier_returns
        (return_number, supplier_id, location_id, status, return_kind, resolution_type, reason, notes, expected_return_date, user_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [returnNumber, supplier_id, location_id, 'pending_pickup', return_kind,
       return_kind === 'defective' ? (resolution_type || null) : null,
       reason || null, notes || null, return_kind === 'repair' ? (expected_return_date || null) : null, req.user.id]);

    for (const item of items) {
      if (!item.product_id || !item.quantity) continue;
      await insert(`
        INSERT INTO supplier_return_items (supplier_return_id, product_id, quantity, unit_cost, condition)
        VALUES (?,?,?,?,?)`,
        [id, item.product_id, item.quantity, item.unit_cost || 0,
         return_kind === 'repair' ? 'needs_repair' : (item.condition || 'defective')]);
    }
    return id;
  });

  await logAction(req.user.id, 'create', 'supplier_return', returnId, { supplier_id, return_kind, manual: true });
  const created = await get(`${DETAIL_JOIN} WHERE sr.id=?`, [returnId]);
  eventBus.emit('supplier_return.created', { ret: created, actorName: req.user.full_name });
  res.status(201).json({ message: 'تم إنشاء مردود المورد', return: created });
});

// ═══ GET /api/supplier-returns/preview/:salesReturnId ═══
// معاينة تلقائية بدون أي كتابة: بترجع إما مردودات موردين موجودة بالفعل
// (لو المرتجع ده اتعالج تلقائياً قبل كده لحظة الموافقة)، أو تجميع مقترح
// حسب المورد الفعلي لكل صنف — عشان شاشة "مردود مورد جديد" تعرض مباشرة
// "المورد X عنده كذا، المورد Y عنده كذا" من غير أي إدخال يدوي.
router.get('/preview/:salesReturnId', async (req, res) => {
  const salesReturn = await get(`
    SELECT sr.*, c.name as customer_name, l.name as location_name, inv.invoice_number
    FROM sales_returns sr
    JOIN customers c ON sr.customer_id = c.id
    JOIN locations l ON sr.location_id = l.id
    JOIN invoices inv ON sr.invoice_id = inv.id
    WHERE sr.id=?`, [req.params.salesReturnId]);
  if (!salesReturn) return res.status(404).json({ error: 'مرتجع العميل غير موجود' });

  const existing = await all(`${DETAIL_JOIN} WHERE sr.sales_return_id=?`, [salesReturn.id]);
  if (existing.length) {
    return res.json({ sales_return: salesReturn, existing: true, returns: existing.map(r => ({ ...r, status_label: STATUS_LABELS[r.status] })) });
  }

  if (!['approved','completed'].includes(salesReturn.status)) {
    return res.json({ sales_return: salesReturn, existing: false, groups: [], notApproved: true });
  }

  const items = await all(`SELECT * FROM sales_return_items WHERE return_id=?`, [salesReturn.id]);
  const isRepair = salesReturn.return_type === 'repair';
  const repairItems = isRepair ? items : [];
  const defectiveItems = !isRepair ? items.filter(i => i.condition === 'damaged' && !i.restock) : [];

  const productRows = await all(`SELECT id, name, sku FROM products WHERE id IN (${items.map(()=>'?').join(',') || 'NULL'})`, items.map(i=>i.product_id));
  const productMap = Object.fromEntries(productRows.map(p => [p.id, p]));

  const attachNames = (groups) => groups.map(g => ({
    ...g,
    entries: g.entries.map(e => ({ ...e, product_name: productMap[e.product_id]?.name, sku: productMap[e.product_id]?.sku })),
  }));

  const groups = [];
  if (repairItems.length) groups.push(...attachNames(await previewSupplierGroups(repairItems, 'repair')).map(g => ({ ...g, kind: 'repair' })));
  if (defectiveItems.length) groups.push(...attachNames(await previewSupplierGroups(defectiveItems, 'defective')).map(g => ({ ...g, kind: 'defective' })));

  res.json({ sales_return: salesReturn, existing: false, groups });
});

// ═══ POST /api/supplier-returns/generate/:salesReturnId ═══
// تفعيل يدوي لنفس محرك الإنشاء التلقائي — لمرتجعات عملاء تمت الموافقة
// عليها قبل تفعيل هذه الميزة (بيانات قديمة)، أو لو التوليد التلقائي
// اتخطّى صنف معين لأي سبب. Idempotent: لو فيه مردودات موردين مرتبطة
// بالفعل، بيرجعها من غير ما يكرر الإنشاء.
router.post('/generate/:salesReturnId', authorize('admin','manager','warehouse'), async (req, res) => {
  const salesReturn = await get(`SELECT * FROM sales_returns WHERE id=?`, [req.params.salesReturnId]);
  if (!salesReturn) return res.status(404).json({ error: 'مرتجع العميل غير موجود' });
  if (!['approved','completed'].includes(salesReturn.status)) return res.status(400).json({ error: 'يجب أن يكون مرتجع العميل معتمَداً أولاً' });

  const existing = await all(`SELECT id FROM supplier_returns WHERE sales_return_id=?`, [salesReturn.id]);
  if (existing.length) {
    const full = await all(`${DETAIL_JOIN} WHERE sr.sales_return_id=?`, [salesReturn.id]);
    return res.json({ message: 'مردودات الموردين لهذا المرتجع موجودة بالفعل', created: false, returns: full });
  }

  const items = await all(`SELECT * FROM sales_return_items WHERE return_id=?`, [salesReturn.id]);
  const isRepair = salesReturn.return_type === 'repair';
  const repairItems = isRepair ? items : [];
  const defectiveItems = !isRepair ? items.filter(i => i.condition === 'damaged' && !i.restock) : [];
  const { resolution_type, expected_return_date } = req.body;

  const createdIds = await transaction(async () => {
    const ids = [];
    if (repairItems.length) ids.push(...await autoCreateSupplierReturns({ salesReturn, items: repairItems, kind: 'repair', userId: req.user.id, expectedReturnDate: expected_return_date || null }));
    if (defectiveItems.length) ids.push(...await autoCreateSupplierReturns({ salesReturn, items: defectiveItems, kind: 'defective', userId: req.user.id, plannedResolutionType: resolution_type || null }));
    return ids;
  });

  if (!createdIds.length) {
    return res.status(400).json({ error: 'لا توجد أصناف تحتاج مردود مورد في هذا المرتجع (أو تعذّر تحديد المورد الأصلي لها)' });
  }

  const full = await all(`${DETAIL_JOIN} WHERE sr.id IN (${createdIds.map(()=>'?').join(',')})`, createdIds);
  full.forEach(r => eventBus.emit('supplier_return.created', { ret: r, actorName: req.user.full_name }));
  res.status(201).json({ message: `تم إنشاء ${createdIds.length} مردود مورد من مرتجع العميل`, created: true, returns: full });
});

// ─── بناء نص الإخطار (يُستخدم لواتساب وإيميل معاً — نفس المحتوى بالظبط) ───
async function buildNotificationMessage(r) {
  const items = await all(`
    SELECT sri.*, p.name as product_name, p.sku FROM supplier_return_items sri
    JOIN products p ON sri.product_id=p.id WHERE sri.supplier_return_id=?`, [r.id]);
  const kindLabel = r.return_kind === 'repair' ? 'إصلاح' : 'استرداد/استبدال (تالف)';
  return [
    `🔧 إشعار مردود بضاعة — طلب استلام`,
    `━━━━━━━━━━━━━━━━━━`,
    `📋 رقم المردود: ${r.return_number}`,
    r.sales_return_number ? `🧾 مرجع مرتجع العميل: ${r.sales_return_number}` : null,
    `📦 نوع المردود: ${kindLabel}`,
    `🏪 موقع الاستلام: ${r.location_name}`,
    `━━━━━━━━━━━━━━━━━━`,
    `📦 الأصناف:`,
    ...items.map((it, i) => `${i+1}. ${it.product_name} (${it.sku}) — الكمية: ${it.quantity}`),
    `━━━━━━━━━━━━━━━━━━`,
    r.reason ? `📝 السبب: ${r.reason}` : null,
    r.expected_return_date ? `⏰ تاريخ الإرجاع المتوقع: ${r.expected_return_date}` : null,
    r.notes ? `🗒️ ملاحظات: ${r.notes}` : null,
    `━━━━━━━━━━━━━━━━━━`,
    `يُرجى ترتيب استلام هذه الأصناف في أقرب وقت ممكن. شكراً لتعاونكم.`,
  ].filter(Boolean).join('\n');
}

// ═══ GET /api/supplier-returns/:id/whatsapp — رابط تواصل واتساب مع المورد ═══
router.get('/:id/whatsapp', async (req, res) => {
  const r = await get(`${DETAIL_JOIN} WHERE sr.id=?`, [req.params.id]);
  if (!r) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  const lines = await buildNotificationMessage(r);

  const phone = req.query.phone || r.contact_phone || r.supplier_phone || '';
  const url = phone
    ? `https://wa.me/${phone.replace(/\D/g,'')}?text=${encodeURIComponent(lines)}`
    : `https://wa.me/?text=${encodeURIComponent(lines)}`;

  res.json({ url, message: lines });
});

// ═══ GET /api/supplier-returns/:id/email — رابط بريد إلكتروني مع المورد ═══
// المشروع لا يحتوي على بنية تحتية لإرسال إيميل فعلي (SMTP)، فالتكامل هنا
// بنفس أسلوب رابط الواتساب بالظبط: رابط mailto: جاهز بمحتوى الرسالة
// كاملاً، يفتح برنامج البريد الافتراضي عند الضغط عليه بضغطة واحدة.
router.get('/:id/email', async (req, res) => {
  const r = await get(`${DETAIL_JOIN} WHERE sr.id=?`, [req.params.id]);
  if (!r) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (!r.supplier_email) return res.status(400).json({ error: 'لا يوجد بريد إلكتروني مسجّل لهذا المورد' });

  const lines = await buildNotificationMessage(r);
  const subject = `إشعار مردود بضاعة — ${r.return_number}`;
  const url = `mailto:${r.supplier_email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(lines)}`;
  res.json({ url, message: lines });
});

// ═══ POST /api/supplier-returns/:id/notify — تسجيل إرسال إخطار للمورد ═══
router.post('/:id/notify', authorize('admin','manager','warehouse'), async (req, res) => {
  const ret = await get(`SELECT * FROM supplier_returns WHERE id=?`, [req.params.id]);
  if (!ret) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (!['pending_pickup','notified'].includes(ret.status))
    return res.status(400).json({ error: 'لا يمكن إخطار المورد في هذه المرحلة' });

  await run(`UPDATE supplier_returns SET status='notified', whatsapp_sent_at=datetime('now'),
    whatsapp_sent_count = whatsapp_sent_count + 1, updated_at=datetime('now') WHERE id=?`, [ret.id]);
  await logAction(req.user.id, 'notify', 'supplier_return', ret.id, { channel: 'whatsapp' });
  const updated = await get(`${DETAIL_JOIN} WHERE sr.id=?`, [ret.id]);
  eventBus.emit('supplier_return.notified', { ret: updated, actorName: req.user.full_name });
  res.json({ message: 'تم تسجيل إخطار المورد', return: updated });
});

// ═══ POST /api/supplier-returns/:id/pickup — المورد استلم المنتج ═══
router.post('/:id/pickup', authorize('admin','manager','warehouse'), async (req, res) => {
  const { pickup_date, expected_return_date, notes } = req.body;
  const ret = await get(`SELECT * FROM supplier_returns WHERE id=?`, [req.params.id]);
  if (!ret) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (!['pending_pickup','notified'].includes(ret.status))
    return res.status(400).json({ error: 'لا يمكن تسجيل استلام المورد في هذه المرحلة' });

  const newStatus = ret.return_kind === 'repair' ? 'under_repair' : 'picked_up';
  await run(`UPDATE supplier_returns SET status=?, pickup_date=?, expected_return_date=COALESCE(?,expected_return_date),
    notes=COALESCE(?,notes), updated_at=datetime('now') WHERE id=?`,
    [newStatus, pickup_date || new Date().toISOString().split('T')[0], expected_return_date || null, notes || null, ret.id]);

  await logAction(req.user.id, 'supplier_picked_up', 'supplier_return', ret.id, { pickup_date, expected_return_date });
  const updated = await get(`${DETAIL_JOIN} WHERE sr.id=?`, [ret.id]);
  eventBus.emit('supplier_return.picked_up', { ret: updated, actorName: req.user.full_name });
  res.json({ message: 'تم تسجيل استلام المورد للمنتج — سيتم جدولة تذكيرات تليجرام حسب تاريخ الإرجاع المتوقع', return: updated });
});

// ═══ PUT /api/supplier-returns/:id/ready-for-return — المورد جهّز الإصلاح ═══
router.put('/:id/ready-for-return', authorize('admin','manager','warehouse'), async (req, res) => {
  const ret = await get(`SELECT * FROM supplier_returns WHERE id=?`, [req.params.id]);
  if (!ret) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (ret.status !== 'under_repair') return res.status(400).json({ error: 'هذا الإجراء خاص بالأصناف قيد الإصلاح فقط' });

  await run(`UPDATE supplier_returns SET status='ready_for_return', updated_at=datetime('now') WHERE id=?`, [ret.id]);
  await logAction(req.user.id, 'ready_for_return', 'supplier_return', ret.id, null);
  res.json({ message: 'تم تحديث الحالة — المورد جاهز لإرجاع المنتج' });
});

// ═══ POST /api/supplier-returns/:id/receive — استلام المنتج راجع من المورد + فحص ═══
// (سواء رجع مُصلَّح، أو المورد بيرجّعه عشان نقرر التسوية النهائية)
router.post('/:id/receive', authorize('admin','manager','warehouse'), async (req, res) => {
  const { inspection_notes } = req.body;
  const ret = await get(`SELECT * FROM supplier_returns WHERE id=?`, [req.params.id]);
  if (!ret) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (!['picked_up','under_repair','ready_for_return'].includes(ret.status))
    return res.status(400).json({ error: 'لا يوجد شيء لاستلامه في هذه المرحلة' });

  await run(`UPDATE supplier_returns SET status='returned_to_warehouse', actual_return_date=date('now'),
    notes = CASE WHEN ? IS NOT NULL THEN COALESCE(notes,'') || E'\\n[فحص]: ' || ? ELSE notes END,
    updated_at=datetime('now') WHERE id=?`,
    [inspection_notes || null, inspection_notes || null, ret.id]);

  await logAction(req.user.id, 'received_for_inspection', 'supplier_return', ret.id, { inspection_notes });
  const updated = await get(`${DETAIL_JOIN} WHERE sr.id=?`, [ret.id]);
  eventBus.emit('supplier_return.returned_to_warehouse', { ret: updated, actorName: req.user.full_name });
  res.json({
    message: ret.return_kind === 'repair'
      ? 'تم استلام المنتج المُصلَح — يمكن الآن إغلاق المردود وإعادته لتسليم العميل'
      : 'تم استلام قرار/بديل المورد — يجب الآن اختيار التسوية النهائية (استرداد أو استبدال)',
    return: updated,
  });
});

// ═══ POST /api/supplier-returns/:id/close-repair — إغلاق مردود إصلاح ناجح ═══
// المنتج رجع سليماً من المورد — بيتقفل المردود، ومرتجع العميل المرتبط
// يفضل بانتظار endpoint "تسليم للعميل" الموجود بالفعل في sales-returns.
router.post('/:id/close-repair', authorize('admin','manager'), async (req, res) => {
  const ret = await get(`SELECT * FROM supplier_returns WHERE id=?`, [req.params.id]);
  if (!ret) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (ret.return_kind !== 'repair') return res.status(400).json({ error: 'هذا الإجراء خاص بمردودات الإصلاح فقط' });
  if (ret.status !== 'returned_to_warehouse') return res.status(400).json({ error: 'يجب استلام المنتج من المورد أولاً' });

  await run(`UPDATE supplier_returns SET status='closed', updated_at=datetime('now') WHERE id=?`, [ret.id]);
  await logAction(req.user.id, 'close', 'supplier_return', ret.id, { resolution: 'repaired_ok' });
  const updated = await get(`${DETAIL_JOIN} WHERE sr.id=?`, [ret.id]);
  eventBus.emit('supplier_return.closed', { ret: updated, actorName: req.user.full_name });
  res.json({ message: 'تم إغلاق مردود المورد — الإصلاح تم بنجاح', return: updated });
});

// ═══ POST /api/supplier-returns/:id/resolve — التسوية النهائية لمردود "تالف" ═══
// resolution_type: 'refund' | 'replacement'
router.post('/:id/resolve', authorize('admin','manager'), async (req, res) => {
  const { resolution_type, refund_amount, replacement_unit_cost, location_id } = req.body;
  const ret = await get(`SELECT * FROM supplier_returns WHERE id=?`, [req.params.id]);
  if (!ret) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (ret.return_kind !== 'defective') return res.status(400).json({ error: 'التسوية (استرداد/استبدال) خاصة بالمردودات التالفة فقط' });
  if (!['picked_up','returned_to_warehouse'].includes(ret.status))
    return res.status(400).json({ error: 'يجب أن يكون المورد قد استلم المنتج أو أعاد قراره أولاً' });
  if (!['refund','replacement'].includes(resolution_type))
    return res.status(400).json({ error: 'نوع التسوية يجب أن يكون استرداد أو استبدال' });

  // "اختيار المخزن" — المخزن اللي هيستلم البديل الجديد. افتراضياً نفس مخزن
  // مردود المورد الأصلي، لكن ممكن يكون مخزن مختلف (مثلاً: البديل يتسلّم
  // مباشرة في فرع تاني قريب من المورد بدل ما يترحّل بعدين يدوياً)
  let targetLocationId = ret.location_id;
  if (resolution_type === 'replacement' && location_id) {
    const loc = await get(`SELECT id FROM locations WHERE id=? AND is_active=1`, [location_id]);
    if (!loc) return res.status(400).json({ error: 'المخزن المختار غير صحيح' });
    targetLocationId = location_id;
  }

  const returnItems = await all(`SELECT * FROM supplier_return_items WHERE supplier_return_id=?`, [ret.id]);
  if (!returnItems.length) return res.status(400).json({ error: 'لا توجد أصناف مرتبطة بهذا المردود' });

  await transaction(async () => {
    if (resolution_type === 'refund') {
      const amount = round2(refund_amount ?? returnItems.reduce((s,i) => s + i.quantity * i.unit_cost, 0));

      // ─── Case A/B: حسب أقرب أمر شراء مفتوح للمورد له رصيد متبقٍ ───
      // نفس مبدأ استرداد مرتجعات العملاء بالظبط (خصم من الالتزام المفتوح
      // أولاً)، والفرق فقط بيتحول لرصيد دائن (بدل نقدي فوري) لو مفيش
      // التزام كافٍ نخصم منه — لأن مفيش "دفع نقدي فوري" فعلي بيحصل هنا،
      // القرار احترافي وقابل للتعديل من المحاسب لاحقاً لو الطبيعة الفعلية
      // "استرداد نقدي" وليس رصيد دائن.
      const openPo = await get(`
        SELECT * FROM purchase_orders
        WHERE supplier_id=? AND status NOT IN ('draft','cancelled') AND (total - paid_amount) > 0
        ORDER BY created_at ASC LIMIT 1 FOR UPDATE`, [ret.supplier_id]);

      let refundMethod;
      if (openPo) {
        const outstanding = round2(openPo.total - openPo.paid_amount);
        const deductFromPo = Math.min(outstanding, amount);
        const remainder = round2(amount - deductFromPo);
        if (deductFromPo > 0) {
          await run(`UPDATE purchase_orders SET total = total - ?, updated_at=datetime('now') WHERE id=?`,
            [deductFromPo, openPo.id]);
        }
        if (remainder > 0) {
          await run(`UPDATE suppliers SET store_credit_balance = store_credit_balance + ?, updated_at=datetime('now') WHERE id=?`,
            [remainder, ret.supplier_id]);
        }
        refundMethod = remainder > 0 && deductFromPo > 0 ? 'cash' : (deductFromPo > 0 ? 'cash' : 'supplier_credit');
      } else {
        await run(`UPDATE suppliers SET store_credit_balance = store_credit_balance + ?, updated_at=datetime('now') WHERE id=?`,
          [amount, ret.supplier_id]);
        refundMethod = 'supplier_credit';
      }

      await run(`UPDATE supplier_returns SET status='closed', resolution_type='refund',
        refund_amount=?, refund_method=?, updated_at=datetime('now') WHERE id=?`,
        [amount, refundMethod, ret.id]);

    } else {
      // ─── استبدال: قطعة جديدة بنفس الكمية تدخل المخزون بهوية تتبّع جديدة ───
      // لا يوجد أثر مالي — القطعة التالفة خرجت (مسجلة أصلاً كـ "غير متاحة
      // للبيع" طول الوقت لأنها لم تُعد للمخزون عند موافقة مرتجع العميل).
      let lastLotId = null;
      for (const item of returnItems) {
        lastLotId = await createReplacementLot({
          productId: item.product_id, locationId: targetLocationId, supplierId: ret.supplier_id,
          quantity: item.quantity, unitCost: replacement_unit_cost ?? item.unit_cost,
          notes: `استبدال — مردود مورد ${ret.return_number}`,
        });

        const inv = await get(`SELECT * FROM inventory WHERE product_id=? AND location_id=? FOR UPDATE`,
          [item.product_id, targetLocationId]);
        const before = inv?.quantity || 0;
        const after  = before + item.quantity;
        if (inv) {
          await run(`UPDATE inventory SET quantity=?, updated_at=datetime('now') WHERE product_id=? AND location_id=?`,
            [after, item.product_id, targetLocationId]);
        } else {
          await insert(`INSERT INTO inventory (product_id,location_id,quantity) VALUES (?,?,?)`,
            [item.product_id, targetLocationId, after]);
        }
        await insert(`INSERT INTO stock_movements
          (product_id,location_id,movement_type,quantity,quantity_before,quantity_after,reference_type,reference_id,notes,user_id)
          VALUES (?,?,'in',?,?,?,'supplier_return_replacement',?,?,?)`,
          [item.product_id, targetLocationId, item.quantity, before, after, ret.id,
           `بديل من المورد — مردود ${ret.return_number}`, req.user.id]);
      }
      await run(`UPDATE supplier_returns SET status='closed', resolution_type='replacement',
        replacement_lot_id=?, updated_at=datetime('now') WHERE id=?`, [lastLotId, ret.id]);
    }
  });

  await logAction(req.user.id, 'resolve', 'supplier_return', ret.id, { resolution_type, refund_amount });
  const updated = await get(`${DETAIL_JOIN} WHERE sr.id=?`, [ret.id]);
  eventBus.emit('supplier_return.resolved', { ret: updated, actorName: req.user.full_name });
  res.json({ message: resolution_type === 'refund' ? 'تم تسجيل الاسترداد من المورد وإغلاق المردود' : 'تم تسجيل البديل الوارد من المورد وإغلاق المردود', return: updated });
});

// ═══ PUT /api/supplier-returns/:id/refuse — المورد رفض استلام المنتج ═══
router.put('/:id/refuse', authorize('admin','manager'), async (req, res) => {
  const { notes } = req.body;
  const ret = await get(`SELECT * FROM supplier_returns WHERE id=?`, [req.params.id]);
  if (!ret) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (['closed','cancelled'].includes(ret.status)) return res.status(400).json({ error: 'لا يمكن تعديل مردود مغلق أو ملغي' });

  await run(`UPDATE supplier_returns SET status='refused', notes=COALESCE(?,notes), updated_at=datetime('now') WHERE id=?`,
    [notes || null, ret.id]);
  await logAction(req.user.id, 'refused', 'supplier_return', ret.id, { notes });
  res.json({ message: 'تم تسجيل رفض المورد — يحتاج مراجعة يدوية/تصعيد' });
});

// ═══ PUT /api/supplier-returns/:id/lost — المنتج مفقود أثناء النقل ═══
router.put('/:id/lost', authorize('admin','manager'), async (req, res) => {
  const { notes } = req.body;
  const ret = await get(`SELECT * FROM supplier_returns WHERE id=?`, [req.params.id]);
  if (!ret) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (['closed','cancelled'].includes(ret.status)) return res.status(400).json({ error: 'لا يمكن تعديل مردود مغلق أو ملغي' });

  await run(`UPDATE supplier_returns SET status='lost', notes=COALESCE(?,notes), updated_at=datetime('now') WHERE id=?`,
    [notes || null, ret.id]);
  await logAction(req.user.id, 'marked_lost', 'supplier_return', ret.id, { notes });
  res.json({ message: 'تم تسجيل المنتج كمفقود — يحتاج قرار كتابة خسارة يدوي' });
});

// ═══ PUT /api/supplier-returns/:id/cancel ═══
router.put('/:id/cancel', authorize('admin','manager'), async (req, res) => {
  const { reason } = req.body;
  const ret = await get(`SELECT * FROM supplier_returns WHERE id=?`, [req.params.id]);
  if (!ret) return res.status(404).json({ error: 'مردود المورد غير موجود' });
  if (['closed'].includes(ret.status)) return res.status(400).json({ error: 'لا يمكن إلغاء مردود مغلق بالفعل' });

  await run(`UPDATE supplier_returns SET status='cancelled', notes=COALESCE(?,notes), updated_at=datetime('now') WHERE id=?`,
    [reason || null, ret.id]);
  await logAction(req.user.id, 'cancel', 'supplier_return', ret.id, { reason });
  res.json({ message: 'تم إلغاء مردود المورد' });
});

// ═══════════════════════════════════════════════════════
//  التقارير (Reporting)
// ═══════════════════════════════════════════════════════

// GET /api/supplier-returns/reports/summary — نظرة عامة + مؤشرات أداء
router.get('/reports/summary', async (req, res) => {
  const byStatus = await all(`SELECT status, COUNT(*) as c FROM supplier_returns GROUP BY status`);
  const byKind   = await all(`SELECT return_kind, COUNT(*) as c FROM supplier_returns GROUP BY return_kind`);
  const outstanding = await get(`
    SELECT COUNT(*) as c FROM supplier_returns WHERE status NOT IN ('closed','cancelled','refused','lost')`);
  const overdueRepairs = await all(`
    SELECT sr.*, s.name as supplier_name FROM supplier_returns sr JOIN suppliers s ON sr.supplier_id=s.id
    WHERE sr.expected_return_date IS NOT NULL AND sr.expected_return_date < date('now')
      AND sr.status NOT IN ('closed','cancelled','refused','lost')
    ORDER BY sr.expected_return_date ASC`);
  const financial = await get(`
    SELECT COALESCE(SUM(CASE WHEN resolution_type='refund' THEN refund_amount ELSE 0 END),0) as total_refunded,
           COUNT(CASE WHEN resolution_type='refund' THEN 1 END) as refund_count,
           COUNT(CASE WHEN resolution_type='replacement' THEN 1 END) as replacement_count
    FROM supplier_returns`);

  res.json({
    by_status: byStatus.map(r => ({ ...r, label: STATUS_LABELS[r.status] })),
    by_kind: byKind,
    outstanding_count: outstanding.c,
    overdue_repairs: overdueRepairs,
    financial_impact: financial,
  });
});

// GET /api/supplier-returns/reports/by-supplier — أداء الموردين
router.get('/reports/by-supplier', async (req, res) => {
  const rows = await all(`
    SELECT s.id as supplier_id, s.name as supplier_name,
      COUNT(sr.id) as total_returns,
      COUNT(CASE WHEN sr.return_kind='defective' THEN 1 END) as defective_count,
      COUNT(CASE WHEN sr.return_kind='repair' THEN 1 END) as repair_count,
      COUNT(CASE WHEN sr.status NOT IN ('closed','cancelled','refused','lost') THEN 1 END) as open_count,
      COALESCE(SUM(CASE WHEN sr.resolution_type='refund' THEN sr.refund_amount ELSE 0 END),0) as total_refunded,
      COALESCE(AVG(CASE WHEN sr.actual_return_date IS NOT NULL AND sr.pickup_date IS NOT NULL
        THEN (sr.actual_return_date::date - sr.pickup_date::date) END), NULL) as avg_repair_days
    FROM supplier_returns sr JOIN suppliers s ON sr.supplier_id=s.id
    GROUP BY s.id, s.name ORDER BY total_returns DESC`);
  res.json({ suppliers: rows });
});

// GET /api/supplier-returns/reports/by-product — الأكثر عرضة للأعطال
router.get('/reports/by-product', async (req, res) => {
  const rows = await all(`
    SELECT p.id as product_id, p.name as product_name, p.sku,
      COUNT(DISTINCT sri.supplier_return_id) as return_count,
      COALESCE(SUM(sri.quantity),0) as total_quantity,
      COUNT(CASE WHEN sri.condition='defective' THEN 1 END) as defective_count,
      COUNT(CASE WHEN sri.condition='needs_repair' THEN 1 END) as repair_count
    FROM supplier_return_items sri JOIN products p ON sri.product_id=p.id
    GROUP BY p.id, p.name, p.sku ORDER BY return_count DESC`);
  res.json({ products: rows });
});

// GET /api/supplier-returns/reports/refund-vs-replacement
router.get('/reports/refund-vs-replacement', async (req, res) => {
  const rows = await all(`
    SELECT resolution_type, COUNT(*) as c,
      COALESCE(SUM(CASE WHEN resolution_type='refund' THEN refund_amount ELSE 0 END),0) as total_amount
    FROM supplier_returns WHERE resolution_type IS NOT NULL GROUP BY resolution_type`);
  res.json({ breakdown: rows });
});

module.exports = router;
