/**
 * 지도교사가 원아를 처리했을 때(탑승·하차·결석·탑승 취소) 기사 앱의 정류장을 어떻게 할지 정한다.
 * 기사 앱은 이 결과(action)만 보고 그대로 따르므로, 규칙은 서버 한 곳에만 둔다.
 *
 * - 등원(오전): 탑승(BOARDED) 하면 그 원아의 정류장은 끝난 것이다.
 * - 하원(오후): 하차(DROPPED) 해야 그 원아의 정류장이 끝난다. 학교에서의 탑승(BOARDED)은 정류장과 상관없다.
 * - 결석·미탑승(ABSENT): 어느 쪽이든 그 정류장은 갈 필요가 없어서 목록에서 뺀다.
 * - 대기(WAITING)로 되돌림(탑승 취소 등): 끝난 정류장을 다시 살린다.
 */
export type BoardStatus = 'BOARDED' | 'DROPPED' | 'ABSENT' | 'WAITING';
export type StopAction = 'COMPLETE' | 'REMOVE' | 'RESTORE' | 'NONE';

export function studentStopAction(status: BoardStatus | string, isMorning: boolean): StopAction {
  switch (status) {
    case 'ABSENT':
      return 'REMOVE';
    case 'WAITING':
      return 'RESTORE';
    case 'BOARDED':
      return isMorning ? 'COMPLETE' : 'NONE';
    case 'DROPPED':
      return isMorning ? 'NONE' : 'COMPLETE';
    default:
      return 'NONE';
  }
}

/** 한국 시간 기준 오전(12시 전)인가. 경로(getRoute)가 모드를 안 받았을 때 쓰는 기준과 같다. */
export function isMorningKst(now: Date = new Date()): boolean {
  return new Date(now.getTime() + 9 * 3600 * 1000).getUTCHours() < 12;
}
