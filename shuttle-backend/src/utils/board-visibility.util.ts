import { Repository, SelectQueryBuilder } from 'typeorm';
import { BoardPost } from '../entities/board-post.entity';
import { Student } from '../entities/student.entity';
import { getStudentClassName } from './school.util';

/**
 * 알림장·게시물 공개 범위 규칙 (서버에서만 판단한다)
 * - 전체 공개(visibility = 'ALL'): 같은 기관의 모든 사용자에게 보인다
 * - 나의 반(visibility = 'CLASS'): 글의 반(targetClass)과 같은 반에 소속된 학부모/학생(그리고 그 반 담임)에게만 보인다
 * - 반 정보가 없는 학부모는 전체 공개만 보인다
 * (기관 구분은 호출하는 쪽에서 post.academyId 조건으로 먼저 건다)
 */

/** 반 이름 비교용 키: 공백을 모두 제거 ("햇살 반" == "햇살반") */
export function classKey(name?: string | null): string {
  return String(name ?? '').replace(/\s+/g, '');
}

/** 쿼리빌더에 공개 범위 조건을 추가한다 */
export function applyBoardVisibility(
  qb: SelectQueryBuilder<BoardPost>,
  classNames: Array<string | null | undefined>,
  alias = 'post',
  options?: { studentIds?: number[]; includeClassIndividual?: boolean },
): void {
  const keys = Array.from(new Set(classNames.map(classKey).filter(Boolean)));
  // '햇살' <-> '햇살반' 변형 키도 함께 매칭
  const expandedKeys = Array.from(
    new Set(
      keys.flatMap((k) => {
        const base = k.endsWith('반') ? k.slice(0, -1) : k;
        return base ? [k, base, `${base}반`] : [k];
      }),
    ),
  );
  const studentIds = Array.from(new Set((options?.studentIds || []).map(Number).filter((id) => Number.isFinite(id) && id > 0)));
  const conditions: string[] = [`${alias}.visibility = :bvAll`];
  const params: Record<string, any> = { bvAll: 'ALL' };

  if (expandedKeys.length > 0) {
    if (options?.includeClassIndividual) {
      conditions.push(
        `(${alias}.visibility IN (:...bvClassVis) AND REPLACE(COALESCE(${alias}.targetClass, ${alias}.className, ''), ' ', '') IN (:...bvKeys))`,
      );
      params.bvClassVis = ['CLASS', 'INDIVIDUAL'];
    } else {
      conditions.push(
        `(${alias}.visibility = :bvClass AND REPLACE(COALESCE(${alias}.targetClass, ${alias}.className, ''), ' ', '') IN (:...bvKeys))`,
      );
      params.bvClass = 'CLASS';
    }
    params.bvKeys = expandedKeys;
  }

  if (studentIds.length > 0) {
    conditions.push(`(${alias}.visibility = :bvIndiv AND ${alias}.targetStudentId IN (:...bvStudentIds))`);
    params.bvIndiv = 'INDIVIDUAL';
    params.bvStudentIds = studentIds;
  }

  qb.andWhere(`(${conditions.join(' OR ')})`, params);
}

/** 글 하나를 볼 수 있는지 (단건 조회용) */
export function canViewBoardPost(
  post: Pick<BoardPost, 'visibility' | 'targetClass' | 'className'> & { targetStudentId?: number | null },
  classNames: Array<string | null | undefined>,
  options?: { studentIds?: number[]; includeClassIndividual?: boolean },
): boolean {
  const vis = post.visibility || 'ALL';
  if (vis === 'ALL') return true;
  if (vis === 'INDIVIDUAL') {
    if (options?.studentIds && post.targetStudentId && options.studentIds.map(Number).includes(Number(post.targetStudentId))) {
      return true;
    }
    if (options?.includeClassIndividual) {
      const target = classKey(post.targetClass || post.className);
      const targetBase = target.endsWith('반') ? target.slice(0, -1) : target;
      return !!target && classNames.some((c) => {
        const ck = classKey(c);
        const cBase = ck.endsWith('반') ? ck.slice(0, -1) : ck;
        return ck === target || (!!cBase && cBase === targetBase);
      });
    }
    return false;
  }
  const target = classKey(post.targetClass || post.className);
  const targetBase = target.endsWith('반') ? target.slice(0, -1) : target;
  return !!target && classNames.some((c) => {
    const ck = classKey(c);
    const cBase = ck.endsWith('반') ? ck.slice(0, -1) : ck;
    return ck === target || (!!cBase && cBase === targetBase);
  });
}

/** 학부모/학생 계정에 연결된 모든 원아의 반 이름 (다자녀 포함) */
export async function getLinkedClassNames(studentRepo: Repository<Student>, userId: number): Promise<string[]> {
  const students = await studentRepo.find({
    where: [{ parentUser: { id: userId } }, { studentUser: { id: userId } }],
  });
  return Array.from(new Set(students.map((s) => getStudentClassName(s)).filter(Boolean)));
}

/** 학부모/학생 계정에 연결된 모든 원아 ID 목록 (1:1 개별 알림장 조회용) */
export async function getLinkedStudentIds(studentRepo: Repository<Student>, userId: number): Promise<number[]> {
  const students = await studentRepo.find({
    where: [{ parentUser: { id: userId } }, { studentUser: { id: userId } }],
    select: { id: true },
  });
  return Array.from(new Set(students.map((s) => s.id).filter(Boolean)));
}
