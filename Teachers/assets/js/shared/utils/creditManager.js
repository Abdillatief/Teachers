import { db } from '../../config/firebase.js';
import { 
  collection, 
  doc, 
  getDoc, 
  getDocs, 
  setDoc, 
  addDoc, 
  updateDoc, 
  query, 
  where, 
  orderBy, 
  limit, 
  serverTimestamp 
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { logAuditLog } from './activityLogger.js';
import { sendPushNotification } from './pushService.js';
import { syncStudentOperationalSummary } from '../../features/supervisor/supervisorDomainService.js';

/**
 * =========================================================================
 * SABIL ACADEMY - LESSON CREDIT & PACKAGE SUBSCRIPTION MANAGER
 * =========================================================================
 * Manages package subscriptions, lesson credit deductions (including negative 
 * credit/debt handling), auto-debt settlement on renewal, audit logs, 
 * real-time low/negative balance alerts, and ledger synchronization.
 */

/**
 * Fetch the current active or most relevant package for a student
 * @param {string} studentId 
 * @returns {Promise<Object|null>}
 */
export async function getStudentActivePackage(studentId) {
  if (!studentId) return null;
  try {
    const q = query(
      collection(db, "studentPackages"),
      where("studentId", "==", studentId)
    );
    const snap = await getDocs(q);
    if (!snap.empty) {
      const packages = [];
      snap.forEach(docSnap => packages.push({ id: docSnap.id, ...docSnap.data() }));

      // 1. Prefer package with status "active" and remainingLessons > 0
      const activePositive = packages.find(p => p.status === "active" && (p.remainingLessons || 0) > 0);
      if (activePositive) return activePositive;

      // 2. Otherwise active package (even if remaining <= 0 or in overdraft).
      // لا نستخدم باقة مؤرشفة/منتهية كاحتياطي؛ غياب النشط يعني غياب باقة صالحة.
      const anyActive = packages.find(p => p.status === "active");
      return anyActive || null;
    }
  } catch (err) {
    console.error("Error fetching active package for student:", studentId, err);
  }
  return null;
}

function packageRecencyTime(pkg) {
  return (pkg?.updatedAt?.seconds || pkg?.createdAt?.seconds || 0);
}

/**
 * الباقة السارية على الطالب: النشطة أولاً، وإلا آخر باقة غير مؤرشفة
 * (منتهية 0 أو في العجز < 0). الباقة المؤرشفة لا تُستخدم أبدًا لأنها لعهد سابق.
 */
function pickCurrentPackage(packages) {
  if (!Array.isArray(packages) || packages.length === 0) return null;
  const sorted = [...packages].sort((a, b) => packageRecencyTime(b) - packageRecencyTime(a));
  const active = sorted.find(p => p.status === 'active');
  if (active) return active;
  const current = sorted.filter(p => p.status !== 'archived');
  return current[0] || null;
}

/**
 * يجلب الباقة التي يجب أن تُخصم منها الحصة (حتى لو نفد رصيدها أو أصبح سالبًا)،
 * فلا تتوقف الحصص عن الخصم بمجرد وصول الرصيد إلى 0.
 * @param {string} studentId
 */
export async function getStudentCurrentPackage(studentId) {
  if (!studentId) return null;
  try {
    const q = query(
      collection(db, "studentPackages"),
      where("studentId", "==", studentId)
    );
    const snap = await getDocs(q);
    const packages = [];
    snap.forEach(docSnap => packages.push({ id: docSnap.id, ...docSnap.data() }));
    return pickCurrentPackage(packages);
  } catch (err) {
    console.error("Error fetching current package for student:", studentId, err);
  }
  return null;
}

/**
 * Deduct 1 credit from student's active package upon completed session or unexcused absence.
 * Supports negative credit overdraft (e.g. 0 -> -1 -> -2), never blocks session recording,
 * automatically updates financial/subscription states and triggers real-time alerts.
 * 
 * @param {Object} params
 * @param {string} params.sessionId
 * @param {string} params.studentId
 * @param {string} params.studentName
 * @param {string} [params.teacherId]
 * @param {string} [params.teacherName]
 * @param {string} params.status - 'completed' | 'student_absent'
 * @param {string} [params.absenceType] - 'unexcused' | 'excused'
 * @param {Object} [params.actor] - { uid, name }
 * @returns {Promise<Object>}
 */
export async function deductSessionCredit({
  sessionId,
  studentId,
  studentName,
  teacherId = '',
  teacherName = '',
  status,
  absenceType = '',
  actor = { uid: 'system', name: 'النظام' }
}) {
  if (!studentId) return { success: false, reason: 'missing_student_id' };

  // Only deduct credit for completed sessions, compensatory makeup lessons, or unexcused student absence
  const shouldDeduct = status === "completed" || status === "compensatory" || (status === "student_absent" && absenceType === "unexcused");
  if (!shouldDeduct) {
    return { success: true, deducted: false, message: 'no_deduction_needed' };
  }

  const effectiveTeacherId = teacherId || actor.uid || 'system';
  const effectiveTeacherName = teacherName || actor.name || 'المعلم';

  try {
    // الباقة الحالية حتى لو كانت منتهية/سالبة، وإلا تُكتب الحصة كدين على مستند الطالب فقط
    let activePkg = await getStudentCurrentPackage(studentId);
    let packageId = activePkg ? activePkg.id : null;
    let packageName = activePkg ? activePkg.packageName : 'باقة عامة';

    // Fetch current remaining lessons from package or student document
    let previousCredits = 0;
    let totalLessons = activePkg ? (parseInt(activePkg.totalLessons) || 0) : 0;
    let currentUsed = activePkg ? (parseInt(activePkg.usedLessons) || 0) : 0;

    if (activePkg && activePkg.remainingLessons !== undefined) {
      previousCredits = parseInt(activePkg.remainingLessons) || 0;
    } else {
      const sSnap = await getDoc(doc(db, "students", studentId));
      if (sSnap.exists()) {
        previousCredits = parseInt(sSnap.data().remainingLessons) || 0;
      }
    }

    // CRITICAL: Calculate new remaining credits allowing negative values (0 -> -1 -> -2)
    const newRemainingCredits = previousCredits - 1;
    const newUsedLessons = currentUsed + 1;
    const isOverdraft = newRemainingCredits < 0;
    const isExhausted = newRemainingCredits <= 0;
    // باقة بانتظار السداد تبقى كما هي طالما فيها رصيد؛ حالتها المالية من اختصاص الإدارة
    const nextPackageStatus = isOverdraft
      ? "overdraft"
      : (newRemainingCredits === 0
        ? "expired"
        : (activePkg?.status === "pending_payment" ? "pending_payment" : "active"));

    // 1. Update Package in Firestore if exists
    if (activePkg) {
      const pkgRef = doc(db, "studentPackages", activePkg.id);
      await updateDoc(pkgRef, {
        usedLessons: newUsedLessons,
        remainingLessons: newRemainingCredits,
        status: nextPackageStatus,
        updatedAt: serverTimestamp()
      });
    }

    // 2. Record detailed entry in lessonCreditsLogs
    const logRef = doc(collection(db, "lessonCreditsLogs"));
    let reasonText = '';
    if (isOverdraft) {
      reasonText = `خصم حصة بعد نفاد الرصيد (تسجيل دين حصص: الرصيد الآن ${newRemainingCredits})`;
    } else if (newRemainingCredits === 0) {
      reasonText = `خصم الحصة الأخيرة ونفاد رصيد الباقة بالكامل (0 متبقي)`;
    } else if (status === "compensatory") {
      reasonText = `خصم رصيد لحضور حصة تعويضية (${sessionId || 'حصة'})`;
    } else {
      reasonText = status === "completed" 
        ? `خصم رصيد لحضور حصة مكتملة (${sessionId || 'حصة'})`
        : `خصم رصيد لغياب غير مبرر للطالب (${sessionId || 'حصة'})`;
    }

    await setDoc(logRef, {
      id: logRef.id,
      studentId,
      studentName: studentName || 'طالب',
      packageId: packageId || '',
      packageName: packageName,
      sessionId: sessionId || '',
      teacherId: effectiveTeacherId,
      teacherName: effectiveTeacherName,
      changeAmount: -1,
      previousCredits: previousCredits,
      newCredits: newRemainingCredits,
      actionType: isOverdraft ? 'overdraft_session_deduction' : 'session_deduction',
      action: isOverdraft ? 'overdraft_session_deduction' : 'session_deduction',
      reason: reasonText,
      description: reasonText,
      isOverdraft: isOverdraft,
      performedBy: actor.uid || 'system',
      performedByName: actor.name || 'النظام',
      timestamp: serverTimestamp(),
      createdAt: serverTimestamp()
    });

    // 3. Record Audit Log if balance became exhausted (0) or negative (< 0)
    if (isExhausted) {
      await logAuditLog({
        actionType: isOverdraft ? "STUDENT_CREDIT_OVERDRAFT" : "STUDENT_CREDIT_EXHAUSTED",
        targetCollection: "students",
        targetId: studentId,
        studentId,
        studentName,
        teacherId: effectiveTeacherId,
        teacherName: effectiveTeacherName,
        sessionId: sessionId || '',
        previousCredits,
        newCredits: newRemainingCredits,
        debtLessons: isOverdraft ? Math.abs(newRemainingCredits) : 0,
        adminId: actor.uid || 'system',
        adminName: actor.name || 'النظام',
        reason: isOverdraft 
          ? `تسجيل حصة بعد انتهاء الرصيد وتجاوز الباقة (الرصيد: ${newRemainingCredits} حصة)`
          : `انتهاء رصيد حصص الطالب بالكامل (0 متبقي)`
      });
    }

    // 4. Update student document with updated counters & financial status
    try {
      const studentDocRef = doc(db, "students", studentId);
      const studentSnap = await getDoc(studentDocRef);
      if (studentSnap.exists()) {
        const sData = studentSnap.data();
        const currentCount = parseInt(sData.sessionsCount || 0);

        const updatePayload = {
          sessionsCount: currentCount + 1,
          remainingLessons: newRemainingCredits,
          usedLessons: (parseInt(sData.usedLessons) || 0) + 1,
          subscriptionStatus: isOverdraft ? 'overdraft' : (newRemainingCredits === 0 ? 'expired' : 'active'),
          paymentStatus: isExhausted ? 'unpaid' : (sData.paymentStatus || 'paid'),
          paymentStatusReason: isOverdraft 
            ? `عجز رصيد الحصص (${Math.abs(newRemainingCredits)} حصة مستهلكة بدون تجديد)`
            : (newRemainingCredits === 0 ? 'انتهاء رصيد الحصص بالكامل' : ''),
          lastSessionDate: new Date().toISOString().split('T')[0],
          updatedAt: serverTimestamp()
        };

        await updateDoc(studentDocRef, updatePayload);
      }
    } catch (e) {
      console.warn("Could not update student doc cached count:", e);
    }

    // 5. Sync student consolidated balance
    await syncStudentBalance(studentId);
    await syncStudentOperationalSummary(studentId);

    // 6. Trigger real-time notifications for Admin & Teacher when 0 or negative
    await handleCreditNotifications({
      studentId,
      studentName: studentName || 'طالب',
      teacherId: effectiveTeacherId,
      teacherName: effectiveTeacherName,
      remainingLessons: newRemainingCredits
    });

    return {
      success: true,
      deducted: true,
      remainingCredits: newRemainingCredits,
      isOverdraft,
      packageId
    };
  } catch (err) {
    console.error("Error in deductSessionCredit:", err);
    return { success: false, error: err.message };
  }
}

/**
 * Reverses a previously deducted credit (e.g. when session is deleted, cancelled, or excused)
 * @param {Object} params
 * @param {string} params.sessionId
 * @param {string} params.studentId
 * @param {string} [params.studentName]
 * @param {string} [params.reason]
 * @param {Object} [params.actor]
 */
export async function reverseSessionCredit({
  sessionId,
  studentId,
  studentName = '',
  reason = 'إلغاء أو تعديل الحصة',
  actor = { uid: 'system', name: 'النظام' }
}) {
  if (!studentId || !sessionId) return { success: false };

  try {
    // Check if there was a deduction log for this session
    const qLog = query(
      collection(db, "lessonCreditsLogs"),
      where("sessionId", "==", sessionId)
    );
    const logSnap = await getDocs(qLog);
    if (logSnap.empty) {
      return { success: true, reversed: false, message: 'no_prior_deduction' };
    }

    const sessionLogs = logSnap.docs.map(d => d.data());
    // منع العكس المزدوج لنفس الحصة (استرداد سابق مسجل في السجل)
    const alreadyReversed = sessionLogs.some(l =>
      ['session_reversal', 'credit_reversal', 'reverse_session_credit'].includes(l.actionType || l.action)
      || (parseFloat(l.changeAmount) > 0)
    );
    if (alreadyReversed) {
      return { success: true, reversed: false, message: 'already_reversed' };
    }

    const deductionLog = sessionLogs.find(l =>
      l.actionType === 'session_deduction' || l.actionType === 'overdraft_session_deduction'
      || (parseFloat(l.changeAmount) < 0)
    ) || sessionLogs[0];

    // طبّق الاسترداد على الباقة الحالية (حتى لو منتهية/سالبة)، وإلا على باقة السجل القديمة
    const activePkg = await getStudentCurrentPackage(studentId);
    const packageId = activePkg?.id || deductionLog?.packageId || '';

    let previousCredits = 0;
    let newCredits = 0;

    if (packageId) {
      const pkgRef = doc(db, "studentPackages", packageId);
      const pkgSnap = await getDoc(pkgRef);
      if (pkgSnap.exists()) {
        const pkgData = pkgSnap.data();
        previousCredits = parseInt(pkgData.remainingLessons) || 0;
        const used = Math.max(0, (parseInt(pkgData.usedLessons) || 1) - 1);
        newCredits = previousCredits + 1;

        await updateDoc(pkgRef, {
          usedLessons: used,
          remainingLessons: newCredits,
          status: newCredits < 0 ? "overdraft" : (newCredits === 0 ? "expired" : "active"),
          updatedAt: serverTimestamp()
        });
      }
    } else {
      const sRef = doc(db, "students", studentId);
      const sSnap = await getDoc(sRef);
      if (sSnap.exists()) {
        previousCredits = parseInt(sSnap.data().remainingLessons) || 0;
        newCredits = previousCredits + 1;
      }
    }

    // Add reversal log
    const revLogRef = doc(collection(db, "lessonCreditsLogs"));
    await setDoc(revLogRef, {
      id: revLogRef.id,
      studentId,
      studentName: studentName || deductionLog.studentName || 'طالب',
      packageId: packageId || '',
      packageName: activePkg?.packageName || deductionLog.packageName || '',
      sessionId: sessionId,
      changeAmount: 1,
      previousCredits,
      newCredits,
      actionType: 'session_reversal',
      action: 'session_reversal',
      reason: `استرداد رصيد حصة: ${reason}`,
      description: `استرداد رصيد حصة: ${reason}`,
      performedBy: actor.uid || 'system',
      performedByName: actor.name || 'النظام',
      timestamp: serverTimestamp(),
      createdAt: serverTimestamp()
    });

    // Update student doc
    try {
      const studentDocRef = doc(db, "students", studentId);
      const sSnap = await getDoc(studentDocRef);
      if (sSnap.exists()) {
        const sData = sSnap.data();
        const currentCount = Math.max(0, parseInt(sData.sessionsCount || 1) - 1);
        const isExhausted = newCredits <= 0;

        await updateDoc(studentDocRef, {
          sessionsCount: currentCount,
          remainingLessons: newCredits,
          usedLessons: Math.max(0, (parseInt(sData.usedLessons) || 1) - 1),
          subscriptionStatus: newCredits < 0 ? 'overdraft' : (newCredits === 0 ? 'expired' : 'active'),
          paymentStatus: isExhausted ? 'unpaid' : 'paid',
          paymentStatusReason: newCredits < 0 
            ? `عجز رصيد الحصص (${Math.abs(newCredits)} حصة مستهلكة بدون تجديد)`
            : (newCredits === 0 ? 'انتهاء رصيد الحصص بالكامل' : ''),
          updatedAt: serverTimestamp()
        });
      }
    } catch (e) {
      console.warn("Could not update student doc on reversal:", e);
    }

    await syncStudentBalance(studentId);
    await syncStudentOperationalSummary(studentId);

    return { success: true, reversed: true, newCredits };
  } catch (err) {
    console.error("Error in reverseSessionCredit:", err);
    return { success: false, error: err.message };
  }
}

/**
 * Assigns a new package to a student or renews their existing package with full archival and synchronized payment.
 * - Archives any previous active/expired packages (status: 'archived', preserves history, endDate, etc.)
 * - Creates new active package (status: 'active', remainingLessons: totalLessons - settledDebt)
 * - Synchronizes with payments system atomically (creates payment record if payment details provided)
 * - Records charge and payment entries in studentLedger
 * - Logs actionType: 'package_renewal' in lessonCreditsLogs if student already had a package
 * - Handles Auto-Debt Settlement (تسوية دين الحصص) if student had negative credits
 * 
 * @param {Object} params
 * @param {string} params.studentId
 * @param {string} [params.studentName]
 * @param {string} [params.packageId]
 * @param {string} [params.packageName]
 * @param {number|string} params.totalLessons
 * @param {number|string} [params.lessonDuration]
 * @param {number|string} [params.price]
 * @param {number|string} [params.discount]
 * @param {string} [params.startDate]
 * @param {string} [params.expiryDate]
 * @param {string} [params.notes]
 * @param {Object} [params.payment] - Optional payment data { amount, method, notes, date, teacherName, allowPartialActivation }
 * @param {Object} [params.actor] - { uid, name }
 */
export async function assignPackageToStudent({
  studentId,
  studentName,
  packageId = '',
  packageName,
  totalLessons,
  lessonDuration = 30,
  price = 0,
  discount = 0,
  startDate = '',
  expiryDate = '',
  notes = '',
  payment = null,
  actor = { uid: 'admin', name: 'الإدارة' }
}) {
  if (!studentId || !totalLessons) {
    throw new Error("بيانات الطالب وعدد الحصص مطلوبة.");
  }

  const numLessons = parseInt(totalLessons, 10);
  const numPrice = parseFloat(price) || 0;
  const numDiscount = parseFloat(discount) || 0;
  const totalAmount = Math.max(0, numPrice - numDiscount);
  const start = startDate || new Date().toISOString().split('T')[0];

  // Default expiry: 90 days if not provided
  let exp = expiryDate;
  if (!exp) {
    const expDate = new Date();
    expDate.setDate(expDate.getDate() + 90);
    exp = expDate.toISOString().split('T')[0];
  }

  // 1. Fetch all existing packages for this student to determine renewal & archive previous
  let existingPackages = [];
  try {
    const qExisting = query(
      collection(db, "studentPackages"),
      where("studentId", "==", studentId)
    );
    const existingSnap = await getDocs(qExisting);
    existingSnap.forEach(d => existingPackages.push({ id: d.id, ...d.data() }));
  } catch (e) {
    console.warn("Could not query existing student packages:", e);
  }

  // Sort existing by createdAt desc
  existingPackages.sort((a, b) => {
    const tA = a.createdAt?.seconds || 0;
    const tB = b.createdAt?.seconds || 0;
    return tB - tA;
  });

  const previousActiveOrLatest = existingPackages.find(p => p.status === 'active') || existingPackages[0] || null;
  const isRenewal = existingPackages.length > 0;
  const renewalCount = existingPackages.length + 1;
  const renewalTransactionId = `rnw_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

  // Step 1: Archive any previous active or unarchived packages (حفظ الباقة القديمة في الأرشيف)
  const nowStr = new Date().toISOString().split('T')[0];
  for (const pkg of existingPackages) {
    if (pkg.status !== 'archived') {
      try {
        const pkgRef = doc(db, "studentPackages", pkg.id);
        await updateDoc(pkgRef, {
          status: 'archived',
          endDate: pkg.endDate || pkg.expiryDate || nowStr,
          archivedAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
      } catch (archErr) {
        console.warn(`Could not archive previous package ${pkg.id}:`, archErr);
      }
    }
  }

  // 2. Check if student has an existing debt (negative remaining credits) and get student info
  let currentDebt = 0;
  let currentStudentRemaining = 0;
  let studentDocData = null;
  try {
    const sDoc = await getDoc(doc(db, "students", studentId));
    if (sDoc.exists()) {
      studentDocData = sDoc.data();
      currentStudentRemaining = parseInt(studentDocData.remainingLessons) || 0;
      if (currentStudentRemaining < 0) {
        currentDebt = Math.abs(currentStudentRemaining);
      }
    }
  } catch (err) {
    console.warn("Could not read student debt:", err);
  }

  // Calculate settlement
  const settledDebt = Math.min(numLessons, currentDebt);
  const finalRemainingLessons = numLessons - settledDebt;
  const initialUsedLessons = settledDebt;

  // 3. Payment details calculation & partial activation rule
  const paidAmount = payment && payment.amount !== undefined ? (parseFloat(payment.amount) || 0) : 0;
  const hasPayment = payment && paidAmount > 0;
  const allowPartialActivation = payment?.allowPartialActivation !== false; // Default true
  
  const totalPaid = paidAmount;
  const remainingAmount = Math.max(0, totalAmount - totalPaid);
  
  let paymentStatus = 'unpaid';
  if (totalAmount === 0 || totalPaid >= totalAmount) {
    paymentStatus = 'paid';
  } else if (totalPaid > 0) {
    paymentStatus = 'partially_paid';
  }

  // Status of the package (allow partial activation by default or hold if disallowed)
  let packageStatus = 'active';
  if (totalPaid < totalAmount && totalPaid > 0 && !allowPartialActivation) {
    packageStatus = 'pending_payment';
  }

  // Step 2: Create new package document with status: 'active'
  const pkgDocRef = doc(collection(db, "studentPackages"));
  const packagePayload = {
    id: pkgDocRef.id,
    studentId,
    studentName: studentName || studentDocData?.name || 'طالب',
    packageId: packageId || '',
    packageName: packageName || `باقة ${numLessons} حصة`,
    totalLessons: numLessons,
    usedLessons: initialUsedLessons,
    remainingLessons: finalRemainingLessons,
    settledPreviousDebt: settledDebt,
    lessonDuration: parseInt(lessonDuration, 10) || 30,
    price: numPrice,
    discount: numDiscount,
    totalAmount,
    totalPaid,
    remainingAmount,
    paymentStatus,
    renewalTransactionId,
    startDate: start,
    endDate: exp,
    expiryDate: exp,
    status: packageStatus,
    renewalCount: renewalCount,
    previousPackageId: previousActiveOrLatest?.id || null,
    previousPackageName: previousActiveOrLatest?.packageName || null,
    lastPaymentDate: hasPayment ? (payment.date || start) : null,
    lastPaymentAmount: hasPayment ? paidAmount : 0,
    lastPaymentMethod: hasPayment ? (payment.method || 'فودافون كاش (Vodafone Cash)') : null,
    lastReceiptId: null,
    notes: notes || '',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp()
  };

  // Step 3: Atomic payment recording in 'payments' if payment provided
  let createdPayment = null;
  if (hasPayment) {
    const payRef = doc(collection(db, "payments"));
    const teacherName = payment.teacherName || studentDocData?.teacherName || '';
    const paymentMethod = payment.method || 'فودافون كاش (Vodafone Cash)';
    const payMonth = (payment.date || start).substring(0, 7);

    const paymentDocData = {
      id: payRef.id,
      studentId,
      studentName: packagePayload.studentName,
      teacherName: teacherName,
      packageId: pkgDocRef.id,
      packageName: packagePayload.packageName,
      subscriptionId: payment.subscriptionId || '',
      renewalTransactionId,
      amount: paidAmount,
      month: payMonth,
      paymentStatus: paymentStatus === 'paid' ? 'paid' : 'partially_paid',
      paymentMethod: paymentMethod,
      method: paymentMethod,
      notes: payment.notes || (isRenewal ? `سداد وتجديد ${packagePayload.packageName}` : `سداد باقة ${packagePayload.packageName}`),
      paymentDate: payment.date || start,
      date: payment.date || start,
      adminName: actor.name || 'الإدارة',
      createdBy: actor.name || 'الإدارة',
      createdAt: serverTimestamp()
    };

    await setDoc(payRef, paymentDocData);
    packagePayload.lastReceiptId = payRef.id;
    createdPayment = paymentDocData;
  }

  // Save package document
  await setDoc(pkgDocRef, packagePayload);

  // 4. Record in lessonCreditsLogs (سجل التجديد أو الشراء)
  if (isRenewal) {
    const logRenewalRef = doc(collection(db, "lessonCreditsLogs"));
    await setDoc(logRenewalRef, {
      id: logRenewalRef.id,
      studentId,
      studentName: packagePayload.studentName,
      packageId: pkgDocRef.id,
      packageName: packagePayload.packageName,
      oldPackageId: previousActiveOrLatest?.id || '',
      oldPackageName: previousActiveOrLatest?.packageName || 'الباقة السابقة',
      newPackageId: pkgDocRef.id,
      newPackageName: packagePayload.packageName,
      renewalCount: renewalCount,
      renewalTransactionId,
      renewalDate: start,
      sessionId: '',
      changeAmount: numLessons,
      previousCredits: currentStudentRemaining,
      newCredits: currentStudentRemaining + numLessons,
      actionType: 'package_renewal',
      action: 'package_renewal',
      reason: `تجديد باقة الدارس (${previousActiveOrLatest?.packageName || 'الباقة السابقة'} ➔ ${packagePayload.packageName} - ${numLessons} حصة)`,
      description: `تجديد باقة الدارس (${previousActiveOrLatest?.packageName || 'الباقة السابقة'} ➔ ${packagePayload.packageName} - ${numLessons} حصة)`,
      performedBy: actor.uid || 'admin',
      performedByName: actor.name || 'الإدارة',
      timestamp: serverTimestamp(),
      createdAt: serverTimestamp()
    });
  } else {
    const logPurchaseRef = doc(collection(db, "lessonCreditsLogs"));
    await setDoc(logPurchaseRef, {
      id: logPurchaseRef.id,
      studentId,
      studentName: packagePayload.studentName,
      packageId: pkgDocRef.id,
      packageName: packagePayload.packageName,
      renewalTransactionId,
      sessionId: '',
      changeAmount: numLessons,
      previousCredits: currentStudentRemaining,
      newCredits: currentStudentRemaining + numLessons,
      actionType: 'package_purchase',
      action: 'package_purchase',
      reason: `شراء وتفعيل باقة جديدة (${packagePayload.packageName} - ${numLessons} حصة)`,
      description: `شراء وتفعيل باقة جديدة (${packagePayload.packageName} - ${numLessons} حصة)`,
      performedBy: actor.uid || 'admin',
      performedByName: actor.name || 'الإدارة',
      timestamp: serverTimestamp(),
      createdAt: serverTimestamp()
    });
  }

  // 5. Record Auto-Debt Settlement Log if student had negative balance
  if (settledDebt > 0) {
    const debtLogRef = doc(collection(db, "lessonCreditsLogs"));
    await setDoc(debtLogRef, {
      id: debtLogRef.id,
      studentId,
      studentName: packagePayload.studentName,
      packageId: pkgDocRef.id,
      packageName: packagePayload.packageName,
      sessionId: '',
      changeAmount: -settledDebt,
      amount: settledDebt,
      previousCredits: numLessons,
      newCredits: finalRemainingLessons,
      debtSettled: settledDebt,
      actionType: 'deduct_previous_debt',
      action: 'deduct_previous_debt',
      reason: `خصم الحصص المستهلكة قبل التجديد (تسوية دين ${settledDebt} حصص مستهلكة)`,
      description: `خصم الحصص المستهلكة قبل التجديد (تسوية دين ${settledDebt} حصص مستهلكة)`,
      performedBy: actor.uid || 'admin',
      performedByName: actor.name || 'الإدارة',
      timestamp: serverTimestamp(),
      createdAt: serverTimestamp()
    });

    // Record in auditLogs
    await logAuditLog({
      actionType: "SETTLE_STUDENT_CREDIT_DEBT",
      targetCollection: "studentPackages",
      targetId: pkgDocRef.id,
      studentId,
      studentName: packagePayload.studentName,
      oldValue: { previousDebt: currentDebt, remainingCredits: currentStudentRemaining },
      newValue: { newPackageLessons: numLessons, settledDebt, finalRemainingLessons },
      debtLessons: settledDebt,
      adminId: actor.uid || 'admin',
      adminName: actor.name || 'الإدارة',
      reason: `تسوية دين الحصص المستهلكة تلقائياً عند تجديد الباقة (تم خصم ${settledDebt} من ${numLessons} ليصبح الرصيد ${finalRemainingLessons})`
    });
  }

  // 6. Add charge and payment to studentLedger
  // A. Charge entry for total package cost
  const ledgerChargeRef = doc(collection(db, "studentLedger"));
  await setDoc(ledgerChargeRef, {
    id: ledgerChargeRef.id,
    studentId,
    studentName: packagePayload.studentName,
    type: 'charge',
    amount: totalAmount,
    referenceId: pkgDocRef.id,
    packageId: pkgDocRef.id,
    renewalTransactionId,
    description: isRenewal
      ? `رسوم تجديد باقة: ${packagePayload.packageName} (${numLessons} حصة) - دورة #${renewalCount}`
      : `رسوم باقة: ${packagePayload.packageName} (${numLessons} حصة)`,
    paymentMethod: 'invoice',
    date: start,
    createdAt: serverTimestamp()
  });

  // B. Payment entry if paid amount > 0
  if (hasPayment && createdPayment) {
    const ledgerPayRef = doc(collection(db, "studentLedger"));
    await setDoc(ledgerPayRef, {
      id: ledgerPayRef.id,
      studentId,
      studentName: packagePayload.studentName,
      type: 'payment',
      amount: paidAmount,
      referenceId: pkgDocRef.id,
      packageId: pkgDocRef.id,
      paymentId: createdPayment.id,
      renewalTransactionId,
      description: isRenewal
        ? `سداد تجديد باقة: ${packagePayload.packageName} (${payment.method || 'دفعة مالية'})`
        : `سداد باقة: ${packagePayload.packageName} (${payment.method || 'دفعة مالية'})`,
      paymentMethod: payment.method || 'فودافون كاش (Vodafone Cash)',
      date: payment.date || start,
      createdAt: serverTimestamp()
    });
  }

  // 7. Update student profile
  try {
    const studentRef = doc(db, "students", studentId);
    const updateStudentPayload = {
      activePackageId: pkgDocRef.id,
      packageName: packagePayload.packageName,
      totalLessons: numLessons,
      remainingLessons: finalRemainingLessons,
      subscriptionStatus: packageStatus === 'active' ? 'active' : 'pending_payment',
      paymentStatus: paymentStatus,
      paymentStatusReason: paymentStatus === 'paid' ? '' : (paymentStatus === 'partially_paid' ? `متبقي ${remainingAmount} ج.م من ثمن الباقة` : 'بانتظار سداد رسوم الباقة'),
      sessionDuration: parseInt(lessonDuration, 10) || 30,
      updatedAt: serverTimestamp()
    };

    if (hasPayment && createdPayment) {
      updateStudentPayload.lastPaymentDate = payment.date || start;
      updateStudentPayload.lastPaymentAmount = paidAmount;
      updateStudentPayload.lastReceiptId = createdPayment.id;
    }

    await updateDoc(studentRef, updateStudentPayload);
  } catch (e) {
    console.warn("Could not update student main record:", e);
  }

  // 8. Sync financial summary
  await syncStudentBalance(studentId);
  await syncStudentOperationalSummary(studentId);

  // 9. General Audit Log
  await logAuditLog({
    actionType: isRenewal ? "RENEW_STUDENT_PACKAGE" : "ASSIGN_STUDENT_PACKAGE",
    targetCollection: "studentPackages",
    targetId: pkgDocRef.id,
    studentId,
    studentName: packagePayload.studentName,
    adminId: actor.uid,
    adminName: actor.name,
    reason: isRenewal 
      ? `تجديد باقة الطالب (${packagePayload.packageName}) مع توثيق السداد (${paidAmount} ج.م) وأرشفة الباقة السابقة (دورة #${renewalCount})`
      : `إسناد باقة (${packagePayload.packageName}) للطالب مع توثيق السداد (${paidAmount} ج.م)`,
    details: {
      packageName: packagePayload.packageName,
      totalLessons: numLessons,
      settledDebt,
      finalRemainingLessons,
      totalAmount,
      paidAmount,
      remainingAmount,
      paymentStatus,
      isRenewal,
      renewalCount,
      receiptId: createdPayment?.id || null
    }
  });

  return {
    ...packagePayload,
    payment: createdPayment,
    receiptId: createdPayment?.id || null
  };
}

