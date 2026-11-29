import { ParentService } from './parent.service';

describe('자녀 연결 해제 (학부모)', () => {
  function setup(student: any) {
    const saved: any[] = [];
    const notis: any[] = [];
    const qb: any = {
      leftJoinAndSelect: () => qb,
      where: () => qb,
      andWhere: () => qb,
      getOne: async () => student,
    };
    const svc: any = Object.create(ParentService.prototype);
    svc.notificationRepository = { create: jest.fn((x: any) => x), save: jest.fn(async (x: any) => { notis.push(x); return x; }) };
    svc.studentRepository = { createQueryBuilder: () => qb, save: jest.fn(async (x: any) => { saved.push(x); return x; }) };
    return { svc: svc as ParentService, saved, notis };
  }

  it('연결만 끊고 원아 기록은 지우지 않는다', async () => {
    const student: any = { id: 3, name: '아이', parentUser: { id: 10 }, raw: { email: 'mom@test.com', 성별: '남' } };
    const { svc, saved } = setup(student);
    const r = await svc.unlinkChild('mom@test.com', 3);
    expect(r.success).toBe(true);
    expect(saved[0].parentUser).toBeNull();
    expect(saved[0].name).toBe('아이');
    expect(saved[0].raw.email).toBeUndefined(); // 이메일로 다시 찾아지지 않게
    expect(saved[0].raw['성별']).toBe('남');
  });

  it('해제하면 원장님께 알림을 남긴다', async () => {
    const student: any = { id: 3, name: '아이', parentUser: { id: 10, name: '엄마' }, raw: {} };
    const { svc, notis } = setup(student);
    await svc.unlinkChild('mom@test.com', 3);
    expect(notis).toHaveLength(1);
    expect(notis[0].recipientRole).toBe('ACADEMY_ADMIN');
    expect(notis[0].message).toContain('엄마');
  });

  it('학생 계정이 연결된 자녀는 해제할 수 없고 아무것도 바꾸지 않는다', async () => {
    const student: any = { id: 3, name: '아이', parentUser: { id: 10 }, studentUser: { id: 77 }, raw: {} };
    const { svc, saved } = setup(student);
    await expect(svc.unlinkChild('mom@test.com', 3)).rejects.toThrow('원장님께');
    expect(saved).toHaveLength(0);
  });

  it('내 자녀가 아니면 해제할 수 없다', async () => {
    const { svc } = setup(null);
    await expect(svc.unlinkChild('mom@test.com', 999)).rejects.toThrow('찾을 수 없습니다');
  });

  it('원아를 고르지 않으면 해제하지 않는다', async () => {
    const { svc } = setup(null);
    await expect(svc.unlinkChild('mom@test.com', 0)).rejects.toThrow('선택');
  });
});
