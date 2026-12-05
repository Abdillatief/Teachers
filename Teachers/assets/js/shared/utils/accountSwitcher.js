// سجل الحسابات التي سجّلت الدخول على هذا الجهاز — يتيح «تغيير الحساب» بدون إعادة كتابة البريد.
// لا تُحفظ كلمات المرور نهائياً؛ التبديل يفتح شاشة الدخول بالبريد جاهزاً فقط.

const STORAGE_KEY = 'sabeel_recent_accounts';
const SWITCH_KEY = 'sabeel_switch_to_email';
const MAX_ACCOUNTS = 5;

const ROLE_LABELS = { admin: 'إدارة', supervisor: 'مشرف', teacher: 'معلم' };

function readAll() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter(a => a && a.uid) : [];
  } catch {
    return [];
  }
}

function writeAll(list) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, MAX_ACCOUNTS)));
  } catch { /* التخزين غير متاح: الميزة تتعطل بهدوء */ }
}

/** يسجّل الحساب الحالي كأحدث حساب دخل على الجهاز. */
export function rememberRecentAccount({ uid, email, name, role } = {}) {
  if (!uid) return;
  const list = readAll().filter(a => a.uid !== String(uid));
  list.unshift({
    uid: String(uid),
    email: String(email || ''),
    name: String(name || ''),
    role: String(role || ''),
    lastSeenAt: Date.now()
  });
  writeAll(list);
}

export function getRecentAccounts() {
  return readAll();
}

/** الحسابات الأخرى المسجلة على الجهاز (غير الحساب المفتوح حالياً). */
export function getRecentAccountsExcept(uid) {
  return readAll().filter(a => a.uid !== String(uid));
}

export function roleLabel(role) {
  return ROLE_LABELS[role] || '';
}

/** البريد الذي سيُفتح به نموذج الدخول بعد تبديل الحساب. */
export function setPendingSwitchEmail(email) {
  try {
    if (email) localStorage.setItem(SWITCH_KEY, String(email));
    else localStorage.removeItem(SWITCH_KEY);
  } catch { /* تجاهل */ }
}

/** يقرأ البريد المطلوب مرة واحدة ثم يمسحه. */
export function consumePendingSwitchEmail() {
  try {
    const email = localStorage.getItem(SWITCH_KEY) || '';
    if (email) localStorage.removeItem(SWITCH_KEY);
    return email;
  } catch {
    return '';
  }
}