/**
 * Fetches all student packages categorized into active and archived with renewal stats
 * @param {string} studentId
 */
export async function getStudentPackagesArchive(studentId) {
  if (!studentId) return { activePackage: null, archivedPackages: [], allPackages: [] };
  try {
    const q = query(
      collection(db, "studentPackages"),
      where("studentId", "==", studentId)
    );
    const snap = await getDocs(q);
    const allPackages = [];
    snap.forEach(d => allPackages.push({ id: d.id, ...d.data() }));

    allPackages.sort((a, b) => {
      const tA = a.createdAt?.seconds || 0;
      const tB = b.createdAt?.seconds || 0;
      return tB - tA;
    });

    const activePackage = allPackages.find(p => p.status === 'active') || null;
    const archivedPackages = allPackages.filter(p => p.id !== activePackage?.id);

    return {
      activePackage,
      archivedPackages,
      allPackages,
      totalPackages: allPackages.length,
      renewalCount: Math.max(0, allPackages.length - 1)
    };
  } catch (err) {
    console.error("Error fetching packages archive for student:", err);
    return { activePackage: null, archivedPackages: [], allPackages: [], totalPackages: 0, renewalCount: 0 };
  }
}

/**
 * Adjusts student credits manually (positive or negative) by Admin with full audit tracking
 */
