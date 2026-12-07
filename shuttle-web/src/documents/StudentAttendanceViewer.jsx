import React, { useState, useEffect } from 'react';
import { API_BASE_URL } from '../config';
import { getHomonymInfo } from '../utils/homonymUtil';

const getTodayKST = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().split('T')[0];

export default function StudentAttendanceViewer({
  academyId,
  currentUser,
  students = [],
  activeEducationLevel = '유치원',
  socket,
  isOverlay = false,
  isClosing = false,
  onClose,
  onNavigateTab,
}) {
  const [attendances, setAttendances] = useState([]);
  const [realtimeBoardStatus, setRealtimeBoardStatus] = useState({});
  const [attendanceDate, setAttendanceDate] = useState(() => getTodayKST());
  const [attendanceClassFilter, setAttendanceClassFilter] = useState('ALL');
  const [attendanceSearchKeyword, setAttendanceSearchKeyword] = useState('');
  const [isLoadingAttendance, setIsLoadingAttendance] = useState(false);

  const loadAttendance = async (dateArg) => {
    const targetDate = dateArg || attendanceDate;
    const targetAcademyId = academyId || currentUser?.academyId || 1;
    setIsLoadingAttendance(true);
    try {
      const token = localStorage.getItem('takeme_token') || localStorage.getItem('token') || '';
      const res = await fetch(`${API_BASE_URL}/teacher/academy/attendance-today?academyId=${targetAcademyId}&date=${targetDate}`, {
        headers: token ? { 'Authorization': `Bearer ${token}` } : {}
      });
      if (res.ok) {
        const data = await res.json();
        setAttendances(Array.isArray(data) ? data : []);
      }
    } catch (err) {
      console.warn('출결 기록 조회 실패:', err);
    } finally {
      setIsLoadingAttendance(false);
    }
  };

  useEffect(() => {
    loadAttendance(attendanceDate);
  }, [attendanceDate, academyId]);

  const todayKstStr = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const isViewingToday = !attendanceDate || attendanceDate === todayKstStr;

  useEffect(() => {
    if (!socket) return;
    const handleAttendanceSubmitted = () => {
      loadAttendance(attendanceDate);
    };
    const VALID_BOARD_STATUSES = new Set(['WAITING', 'BOARDED', 'DROPPED', 'ABSENT', 'SELF_PICKUP']);
    const handleBoardStatusChanged = (data) => {
      const nextStatus = data?.boardStatus || (VALID_BOARD_STATUSES.has(data?.status) ? data?.status : null);
      if (data?.studentId && nextStatus) {
        setRealtimeBoardStatus(prev => ({
          ...prev,
          [Number(data.studentId)]: nextStatus
        }));
      }
    };
    socket.on('attendanceSubmitted', handleAttendanceSubmitted);
    socket.on('childBoardStatusChanged', handleBoardStatusChanged);
    socket.on('studentStatusChanged', handleBoardStatusChanged);
    socket.on('studentStatusUpdated', handleBoardStatusChanged);
    return () => {
      socket.off('attendanceSubmitted', handleAttendanceSubmitted);
      socket.off('childBoardStatusChanged', handleBoardStatusChanged);
      socket.off('studentStatusChanged', handleBoardStatusChanged);
      socket.off('studentStatusUpdated', handleBoardStatusChanged);
    };
  }, [socket, attendanceDate, academyId]);

  const getStudentBoardStatus = (st) => {
    if (!isViewingToday) return 'WAITING';
    return realtimeBoardStatus[Number(st.id)] || st.boardStatus || 'WAITING';
  };

  // 1. Map attendances by studentId
  const attMap = new Map();
  attendances.forEach(a => {
    if (a.studentId) attMap.set(Number(a.studentId), a);
  });

  // 2. Filter students by search and class (가나다 ㄱ,ㄴ,ㄷ순 정렬)
  const filteredStudents = students
    .filter(st => {
      const stName = st.name || '';
      const stClass = st.className || st.raw?.['반명'] || st.raw?.['반'] || '기본반';
      if (attendanceClassFilter !== 'ALL' && stClass !== attendanceClassFilter) return false;
      if (attendanceSearchKeyword.trim()) {
        const q = attendanceSearchKeyword.trim().toLowerCase();
        return stName.toLowerCase().includes(q) || stClass.toLowerCase().includes(q) || (st.boardingLocation || '').toLowerCase().includes(q);
      }
      return true;
    })
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ko'));

  // 3. Extract unique classes (가나다순 정렬)
  const allClasses = [...new Set(students.map(s => s.className || s.raw?.['반명'] || s.raw?.['반'] || '기본반'))].filter(Boolean).sort((a, b) => a.localeCompare(b, 'ko'));
  const activeClasses = [...new Set(filteredStudents.map(s => s.className || s.raw?.['반명'] || s.raw?.['반'] || '기본반'))].filter(Boolean).sort((a, b) => a.localeCompare(b, 'ko'));

  // 4. Calculate overall stats
  let totalBoarded = 0;
  let totalDropped = 0;
  let totalAttended = 0;
  let totalAbsent = 0;

  students.forEach(st => {
    const bStatus = getStudentBoardStatus(st);
    const isBoarded = bStatus === 'BOARDED' || bStatus === 'DROPPED';
    const isDropped = bStatus === 'DROPPED';
    const att = attMap.get(Number(st.id)) || attMap.get(st.id);
    const isAbs = att?.status === 'ABSENT' || bStatus === 'ABSENT';
    const isAttended = !isAbs && (att?.status === 'PRESENT' || (isViewingToday && !att && (st.attendanceStatus === 'PRESENT' || st.raw?.attendanceStatus === 'PRESENT')));

    if (isBoarded) totalBoarded++;
    if (isDropped) totalDropped++;
    if (isAttended) totalAttended++;
    if (isAbs) totalAbsent++;
  });

  // Helper to get location estimation (코드 꼬임 방지: 결석 > 출석 > 지각 > 조퇴 > 차량하차 > 차량탑승 > 직접등원 > 탑승대기)
  const getEstimatedLocation = (st, att) => {
    const bStatus = getStudentBoardStatus(st);
    const isAbs = att?.status === 'ABSENT' || bStatus === 'ABSENT';
    const isAttended = !isAbs && (att?.status === 'PRESENT' || (isViewingToday && !att && (st.attendanceStatus === 'PRESENT' || st.raw?.attendanceStatus === 'PRESENT')));
    const isLate = !isAbs && att?.status === 'LATE';
    const isEarlyLeave = !isAbs && att?.status === 'EARLY_LEAVE';
    const isBoarded = bStatus === 'BOARDED';
    const isDropped = bStatus === 'DROPPED';
    const isSelfPickup = Boolean(st.isNotRiding || bStatus === 'SELF_PICKUP');

    if (isAbs) {
      return { label: '결석 (가정 요양)', color: 'bg-rose-50 text-rose-700 border-rose-200' };
    }
    if (isAttended) {
      return { label: '원내 출석 (교실 활동)', color: 'bg-emerald-50 text-emerald-800 border-emerald-300' };
    }
    if (isLate) {
      return { label: '원내 지각 (교실 활동)', color: 'bg-purple-50 text-purple-800 border-purple-200' };
    }
    if (isEarlyLeave) {
      return { label: '조퇴 (귀가 완료)', color: 'bg-amber-50 text-amber-800 border-amber-300' };
    }
    if (isDropped) {
      return { label: '원 도착 완료 (입실 중)', color: 'bg-cyan-50 text-cyan-800 border-cyan-300' };
    }
    if (isBoarded) {
      return { label: '셔틀 이동 중 (차량 탑승)', color: 'bg-indigo-50 text-indigo-800 border-indigo-300 animate-pulse' };
    }
    if (isSelfPickup) {
      return { label: '보호자 직접 등하원', color: 'bg-purple-50 text-purple-800 border-purple-200' };
    }
    return { label: '등원 대기 (탑승지 대기)', color: 'bg-amber-50 text-amber-800 border-amber-300' };
  };

  const content = (
    <div className="space-y-6 animate-in fade-in">
      {/* Header Card */}
      <div className="bg-white border border-slate-200/90 rounded-2xl p-6 shadow-xs flex flex-col lg:flex-row lg:items-center justify-between gap-5">
        <div>
          <h2 className="text-xl font-extrabold text-slate-800 tracking-tight flex items-center gap-2.5">
            <span className="w-2.5 h-6 bg-blue-600 rounded-full inline-block"></span>
            원아 실시간 출결 및 위치 현황표
          </h2>
          <p className="text-xs text-slate-500 mt-1 font-medium">
            차량교사의 셔틀 [탑승] 및 [하차] 기록과 담임교사의 [출석] 확인 결과를 통합하여 원아의 현재 위치를 실시간 예상합니다.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* 날짜 선택 */}
          <div className="flex items-center gap-2 bg-slate-50 px-3 py-1.5 rounded-xl border border-slate-200 text-xs">
            <span className="font-extrabold text-slate-600">기준 일자</span>
            <input
              type="date"
              value={attendanceDate}
              onChange={(e) => setAttendanceDate(e.target.value)}
              className="bg-white px-2 py-1 rounded-lg border border-slate-200 font-bold text-slate-800 outline-none"
            />
            <button
              type="button"
              onClick={() => setAttendanceDate(getTodayKST())}
              className="px-2 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold rounded-lg transition-colors cursor-pointer"
            >
              오늘
            </button>
          </div>

          {/* 새로고침 */}
          <button
            type="button"
            onClick={() => loadAttendance(attendanceDate)}
            disabled={isLoadingAttendance}
            className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-xl text-xs font-black shadow-2xs flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
          >
            <svg className={`w-3.5 h-3.5 ${isLoadingAttendance ? 'animate-spin text-blue-600' : 'text-slate-500'}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            <span>{isLoadingAttendance ? '동기화 중...' : '새로고침'}</span>
          </button>

          {/* 인쇄 */}
          <button
            type="button"
            onClick={() => window.print()}
            className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-black shadow-xs flex items-center gap-1.5 transition-all cursor-pointer"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
            </svg>
            <span>서류 출력</span>
          </button>
        </div>
      </div>

      {/* 통계 요약 카드 5종 */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <div className="text-[11px] font-bold text-slate-500">전체 원아</div>
          <div className="text-xl font-black text-slate-900 mt-1">{students.length}명</div>
        </div>
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <div className="text-[11px] font-bold text-emerald-600 flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
            <span>차량 탑승 완료</span>
          </div>
          <div className="text-xl font-black text-emerald-700 mt-1">{totalBoarded}명</div>
        </div>
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <div className="text-[11px] font-bold text-cyan-600 flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-cyan-500"></span>
            <span>차량 하차 완료</span>
          </div>
          <div className="text-xl font-black text-cyan-700 mt-1">{totalDropped}명</div>
        </div>
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <div className="text-[11px] font-bold text-teal-600 flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-teal-500"></span>
            <span>원내 출석 완료</span>
          </div>
          <div className="text-xl font-black text-teal-700 mt-1">{totalAttended}명</div>
        </div>
        <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
          <div className="text-[11px] font-bold text-rose-600 flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-rose-500"></span>
            <span>결석 / 미등원</span>
          </div>
          <div className="text-xl font-black text-rose-700 mt-1">{totalAbsent}명</div>
        </div>
      </div>

      {/* 검색 및 필터 바 */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white p-3.5 rounded-xl border border-slate-200 shadow-2xs">
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold text-slate-600">반별 필터:</span>
          <select
            value={attendanceClassFilter}
            onChange={(e) => setAttendanceClassFilter(e.target.value)}
            className="text-xs font-bold bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 outline-none cursor-pointer focus:border-blue-500"
          >
            <option value="ALL">전체 반 보기 ({allClasses.length}개 반)</option>
            {allClasses.map(cls => (
              <option key={cls} value={cls}>{cls}</option>
            ))}
          </select>
        </div>

        <div className="relative min-w-[220px]">
          <input
            type="text"
            placeholder="원아명, 탑승지 검색..."
            value={attendanceSearchKeyword}
            onChange={(e) => setAttendanceSearchKeyword(e.target.value)}
            className="w-full pl-8 pr-7 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:border-blue-500 font-semibold"
          />
          <svg className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
          </svg>
          {attendanceSearchKeyword && (
            <button
              type="button"
              onClick={() => setAttendanceSearchKeyword('')}
              className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-600 text-xs font-bold"
            >
              ×
            </button>
          )}
        </div>
      </div>

      {/* 반별 셀 (Cards Grouped by Class) */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        {activeClasses.map((className) => {
          const classStudents = filteredStudents
            .filter(s => (s.className || s.raw?.['반명'] || s.raw?.['반'] || '기본반') === className)
            .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ko'));
          if (classStudents.length === 0) return null;

          const classBoarded = classStudents.filter(s => {
            const b = getStudentBoardStatus(s);
            return b === 'BOARDED' || b === 'DROPPED';
          }).length;
          const classDropped = classStudents.filter(s => getStudentBoardStatus(s) === 'DROPPED').length;
          const classAttended = classStudents.filter(s => {
            const att = attMap.get(Number(s.id)) || attMap.get(s.id);
            return att ? att.status === 'PRESENT' : (isViewingToday && s.raw?.attendanceStatus === 'PRESENT');
          }).length;

          return (
            <div
              key={className}
              className="bg-white border border-slate-200 rounded-2xl shadow-xs overflow-hidden flex flex-col transition-all hover:shadow-md"
            >
              {/* 반 셀 헤더 */}
              <div className="px-5 py-3.5 bg-gradient-to-r from-slate-50 via-blue-50/30 to-indigo-50/20 border-b border-slate-200 flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <span className="w-3 h-3 rounded-full bg-blue-600"></span>
                  <h3 className="font-black text-sm text-slate-900">{className}</h3>
                  <span className="text-[11px] font-bold text-slate-500">총 {classStudents.length}명</span>
                </div>
                <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-600">
                  <span className="bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-md border border-emerald-200">
                    탑승 {classBoarded}/{classStudents.length}
                  </span>
                  <span className="bg-cyan-50 text-cyan-700 px-2 py-0.5 rounded-md border border-cyan-200">
                    하차 {classDropped}/{classStudents.length}
                  </span>
                  <span className="bg-teal-50 text-teal-700 px-2 py-0.5 rounded-md border border-teal-200">
                    출석 {classAttended}/{classStudents.length}
                  </span>
                </div>
              </div>

              {/* 명단 테이블 (왼쪽부터 탑승, 하차, 출석, 예상위치) */}
              <div className="overflow-x-auto flex-1">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50/80 text-slate-600 font-extrabold border-b border-slate-100">
                    <tr>
                      <th className="py-2.5 px-3.5 whitespace-nowrap">원아명</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-center">탑승 (차량)</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-center">하차 (차량)</th>
                      <th className="py-2.5 px-3 whitespace-nowrap text-center">출석 (담임)</th>
                      <th className="py-2.5 px-3.5 whitespace-nowrap">현재 예상 위치</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-medium">
                    {classStudents.map((st) => {
                      const att = attMap.get(Number(st.id)) || attMap.get(st.id);
                      const bStatus = getStudentBoardStatus(st);
                      const isBoarded = bStatus === 'BOARDED' || bStatus === 'DROPPED';
                      const isDropped = bStatus === 'DROPPED';
                      const isAbs = att?.status === 'ABSENT' || (isViewingToday && bStatus === 'ABSENT');
                      const isAttended = !isAbs && (att ? att.status === 'PRESENT' : (isViewingToday && st.raw?.attendanceStatus === 'PRESENT'));
                      const isSelfPickup = Boolean(st.isNotRiding || bStatus === 'SELF_PICKUP');
                      const est = getEstimatedLocation(st, att);

                      return (
                        <tr key={st.id} className="hover:bg-slate-50/60 transition-colors">
                          {/* 원아명 */}
                          <td className="py-2.5 px-3.5 font-bold text-slate-800 whitespace-nowrap">
                            {(() => {
                              const homonym = getHomonymInfo(st, students);
                              return (
                                <div className="flex items-center gap-1.5">
                                  <span>
                                    {homonym ? homonym.baseName : st.name}
                                    {homonym?.phoneLast4 && (
                                      <span className="ml-1 text-[11px] font-extrabold text-amber-700">({homonym.phoneLast4})</span>
                                    )}
                                  </span>
                                  {st.gender && (
                                    <span className="text-[10px] text-slate-400">({st.gender})</span>
                                  )}
                                </div>
                              );
                            })()}
                          </td>

                          {/* 탑승 (차량교사) */}
                          <td className="py-2.5 px-3 text-center whitespace-nowrap">
                            {isSelfPickup ? (
                              <span className="inline-block px-2 py-0.5 text-[10px] font-bold rounded-md bg-slate-100 text-slate-600 border border-slate-200">
                                직접등원
                              </span>
                            ) : bStatus === 'ABSENT' ? (
                              <span className="inline-block px-2 py-0.5 text-[10px] font-black rounded-md bg-rose-100 text-rose-700 border border-rose-200">
                                미탑승(결석)
                              </span>
                            ) : isBoarded ? (
                              <span className="inline-block px-2 py-0.5 text-[10px] font-black rounded-md bg-emerald-100 text-emerald-800 border border-emerald-300">
                                ✓ 탑승완료
                              </span>
                            ) : (
                              <span className="inline-block px-2 py-0.5 text-[10px] font-bold rounded-md bg-amber-50 text-amber-700 border border-amber-200">
                                탑승대기
                              </span>
                            )}
                          </td>

                          {/* 하차 (차량교사) */}
                          <td className="py-2.5 px-3 text-center whitespace-nowrap">
                            {isSelfPickup ? (
                              <span className="inline-block px-2 py-0.5 text-[10px] font-bold rounded-md bg-slate-100 text-slate-600 border border-slate-200">
                                -
                              </span>
                            ) : bStatus === 'ABSENT' ? (
                              <span className="inline-block px-2 py-0.5 text-[10px] font-bold rounded-md bg-slate-100 text-slate-500 border border-slate-200">
                                -
                              </span>
                            ) : isDropped ? (
                              <span className="inline-block px-2 py-0.5 text-[10px] font-black rounded-md bg-cyan-100 text-cyan-800 border border-cyan-300">
                                ✓ 하차완료
                              </span>
                            ) : isBoarded ? (
                              <span className="inline-block px-2 py-0.5 text-[10px] font-black rounded-md bg-indigo-100 text-indigo-800 border border-indigo-200 animate-pulse">
                                이동중
                              </span>
                            ) : (
                              <span className="inline-block px-2 py-0.5 text-[10px] font-bold rounded-md bg-slate-100 text-slate-500 border border-slate-200">
                                대기
                              </span>
                            )}
                          </td>

                          {/* 출석 (담임교사) */}
                          <td className="py-2.5 px-3 text-center whitespace-nowrap">
                            <div className="flex flex-col items-center gap-0.5">
                              {att?.status === 'ABSENT' || (isViewingToday && bStatus === 'ABSENT') ? (
                                <span className="inline-block px-2 py-0.5 text-[10px] font-black rounded-md bg-rose-100 text-rose-700 border border-rose-200">
                                  결석
                                </span>
                              ) : isAttended ? (
                                <span className="inline-block px-2 py-0.5 text-[10px] font-black rounded-md bg-teal-100 text-teal-800 border border-teal-300">
                                  출석완료
                                </span>
                              ) : att?.status === 'LATE' ? (
                                <span className="inline-block px-2 py-0.5 text-[10px] font-black rounded-md bg-purple-100 text-purple-800 border border-purple-200">
                                  지각
                                </span>
                              ) : att?.status === 'EARLY_LEAVE' ? (
                                <span className="inline-block px-2 py-0.5 text-[10px] font-black rounded-md bg-amber-100 text-amber-800 border border-amber-200">
                                  조퇴
                                </span>
                              ) : (
                                <span className="inline-block px-2 py-0.5 text-[10px] font-bold rounded-md bg-slate-100 text-slate-500 border border-slate-200">
                                  미입력
                                </span>
                              )}
                              {att?.memo && (
                                <span className="text-[10px] text-slate-500 max-w-[120px] truncate" title={att.memo}>
                                  {att.memo}
                                </span>
                              )}
                            </div>
                          </td>

                          {/* 현재 예상 위치 */}
                          <td className="py-2.5 px-3.5 whitespace-nowrap">
                            <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-black border ${est.color}`}>
                              <span className="w-1.5 h-1.5 rounded-full bg-current"></span>
                              <span>{est.label}</span>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })}
      </div>

      {activeClasses.length === 0 && (
        <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center">
          <p className="text-sm font-bold text-slate-600">검색 조건에 맞는 원아가 없습니다.</p>
        </div>
      )}
    </div>
  );

  if (isOverlay) {
    return (
      <div className={`absolute inset-0 z-[2000] bg-slate-50 flex flex-col h-full overflow-hidden transition-all duration-300 ${isClosing ? 'animate-slide-out-right' : 'animate-slide-in-right'}`}>
        {/* Top Header Bar */}
        <div className="bg-white border-b border-slate-200 px-6 py-3.5 flex flex-wrap items-center justify-between gap-3 shadow-xs shrink-0 z-10">
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-6 bg-blue-600 rounded-full inline-block"></span>
              <h1 className="text-xl font-black text-slate-800 tracking-tight">
                원아·학급 관리 &gt; 실시간 출결부
              </h1>
            </div>
            <span className="text-[11px] font-extrabold px-2.5 py-0.5 bg-blue-50 text-blue-700 rounded-full border border-blue-200">
              {activeEducationLevel || '유치원'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {onNavigateTab && (
              <div className="inline-flex p-1 bg-slate-100 rounded-xl gap-1 text-xs font-black">
                <button
                  type="button"
                  onClick={() => onNavigateTab('students')}
                  className="py-1.5 px-3 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-white/70 transition cursor-pointer"
                >
                  👶 원아 명단
                </button>
                <button
                  type="button"
                  onClick={() => onNavigateTab('classes')}
                  className="py-1.5 px-3 rounded-lg text-slate-600 hover:text-slate-900 hover:bg-white/70 transition cursor-pointer"
                >
                  🏫 반 관리
                </button>
                <button
                  type="button"
                  className="py-1.5 px-3 rounded-lg bg-white text-blue-600 shadow-xs border border-slate-200 cursor-default"
                >
                  📋 출결부
                </button>
              </div>
            )}

            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-xl transition cursor-pointer"
                title="닫기"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-6 md:p-8">
          {content}
        </div>
      </div>
    );
  }

  return content;
}
