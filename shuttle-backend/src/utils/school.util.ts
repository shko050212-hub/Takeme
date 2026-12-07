import { Student } from '../entities/student.entity';

export const HOMEROOM_ROLE = 'HOMEROOM_TEACHER';
export const ADMIN_ROLES = ['SUPER_ADMIN', 'ACADEMY_ADMIN'];

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 한국 시간(KST) 기준 오늘 날짜 (YYYY-MM-DD). 서버 시간대와 상관없이 동작한다. */
export function kstDateString(date: Date = new Date()): string {
  return new Date(date.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** 한국 시간 HH:mm */
export function kstTimeString(date: Date = new Date()): string {
  return new Date(date.getTime() + KST_OFFSET_MS).toISOString().slice(11, 16);
}

/** YYYY-MM-DD 형식이면서 실제로 존재하는 날짜인지 */
export function isValidDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** 학생 raw(암호화 컬럼: 문자열 또는 객체) → 객체 */
export function parseStudentRaw(student: Pick<Student, 'raw'>): Record<string, any> {
  let raw: any = student?.raw;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = {}; }
  }
  return raw && typeof raw === 'object' ? raw : {};
}

/** 원아 반 이름 (student.className 우선 → 없으면 raw 의 '반명' → '반' → '학급'). 없으면 빈 문자열 */
export function getStudentClassName(student: Pick<Student, 'raw'> & { className?: string | null }): string {
  if (student?.className && typeof student.className === 'string' && student.className.trim().length > 0) {
    return student.className.trim();
  }
  const raw = parseStudentRaw(student);
  return String(raw['반명'] ?? raw['반'] ?? raw['학급'] ?? '').trim();
}

/** 두 반 이름이 같은지 (공백 및 끝 '반' 접미사 정규화 비교, 둘 다 비어 있으면 다른 것으로 본다) */
export function isSameClass(a?: string | null, b?: string | null): boolean {
  const norm = (v?: string | null) => {
    const s = String(v ?? '').replace(/\s+/g, '').trim();
    return s.endsWith('반') && s.length > 1 ? s.slice(0, -1) : s;
  };
  const x = norm(a);
  const y = norm(b);
  return x.length > 0 && x === y;
}

/** 반이 실제로 지정된 값인지 ('미배정' 은 지정 안 된 것) */
export function hasAssignedClass(value?: string | null): boolean {
  const v = String(value ?? '').trim();
  return v.length > 0 && v !== '미배정';
}

/**
 * 정류장/탑승지/하차지 명칭에서 엑셀이나 과거 데이터에 하드코딩된 호차 접두사·태그 제거
 * 현재 변경된 호차와 모순되는 명칭이 노출되지 않도록 순수 정류장 명칭으로 정제한다.
 * 예: "[2호차] 래미안 정문" -> "래미안 정문"
 * 예: "(2호차) 스타벅스 앞" -> "스타벅스 앞"
 * 예: "2호차 롯데캐슬 101동" -> "롯데캐슬 101동"
 */
export function cleanStopLocationName(loc?: string | null): string {
  if (!loc || typeof loc !== 'string') return '';
  let cleaned = loc.trim();
  // 1. [N호차], (N호차), [N호], (N호) 제거
  cleaned = cleaned.replace(/^[\[\(]\s*\d+\s*호차?\s*[\]\)]\s*/g, '');
  cleaned = cleaned.replace(/[\[\(]\s*\d+\s*호차?\s*[\]\)]/g, '').trim();
  // 2. "N호차 " 접두사 제거 (예: "2호차 롯데캐슬")
  cleaned = cleaned.replace(/^\d+\s*호차?\s+/g, '').trim();
  // 3. 만약 호차 번호만 단독으로 적혀 있던 경우
  if (!cleaned || /^\d+\s*호차?$/.test(cleaned)) {
    return '기본 정류장';
  }
  return cleaned;
}