export async function adjustStudentCredits({
  studentId,
  studentName,
  packageId = '',
  adjustmentAmount = 0,
  reason = 'تعديل إداري لرصيد الحصص',
  actor = { uid: 'admin', name: 'الإدارة' }
}) {
  const adj = parseInt(adjustmentAmount, 10);
  if (!studentId || isNaN(adj) || adj === 0) {
    throw new Error("يرجى إدخال قيمة صحيحة وموجبة أو سالبة لتعديل الرصيد.");
  }

  let pkg = null;
  if (packageId) {
    const pSnap = await getDoc(doc(db, "studentPackages", packageId));
    if (pSnap.exists()) pkg = { id: pSnap.id, ...pSnap.data() };
  }
  if (!pkg) {
    pkg = await getStudentCurrentPackage(studentId);
  }

  let previousCredits = 0;
  if (pkg && pkg.remainingLessons !== undefined) {
    previousCredits = parseInt(pkg.remainingLessons) || 0;
  } else {
    const sDoc = await getDoc(doc(db, "students", studentId));
    if (sDoc.exists()) previousCredits = parseInt(sDoc.data().remainingLessons) || 0;
  }

  const newCredits = previousCredits + adj;
  const isExhausted = newCredits <= 0;

  if (pkg) {
    const pkgRef = doc(db, "studentPackages", pkg.id);
    const newTotal = (pkg.totalLessons || 0) + (adj > 0 ? adj : 0);
    const newUsed = Math.max(0, newTotal - newCredits);
    await updateDoc(pkgRef, {
      totalLessons: newTotal,
      usedLessons: newUsed,
      remainingLessons: newCredits,
      status: newCredits < 0 ? "overdraft" : (newCredits === 0 ? "expired" : "active"),
      updatedAt: serverTimestamp()
    });
  }

  // Log in lessonCreditsLogs
  const logRef = doc(collection(db, "lessonCreditsLogs"));
  await setDoc(logRef, {
    id: logRef.id,
    studentId,
    studentName: studentName || 'طالب',
    packageId: pkg ? pkg.id : '',
    packageName: pkg ? pkg.packageName : 'تعديل يدوي',
    sessionId: '',
    changeAmount: adj,
    previousCredits,
    newCredits,
    actionType: 'admin_adjustment',
    action: 'admin_adjustment',
    reason: reason || 'تعديل يدوي من الإدارة',
    description: reason || 'تعديل يدوي من الإدارة',
    performedBy: actor.uid,
    performedByName: actor.name,
    timestamp: serverTimestamp(),
    createdAt: serverTimestamp()
  });

  // Update student doc
  try {
    const sRef = doc(db, "students", studentId);
    const studentUpdates = {
      remainingLessons: newCredits,
      subscriptionStatus: newCredits < 0 ? 'overdraft' : (newCredits === 0 ? 'expired' : 'active'),
      paymentStatus: isExhausted ? 'unpaid' : 'paid',
      paymentStatusReason: newCredits < 0
        ? `عجز رصيد الحصص (${Math.abs(newCredits)} حصة)`
        : (newCredits === 0 ? 'انتهاء رصيد الحصص بالكامل' : ''),
      updatedAt: serverTimestamp()
    };
    // التعديل الموجب بيزوّد إجمالي الباقة، فلازم إجمالي مستند الطالب يتحدّث معاه
    if (pkg) {
      const newTotalForStudent = (pkg.totalLessons || 0) + (adj > 0 ? adj : 0);
      studentUpdates.totalLessons = newTotalForStudent;
      studentUpdates.totalPackageLessons = newTotalForStudent;
    }
    await updateDoc(sRef, studentUpdates);
  } catch (e) {
    console.warn("Could not update student doc on manual credit adjustment:", e);
  }

  await syncStudentBalance(studentId);
  await syncStudentOperationalSummary(studentId);

  await logAuditLog({
    actionType: "ADJUST_STUDENT_CREDITS",
    targetCollection: "students",
    targetId: studentId,
    studentId,
    studentName,
    oldValue: { remainingLessons: previousCredits },
    newValue: { remainingLessons: newCredits, adjustment: adj },
    adminId: actor.uid,
    adminName: actor.name,
    reason: `تعديل رصيد الحصص يدوياً (${adj > 0 ? '+' : ''}${adj} حصة) - ${reason}`
  });

  return { previousCredits, newCredits, changeAmount: adj };
}

