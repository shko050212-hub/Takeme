import { isMorningKst, studentStopAction } from './student-stop-action.util';

describe('지도교사 처리 → 기사 앱 정류장 처리', () => {
  it('등원: 탑승하면 그 정류장은 끝난다', () => {
    expect(studentStopAction('BOARDED', true)).toBe('COMPLETE');
  });

  it('등원: 하차 기록은 정류장과 상관없다 (학교에 도착한 것)', () => {
    expect(studentStopAction('DROPPED', true)).toBe('NONE');
  });

  it('하원: 하차해야 그 정류장이 끝나고, 학교에서의 탑승은 상관없다', () => {
    expect(studentStopAction('DROPPED', false)).toBe('COMPLETE');
    expect(studentStopAction('BOARDED', false)).toBe('NONE');
  });

  it('결석·미탑승은 등원·하원 모두 목록에서 뺀다', () => {
    expect(studentStopAction('ABSENT', true)).toBe('REMOVE');
    expect(studentStopAction('ABSENT', false)).toBe('REMOVE');
  });

  it('대기로 되돌리면 끝난 정류장을 다시 살린다', () => {
    expect(studentStopAction('WAITING', true)).toBe('RESTORE');
    expect(studentStopAction('WAITING', false)).toBe('RESTORE');
  });

  it('모르는 상태는 아무것도 하지 않는다', () => {
    expect(studentStopAction('SELF_PICKUP', true)).toBe('NONE');
  });

  it('한국 시간 오전 판단: UTC 14:59(한국 23:59)는 오후, UTC 15:00(한국 00:00)은 오전', () => {
    expect(isMorningKst(new Date('2026-11-28T14:59:00Z'))).toBe(false);
    expect(isMorningKst(new Date('2026-11-28T15:00:00Z'))).toBe(true);
    expect(isMorningKst(new Date('2026-11-28T02:59:00Z'))).toBe(true); // 한국 11:59
    expect(isMorningKst(new Date('2026-11-28T03:00:00Z'))).toBe(false); // 한국 12:00
  });
});
