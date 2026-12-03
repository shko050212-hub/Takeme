export interface GuardianEntry {
  relation: string;
  name: string;
  phone: string;
}

export function normalizePhoneDigits(phone?: string | null): string {
  return String(phone || '').replace(/[^0-9]/g, '');
}

export function normalizeGender(gender?: string | null): string {
  const g = String(gender || '').trim().toUpperCase();
  if (!g) return '';
  if (g === '남' || g === '남자' || g === '남아' || g === 'M' || g === 'MALE') return '남';
  if (g === '여' || g === '여자' || g === '여아' || g === 'F' || g === 'FEMALE') return '여';
  return String(gender || '').trim();
}

export function normalizeBirthDate(input?: string | null): string {
  const digits = String(input || '').replace(/[^0-9]/g, '');
  if (digits.length !== 8) return '';
  const y = Number(digits.slice(0, 4));
  const m = Number(digits.slice(4, 6));
  const d = Number(digits.slice(6, 8));
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return '';
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

export function deriveAgeFromBirthDate(birthDate?: string | null): string {
  const norm = normalizeBirthDate(birthDate);
  if (!norm) return '';
  const [y, m, d] = norm.split('-').map(Number);
  const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
  const curY = nowKst.getUTCFullYear();
  const curM = nowKst.getUTCMonth() + 1;
  const curD = nowKst.getUTCDate();
  let age = curY - y;
  if (curM < m || (curM === m && curD < d)) {
    age -= 1;
  }
  if (age < 0) age = 0;
  return `만 ${age}세`;
}

/**
 * raw JSON에서 추가 보호자(보호자 2, 보호자 3, ...) 목록 추출.
 * - raw.guardians 배열이 있으면 그것을 우선 사용
 * - 없으면 기존 레거시 키(보호자2 성함/관계/연락처)에서 1명 복원
 */
export function extractAdditionalGuardians(rawInput: any): GuardianEntry[] {
  let raw: Record<string, any> = {};
  if (typeof rawInput === 'string') {
    try { raw = JSON.parse(rawInput) || {}; } catch { raw = {}; }
  } else if (rawInput && typeof rawInput === 'object') {
    raw = rawInput;
  }

  if (Array.isArray(raw.guardians)) {
    return raw.guardians
      .map((g: any) => ({
        relation: String(g?.relation || '').trim(),
        name: String(g?.name || '').trim(),
        phone: String(g?.phone || '').trim(),
      }))
      .filter((g: GuardianEntry) => g.name.length > 0 || g.phone.length > 0);
  }

  const p2Name = String(raw['보호자2 성함'] || raw['보호자2성함'] || raw['부보호자 성함'] || raw['비상연락인 성함'] || raw['아버지 성함'] || '').trim();
  const p2Rel = String(raw['보호자2 관계'] || raw['보호자2관계'] || raw['부보호자 관계'] || '').trim();
  const p2Phone = String(raw['보호자2 연락처'] || raw['보호자2연락처'] || raw['부모연락처2'] || raw['비상연락처'] || raw['아버지연락처'] || '').trim();
  if (p2Name || p2Phone) {
    return [{ relation: p2Rel || '부', name: p2Name, phone: p2Phone }];
  }
  return [];
}

/**
 * 추가 보호자(보호자 2, 3, ...) 배열을 raw.guardians에 저장하고
 * 첫 번째 항목을 기존 레거시 보호자2 키에도 자동 동기화하여 하위 호환성 유지
 */
export function syncGuardiansToRaw(raw: Record<string, any>, guardians: GuardianEntry[]): Record<string, any> {
  const cleaned: GuardianEntry[] = (Array.isArray(guardians) ? guardians : [])
    .map(g => ({
      relation: String(g?.relation || '').trim(),
      name: String(g?.name || '').trim(),
      phone: String(g?.phone || '').trim(),
    }))
    .filter(g => g.name.length > 0 || g.phone.length > 0);

  raw.guardians = cleaned;
  const first = cleaned[0];
  if (first) {
    raw['보호자2 성함'] = first.name;
    raw['보호자2성함'] = first.name;
    raw['보호자2 관계'] = first.relation;
    raw['보호자2관계'] = first.relation;
    raw['보호자2 연락처'] = first.phone;
    raw['보호자2연락처'] = first.phone;
    raw['부모연락처2'] = first.phone;
    raw['비상연락처'] = first.phone;
  } else {
    delete raw['보호자2 성함'];
    delete raw['보호자2성함'];
    delete raw['보호자2 관계'];
    delete raw['보호자2관계'];
    delete raw['보호자2 연락처'];
    delete raw['보호자2연락처'];
    delete raw['부모연락처2'];
    delete raw['비상연락처'];
  }
  return raw;
}