/**
 * Resolve a trustworthy per-session price from package / academy settings.
 * Returns null when no valid price exists (never invents a default number).
 */
function resolveSessionUnitPrice(pkg, settingsData) {
  const candidates = [
    pkg?.pricePerSession, pkg?.sessionPrice, pkg?.unitPrice,
    settingsData?.pricePerSession, settingsData?.sessionPrice,
    settingsData?.lessonPrice, settingsData?.defaultSessionPrice
  ];
  for (const value of candidates) {
    const price = parseFloat(value);
    if (Number.isFinite(price) && price > 0) return price;
  }
  const total = parseFloat(pkg?.totalAmount);
  const lessons = parseInt(pkg?.totalLessons, 10);
  if (Number.isFinite(total) && total > 0 && Number.isFinite(lessons) && lessons > 0) {
    const derived = total / lessons;
    if (Number.isFinite(derived) && derived > 0) return derived;
  }
  return null;
}

/**
 * Synchronizes and consolidates student financial debit, credit, debt, and credit counts
 * @param {string} studentId 
 */
export async function syncStudentBalance(studentId) {
  if (!studentId) return;

  try {
    // 1. Fetch all packages for student
    const qPackages = query(collection(db, "studentPackages"), where("studentId", "==", studentId));
    const pkgSnap = await getDocs(qPackages);

    let totalDebit = 0;
    let activePackage = null;
    let latestPackage = null;
    let totalLessonsAll = 0;
    let usedLessonsAll = 0;
    let remainingLessonsConsolidated = 0;
    let hasPackages = !pkgSnap.empty;

    const allPkgs = [];
    pkgSnap.forEach(pDoc => {
      const p = { id: pDoc.id, ...pDoc.data() };
      allPkgs.push(p);
      totalDebit += (parseFloat(p.totalAmount) || 0);
      totalLessonsAll += (parseInt(p.totalLessons) || 0);
      usedLessonsAll += (parseInt(p.usedLessons) || 0);
      if (p.status === "active") {
        activePackage = p;
      }
    });

    if (allPkgs.length > 0) {
      allPkgs.sort((a, b) => {
        const tA = a.updatedAt?.seconds || a.createdAt?.seconds || 0;
        const tB = b.updatedAt?.seconds || b.createdAt?.seconds || 0;
        return tB - tA;
      });
      latestPackage = allPkgs[0];
    }

    // الباقة السارية تشمل المنتهية/السائبة الرصيد، لأن الدين يُسجل عليها
    const currentPackage = pickCurrentPackage(allPkgs);

    // Determine current student remaining credits
    if (currentPackage) {
      remainingLessonsConsolidated = parseInt(currentPackage.remainingLessons) || 0;
    } else {
      // Check student doc
      const sSnap = await getDoc(doc(db, "students", studentId));
      if (sSnap.exists()) {
        remainingLessonsConsolidated = parseInt(sSnap.data().remainingLessons) || 0;
      }
    }

    const isOverdraft = remainingLessonsConsolidated < 0;
    const overdraftLessons = isOverdraft ? Math.abs(remainingLessonsConsolidated) : 0;
    const isExhausted = remainingLessonsConsolidated <= 0;

    // 2. Fetch all payments for student
    const qPayments = query(collection(db, "payments"), where("studentId", "==", studentId));
    const paySnap = await getDocs(qPayments);

    let totalPaid = 0;
    paySnap.forEach(payDoc => {
      const p = payDoc.data();
      totalPaid += (parseFloat(p.amount) || 0);
    });

    // Calculate monetary debt: Unpaid package invoices + monetary estimate for overdraft lessons
    const unpaidInvoices = Math.max(0, totalDebit - totalPaid);
    
    // لا نفترض سعراً ثابتاً؛ إن غاب السعر الصحيح نترك القيمة فارغة ونُ علم تحذير
    let pricingSettings = {};
    try {
      const settingsSnap = await getDoc(doc(db, "settings", "academy"));
      if (settingsSnap.exists()) pricingSettings = settingsSnap.data();
    } catch (e) {
      console.warn("Could not read academy pricing settings:", e);
    }
    const unitPrice = resolveSessionUnitPrice(currentPackage || latestPackage, pricingSettings);
    const pricingWarning = unitPrice === null && overdraftLessons > 0;
    if (pricingWarning) {
      console.warn(`No valid session price for student ${studentId}; overdraft debt left unpriced.`);
    }
    const overdraftMonetaryDebt = unitPrice === null ? 0 : overdraftLessons * unitPrice;
    const totalDebt = unpaidInvoices + overdraftMonetaryDebt;

    const displayPackage = currentPackage || latestPackage;

    // 3. Write / update studentBalances/{studentId}
    const balanceRef = doc(db, "studentBalances", studentId);
    const balancePayload = {
      studentId,
      studentName: displayPackage?.studentName || '',
      totalDebit,
      totalPaid,
      outstandingBalance: totalDebt,
      unpaidInvoices,
      overdraftMonetaryDebt,
      overdraftLessons,
      isOverdraft,
      isExhausted,
      unitPrice,
      pricingWarning,
      activePackageId: displayPackage?.id || '',
      activePackageName: displayPackage?.packageName || '',
      remainingLessons: remainingLessonsConsolidated,
      totalLessons: totalLessonsAll,
      usedLessons: usedLessonsAll,
      subscriptionStatus: isOverdraft ? 'overdraft' : (remainingLessonsConsolidated === 0 ? 'expired' : 'active'),
      paymentStatus: (isExhausted || totalDebt > 0) ? 'unpaid' : 'paid',
      paymentStatusReason: pricingWarning
        ? `دين حصص (${overdraftLessons} حصة) - سعر الحصة غير محدد`
        : (isOverdraft 
        ? `دين حصص (${overdraftLessons} حصة مسجلة كدين)` 
        : (remainingLessonsConsolidated === 0 ? 'يستحق الدفع (انتهاء رصيد الحصص)' : (remainingLessonsConsolidated === 1 ? 'قارب على الانتهاء (حصة واحدة متبقية)' : (totalDebt > 0 ? 'متبقي مالي مطلوب تحصيله' : '')))),
      updatedAt: serverTimestamp()
    };

    await setDoc(balanceRef, balancePayload, { merge: true });

    // 4. Update student document with balance & financial states
    try {
      const studentDocRef = doc(db, "students", studentId);
      await updateDoc(studentDocRef, {
        totalDebt: totalDebt,
        totalPaid: totalPaid,
        remainingLessons: remainingLessonsConsolidated,
        overdraftLessons: overdraftLessons,
        isOverdraft: isOverdraft,
        subscriptionStatus: isOverdraft ? 'overdraft' : (remainingLessonsConsolidated === 0 ? 'expired' : 'active'),
        paymentStatus: (isExhausted || totalDebt > 0) ? 'unpaid' : 'paid',
        paymentStatusReason: balancePayload.paymentStatusReason,
        packageStatus: currentPackage ? (isOverdraft ? 'overdraft' : (remainingLessonsConsolidated === 0 ? 'completed' : 'active')) : (totalLessonsAll > 0 ? 'completed' : 'none'),
        updatedAt: serverTimestamp()
      });
    } catch (e) {
      // ignore
    }

    return balancePayload;
  } catch (err) {
    console.error("Error in syncStudentBalance:", err);
  }
}

/**
 * Dispatches real-time alerts for low, exhausted (0), or negative overdraft (< 0) credits
 */
export async function handleCreditNotifications({
  studentId,
  studentName,
  teacherId = '',
  teacherName = '',
  remainingLessons
}) {
  if (remainingLessons > 3) return;

  let alertTitle = '';
  let alertMsg = '';
  let type = 'low_credits_alert';

  if (remainingLessons < 0) {
    const debtCount = Math.abs(remainingLessons);
    alertTitle = `🔴 تنبيه دين حصص (رصيد سالب): ${studentName}`;
    alertMsg = `الطالب (${studentName}) لديه دين حصص (${debtCount} حصة مسجلة كدين، الرصيد: ${remainingLessons}). يرجى سرعة سداد الدين وتجديد الاشتراك.`;
    type = 'credit_overdraft_alert';
  } else if (remainingLessons === 0) {
    alertTitle = `💳 تنبيه يستحق الدفع (0 حصة متبقية): ${studentName}`;
    alertMsg = `الطالب (${studentName}) استهلك رصيد باقته بالكامل (0 حصة متبقية) والاشتراك يستحق الدفع والتجديد الآن.`;
    type = 'credit_exhausted_alert';
  } else if (remainingLessons === 1) {
    alertTitle = `⏳ قارب على الانتهاء: بقيت حصة واحدة للطالب ${studentName}`;
    alertMsg = `تنبيه رصيد الحصص: الطالب (${studentName}) قارب اشتراكه على الانتهاء (بقيت حصة واحدة فقط في باقته الحالية). يرجى التجهيز للتجديد.`;
  } else {
    return;
  }

  try {
    // 1. Notify Admin ONLY (شؤون وتجديد الباقات والرصيد المالي من اختصاص الإدارة فقط وليس المعلم)
    const notifRef = await addDoc(collection(db, "notifications"), {
      recipientId: "admin",
      recipientRole: "admin",
      title: alertTitle,
      message: alertMsg,
      body: alertMsg,
      type: type,
      studentId: studentId,
      studentName: studentName,
      teacherId: teacherId || '',
      remainingLessons: remainingLessons,
      read: false,
      createdAt: serverTimestamp()
    });

    sendPushNotification({
      title: alertTitle,
      body: alertMsg,
      recipientId: "admin",
      type: type,
      url: "/admin/students.html",
      data: { notifId: notifRef.id, studentId, remainingLessons }
    }).catch(e => console.warn("Push error:", e));
  } catch (e) {
    console.warn("Could not save credit notification:", e);
  }
}

/**
 * Backwards compatible helper for low credits check
 */
export async function checkAndNotifyLowCredits(studentId, studentName, remainingLessons) {
  return handleCreditNotifications({ studentId, studentName, remainingLessons });
}

/**
 * Safe Migration Helper: Converts legacy subscriptions to Package & Credit system
 */
export async function migrateLegacySubscriptionsToPackages(actor = { uid: 'admin', name: 'المدير' }) {
  const result = {
    processed: 0,
    created: 0,
    skipped: 0,
    errors: []
  };

  try {
    const legacySnap = await getDocs(collection(db, "subscriptions"));
    const existingPkgsSnap = await getDocs(collection(db, "studentPackages"));
    const existingStudentIds = new Set();
    existingPkgsSnap.forEach(d => existingStudentIds.add(d.data().studentId));

    // Get all sessions to count completed sessions per student
    const sessionsSnap = await getDocs(collection(db, "sessions"));
    const studentSessionCounts = {};
    sessionsSnap.forEach(sDoc => {
      const s = sDoc.data();
      if (s.studentId && (s.status === 'completed' || (s.status === 'student_absent' && s.absenceType === 'unexcused'))) {
        studentSessionCounts[s.studentId] = (studentSessionCounts[s.studentId] || 0) + 1;
      }
    });

    for (const subDoc of legacySnap.docs) {
      result.processed++;
      const sub = subDoc.data();
      const studentId = sub.studentId;

      if (!studentId || existingStudentIds.has(studentId)) {
        result.skipped++;
        continue;
      }

      try {
        const totalLessons = parseInt(sub.totalSessions || sub.sessionsCount || 8, 10);
        const usedLessons = studentSessionCounts[studentId] || 0;
        const remainingLessons = totalLessons - usedLessons;
        const price = parseFloat(sub.price || sub.totalAmount || 0);
        const totalPaid = parseFloat(sub.totalPaid || 0);

        const newPkgRef = doc(collection(db, "studentPackages"));
        await setDoc(newPkgRef, {
          id: newPkgRef.id,
          legacySubscriptionId: subDoc.id,
          studentId,
          studentName: sub.studentName || 'طالب',
          packageId: sub.packageId || '',
          packageName: sub.packageName || sub.planName || `باقة ${totalLessons} حصص (مرحّلة)`,
          totalLessons,
          usedLessons,
          remainingLessons,
          lessonDuration: parseInt(sub.lessonDuration || 30, 10),
          price,
          discount: parseFloat(sub.discount || 0),
          totalAmount: price,
          totalPaid,
          remainingAmount: Math.max(0, price - totalPaid),
          startDate: sub.startDate || sub.monthKey || new Date().toISOString().split('T')[0],
          expiryDate: sub.endDate || sub.expiryDate || '',
          status: remainingLessons < 0 ? 'overdraft' : (remainingLessons === 0 ? 'expired' : 'active'),
          notes: 'تم ترحيل هذا الاشتراك آلياً من النظام السابق',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });

        // Add initial credits log
        const logRef = doc(collection(db, "lessonCreditsLogs"));
        await setDoc(logRef, {
          id: logRef.id,
          studentId,
          studentName: sub.studentName || 'طالب',
          packageId: newPkgRef.id,
          packageName: sub.packageName || `باقة ${totalLessons} حصص`,
          sessionId: '',
          changeAmount: remainingLessons,
          previousCredits: 0,
          newCredits: remainingLessons,
          actionType: 'package_purchase',
          reason: 'ترحيل أولي لرصيد الباقة من النظام القديم',
          performedBy: actor.uid,
          performedByName: actor.name,
          timestamp: serverTimestamp(),
          createdAt: serverTimestamp()
        });

        await syncStudentBalance(studentId);
        result.created++;
        existingStudentIds.add(studentId);
      } catch (subErr) {
        result.errors.push({ studentId, error: subErr.message });
      }
    }
  } catch (err) {
    console.error("Migration fatal error:", err);
    result.errors.push({ general: err.message });
  }

  return result;
}

/**
 * تسوية أرصدة الطلاب: يخصم من الباقة الحالية أي حصة مستحقة (حضور/تعويضية/
 * غياب غير مبرر) اتسجلت داخل عمر الباقة وليس لها قيد خصم في lessonCreditsLogs.
 * هذا يعالج الحصص التي سُجلت أيام كان الخصم يتوقف عند نفاد الباقة.
 * إعادة التشغيل آمنة: كل حصة تُسجَّل قيد خصم واحد وإعادة الفحص لا تكرره.
 *
 * @param {Object} params
 * @param {Object} [params.actor] - { uid, name }
 */
export async function repairUndeductedSessionCredits({
  actor = { uid: 'admin', name: 'الإدارة' }
} = {}) {
  const result = { studentsChecked: 0, packagesUpdated: 0, sessionsRepaired: 0, errors: [] };

  const toMillis = (value) => {
    if (!value) return 0;
    if (typeof value === 'number') return value;
    if (typeof value.toMillis === 'function') return value.toMillis();
    if (value.seconds) return value.seconds * 1000;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  try {
    const logsSnap = await getDocs(collection(db, "lessonCreditsLogs"));
    const loggedSessionIds = new Set();
    logsSnap.forEach(d => {
      const log = d.data();
      if (log.sessionId) loggedSessionIds.add(log.sessionId);
    });

    const pkgsSnap = await getDocs(collection(db, "studentPackages"));
    const packagesByStudent = new Map();
    pkgsSnap.forEach(d => {
      const pkg = { id: d.id, ...d.data() };
      if (!pkg.studentId) return;
      const list = packagesByStudent.get(pkg.studentId) || [];
      list.push(pkg);
      packagesByStudent.set(pkg.studentId, list);
    });

    for (const [studentId, packages] of packagesByStudent.entries()) {
      const pkg = pickCurrentPackage(packages);
      if (!pkg) continue;
      result.studentsChecked++;

      try {
        const sessionsSnap = await getDocs(query(
          collection(db, "sessions"),
          where("studentId", "==", studentId)
        ));
        const pkgCreatedAt = toMillis(pkg.createdAt);
        const missing = [];

        sessionsSnap.forEach(d => {
          const session = { id: d.id, ...d.data() };
          if (session.isTrial || session.type === 'trial') return;
          // حصص المشرف غير المعتمدة لا تُخصم من رصيد الطالب أصلًا.
          // الحصة التعويضية تُنشأ كموعد مجدول غير معتمد ثم تُعتمد عند تسجيلها فعليًا.
          if (session.approved === false && !(session.status === 'compensatory' && session.compensationStatus === 'completed')) return;
          const billable = session.status === 'completed' ||
            session.status === 'compensatory' ||
            (session.status === 'student_absent' && session.absenceType === 'unexcused');
          if (!billable) return;
          if (loggedSessionIds.has(session.id)) return;
          if (pkg.startDate && session.date && session.date < pkg.startDate) return;
          // حصة مسجلة قبل إنشاء الباقة تخص عهدًا سابقًا (باقة أخرى أو النظام القديم)
          const sessionCreatedAt = toMillis(session.createdAt);
          if (pkgCreatedAt && sessionCreatedAt && sessionCreatedAt < pkgCreatedAt) return;
          missing.push(session);
        });

        if (missing.length === 0) continue;

        const previousCredits = parseInt(pkg.remainingLessons, 10) || 0;
        const newRemainingCredits = previousCredits - missing.length;
        const newUsedLessons = (parseInt(pkg.usedLessons, 10) || 0) + missing.length;
        const isOverdraft = newRemainingCredits < 0;
        const nextStatus = isOverdraft
          ? 'overdraft'
          : (newRemainingCredits === 0
            ? 'expired'
            : (pkg.status === 'pending_payment' ? 'pending_payment' : 'active'));

        await updateDoc(doc(db, "studentPackages", pkg.id), {
          usedLessons: newUsedLessons,
          remainingLessons: newRemainingCredits,
          status: nextStatus,
          updatedAt: serverTimestamp()
        });

        for (const session of missing) {
          const logRef = doc(collection(db, "lessonCreditsLogs"));
          const reasonText = isOverdraft
            ? `تسوية رصيد: حصة مسجلة بعد نفاد الباقة (الدين الآن ${Math.abs(newRemainingCredits)} حصة)`
            : `تسوية رصيد: خصم حصة مسجلة بدون خصم سابق (${session.date || 'حصة'})`;
          await setDoc(logRef, {
            id: logRef.id,
            studentId,
            studentName: pkg.studentName || session.studentName || 'طالب',
            packageId: pkg.id,
            packageName: pkg.packageName || '',
            sessionId: session.id,
            teacherId: session.teacherId || '',
            teacherName: session.teacherName || '',
            changeAmount: -1,
            previousCredits,
            newCredits: newRemainingCredits,
            actionType: 'session_deduction_repair',
            action: 'session_deduction_repair',
            reason: reasonText,
            description: reasonText,
            isOverdraft: newRemainingCredits < 0,
            performedBy: actor.uid || 'admin',
            performedByName: actor.name || 'الإدارة',
            timestamp: serverTimestamp(),
            createdAt: serverTimestamp()
          });
          loggedSessionIds.add(session.id);
        }

        try {
          const sRef = doc(db, "students", studentId);
          const sSnap = await getDoc(sRef);
          if (sSnap.exists()) {
            await updateDoc(sRef, {
              remainingLessons: newRemainingCredits,
              usedLessons: newUsedLessons,
              subscriptionStatus: isOverdraft ? 'overdraft' : (newRemainingCredits === 0 ? 'expired' : 'active'),
              updatedAt: serverTimestamp()
            });
          }
        } catch (studentErr) {
          console.warn(`Could not update student doc during repair for ${studentId}:`, studentErr);
        }

        await syncStudentBalance(studentId);
        await syncStudentOperationalSummary(studentId);

        result.sessionsRepaired += missing.length;
        result.packagesUpdated++;
      } catch (studentErr) {
        result.errors.push({ studentId, error: studentErr?.message || String(studentErr) });
      }
    }
  } catch (err) {
    console.error("Error in repairUndeductedSessionCredits:", err);
    result.errors.push({ general: err?.message || String(err) });
  }

  return result;
}
