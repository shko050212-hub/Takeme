import React, { useState, useEffect, useMemo, useCallback, Fragment } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { MapContainer, TileLayer, Polygon, Circle, Marker, Popup, useMap, useMapEvents } from './map/MapKit';
import L from 'leaflet';
import * as turf from '@turf/turf';
import * as XLSX from 'xlsx';
import { useRef } from 'react';
import io from 'socket.io-client';
import LogViewer from './LogViewer';
import MessagePanel from './MessagePanel';
import DocumentManager from './documents/DocumentManager';
import DocumentSidebar from './documents/DocumentSidebar';
import { getOverallExpirySummary } from './documents/documentStorage';
import BoardViewer from './board/BoardViewer';
import BoardSidebar from './board/BoardSidebar';
import { API_BASE_URL } from './config';
import TeacherDashboard from './TeacherDashboard';
import ClassManager from './classes/ClassManager';
import StudentAttendanceViewer from './documents/StudentAttendanceViewer';
import AuthViewer from './auth/AuthViewer';
import ApprovalRequestManager from './ApprovalRequestManager';
import HelpManualCard from './settings/HelpManualCard';
import AdminMainHome from './home/AdminMainHome';
import { formatTeacherName, cleanTeacherBaseName } from './utils/teacherUtil';
import { getHomonymInfo as getHomonymInfoBase, formatStudentName } from './utils/homonymUtil';

export const getHomonymInfo = getHomonymInfoBase;


// Fix Leaflet default icon issue
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png',
  iconUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png',
});

// Helper to generate a random bright color
const getRandomColor = () => {
  const hues = [0, 30, 60, 120, 200, 280, 320]; // Red, Orange, Yellow, Green, Blue, Purple, Pink
  const randomHue = hues[Math.floor(Math.random() * hues.length)];
  return `hsl(${randomHue}, 70%, 50%)`;
};

// 사업자 등록번호 10자리 자동 하이픈 포맷터 (000-00-00000)
const formatBusinessNumber = (value) => {
  if (!value) return '';
  const nums = value.replace(/\D/g, '').slice(0, 10);
  if (nums.length <= 3) return nums;
  if (nums.length <= 5) return `${nums.slice(0, 3)}-${nums.slice(3)}`;
  return `${nums.slice(0, 3)}-${nums.slice(3, 5)}-${nums.slice(5, 10)}`;
};

// 주어진 호차 색상의 톤을 유지하면서 살짝 더 진한 동계열 색상을 계산 (만석 빗금 패턴용 - 검정 느낌 없이 선명한 색상 유지)
export const getDarkerColor = (color, percent = 26) => {
  if (!color || typeof color !== 'string') return '#1e3a8a';
  let hex = color.trim();
  if (hex.startsWith('#')) {
    hex = hex.slice(1);
    if (hex.length === 3) {
      hex = hex.split('').map(c => c + c).join('');
    }
    if (hex.length === 6) {
      const num = parseInt(hex, 16);
      const r = Math.max(0, Math.floor(((num >> 16) & 255) * (1 - percent / 100)));
      const g = Math.max(0, Math.floor(((num >> 8) & 255) * (1 - percent / 100)));
      const b = Math.max(0, Math.floor((num & 255) * (1 - percent / 100)));
      return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
    }
  } else if (hex.startsWith('rgb')) {
    const parts = hex.match(/\d+/g);
    if (parts && parts.length >= 3) {
      const r = Math.max(0, Math.floor(parseInt(parts[0], 10) * (1 - percent / 100)));
      const g = Math.max(0, Math.floor(parseInt(parts[1], 10) * (1 - percent / 100)));
      const b = Math.max(0, Math.floor(parseInt(parts[2], 10) * (1 - percent / 100)));
      return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
    }
  }
  return color;
};

export const getStudentBoardingType = (st) => {
  if (!st) return 'BOTH';
  if (st.boardingType) return st.boardingType;
  if (st.raw && typeof st.raw === 'object') {
    const rawType = st.raw['탑승구분'];
    if (rawType === 'MORNING_ONLY' || rawType === '등원만' || rawType === '등원만 탑승') return 'MORNING_ONLY';
    if (rawType === 'AFTERNOON_ONLY' || rawType === '하원만' || rawType === '하원만 탑승') return 'AFTERNOON_ONLY';
    if (rawType === 'NONE' || rawType === '미탑승') return 'NONE';
    if (rawType === 'BOTH' || rawType === '등·하원') return 'BOTH';
  }
  if (st.isNotRiding || st.raw?.['미탑승'] || st.raw?.['차량미탑승']) return 'NONE';
  if (st.assignedBusId && !st.assignedDepartureBusId) return 'MORNING_ONLY';
  if (!st.assignedBusId && st.assignedDepartureBusId) return 'AFTERNOON_ONLY';
  return 'BOTH';
};

// 거리 계산 헬퍼 (Km 단위)
const calcDistKm = (lat1, lon1, lat2, lon2) => {
  if (!lat1 || !lon1 || !lat2 || !lon2) return Infinity;
  const R = 6371;
  const dLat = (Number(lat2) - Number(lat1)) * Math.PI / 180;
  const dLon = (Number(lon2) - Number(lon1)) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(Number(lat1) * Math.PI / 180) * Math.cos(Number(lat2) * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

// 차량 구역(폴리곤)과의 거리 계산 헬퍼 (Km 단위, 구역 내부이면 0)
const calcDistToBusKm = (stLat, stLng, bus) => {
  if (!stLat || !stLng || !bus?.polygon || bus.polygon.length === 0) return Infinity;
  if (bus.turfPolygon) {
    try {
      if (turf.booleanPointInPolygon(turf.point([Number(stLng), Number(stLat)]), bus.turfPolygon)) return 0;
    } catch (_) {}
  }
  let minDist = Infinity;
  for (const pt of bus.polygon) {
    const d = calcDistKm(stLat, stLng, pt[0], pt[1]);
    if (d < minDist) minDist = d;
  }
  return minDist;
};

// 동명이인 식별 헬퍼는 ./utils/homonymUtil 에서 공용으로 재내보내기함

// 학원 기준 운행 반경 및 버스 구역 예외 검사 헬퍼 (차량 운행 구역 내 학생은 무조건 정상 탑승/할당)
const checkSixKmRule = (st, buses = [], academy = null, maxRadiusKm = 6.0) => {
  if (!st || !st.lat || !st.lng) {
    return { isOutside6km: false, distKm: 0 };
  }
  // 6KM는 경계선이며, 6KM 반경 밖이라도 차량 운행 구역(버스 폴리곤) 내에 위치하면 예외 없이 무조건 정상 탑승/할당
  const isInsideBusZone = buses.some(b => {
    if (!b.turfPolygon) return false;
    try {
      return turf.booleanPointInPolygon(turf.point([Number(st.lng), Number(st.lat)]), b.turfPolygon);
    } catch (_) {
      return false;
    }
  });
  if (isInsideBusZone) {
    return { isOutside6km: false, distKm: 0, isCoveredByBusZone: true };
  }

  // 버스 구역 외부에 위치할 때만 학원 중심 반경(기본 6KM) 경계 초과 여부 체크
  if (!academy || isNaN(academy.lat) || isNaN(academy.lng)) {
    return { isOutside6km: false, distKm: 0 };
  }
  const distKm = calcDistKm(academy.lat, academy.lng, st.lat, st.lng);
  const limitKm = Number(maxRadiusKm || 6.0);
  if (distKm <= limitKm) {
    return { isOutside6km: false, distKm };
  }
  return { isOutside6km: true, distKm };
};

// 요일(MON~FRI) × 방향(MORNING/AFTERNOON) 슬롯 단위 원아 좌표·차량·탑승 여부 해석 헬퍼
export const resolveStudentSlot = (st, operationMode = 'ALL', selectedDay = 'ALL') => {
  if (!st) {
    return { isRiding: false, isSlotOff: true, lat: NaN, lng: NaN, busId: null, stopName: '', time: '', isCustomLocation: false, hasVaryingSchedule: false };
  }

  const bType = getStudentBoardingType(st);
  const baseLat = Number(st.lat !== undefined ? st.lat : st.latitude);
  const baseLng = Number(st.lng !== undefined ? st.lng : st.longitude);
  const weekly = st.raw?.['요일별일정'] || st.raw?.weeklySchedules || st.weeklySchedules || null;
  const schedules = Array.isArray(st.schedules) ? st.schedules : [];

  const isOneTimeStudent = Boolean(
    st.isOneTimeRide ||
    st.oneTimeType ||
    st.raw?.isTemporaryRide ||
    st.raw?.rideType === 'TODAY_ONLY' ||
    st.raw?.isTemporaryLocation
  );

  // 요일별 상이 여부 요약 계산 (전체 보기 팝업 안내용)
  const hasVaryingSchedule = (() => {
    const days = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
    const locSet = new Set();
    const busSet = new Set();
    let hasOffDay = false;
    for (const d of days) {
      const scIn = schedules.find(s => s.dayOfWeek === d && s.type === 'BOARDING');
      const scOut = schedules.find(s => s.dayOfWeek === d && s.type === 'ALIGHTING');
      const w = weekly?.[d];
      if (w?.enabled === false || (scIn && scIn.isRiding === false && scOut && scOut.isRiding === false)) {
        hasOffDay = true;
        continue;
      }
      if (scIn?.isCustomLocation || scOut?.isCustomLocation) return true;
      if (w?.inLocation) locSet.add(String(w.inLocation).trim());
      if (scIn?.assignedVehicle?.id) busSet.add(scIn.assignedVehicle.id);
    }
    return hasOffDay || locSet.size > 1 || busSet.size > 1;
  })();

  if (selectedDay !== 'ALL') {
    const wDay = weekly?.[selectedDay] || null;
    const scIn = schedules.find(s => s.dayOfWeek === selectedDay && s.type === 'BOARDING');
    const scOut = schedules.find(s => s.dayOfWeek === selectedDay && s.type === 'ALIGHTING');

    const inRiding =
      !st.isNotRiding &&
      bType !== 'NONE' &&
      bType !== 'AFTERNOON_ONLY' &&
      wDay?.enabled !== false &&
      wDay?.inEnabled !== false &&
      (scIn ? scIn.isRiding !== false : true);
    const outRiding =
      !st.isNotRiding &&
      bType !== 'NONE' &&
      bType !== 'MORNING_ONLY' &&
      wDay?.enabled !== false &&
      wDay?.outEnabled !== false &&
      (scOut ? scOut.isRiding !== false : true);

    const pickMorning =
      operationMode === 'MORNING'
        ? true
        : operationMode === 'AFTERNOON'
        ? false
        : (inRiding || !outRiding);

    const isRiding = isOneTimeStudent
      ? true
      : operationMode === 'MORNING'
      ? inRiding
      : operationMode === 'AFTERNOON'
      ? outRiding
      : (inRiding || outRiding);

    const activeSched = pickMorning ? scIn : scOut;
    const latCandidate =
      activeSched && activeSched.latitude != null && Number(activeSched.latitude) !== 0
        ? Number(activeSched.latitude)
        : (pickMorning
          ? (wDay?.inLat != null ? Number(wDay.inLat) : baseLat)
          : (wDay?.outLat != null ? Number(wDay.outLat) : baseLat));
    const lngCandidate =
      activeSched && activeSched.longitude != null && Number(activeSched.longitude) !== 0
        ? Number(activeSched.longitude)
        : (pickMorning
          ? (wDay?.inLng != null ? Number(wDay.inLng) : baseLng)
          : (wDay?.outLng != null ? Number(wDay.outLng) : baseLng));

    let busId = null;
    if (isRiding) {
      if (activeSched) {
        busId = activeSched.assignedVehicle ? activeSched.assignedVehicle.id : (activeSched.assignedVehicleId || null);
      } else if (pickMorning && wDay && wDay.resolvedInBusId !== undefined) {
        busId = wDay.resolvedInBusId || null;
      } else if (!pickMorning && wDay && wDay.resolvedOutBusId !== undefined) {
        busId = wDay.resolvedOutBusId || null;
      } else {
        busId = pickMorning ? st.assignedBusId : (st.assignedDepartureBusId || st.assignedBusId);
      }
    }

    const stopName = pickMorning
      ? (activeSched?.stopName || activeSched?.address || wDay?.inLocation || st.boardingLocation || st.address || '')
      : (activeSched?.stopName || activeSched?.address || wDay?.outLocation || st.dropoffLocation || st.boardingLocation || st.address || '');
    const time = pickMorning
      ? (activeSched?.time || wDay?.inTime || st.boardingTime || st.raw?.['등원시간'] || '')
      : (activeSched?.time || wDay?.outTime || st.dropoffTime || st.raw?.['하원시간'] || '');

    return {
      isRiding,
      isSlotOff: !isRiding && !st.isNotRiding && bType !== 'NONE',
      lat: Number.isFinite(latCandidate) ? latCandidate : baseLat,
      lng: Number.isFinite(lngCandidate) ? lngCandidate : baseLng,
      busId,
      stopName,
      time,
      isCustomLocation: Boolean(activeSched?.isCustomLocation),
      hasVaryingSchedule,
    };
  }

  // selectedDay === 'ALL'
  const isAfternoon = operationMode === 'AFTERNOON';
  const isMorning = operationMode === 'MORNING';
  const isRiding = isOneTimeStudent
    ? true
    : (!st.isNotRiding && bType !== 'NONE' && !(isMorning && bType === 'AFTERNOON_ONLY') && !(isAfternoon && bType === 'MORNING_ONLY'));
  const busId = !isRiding
    ? null
    : isAfternoon
    ? (st.assignedDepartureBusId || st.assignedBusId)
    : isMorning
    ? st.assignedBusId
    : (st.assignedBusId || st.assignedDepartureBusId);
  const stopName = isAfternoon
    ? (st.dropoffLocation || st.boardingLocation || st.address || '')
    : (st.boardingLocation || st.address || '');
  const time = isAfternoon
    ? (st.dropoffTime || st.raw?.['하원시간'] || '')
    : (st.boardingTime || st.raw?.['등원시간'] || '');

  return {
    isRiding,
    isSlotOff: false,
    lat: baseLat,
    lng: baseLng,
    busId,
    stopName,
    time,
    isCustomLocation: false,
    hasVaryingSchedule,
  };
};

// 증차 필요 원아 판별 헬퍼 (지도 마커 및 사이드바/원아관리 목록 100% 동기화 · 요일/방향 슬롯 반영)
export const getStudentExtraBusInfo = (st, buses = [], students = [], operationMode = 'ALL', selectedDay = 'ALL', academy = null, academyRadiusKm = 6.0) => {
  if (!st) return { needsExtraBus: false };
  const bType = getStudentBoardingType(st);

  // Filter out students who don't ride during the selected operation mode
  if (operationMode === 'MORNING' && bType === 'AFTERNOON_ONLY') return { needsExtraBus: false };
  if (operationMode === 'AFTERNOON' && bType === 'MORNING_ONLY') return { needsExtraBus: false };

  const slot = resolveStudentSlot(st, operationMode, selectedDay);
  if (selectedDay !== 'ALL' && slot.isSlotOff) {
    return { needsExtraBus: false, isSlotOff: true };
  }

  const displayLat = slot.lat;
  const displayLng = slot.lng;
  const displayBusId = slot.busId;

  const isOneTimeStudent = Boolean(
    st.isOneTimeRide ||
    st.oneTimeType ||
    st.raw?.isTemporaryRide ||
    st.raw?.rideType === 'TODAY_ONLY' ||
    st.raw?.isTemporaryLocation
  );

  const sixKmCheck = checkSixKmRule({ lat: displayLat, lng: displayLng }, buses, academy, academyRadiusKm);
  const isOutside6kmNotRiding = Boolean(sixKmCheck.isOutside6km && !st.isNotRiding && bType !== 'NONE' && !isOneTimeStudent);
  const isPureNotRiding = Boolean((st.isNotRiding || bType === 'NONE' || isOutside6kmNotRiding) && !isOneTimeStudent);

  const isApprovalPending = Boolean(
    (st.dailyApprovalStatus === 'PENDING' || st.raw?.approvalStatus === 'PENDING' || st.raw?.paymentStatus === 'PENDING') &&
    st.dailyApprovalStatus !== 'APPROVED'
  );

  if (isPureNotRiding || isApprovalPending) {
    return { 
      needsExtraBus: false, 
      isPureNotRiding, 
      isApprovalPending, 
      isOneTimeStudent,
      isOutside6kmNotRiding,
      displayLat,
      displayLng,
      displayBusId,
      slot
    };
  }

  const assignedBus = displayBusId ? buses.find(b => b.id === displayBusId) : null;
  let isInsideAssignedZone = false;
  if (assignedBus?.turfPolygon && !isNaN(displayLat) && !isNaN(displayLng)) {
    try {
      isInsideAssignedZone = turf.booleanPointInPolygon(turf.point([displayLng, displayLat]), assignedBus.turfPolygon);
    } catch (_) {
      isInsideAssignedZone = false;
    }
  }

  // 정원 초과는 현재 선택된 (요일, 오전/오후) 슬롯 기준으로 정확히 산출
  const countRidersForBus = (busId) => {
    if (!busId) return 0;
    if (selectedDay !== 'ALL') {
      return students.filter(s => {
        if (s.isAbsence || s.boardStatus === 'ABSENT') return false;
        const sSlot = resolveStudentSlot(s, operationMode, selectedDay);
        return sSlot.isRiding && sSlot.busId === busId;
      }).length;
    }
    const days = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
    const dirs = operationMode === 'ALL' ? ['MORNING', 'AFTERNOON'] : [operationMode];
    let peak = 0;
    for (const d of days) {
      for (const dir of dirs) {
        const cnt = students.filter(s => {
          if (s.isAbsence || s.boardStatus === 'ABSENT') return false;
          const sSlot = resolveStudentSlot(s, dir, d);
          return sSlot.isRiding && sSlot.busId === busId;
        }).length;
        if (cnt > peak) peak = cnt;
      }
    }
    return peak;
  };

  const currentBusRiderCount = countRidersForBus(displayBusId);
  const isOverCapacity = currentBusRiderCount > (assignedBus?.capacity || 25);
  const isUnassigned = !displayBusId;

  let needsExtraBus = Boolean(st.needsExtraBus || st.raw?.needsExtraBus || st.raw?.['증차필요'] || st.raw?.['중차필요']);
  let reason = needsExtraBus ? '수동 등록' : null;

  if (isOverCapacity) {
    needsExtraBus = true;
    reason = `정원 초과 (${assignedBus?.name || '배정 차량'} ${currentBusRiderCount}/${assignedBus?.capacity || 25}명)`;
  } else if (isUnassigned || !isInsideAssignedZone) {
    const hasAvailableNearbyBus = buses.some(b => {
      if (b.id === assignedBus?.id) return false;
      if (countRidersForBus(b.id) >= (b.capacity || 25)) return false;
      return calcDistToBusKm(displayLat, displayLng, b) <= 5.0;
    });
    if (!hasAvailableNearbyBus) {
      needsExtraBus = true;
      reason = isUnassigned ? '미배차 (주변 5km 내 여유 차량 없음)' : '구역 외 (주변 5km 내 대체 차량 없음)';
    }
  }

  return {
    needsExtraBus,
    reason,
    isOverCapacity,
    isUnassigned,
    isInsideAssignedZone,
    isPureNotRiding,
    isApprovalPending,
    isOneTimeStudent,
    isOutside6kmNotRiding,
    displayLat,
    displayLng,
    displayBusId,
    assignedBus,
    slot
  };
};

// 차량별 정규 탑승자와 당일 1회 탑승자 분류 및 총 탑승 인원 산출 헬퍼 (요일·방향 슬롯 반영)
export const getBusRiderDetails = (bus, studentList = [], operationMode = 'ALL', selectedDay = 'ALL') => {
  if (!bus || !Array.isArray(studentList)) {
    return { totalRiders: [], regularStudents: [], oneTimeStudents: [], isFull: false, totalCount: 0, capacity: 25 };
  }
  const capacity = Number(bus.capacity) || 25;

  const totalRiders = studentList.filter(st => {
    const bType = getStudentBoardingType(st);
    const isOneTime = Boolean(
      st.isOneTimeRide ||
      st.oneTimeType ||
      st.raw?.isTemporaryRide ||
      st.raw?.rideType === 'TODAY_ONLY' ||
      st.raw?.isTemporaryLocation
    );

    if ((bType === 'NONE' || st.isNotRiding || st.isAbsence || st.boardStatus === 'ABSENT') && !isOneTime) return false;

    if (selectedDay !== 'ALL') {
      if (operationMode === 'ALL') {
        const mSlot = resolveStudentSlot(st, 'MORNING', selectedDay);
        const aSlot = resolveStudentSlot(st, 'AFTERNOON', selectedDay);
        return (mSlot.isRiding && mSlot.busId === bus.id) || (aSlot.isRiding && aSlot.busId === bus.id);
      }
      const slot = resolveStudentSlot(st, operationMode, selectedDay);
      return slot.isRiding && slot.busId === bus.id;
    }

    // selectedDay === 'ALL': 기본 배차 또는 월~금 중 하루라도 이 차량을 타는 원아 포함
    const days = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
    if (Array.isArray(st.schedules) && st.schedules.length > 0) {
      const dirs = operationMode === 'ALL' ? ['MORNING', 'AFTERNOON'] : [operationMode];
      for (const d of days) {
        for (const dir of dirs) {
          const sSlot = resolveStudentSlot(st, dir, d);
          if (sSlot.isRiding && sSlot.busId === bus.id) return true;
        }
      }
      return false;
    }

    if (operationMode === 'MORNING') {
      if (bType === 'AFTERNOON_ONLY') return false;
      return st.assignedBusId === bus.id;
    } else if (operationMode === 'AFTERNOON') {
      if (bType === 'MORNING_ONLY') return false;
      const depBusId = st.assignedDepartureBusId || st.assignedBusId;
      return depBusId === bus.id;
    } else {
      const matchesMorning = st.assignedBusId === bus.id && bType !== 'AFTERNOON_ONLY';
      const depBusId = st.assignedDepartureBusId || st.assignedBusId;
      const matchesAfternoon = depBusId === bus.id && bType !== 'MORNING_ONLY';
      return matchesMorning || matchesAfternoon;
    }
  });

  const oneTimeStudents = totalRiders.filter(st => {
    return Boolean(
      st.isOneTimeRide ||
      st.oneTimeType ||
      st.raw?.isTemporaryRide ||
      st.raw?.rideType === 'TODAY_ONLY' ||
      st.raw?.isTemporaryLocation ||
      (st.isNotRiding && (st.boardStatus === 'WAITING' || st.boardStatus === 'BOARDED'))
    );
  });

  const regularStudents = totalRiders.filter(st => !oneTimeStudents.includes(st));

  // 만석 판정: 특정 요일 선택 시 해당 요일 인원 기준, 전체 선택 시 월~금 슬롯 중 최대(피크) 탑승 인원 기준
  let effectiveLoadCount = totalRiders.length;
  if (selectedDay === 'ALL') {
    const days = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
    const dirs = operationMode === 'ALL' ? ['MORNING', 'AFTERNOON'] : [operationMode];
    let peak = 0;
    for (const d of days) {
      for (const dir of dirs) {
        const cnt = totalRiders.filter(st => {
          const sSlot = resolveStudentSlot(st, dir, d);
          return sSlot.isRiding && sSlot.busId === bus.id;
        }).length;
        if (cnt > peak) peak = cnt;
      }
    }
    effectiveLoadCount = peak;
  }
  const isFull = effectiveLoadCount >= capacity;

  return {
    totalRiders,
    regularStudents,
    oneTimeStudents,
    isFull,
    totalCount: totalRiders.length,
    peakCount: effectiveLoadCount,
    capacity
  };
};


function MapBoundsFit({ buses, academy }) {
  const map = useMap();
  useEffect(() => {
    try {
      const allPoints = [];
      const acLat = Number(academy?.lat);
      const acLng = Number(academy?.lng);
      if (Number.isFinite(acLat) && Number.isFinite(acLng) && (acLat !== 0 || acLng !== 0)) {
        allPoints.push([acLat, acLng]);
      }
      (buses || []).forEach(bus => {
        if (Array.isArray(bus?.points)) {
          bus.points.forEach(pt => {
            const pLat = Number(Array.isArray(pt) ? pt[0] : pt?.lat);
            const pLng = Number(Array.isArray(pt) ? pt[1] : pt?.lng);
            if (Number.isFinite(pLat) && Number.isFinite(pLng) && (pLat !== 0 || pLng !== 0)) {
              allPoints.push([pLat, pLng]);
            }
          });
        }
      });
      
      if (allPoints.length > 0) {
        const bounds = L.latLngBounds(allPoints);
        if (bounds && typeof bounds.isValid === 'function' && bounds.isValid()) {
          map.fitBounds(bounds, { padding: [50, 50], maxZoom: 16 });
        }
      }
    } catch (e) {
      console.warn('[map] MapBoundsFit error:', e);
    }
  }, [buses, academy, map]);
  return null;
}

function MapCenterOnStudent({ selectedStudentLocation }) {
  const map = useMap();
  useEffect(() => {
    try {
      const sLat = Number(selectedStudentLocation?.lat);
      const sLng = Number(selectedStudentLocation?.lng);
      if (Number.isFinite(sLat) && Number.isFinite(sLng) && (sLat !== 0 || sLng !== 0)) {
        map.flyTo([sLat, sLng], 17, {
          duration: 1.2,
        });
      }
    } catch (e) {
      console.warn('[map] MapCenterOnStudent error:', e);
    }
  }, [selectedStudentLocation, map]);
  return null;
}

// 지도 범례 및 외부 요청에 따라 구역(Bounds) 또는 특정 좌표로 부드럽게 지도를 포커스하는 헬퍼
function MapFocusHandler({ focusTarget }) {
  const map = useMap();
  useEffect(() => {
    if (!focusTarget) return;
    try {
      if (focusTarget.bounds && typeof focusTarget.bounds.isValid === 'function' && focusTarget.bounds.isValid()) {
        map.fitBounds(focusTarget.bounds, { padding: [60, 60], maxZoom: 16 });
      } else if (focusTarget.center) {
        const cLat = Number(Array.isArray(focusTarget.center) ? focusTarget.center[0] : focusTarget.center?.lat);
        const cLng = Number(Array.isArray(focusTarget.center) ? focusTarget.center[1] : focusTarget.center?.lng);
        if (Number.isFinite(cLat) && Number.isFinite(cLng)) {
          map.flyTo([cLat, cLng], focusTarget.zoom || 16, { duration: 1.2 });
        }
      }
    } catch (e) {
      console.error('Map focus error:', e);
    }
  }, [focusTarget, map]);
  return null;
}

// 차량 만석 시 45도 대각선 빗금(Hatched Pattern)을 Leaflet SVG 레이어에 주입하는 컴포넌트
function MapPatternDefs({ buses }) {
  const map = useMap();
  useEffect(() => {
    const updateDefs = () => {
      try {
        const overlayPane = map.getPanes()?.overlayPane;
        if (!overlayPane) return;
        const svg = overlayPane.querySelector('svg');
        if (!svg) return;

        let defs = svg.querySelector('defs#leaflet-hatched-defs');
        if (!defs) {
          defs = document.createElementNS('http://www.w3.org/2000/svg', 'defs');
          defs.setAttribute('id', 'leaflet-hatched-defs');
          svg.insertBefore(defs, svg.firstChild);
        }

        let innerContent = '';
        (buses || []).forEach(bus => {
          const busColor = bus.color || '#2563eb';
          const darkStripeColor = getDarkerColor(busColor, 26);
          innerContent += `
            <pattern id="stripe-pattern-${bus.id}" patternUnits="userSpaceOnUse" width="16" height="16" patternTransform="rotate(45 0 0)">
              <rect width="16" height="16" fill="${busColor}" fill-opacity="0.22" />
              <line x1="0" y1="0" x2="0" y2="16" stroke="${darkStripeColor}" stroke-width="4" stroke-opacity="0.95" stroke-linecap="square" />
              <line x1="16" y1="0" x2="16" y2="16" stroke="${darkStripeColor}" stroke-width="4" stroke-opacity="0.95" stroke-linecap="square" />
            </pattern>
          `;
        });
        defs.innerHTML = innerContent;
      } catch (err) {
        console.warn('MapPatternDefs inject error:', err);
      }
    };

    updateDefs();
    map.on('layeradd layerremove zoomend moveend', updateDefs);
    const timer = setTimeout(updateDefs, 300);
    return () => {
      map.off('layeradd layerremove zoomend moveend', updateDefs);
      clearTimeout(timer);
    };
  }, [buses, map]);

  return null;
}

function ZoneEditEvents({ isAddingPoint, onAddPoint }) {
  useMapEvents({
    click(e) {
      if (isAddingPoint) {
        onAddPoint([e.latlng.lat, e.latlng.lng]);
      }
    },
  });
  return null;
}

function PickupPointEvents({ isAddingPickupPoint, onAddPickupPoint }) {
  useMapEvents({
    click(e) {
      if (isAddingPickupPoint) {
        onAddPickupPoint([e.latlng.lat, e.latlng.lng]);
      }
    },
  });
  return null;
}

export default function Dashboard({ initialEducationLevel } = {}) {
  const location = useLocation();
  const navigate = useNavigate();
  const fileInputRef = useRef(null);

  // 현재 교육 부문 (유치원, 초등부, 중,고등부)
  const activeEducationLevel = useMemo(() => {
    if (location.pathname.includes('/elementary')) return '초등부';
    if (location.pathname.includes('/middle-high')) return '중,고등부';
    if (location.pathname.includes('/kindergarten')) return '유치원';
    return initialEducationLevel || localStorage.getItem('takeme_selected_education_level') || '유치원';
  }, [location.pathname, initialEducationLevel]);

  // 부문별 맞춤형 용어 및 UI 테마
  const terms = useMemo(() => {
    const isKinder = activeEducationLevel === '유치원';
    const isElem = activeEducationLevel === '초등부';
    return {
      student: isKinder ? '원아' : '학생',
      students: isKinder ? '원생' : '학생',
      academy: isKinder ? '유치원' : (isElem ? '초등학교/학원' : '중·고등학교/학원'),
      institution: isKinder ? '유치원' : (isElem ? '초등부 기관' : '중·고등부 기관'),
      class: isKinder ? '반' : '학급',
      board: isKinder ? '원아 앨범 & 게시판' : (isElem ? '알림장 & 게시판' : '공지 & 커뮤니티'),
      authCode: isKinder ? '원 인증코드' : '기관 인증코드',
      themeBg: isKinder ? 'bg-blue-700' : (isElem ? 'bg-emerald-700' : 'bg-indigo-800'),
      themeHover: isKinder ? 'hover:bg-blue-600' : (isElem ? 'hover:bg-emerald-600' : 'hover:bg-indigo-700'),
      themeBtn: isKinder ? 'bg-blue-600 hover:bg-blue-700 text-white' : (isElem ? 'bg-emerald-600 hover:bg-emerald-700 text-white' : 'bg-indigo-600 hover:bg-indigo-700 text-white'),
      themeBtnSecondary: isKinder ? 'bg-blue-50 text-blue-700 hover:bg-blue-100 border-blue-200' : (isElem ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border-emerald-200' : 'bg-indigo-50 text-indigo-700 hover:bg-indigo-100 border-indigo-200'),
      themeText: isKinder ? 'text-blue-700' : (isElem ? 'text-emerald-700' : 'text-indigo-700'),
      themeBadge: isKinder ? 'bg-blue-100 text-blue-800 border-blue-200' : (isElem ? 'bg-emerald-100 text-emerald-800 border-emerald-300' : 'bg-indigo-100 text-indigo-800 border-indigo-300'),
      themeGradient: isKinder ? 'from-blue-600 to-indigo-600' : (isElem ? 'from-emerald-600 to-teal-700' : 'from-indigo-600 to-purple-800'),
      themeRing: isKinder ? 'ring-blue-500' : (isElem ? 'ring-emerald-500' : 'ring-indigo-500'),
      icon: isKinder ? '🏫' : (isElem ? '🎒' : '🎓')
    };
  }, [activeEducationLevel]);

  // Multi-tenant User Context
  const currentUser = (() => {
    try {
      return JSON.parse(localStorage.getItem('takeme_user') || '{}');
    } catch (e) {
      return {};
    }
  })();
  const isAuthenticated = Boolean(currentUser && currentUser.id && currentUser.role);
  const isTeacherRole = currentUser.role === 'TEACHER' || currentUser.role === 'HOMEROOM_TEACHER' || currentUser.role === 'SHUTTLE_TEACHER';
  const isWebAdmin = currentUser.role === 'ACADEMY_ADMIN' || currentUser.role === 'SUPER_ADMIN' || currentUser.role === 'DESK_STAFF';
  const isWebAllowedUser = isWebAdmin || isTeacherRole;

  useEffect(() => {
    if (!isAuthenticated || !isWebAllowedUser) {
      localStorage.removeItem('takeme_token');
      localStorage.removeItem('takeme_refresh_token');
      localStorage.removeItem('takeme_user');
      navigate('/', { replace: true });
    }
  }, [isAuthenticated, isWebAllowedUser, navigate]);

  // 동시 접속 감지 주기적 세션 체크 (10초 주기)
  useEffect(() => {
    if (!isAuthenticated || !isWebAllowedUser) return;
    const sessionTimer = setInterval(async () => {
      const token = localStorage.getItem('takeme_token');
      if (!token) return;
      try {
        const res = await fetch(`${API_BASE_URL}/auth/session-check`);
        if (res.status === 401 && !window._isAuthRedirecting) {
          window._isAuthRedirecting = true;
          localStorage.removeItem('takeme_token');
          localStorage.removeItem('takeme_refresh_token');
          localStorage.removeItem('takeme_user');
          alert('토큰 초기화 되어 다시 로그인이 필요합니다.');
          window.location.href = '/';
        }
      } catch (err) {
        // network error
      }
    }, 10000);

    return () => clearInterval(sessionTimer);
  }, [isAuthenticated, isWebAdmin]);
  const isSuperAdmin = currentUser.role === 'SUPER_ADMIN';
  const [allAcademies, setAllAcademies] = useState([]);
  const [selectedAcademyId, setSelectedAcademyId] = useState(() => {
    if (!isSuperAdmin) {
      const userEdu = currentUser?.educationLevel || '유치원';
      return userEdu === activeEducationLevel ? (currentUser.academyId || null) : null;
    }
    const saved = Number(localStorage.getItem(`takeme_selected_academy_id_${activeEducationLevel}`));
    return saved && !isNaN(saved) ? saved : null;
  });

  useEffect(() => {
    if (!isSuperAdmin) {
      const userEdu = currentUser?.educationLevel || '유치원';
      if (userEdu !== activeEducationLevel) {
        setSelectedAcademyId(null);
      } else if (currentUser?.academyId && selectedAcademyId !== currentUser.academyId) {
        setSelectedAcademyId(currentUser.academyId);
      }
    }
  }, [isSuperAdmin, currentUser?.academyId, currentUser?.educationLevel, activeEducationLevel]);

  const [buses, setBuses] = useState([]);
  const [students, setStudents] = useState([]); // Array of { name, address, lat, lng, assignedBusId, color }
  const [selectedBusId, setSelectedBusId] = useState(null);
  const [activeTab, setActiveTab] = useState('home'); // 'home', 'status', 'buses', 'students', 'classes', 'auth', 'approvals', 'log', 'messages', 'documents', 'board', 'settings'
  const [isLogClosing, setIsLogClosing] = useState(false);
  const [isMessageClosing, setIsMessageClosing] = useState(false);
  const [isDocumentsClosing, setIsDocumentsClosing] = useState(false);
  const [isBoardClosing, setIsBoardClosing] = useState(false);
  const [isClassesClosing, setIsClassesClosing] = useState(false);
  const [isAttendanceClosing, setIsAttendanceClosing] = useState(false);
  const [hasUnsavedClassChanges, setHasUnsavedClassChanges] = useState(false);
  const [isAuthClosing, setIsAuthClosing] = useState(false);
  const [isApprovalsClosing, setIsApprovalsClosing] = useState(false);
  const [authTab, setAuthTab] = useState('STUDENT'); // 'STUDENT' | 'STAFF' | 'TEACHER' | 'SUBSTITUTE'
  const [boardSelectedClass, setBoardSelectedClass] = useState('ALL');
  const [boardSearchKeyword, setBoardSearchKeyword] = useState('');
  const [isCreatingBoardPost, setIsCreatingBoardPost] = useState(false);
  const [boardPosts, setBoardPosts] = useState([]);
  const [editingBus, setEditingBus] = useState(null);
  const [showAddBusModal, setShowAddBusModal] = useState(false);
  const [newBusForm, setNewBusForm] = useState({
    name: '',
    busNumber: '',
    plateNumber: '',
    driverName: '',
    driverPhone: '',
    teacherName: '',
    teacherPhone: '',
    capacity: 25,
    color: '#1d4ed8',
  });
  const [isProcessing, setIsProcessing] = useState(false);
  const [teachers, setTeachers] = useState([]);
  const [selectedTeacherClasses, setSelectedTeacherClasses] = useState({});
  const [isAssigningClass, setIsAssigningClass] = useState(false);
  const [isExportingExcel, setIsExportingExcel] = useState(false);

  // 명단 엑셀 다운로드 대상 선택 및 OTP 인증 모달 상태
  const [exportTargets, setExportTargets] = useState({
    students: true,
    teachers: true,
    drivers: true,
  });
  const [isOtpModalOpen, setIsOtpModalOpen] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [otpError, setOtpError] = useState('');
  const [isVerifyingOtp, setIsVerifyingOtp] = useState(false);

  // Custom Created Classes State (persisted per academy)
  const [customClasses, setCustomClasses] = useState(() => {
    try {
      const saved = localStorage.getItem(`takeme_custom_classes_${selectedAcademyId || 'default'}`);
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error(e);
    }
    return ['햇살반', '열매반', '새싹반'];
  });

  // Dynamic Kindergarten Classes Extractor
  const availableClasses = useMemo(() => {
    const classSet = new Set(customClasses || []);
    students.forEach(st => {
      let raw = st?.raw;
      if (typeof raw === 'string') {
        try { raw = JSON.parse(raw); } catch(e) {}
      }
      if (raw && raw['반명'] && String(raw['반명']).trim() && raw['반명'] !== '미배정') {
        classSet.add(String(raw['반명']).trim());
      }
      if (raw && raw['반'] && String(raw['반']).trim() && raw['반'] !== '미배정') {
        classSet.add(String(raw['반']).trim());
      }
    });
    teachers.forEach(t => {
      if (t.assignedClass && String(t.assignedClass).trim() && t.assignedClass !== '미배정') {
        classSet.add(String(t.assignedClass).trim());
      }
    });
    if (classSet.size === 0) return ['햇살반', '열매반', '새싹반'];
    return Array.from(classSet).sort();
  }, [students, teachers, customClasses]);

  // Messaging States
  const [msgSelectedBusId, setMsgSelectedBusId] = useState(null);
  const [msgTargetDriver, setMsgTargetDriver] = useState(false);
  const [msgTargetTeacher, setMsgTargetTeacher] = useState(false);
  const [msgTargetStudents, setMsgTargetStudents] = useState([]); // array of student IDs

  // Sort Buses numerically by vehicle number or name (e.g., 1호차, 2호차, 10호차)
  const sortedBuses = useMemo(() => {
    return [...buses].sort((a, b) => {
      const matchA = (a.name || '').match(/\d+/);
      const matchB = (b.name || '').match(/\d+/);
      const numA = matchA ? parseInt(matchA[0], 10) : (Number(a.busNumber) || 999999);
      const numB = matchB ? parseInt(matchB[0], 10) : (Number(b.busNumber) || 999999);

      if (numA !== numB) {
        return numA - numB;
      }
      return (a.name || '').localeCompare(b.name || '', 'ko-KR', { numeric: true });
    });
  }, [buses]);

  // Batch messaging selections helpers
  const isMsgAllSelected = useMemo(() => {
    const isStudentsAll = students.length === 0 || msgTargetStudents.length === students.length;
    return msgTargetDriver && msgTargetTeacher && isStudentsAll;
  }, [msgTargetDriver, msgTargetTeacher, msgTargetStudents, students]);

  const isMsgAllParentsSelected = useMemo(() => {
    return students.length > 0 && msgTargetStudents.length === students.length;
  }, [msgTargetStudents, students]);

  const handleToggleSelectAllMsg = () => {
    if (isMsgAllSelected) {
      setMsgTargetDriver(false);
      setMsgTargetTeacher(false);
      setMsgTargetStudents([]);
      setMsgSelectedBusId(null);
    } else {
      setMsgTargetDriver(true);
      setMsgTargetTeacher(true);
      setMsgTargetStudents(students.map(s => s.id));
      setMsgSelectedBusId('ALL');
    }
  };

  const handleToggleAllDriversMsg = () => {
    if (msgTargetDriver) {
      setMsgTargetDriver(false);
      if (!msgTargetTeacher && msgTargetStudents.length === 0) {
        setMsgSelectedBusId(null);
      }
    } else {
      setMsgTargetDriver(true);
      if (!msgSelectedBusId) {
        setMsgSelectedBusId('ALL');
      }
    }
  };

  const handleToggleAllTeachersMsg = () => {
    if (msgTargetTeacher) {
      setMsgTargetTeacher(false);
      if (!msgTargetDriver && msgTargetStudents.length === 0) {
        setMsgSelectedBusId(null);
      }
    } else {
      setMsgTargetTeacher(true);
      if (!msgSelectedBusId) {
        setMsgSelectedBusId('ALL');
      }
    }
  };

  const handleToggleAllParentsMsg = () => {
    if (isMsgAllParentsSelected) {
      setMsgTargetStudents([]);
      if (!msgTargetDriver && !msgTargetTeacher) {
        setMsgSelectedBusId(null);
      }
    } else {
      setMsgTargetStudents(students.map(s => s.id));
      if (!msgSelectedBusId) {
        setMsgSelectedBusId('ALL');
      }
    }
  };

  const handleResetMsgSelections = () => {
    setMsgTargetDriver(false);
    setMsgTargetTeacher(false);
    setMsgTargetStudents([]);
    setMsgSelectedBusId(null);
  };

  // Legal Expiry Urgent Count State
  const [urgentExpiryCount, setUrgentExpiryCount] = useState(0);

  useEffect(() => {
    const updateExpiryStatus = () => {
      try {
        const summary = getOverallExpirySummary(buses, activeEducationLevel);
        setUrgentExpiryCount(summary.urgentCount);
      } catch (e) {
        console.error('만료 현황 확인 실패:', e);
      }
    };
    updateExpiryStatus();
    window.addEventListener('takeme_expiry_changed', updateExpiryStatus);
    return () => window.removeEventListener('takeme_expiry_changed', updateExpiryStatus);
  }, [buses, activeEducationLevel]);

  // Pending Approval Requests Count State
  const [pendingApprovalCount, setPendingApprovalCount] = useState(0);

  const fetchPendingApprovalCount = useCallback(async () => {
    if (isTeacherRole) return;
    try {
      const token = localStorage.getItem('takeme_token') || localStorage.getItem('token') || '';
      const res = await fetch(`${API_BASE_URL}/approval/admin?status=PENDING`, {
        headers: {
          'Authorization': token ? `Bearer ${token}` : '',
          'x-academy-id': String(selectedAcademyId || ''),
        },
      });
      if (res.ok) {
        const data = await res.json();
        setPendingApprovalCount(Array.isArray(data) ? data.filter(r => r.status === 'PENDING').length : 0);
      }
    } catch (_) {}
  }, [selectedAcademyId, isTeacherRole]);

  useEffect(() => {
    fetchPendingApprovalCount();
  }, [fetchPendingApprovalCount]);

  // Real-time Director Alert State
  const [directorAlertToast, setDirectorAlertToast] = useState(null);
  const [unreadAlertCount, setUnreadAlertCount] = useState(0);
  const [messageInitialRoomType, setMessageInitialRoomType] = useState(null);

  // Map Legend Visibility Toggle State (항목 클릭 시 보이기/숨기기)
  const [legendVisibility, setLegendVisibility] = useState({
    extraBus: true,   // 증차 필요 (!)
    fullBus: true,    // 정원 충원 (빗금 표시)
    oneTime: true,    // 당일 1회 탑승 (1)
    notRiding: true,  // 셔틀 미탑승 (회색)
    unassigned: true, // 정규 미배정 (구역 밖)
  });
  const [isLegendCollapsed, setIsLegendCollapsed] = useState(false);

  const toggleLegendItem = (key) => {
    setLegendVisibility(prev => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const playAlertChime = () => {
    try {
      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, audioCtx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, audioCtx.currentTime + 0.15);
      gain.gain.setValueAtTime(0.15, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.35);
    } catch (e) {
      // Audio context may require user gesture
    }
  };

  const handleIncomingDirectorAlert = (alertData) => {
    if (!alertData) return;
    const toastObj = {
      id: alertData.id || Date.now(),
      category: alertData.category || 'GENERAL',
      title: alertData.title || '원내 실시간 변동 알림',
      message: alertData.message || alertData.content || '',
      timestamp: alertData.timestamp || new Date().toISOString(),
      data: alertData.data,
    };
    setDirectorAlertToast(toastObj);
    setUnreadAlertCount(prev => prev + 1);
    playAlertChime();
  };

  const handleOpenNotificationRoom = () => {
    setMessageInitialRoomType('NOTIFICATION_SYSTEM');
    setDirectorAlertToast(null);
    setUnreadAlertCount(0);
    handleTabChange('messages');
  };

  useEffect(() => {
    if (!directorAlertToast) return;
    const timer = setTimeout(() => {
      setDirectorAlertToast(null);
    }, 8000);
    return () => clearTimeout(timer);
  }, [directorAlertToast]);


  const handleTabChange = (newTab, subTab) => {
    const targetTab = newTab === 'buses' ? 'status' : newTab;
    if (subTab && targetTab === 'log') {
      setLogTab(subTab);
    }

    if (activeTab === 'classes' && targetTab !== 'classes' && hasUnsavedClassChanges) {
      const confirmLeave = window.confirm(
        '저장되지 않은 반배정 변경사항이 있습니다.\n저장하지 않고 이동하시면 변경한 반배정 내용이 취소됩니다.\n그래도 다른 메뉴로 이동하시겠습니까?'
      );
      if (!confirmLeave) return;
      setHasUnsavedClassChanges(false);
    }
    if (activeTab === 'log' && targetTab !== 'log') {
      setIsLogClosing(true);
      setTimeout(() => {
        setIsLogClosing(false);
        setActiveTab(targetTab);
      }, 300);
    } else if (activeTab === 'messages' && targetTab !== 'messages') {
      setIsMessageClosing(true);
      setTimeout(() => {
        setIsMessageClosing(false);
        setActiveTab(targetTab);
      }, 300);
    } else if (activeTab === 'documents' && targetTab !== 'documents') {
      setIsDocumentsClosing(true);
      setTimeout(() => {
        setIsDocumentsClosing(false);
        setActiveTab(targetTab);
      }, 300);
    } else if (activeTab === 'board' && targetTab !== 'board') {
      setIsBoardClosing(true);
      setTimeout(() => {
        setIsBoardClosing(false);
        setActiveTab(targetTab);
      }, 300);
    } else if (activeTab === 'classes' && targetTab !== 'classes') {
      setIsClassesClosing(true);
      setTimeout(() => {
        setIsClassesClosing(false);
        setActiveTab(targetTab);
      }, 300);
    } else if (activeTab === 'attendance' && targetTab !== 'attendance') {
      setIsAttendanceClosing(true);
      setTimeout(() => {
        setIsAttendanceClosing(false);
        setActiveTab(targetTab);
      }, 300);
    } else if (activeTab === 'auth' && targetTab !== 'auth') {
      setIsAuthClosing(true);
      setTimeout(() => {
        setIsAuthClosing(false);
        setActiveTab(targetTab);
      }, 300);
    } else if (activeTab === 'approvals' && targetTab !== 'approvals') {
      setIsApprovalsClosing(true);
      setTimeout(() => {
        setIsApprovalsClosing(false);
        setActiveTab(targetTab);
      }, 300);
    } else {
      setActiveTab(targetTab);
    }
  };
  
  const [academy, setAcademy] = useState(null);
  const [showAcademyModal, setShowAcademyModal] = useState(false);
  const [setupStep, setSetupStep] = useState(1);
  const [isInitializing, setIsInitializing] = useState(true);
  const [academyForm, setAcademyForm] = useState({ name: '', address: '', roadAddress: '', detailAddress: '', businessNumber: '' });
  const [isResettingZones, setIsResettingZones] = useState(false);
  const resetFileInputRef = useRef(null);
  const setupFileInputRef = useRef(null);
  const [isChangingAcademy, setIsChangingAcademy] = useState(false);
  const [academyChangeForm, setAcademyChangeForm] = useState({ name: '', address: '', roadAddress: '', detailAddress: '', businessNumber: '' });

  // 유치원/기관 도로명 주소 검색 (Daum Postcode)
  const openAcademyAddressSearch = (isChangeMode = true) => {
    const triggerPostcode = () => {
      new window.daum.Postcode({
        oncomplete: (data) => {
          const selectedRoadAddr = data.roadAddress || data.jibunAddress || data.address;
          let extraAddr = '';
          if (data.bname !== '' && /[동|로|가]$/g.test(data.bname)) {
            extraAddr += data.bname;
          }
          if (data.buildingName !== '' && data.apartment === 'Y') {
            extraAddr += (extraAddr !== '' ? ', ' + data.buildingName : data.buildingName);
          }
          const fullRoadAddr = extraAddr ? `${selectedRoadAddr} (${extraAddr})` : selectedRoadAddr;

          if (isChangeMode) {
            setAcademyChangeForm(prev => ({
              ...prev,
              roadAddress: fullRoadAddr,
              address: prev.detailAddress ? `${fullRoadAddr} ${prev.detailAddress}`.trim() : fullRoadAddr
            }));
          } else {
            setAcademyForm(prev => ({
              ...prev,
              roadAddress: fullRoadAddr,
              address: prev.detailAddress ? `${fullRoadAddr} ${prev.detailAddress}`.trim() : fullRoadAddr
            }));
          }
        }
      }).open();
    };

    if (window.daum && window.daum.Postcode) {
      triggerPostcode();
    } else {
      const script = document.createElement('script');
      script.src = '//t1.daumcdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';
      script.onload = triggerPostcode;
      document.head.appendChild(script);
    }
  };
  
  // Zone Editing State
  const [isZoneEditingMode, setIsZoneEditingMode] = useState(false);
  const [editingZoneBusId, setEditingZoneBusId] = useState(null);
  const [editingPolygon, setEditingPolygon] = useState([]);
  const [isAddingPoint, setIsAddingPoint] = useState(false);
  
  // Pickup Point State
  const [pickupPoints, setPickupPoints] = useState([]);
  const [showPickupPoints, setShowPickupPoints] = useState(false);
  const [isAddingPickupPoint, setIsAddingPickupPoint] = useState(false);
  
  // Yearly Zone Mapping State (전년도 구역 매핑 이력 및 보관함)
  const [yearlyZoneMappings, setYearlyZoneMappings] = useState([]);
  const [showYearlyMappingModal, setShowYearlyMappingModal] = useState(false);
  const [selectedYearlyMapping, setSelectedYearlyMapping] = useState(null);
  const [isLoadingYearlyMappings, setIsLoadingYearlyMappings] = useState(false);
  
  // Log Viewer State
  const [logTab, setLogTab] = useState('ABSENCE_VARIABLE');

  // Day Filter State
  const [selectedDay, setSelectedDay] = useState('ALL'); // 'ALL', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'
  const [operationMode, setOperationMode] = useState('ALL'); // 'ALL', 'MORNING', 'AFTERNOON'

  const [busLocations, setBusLocations] = useState({});
  const [operatingBuses, setOperatingBuses] = useState({}); // { [busId]: boolean }
  const [isUnassignedCollapsed, setIsUnassignedCollapsed] = useState(true); // 미배정 원아 셀 접이식 기본값 true
  const [isExtraBusCollapsed, setIsExtraBusCollapsed] = useState(true); // 증차 필요 원아 셀 접이식 기본값 true
  const [isOutsideRadiusCollapsed, setIsOutsideRadiusCollapsed] = useState(true); // 구역 외 미배정 원아 셀 접이식 기본값 true
  const [isNotRidingCollapsed, setIsNotRidingCollapsed] = useState(true); // 미탑승 원아 셀 접이식 기본값 true
  const [selectedExtraBusStudentIds, setSelectedExtraBusStudentIds] = useState(new Set());

  // Substitute Driver & Teacher Modal State
  const [substituteModalBus, setSubstituteModalBus] = useState(null);
  const [substituteFormTab, setSubstituteFormTab] = useState('driver'); // 'driver' | 'teacher'
  const [substituteForm, setSubstituteForm] = useState({
    isDriverResting: false,
    driverReason: '연차 휴가',
    driverName: '',
    driverPhone: '',
    driverEmail: '',
    driverPassword: 'password123!',
    driverIsActive: false,
    isTeacherResting: false,
    teacherReason: '병가',
    teacherName: '',
    teacherPhone: '',
    teacherEmail: '',
    teacherPassword: 'password123!',
    teacherIsActive: false
  });

  // Academy Marker Icon Customization State (지도 학원 마커 아이콘 설정)
  const [academyIconSettings, setAcademyIconSettings] = useState(() => {
    try {
      const saved = localStorage.getItem('takeme_academy_icon_settings');
      if (saved) return JSON.parse(saved);
    } catch (_) {}
    return {
      type: 'emoji', // 'emoji' | 'image'
      imageUrl: '',
      symbol: '🏫',
      bgColor: '#2563eb',
      showLabel: false,
      customEmoji: ''
    };
  });

  useEffect(() => {
    if (!academy?.id) return;
    try {
      const saved = localStorage.getItem(`takeme_academy_icon_settings_${academy.id}`);
      if (saved) {
        setAcademyIconSettings(JSON.parse(saved));
      } else {
        const globalSaved = localStorage.getItem('takeme_academy_icon_settings');
        if (globalSaved) setAcademyIconSettings(JSON.parse(globalSaved));
      }
    } catch (_) {}
  }, [academy?.id]);

  const updateAcademyIconSettings = (patch) => {
    setAcademyIconSettings(prev => {
      const next = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch };
      try {
        localStorage.setItem('takeme_academy_icon_settings', JSON.stringify(next));
        if (academy?.id) {
          localStorage.setItem(`takeme_academy_icon_settings_${academy.id}`, JSON.stringify(next));
        }
      } catch (_) {}
      return next;
    });
  };

  // Academy Operating Radius Setting (학원 기준 운행 권역 반경 KM 설정, DB 영구 저장, 기본 6KM)
  const [academyRadiusKm, setAcademyRadiusKm] = useState(() => {
    try {
      const saved = localStorage.getItem('takeme_academy_radius_km');
      if (saved && !isNaN(Number(saved)) && Number(saved) > 0) return Number(saved);
    } catch (_) {}
    return 6;
  });
  const [isRadiusLegendOpen, setIsRadiusLegendOpen] = useState(false);
  const radiusSaveTimerRef = useRef(null);

  const updateAcademyRadiusKm = (val) => {
    const num = Math.max(0.5, Math.min(50, parseFloat(val) || 6));
    setAcademyRadiusKm(num);
    const targetAcademyId = selectedAcademyId || academy?.id || currentUser?.academyId;
    try {
      localStorage.setItem('takeme_academy_radius_km', String(num));
      if (targetAcademyId) {
        localStorage.setItem(`takeme_academy_radius_km_${targetAcademyId}`, String(num));
      }
    } catch (_) {}

    if (targetAcademyId) {
      if (radiusSaveTimerRef.current) clearTimeout(radiusSaveTimerRef.current);
      radiusSaveTimerRef.current = setTimeout(async () => {
        try {
          const res = await fetch(`${API_BASE_URL}/routing/academy/radius`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-academy-id': String(targetAcademyId),
            },
            body: JSON.stringify({ operatingRadiusKm: num, academyId: targetAcademyId }),
          });
          if (res.ok) {
            const data = await res.json().catch(() => ({}));
            if (data?.autoExpanded) {
              await loadInitialState(targetAcademyId, { silent: true });
            }
          }
        } catch (err) {
          console.error('Failed to save academy radius to DB:', err);
        }
      }, 450);
    }
  };

  // Student Addition Modal State
  const [showAddStudentModal, setShowAddStudentModal] = useState(false);
  const [editingStudentId, setEditingStudentId] = useState(null);
  const [studentForm, setStudentForm] = useState({
    name: '',
    address: '',
    inLocation: '',
    outLocation: '',
    className: '',
    kindergartenName: '',
    age: '',
    gender: '남',
    parentName: '',
    parentPhone: '',
    parentRelation: '모',
    parent2Name: '',
    parent2Phone: '',
    parent2Relation: '부',
    teacherName: '',
    departureType: '정규하원',
    assignedBusId: '',
    assignedDepartureBusId: '',
    boardingType: 'BOTH',
    isNotRiding: false,
    dropoffLocation: '',
    inTime: '08:30',
    outTime: '17:00',
    allergies: '',
    note: '',
    weeklySchedules: {
      MON: { enabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' },
      TUE: { enabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' },
      WED: { enabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' },
      THU: { enabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' },
      FRI: { enabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' },
    }
  });

  const [scheduleDayTab, setScheduleDayTab] = useState('MON');

  // Student Filter & Grouping Accordion State
  const [studentFilterMode, setStudentFilterMode] = useState('ALL'); // 'ALL', 'CLASS', 'AGE', 'BUS'
  const [studentSortBy, setStudentSortBy] = useState('NAME'); // 'NAME' (이름순), 'AGE' (나이순), 'CLASS' (반 순서)
  const [studentSearchKeyword, setStudentSearchKeyword] = useState('');
  const [studentClassFilter, setStudentClassFilter] = useState('ALL');
  const [selectedPaymentStudent, setSelectedPaymentStudent] = useState(null);
  const [highlightedStudentId, setHighlightedStudentId] = useState(null);
  const [highlightedStudentLocation, setHighlightedStudentLocation] = useState(null);
  const [mapFocusTarget, setMapFocusTarget] = useState(null); // { bounds, center, zoom, timestamp }
  const [collapsedGroups, setCollapsedGroups] = useState({});
  const [expandedStudentDetailIds, setExpandedStudentDetailIds] = useState(new Set());

  const handleStudentMapClick = (st) => {
    if (!st) return;

    // 이미 선택된 원아를 다시 클릭한 경우 -> 선택 해제 (토글 취소)
    if (highlightedStudentId === st.id) {
      setHighlightedStudentId(null);
      setHighlightedStudentLocation(null);
      return;
    }

    const sLat = Number(st.lat || st.latitude);
    const sLng = Number(st.lng || st.longitude);
    if (sLat && sLng && !isNaN(sLat) && !isNaN(sLng)) {
      setHighlightedStudentId(st.id);
      setHighlightedStudentLocation({ lat: sLat, lng: sLng, student: st, timestamp: Date.now() });
      // 만약 지도를 덮는 전면 뷰어/모달 탭이 열려있다면 원아 정보 탭으로 안전하게 복귀
      if (['log', 'messages', 'documents', 'board', 'classes', 'auth', 'approvals', 'attendance'].includes(activeTab)) {
        handleTabChange('students');
      }
    } else {
      alert(`${st.name} 원아의 등록된 탑승지/주소 좌표가 없습니다. 주소를 등록해주세요.`);
      handleOpenEditStudentModal(st);
    }
  };

  const toggleStudentDetail = (id) => {
    setExpandedStudentDetailIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleGroupCollapse = (key) => {
    setCollapsedGroups(prev => ({
      ...prev,
      [key]: !prev[key]
    }));
  };

  // 지도 범례 클릭 핸들러: 전체 구역(모든 호차 및 기관)으로 지도 뷰 리셋/포커스
  const handleFocusAllZones = () => {
    const allPoints = [];
    if (academy && !isNaN(academy.lat) && !isNaN(academy.lng)) {
      allPoints.push([Number(academy.lat), Number(academy.lng)]);
    }
    buses.forEach(bus => {
      if (Array.isArray(bus.points)) {
        bus.points.forEach(pt => {
          if (Array.isArray(pt) && pt.length >= 2 && !isNaN(pt[0]) && !isNaN(pt[1])) {
            allPoints.push([Number(pt[0]), Number(pt[1])]);
          }
        });
      }
    });
    students.forEach(st => {
      if (st.lat && st.lng && !isNaN(st.lat) && !isNaN(st.lng)) {
        allPoints.push([Number(st.lat), Number(st.lng)]);
      }
    });

    if (allPoints.length > 0) {
      const bounds = L.latLngBounds(allPoints);
      setMapFocusTarget({
        bounds,
        timestamp: Date.now()
      });
      setSelectedBusId(null);
      if (['log', 'messages', 'documents', 'board', 'classes', 'auth', 'approvals'].includes(activeTab)) {
        handleTabChange('status');
      }
    } else {
      setMapFocusTarget({
        center: academy && !isNaN(academy.lat) && !isNaN(academy.lng) ? [Number(academy.lat), Number(academy.lng)] : [37.5650, 126.9750],
        zoom: 14,
        timestamp: Date.now()
      });
    }
  };

  // 지도 범례 클릭 핸들러: 특정 호차 구역으로 지도 뷰 포커스
  const handleFocusBusZone = (bus) => {
    if (!bus) return;
    const targetPoints = [];

    // 1. 차량 구역 폴리곤 좌표들
    if (Array.isArray(bus.points) && bus.points.length > 0) {
      bus.points.forEach(pt => {
        if (Array.isArray(pt) && pt.length >= 2 && !isNaN(pt[0]) && !isNaN(pt[1])) {
          targetPoints.push([Number(pt[0]), Number(pt[1])]);
        }
      });
    }

    // 2. 해당 호차에 배정된 원아들의 좌표들
    const busStudents = students.filter(s => (s.assignedBusId === bus.id || s.assignedDepartureBusId === bus.id) && s.lat && s.lng);
    busStudents.forEach(st => {
      if (!isNaN(st.lat) && !isNaN(st.lng)) {
        targetPoints.push([Number(st.lat), Number(st.lng)]);
      }
    });

    if (targetPoints.length > 0) {
      const bounds = L.latLngBounds(targetPoints);
      setMapFocusTarget({
        bounds,
        timestamp: Date.now()
      });
      setSelectedBusId(bus.id);
      // 만약 지도를 가리는 전면 뷰어 탭이 열려있다면 상태/현황 탭으로 복귀
      if (['log', 'messages', 'documents', 'board', 'classes', 'auth', 'approvals'].includes(activeTab)) {
        handleTabChange('status');
      }
    } else {
      alert(`[${bus.name}]에 등록된 구역 좌표나 배정된 탑승지 위치가 없습니다.`);
    }
  };

  // 지도 범례 클릭 핸들러: 만석 구역으로 포커스
  const handleFocusFullBusZone = () => {
    const fullBus = buses.find(b => {
      const riders = getBusRiderDetails(b, students, operationMode, selectedDay);
      return riders.isFull;
    });

    if (fullBus) {
      handleFocusBusZone(fullBus);
    } else {
      alert('현재 만석(정원 도달)인 통학차량 구역이 없습니다.');
    }
  };

  // 지도 범례 클릭 핸들러: 당일 1회 탑승 원아 위치로 포커스
  const handleFocusOneTimeRiders = () => {
    const oneTimeStudents = students.filter(st => 
      (st.isOneTimeRide || (st.isNotRiding && (st.boardStatus === 'WAITING' || st.boardStatus === 'BOARDED'))) &&
      st.lat && st.lng && !isNaN(st.lat) && !isNaN(st.lng)
    );

    if (oneTimeStudents.length === 1) {
      setMapFocusTarget({
        center: [Number(oneTimeStudents[0].lat), Number(oneTimeStudents[0].lng)],
        zoom: 16,
        timestamp: Date.now()
      });
      setHighlightedStudentId(oneTimeStudents[0].id);
      if (['log', 'messages', 'documents', 'board', 'classes', 'auth', 'approvals'].includes(activeTab)) {
        handleTabChange('status');
      }
    } else if (oneTimeStudents.length > 1) {
      const bounds = L.latLngBounds(oneTimeStudents.map(s => [Number(s.lat), Number(s.lng)]));
      setMapFocusTarget({
        bounds,
        timestamp: Date.now()
      });
      if (['log', 'messages', 'documents', 'board', 'classes', 'auth', 'approvals'].includes(activeTab)) {
        handleTabChange('status');
      }
    } else {
      alert('현재 등록된 당일 1회 탑승 원아가 없습니다.');
    }
  };

  // 지도 범례 클릭 핸들러: 정규 미배정 원아 위치로 포커스
  const handleFocusUnassignedRiders = () => {
    const unassigned = students.filter(st => 
      !st.isNotRiding && !st.assignedBusId && st.lat && st.lng && !isNaN(st.lat) && !isNaN(st.lng)
    );

    if (unassigned.length === 1) {
      setMapFocusTarget({
        center: [Number(unassigned[0].lat), Number(unassigned[0].lng)],
        zoom: 16,
        timestamp: Date.now()
      });
      setHighlightedStudentId(unassigned[0].id);
      if (['log', 'messages', 'documents', 'board', 'classes', 'auth', 'approvals'].includes(activeTab)) {
        handleTabChange('status');
      }
    } else if (unassigned.length > 1) {
      const bounds = L.latLngBounds(unassigned.map(s => [Number(s.lat), Number(s.lng)]));
      setMapFocusTarget({
        bounds,
        timestamp: Date.now()
      });
      if (['log', 'messages', 'documents', 'board', 'classes', 'auth', 'approvals'].includes(activeTab)) {
        handleTabChange('status');
      }
    } else {
      alert('현재 미배정된 원아가 없습니다.');
    }
  };

  // 대체 기사 및 교사 임시 계정 프리셋 목록 생성 (드롭다운 선택 지원)
  const getSubstituteDriverPresets = (currentBus) => {
    if (!currentBus) return [];
    const list = [];
    const currentSub = currentBus.substituteDriver || {};
    const defaultEmail = `sub_driver${currentBus.id}@takeme.com`;

    // 1. 현재 호차 전용 기본 계정
    list.push({
      key: 'current_default',
      category: '현재 호차 계정',
      label: `[현재 호차] ${currentBus.name} 전용 (${currentSub.email || defaultEmail})`,
      name: currentSub.name || '대체 기사님',
      phone: currentSub.phone || '010-9999-1001',
      email: currentSub.email || defaultEmail,
      password: currentSub.password || 'password123!',
      reason: currentSub.reason || '연차 휴가'
    });

    // 2. 다른 호차의 등록 계정들
    buses.filter(b => b.id !== currentBus.id).forEach(b => {
      const bSub = b.substituteDriver || {};
      const bEmail = bSub.email || `sub_driver${b.id}@takeme.com`;
      list.push({
        key: `bus_${b.id}`,
        category: '타 호차 계정',
        label: `[${b.name}] ${bEmail} (${bSub.name || '대체기사'})`,
        name: bSub.name || '대체 기사님',
        phone: bSub.phone || '010-9999-1001',
        email: bEmail,
        password: bSub.password || 'password123!',
        reason: bSub.reason || '호차간 대체 운행'
      });
    });

    // 3. 공용 예비 풀 (Spare Pool) 계정 3종
    list.push(
      {
        key: 'spare_1',
        category: '예비 기사 풀 (공용)',
        label: `[예비 1호] sub_driver_spare1@takeme.com (이예비 기사님)`,
        name: '이예비 기사님',
        phone: '010-9999-9001',
        email: 'sub_driver_spare1@takeme.com',
        password: 'password123!',
        reason: '긴급 대체 지원'
      },
      {
        key: 'spare_2',
        category: '예비 기사 풀 (공용)',
        label: `[예비 2호] sub_driver_spare2@takeme.com (박예비 기사님)`,
        name: '박예비 기사님',
        phone: '010-9999-9002',
        email: 'sub_driver_spare2@takeme.com',
        password: 'password123!',
        reason: '연차 휴가 대체'
      },
      {
        key: 'spare_3',
        category: '예비 기사 풀 (공용)',
        label: `[예비 3호] sub_driver_spare3@takeme.com (최예비 기사님)`,
        name: '최예비 기사님',
        phone: '010-9999-9003',
        email: 'sub_driver_spare3@takeme.com',
        password: 'password123!',
        reason: '차량 정비 및 휴식'
      }
    );

    return list;
  };

  const getSubstituteTeacherPresets = (currentBus) => {
    if (!currentBus) return [];
    const list = [];
    const currentSub = currentBus.substituteTeacher || {};
    const defaultEmail = `sub_teacher${currentBus.id}@takeme.com`;

    list.push({
      key: 'current_default',
      category: '현재 호차 계정',
      label: `[현재 호차] ${currentBus.name} 전용 (${currentSub.email || defaultEmail})`,
      name: currentSub.name || '대체 교사님',
      phone: currentSub.phone || '010-9999-2001',
      email: currentSub.email || defaultEmail,
      password: currentSub.password || 'password123!',
      reason: currentSub.reason || '병가'
    });

    buses.filter(b => b.id !== currentBus.id).forEach(b => {
      const bSub = b.substituteTeacher || {};
      const bEmail = bSub.email || `sub_teacher${b.id}@takeme.com`;
      list.push({
        key: `bus_${b.id}`,
        category: '타 호차 계정',
        label: `[${b.name}] ${bEmail} (${bSub.name || '대체교사'})`,
        name: bSub.name || '대체 교사님',
        phone: bSub.phone || '010-9999-2001',
        email: bEmail,
        password: bSub.password || 'password123!',
        reason: bSub.reason || '호차간 대체'
      });
    });

    list.push(
      {
        key: 'spare_1',
        category: '예비 교사 풀 (공용)',
        label: `[예비 1호] sub_teacher_spare1@takeme.com (김예비 교사님)`,
        name: '김예비 교사님',
        phone: '010-9999-9101',
        email: 'sub_teacher_spare1@takeme.com',
        password: 'password123!',
        reason: '긴급 대체 동승'
      },
      {
        key: 'spare_2',
        category: '예비 교사 풀 (공용)',
        label: `[예비 2호] sub_teacher_spare2@takeme.com (정예비 교사님)`,
        name: '정예비 교사님',
        phone: '010-9999-9102',
        email: 'sub_teacher_spare2@takeme.com',
        password: 'password123!',
        reason: '병가 대체'
      }
    );

    return list;
  };

  const handleSelectDriverPreset = (presetKey) => {
    if (presetKey === 'custom') {
      setSubstituteForm(prev => ({
        ...prev,
        selectedDriverPreset: 'custom'
      }));
      return;
    }
    const presets = getSubstituteDriverPresets(substituteModalBus);
    const found = presets.find(p => p.key === presetKey);
    if (found) {
      setSubstituteForm(prev => ({
        ...prev,
        selectedDriverPreset: found.key,
        driverName: found.name,
        driverPhone: found.phone,
        driverEmail: found.email,
        driverPassword: found.password,
        driverReason: found.reason || prev.driverReason
      }));
    }
  };

  const handleSelectTeacherPreset = (presetKey) => {
    if (presetKey === 'custom') {
      setSubstituteForm(prev => ({
        ...prev,
        selectedTeacherPreset: 'custom'
      }));
      return;
    }
    const presets = getSubstituteTeacherPresets(substituteModalBus);
    const found = presets.find(p => p.key === presetKey);
    if (found) {
      setSubstituteForm(prev => ({
        ...prev,
        selectedTeacherPreset: found.key,
        teacherName: found.name,
        teacherPhone: found.phone,
        teacherEmail: found.email,
        teacherPassword: found.password,
        teacherReason: found.reason || prev.teacherReason
      }));
    }
  };

  const handleOpenSubstituteModal = (bus) => {
    if (!bus) return;
    setSubstituteModalBus(bus);
    setSubstituteFormTab('driver');
    const subD = bus.substituteDriver || {};
    const subT = bus.substituteTeacher || {};
    const isDriverResting = Boolean(bus.isDriverResting || subD.isActive);
    const isTeacherResting = Boolean(bus.isTeacherResting || subT.isActive);
    setSubstituteForm({
      isDriverResting: isDriverResting,
      driverReason: subD.reason || '연차 휴가',
      driverName: subD.name || '대체 기사님',
      driverPhone: subD.phone || '010-9999-1001',
      driverEmail: subD.email || `sub_driver${bus.id}@takeme.com`,
      driverPassword: subD.password || 'password123!',
      driverIsActive: isDriverResting, // 상태 일치화
      selectedDriverPreset: 'current_default',
      isTeacherResting: isTeacherResting,
      teacherReason: subT.reason || '병가',
      teacherName: subT.name || '대체 교사님',
      teacherPhone: subT.phone || '010-9999-2001',
      teacherEmail: subT.email || `sub_teacher${bus.id}@takeme.com`,
      teacherPassword: subT.password || 'password123!',
      teacherIsActive: isTeacherResting, // 상태 일치화
      selectedTeacherPreset: 'current_default'
    });
  };

  const handleSaveSubstituteStaff = async (mode) => {
    if (!substituteModalBus) return;
    const busId = substituteModalBus.id;
    let newIsDriverResting = substituteForm.isDriverResting;
    let newDriverIsActive = substituteForm.driverIsActive;
    let newIsTeacherResting = substituteForm.isTeacherResting;
    let newTeacherIsActive = substituteForm.teacherIsActive;

    if (mode === 'ACTIVATE_DRIVER') {
      newIsDriverResting = true;
      newDriverIsActive = true;
    } else if (mode === 'RESTORE_DRIVER') {
      newIsDriverResting = false;
      newDriverIsActive = false;
    } else if (mode === 'ACTIVATE_TEACHER') {
      newIsTeacherResting = true;
      newTeacherIsActive = true;
    } else if (mode === 'RESTORE_TEACHER') {
      newIsTeacherResting = false;
      newTeacherIsActive = false;
    }

    const targetAcadId = selectedAcademyId || currentUser?.academyId || academy?.id || 1;
    const payload = {
      academyId: targetAcadId,
      busId,
      isDriverResting: newIsDriverResting,
      substituteDriver: {
        name: substituteForm.driverName || '대체 기사님',
        phone: substituteForm.driverPhone || '010-9999-1001',
        reason: substituteForm.driverReason || '연차 휴가',
        email: substituteForm.driverEmail || `sub_driver${busId}@takeme.com`,
        password: substituteForm.driverPassword || 'password123!',
        isActive: newDriverIsActive,
        assignedAt: new Date().toISOString()
      },
      isTeacherResting: newIsTeacherResting,
      substituteTeacher: {
        name: substituteForm.teacherName || '대체 교사님',
        phone: substituteForm.teacherPhone || '010-9999-2001',
        reason: substituteForm.teacherReason || '병가',
        email: substituteForm.teacherEmail || `sub_teacher${busId}@takeme.com`,
        password: substituteForm.teacherPassword || 'password123!',
        isActive: newTeacherIsActive,
        assignedAt: new Date().toISOString()
      }
    };

    try {
      const res = await fetch(`${API_BASE_URL}/routing/substitute-staff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) throw new Error('대체 인력 정보 저장에 실패했습니다.');

      // Update local buses state
      setBuses(prev => prev.map(b => {
        if (b.id === busId) {
          return {
            ...b,
            isDriverResting: newIsDriverResting,
            substituteDriver: payload.substituteDriver,
            isTeacherResting: newIsTeacherResting,
            substituteTeacher: payload.substituteTeacher
          };
        }
        return b;
      }));

      // Update form state
      setSubstituteForm(prev => ({
        ...prev,
        isDriverResting: newIsDriverResting,
        driverIsActive: newDriverIsActive,
        isTeacherResting: newIsTeacherResting,
        teacherIsActive: newTeacherIsActive
      }));

      if (mode === 'ACTIVATE_DRIVER') {
        alert(`[${substituteModalBus.name}] 기사님이 휴식 처리되었으며,\n대체 기사(${payload.substituteDriver.name}) 임시 계정 로그인이 활성화되었습니다!\n\n로그인 아이디: ${payload.substituteDriver.email}\n비밀번호: ${payload.substituteDriver.password}`);
        setSubstituteModalBus(null);
      } else if (mode === 'RESTORE_DRIVER') {
        alert(`[${substituteModalBus.name}] 원래 기사님이 복귀하셨습니다.\n대체 기사 임시 계정은 보안을 위해 즉시 비활성화(잠금)되었습니다.`);
        setSubstituteModalBus(null);
      } else if (mode === 'ACTIVATE_TEACHER') {
        alert(`[${substituteModalBus.name}] 차량선생님이 휴식 처리되었으며,\n대체 차량선생님(${payload.substituteTeacher.name}) 임시 계정이 활성화되었습니다.`);
        setSubstituteModalBus(null);
      } else if (mode === 'RESTORE_TEACHER') {
        alert(`[${substituteModalBus.name}] 원래 차량선생님이 복귀하셨으며,\n대체 차량선생님 임시 계정이 비활성화되었습니다.`);
        setSubstituteModalBus(null);
      } else {
        alert('대체 인력 설정 정보가 성공적으로 저장되었습니다.');
      }
    } catch (err) {
      console.error(err);
      alert(err.message || '저장 중 오류가 발생했습니다.');
    }
  };

  const getStudentRaw = (st) => {
    let raw = st?.raw;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch(e) { raw = {}; }
    }
    return raw || {};
  };

  // Sort students list based on current sort criterion: 이름순, 나이순, 반 순서
  // 변동사항(당일 1회 탑승, 결석, 픽업, 지각, 셔틀 대기 등)이 있는 원아는 최상단에 우선 정렬
  const sortStudentsList = useCallback((list) => {
    return [...list].sort((a, b) => {
      const aHasChange = Boolean(
        a.isOneTimeRide || 
        a.oneTimeType || 
        a.overrideType ||
        a.isLateness ||
        a.isPickup ||
        a.isAbsence ||
        a.boardStatus === 'ABSENT' || 
        a.boardStatus === 'SELF_PICKUP' || 
        (a.isNotRiding && (a.boardStatus === 'WAITING' || a.boardStatus === 'BOARDED')) ||
        a.raw?.isTemporaryRide || 
        a.raw?.isTemporaryLocation
      );
      const bHasChange = Boolean(
        b.isOneTimeRide || 
        b.oneTimeType || 
        b.overrideType ||
        b.isLateness ||
        b.isPickup ||
        b.isAbsence ||
        b.boardStatus === 'ABSENT' || 
        b.boardStatus === 'SELF_PICKUP' || 
        (b.isNotRiding && (b.boardStatus === 'WAITING' || b.boardStatus === 'BOARDED')) ||
        b.raw?.isTemporaryRide || 
        b.raw?.isTemporaryLocation
      );
      if (aHasChange && !bHasChange) return -1;
      if (!aHasChange && bHasChange) return 1;

      const rawA = getStudentRaw(a);
      const rawB = getStudentRaw(b);

      if (studentSortBy === 'NAME') {
        return (a.name || '').localeCompare(b.name || '', 'ko-KR');
      }

      if (studentSortBy === 'AGE') {
        const ageA = rawA['연령'] !== undefined && rawA['연령'] !== null ? rawA['연령'] : rawA['학년'];
        const ageB = rawB['연령'] !== undefined && rawB['연령'] !== null ? rawB['연령'] : rawB['학년'];

        const matchA = String(ageA || '').match(/\d+/);
        const matchB = String(ageB || '').match(/\d+/);
        const numA = matchA ? parseInt(matchA[0], 10) : null;
        const numB = matchB ? parseInt(matchB[0], 10) : null;

        if (numA !== null && numB !== null) {
          if (numA !== numB) return numA - numB;
        } else if (numA !== null) {
          return -1;
        } else if (numB !== null) {
          return 1;
        } else if (ageA && ageB) {
          const cmp = String(ageA).localeCompare(String(ageB), 'ko-KR', { numeric: true });
          if (cmp !== 0) return cmp;
        } else if (ageA) {
          return -1;
        } else if (ageB) {
          return 1;
        }

        // 나이가 같거나 정보가 없으면 이름순
        return (a.name || '').localeCompare(b.name || '', 'ko-KR');
      }

      if (studentSortBy === 'CLASS') {
        const classA = rawA['반명'] ? String(rawA['반명']).trim() : '';
        const classB = rawB['반명'] ? String(rawB['반명']).trim() : '';

        if (classA && classB) {
          const cmp = classA.localeCompare(classB, 'ko-KR', { numeric: true });
          if (cmp !== 0) return cmp;
        } else if (classA) {
          return -1;
        } else if (classB) {
          return 1;
        }

        // 반명이 같으면 이름순
        return (a.name || '').localeCompare(b.name || '', 'ko-KR');
      }

      return 0;
    });
  }, [studentSortBy]);

  // Filter students based on search keyword and class filter
  const filteredStudents = useMemo(() => {
    return students.filter(st => {
      // 0. Extra Bus Filter Mode
      if (studentFilterMode === 'EXTRA_BUS') {
        const ex = getStudentExtraBusInfo(st, buses, students, operationMode, selectedDay, academy, academyRadiusKm);
        if (!ex.needsExtraBus) return false;
      }
      // 1. Class Filter
      if (studentClassFilter !== 'ALL') {
        const raw = getStudentRaw(st);
        const cls = String(raw['반명'] || raw['반'] || '').trim();
        if (cls !== studentClassFilter) return false;
      }
      // 2. Student Search Keyword (Name or Phone)
      if (studentSearchKeyword.trim()) {
        const kw = studentSearchKeyword.trim().toLowerCase();
        const name = (st.name || '').toLowerCase();
        const raw = getStudentRaw(st);
        const phone = String(st.phone || raw['학부모전화번호'] || raw['연락처'] || raw['부모연락처'] || raw['보호자연락처'] || '').toLowerCase();
        if (!name.includes(kw) && !phone.includes(kw)) return false;
      }
      return true;
    });
  }, [students, studentSearchKeyword, studentClassFilter, studentFilterMode, buses, operationMode, selectedDay, academy, academyRadiusKm]);

  const getGroupedStudents = () => {
    if (studentFilterMode === 'CLASS') {
      const groups = {};
      filteredStudents.forEach(st => {
        const raw = getStudentRaw(st);
        const val = raw['반명'];
        const key = val !== undefined && val !== null && String(val).trim() ? String(val).trim() : '반 미지정';
        if (!groups[key]) groups[key] = [];
        groups[key].push(st);
      });
      return Object.entries(groups).sort((a, b) => a[0].localeCompare(b[0])).map(([name, list]) => ({
        key: `class_${name}`,
        name,
        list: sortStudentsList(list)
      }));
    }
    if (studentFilterMode === 'AGE') {
      const groups = {};
      filteredStudents.forEach(st => {
        const raw = getStudentRaw(st);
        const rawAge = raw['연령'] !== undefined && raw['연령'] !== null ? raw['연령'] : raw['학년'];
        const key = rawAge !== undefined && rawAge !== null && String(rawAge).trim() ? String(rawAge).trim() : '연령 미입력';
        if (!groups[key]) groups[key] = [];
        groups[key].push(st);
      });
      return Object.entries(groups).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })).map(([name, list]) => ({
        key: `age_${name}`,
        name,
        list: sortStudentsList(list)
      }));
    }
    if (studentFilterMode === 'BUS') {
      const groups = {};
      sortedBuses.forEach(b => {
        groups[b.name] = { bus: b, list: [] };
      });
      groups['배정 대기'] = { bus: null, list: [] };

      filteredStudents.forEach(st => {
        const bus = buses.find(b => b.id === st.assignedBusId);
        const key = bus ? bus.name : '배정 대기';
        if (!groups[key]) groups[key] = { bus, list: [] };
        groups[key].list.push(st);
      });
      return Object.entries(groups).map(([name, data]) => ({
        key: `bus_${name}`,
        name,
        bus: data.bus,
        list: sortStudentsList(data.list)
      }));
    }
    return [];
  };

  const handleToggleAllGroups = () => {
    const groups = getGroupedStudents();
    const anyOpen = groups.some(g => !collapsedGroups[g.key]);
    const next = {};
    groups.forEach(g => {
      next[g.key] = anyOpen; // if any open, collapse all; else open all
    });
    setCollapsedGroups(next);
  };

  const socketRef = useRef(null);
  const [socketInstance, setSocketInstance] = useState(null);
  const busesRef = useRef(buses);
  const selectedAcademyIdRef = useRef(selectedAcademyId);
  const loadInitialStateRef = useRef(null);
  const recentArrivalAlertsRef = useRef(new Map());

  useEffect(() => {
    busesRef.current = buses;
  }, [buses]);

  useEffect(() => {
    selectedAcademyIdRef.current = selectedAcademyId;
  }, [selectedAcademyId]);

  useEffect(() => {
    loadInitialStateRef.current = loadInitialState;
  });

  useEffect(() => {
    let token = localStorage.getItem('takeme_token');
    if (!token) {
      try {
        const u = JSON.parse(localStorage.getItem('takeme_user') || '{}');
        token = u?.accessToken;
      } catch (e) {}
    }

    const socket = io(API_BASE_URL, {
      auth: { token },
      transports: ['websocket', 'polling']
    });
    socketRef.current = socket;
    setSocketInstance(socket);

    socket.on('connect', () => {
      console.log('Manager socket connected:', socket.id);
      const latestBuses = busesRef.current;
      if (latestBuses && latestBuses.length > 0) {
        latestBuses.forEach(b => {
          socket.emit('joinVehicleRoom', { vehicleId: Number(b.id) });
        });
      }
      const latestAcademyId = selectedAcademyIdRef.current;
      if (latestAcademyId) {
        socket.emit('joinAcademyRoom', { academyId: Number(latestAcademyId) });
      }
    });

    socket.on('allVehicleOperatingStatus', (statusMap) => {
      console.log('All vehicle operating status:', statusMap);
      if (statusMap) {
        setOperatingBuses(prev => ({ ...prev, ...statusMap }));
        setBusLocations(prev => {
          const next = { ...prev };
          Object.entries(statusMap).forEach(([vid, isOp]) => {
            if (!isOp) {
              delete next[vid];
              delete next[Number(vid)];
            }
          });
          return next;
        });
      }
    });

    socket.on('vehicleOperatingStatus', (data) => {
      console.log('Vehicle operating status update:', data);
      if (data && data.vehicleId) {
        const isOp = Boolean(data.isOperating);
        const vidNum = Number(data.vehicleId);
        const vidStr = data.vehicleId.toString();
        setOperatingBuses(prev => ({
          ...prev,
          [vidNum]: isOp,
          [vidStr]: isOp
        }));

        if (!isOp) {
          // Immediately remove bus marker from map in real-time
          setBusLocations(prev => {
            const next = { ...prev };
            delete next[vidNum];
            delete next[vidStr];
            return next;
          });
        }
      }
    });

    socket.on('locationUpdated', (data) => {
      console.log('Real-time bus location received:', data);
      if (data && data.vehicleId) {
        const vidNum = Number(data.vehicleId);
        const vidStr = data.vehicleId.toString();
        const parsedLat = parseFloat(data.lat);
        const parsedLng = parseFloat(data.lng);
        if (data.isOperating === false || !Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) {
          setOperatingBuses(prev => ({
            ...prev,
            [vidNum]: false,
            [vidStr]: false
          }));
          setBusLocations(prev => {
            const next = { ...prev };
            delete next[vidNum];
            return next;
          });
          return;
        }
        setOperatingBuses(prev => ({
          ...prev,
          [vidNum]: true,
          [vidStr]: true
        }));
        setBusLocations(prev => ({
          ...prev,
          [vidNum]: {
            lat: parsedLat,
            lng: parsedLng,
            remainingSeconds: data.remainingSeconds ?? prev[vidNum]?.remainingSeconds ?? null,
            remainingMeters: data.remainingMeters ?? prev[vidNum]?.remainingMeters ?? null,
            nextStopName: data.isStaffPayload === true
              ? (data.nextStopName ?? null)
              : (data.nextStopName ?? prev[vidNum]?.nextStopName ?? null),
            nextStopEtaSeconds: data.isStaffPayload === true
              ? (data.nextStopEtaSeconds ?? null)
              : (data.nextStopEtaSeconds ?? prev[vidNum]?.nextStopEtaSeconds ?? null),
            speedKmh: data.speedKmh ?? prev[vidNum]?.speedKmh ?? null,
            timestamp: data.timestamp
          }
        }));
      }
    });

    socket.on('emergencyAlert', (data) => {
      handleIncomingDirectorAlert({
        id: data?.id || Date.now(),
        category: 'EMERGENCY',
        title: `[긴급 SOS] ${data?.busNumber || '차량'} 비상 상황 발생`,
        message: data?.message || '차량 비상 SOS가 접수되었습니다. 즉시 확인해 주세요.',
        timestamp: data?.timestamp || new Date().toISOString(),
        data,
      });
    });

    socket.on('authError', (err) => {
      console.warn('Manager socket auth error:', err);
    });

    const handleDedupedDirectorAlert = (alertObj) => {
      const arrVid = alertObj?.data?.kind === 'ACADEMY_ARRIVAL_SOON' ? alertObj?.data?.vehicleId : null;
      if (arrVid) {
        const key = `arr5m-${arrVid}`;
        const lastAt = recentArrivalAlertsRef.current.get(key) || 0;
        if (Date.now() - lastAt < 15000) return;
        recentArrivalAlertsRef.current.set(key, Date.now());
      }
      handleIncomingDirectorAlert(alertObj);
    };
    socket.on('directorAlert', handleDedupedDirectorAlert);
    socket.on('globalDirectorAlert', handleDedupedDirectorAlert);
    socket.on('academyArrivalSoon', (data) => {
      const key = `arr5m-${data?.vehicleId || '0'}`;
      const lastAt = recentArrivalAlertsRef.current.get(key) || 0;
      if (Date.now() - lastAt < 15000) return;
      recentArrivalAlertsRef.current.set(key, Date.now());
      handleIncomingDirectorAlert({
        id: `arr5m-${data?.vehicleId || Date.now()}`,
        category: 'GENERAL',
        title: data?.title || `${data?.busNumber || '셔틀버스'} 유치원 도착 5분 전`,
        message: data?.message || '원아 전원 탑승 완료 후 유치원 도착 5분 전입니다.',
        timestamp: data?.timestamp || new Date().toISOString(),
        data,
      });
    });
    socket.on('changeRequestCreated', (data) => {
      setPendingApprovalCount(prev => prev + 1);
      const stId = Number(data?.studentId);
      if (stId) {
        setStudents(prev => prev.map(s => s.id === stId ? {
          ...s,
          dailyApprovalStatus: 'PENDING',
          raw: { ...(s.raw || {}), approvalStatus: 'PENDING', isPendingApproval: true, pendingRequest: data }
        } : s));
      }
      handleIncomingDirectorAlert({
        id: data.id,
        category: data.type === 'ABSENCE' ? 'ABSENT' : data.type === 'ONE_TIME_BOARDING' ? 'SHUTTLE_REQUEST' : (data.type === 'PICKUP' || data.type === 'INDIVIDUAL_DISMISSAL') ? 'PICKUP' : 'GENERAL',
        title: `[신청 접수] ${data.studentName} ${data.typeKr || '통학 변동'} 신청`,
        message: `${data.studentName} 원아의 ${data.typeKr || '통학 변동'} 신청이 접수되었습니다. (적용일: ${data.targetDate}${data.busNumber ? `, 배정차량: ${data.busNumber}` : ''})`,
        timestamp: new Date().toISOString(),
        data,
      });
    });
    socket.on('changeRequestDecided', (req) => {
      setPendingApprovalCount(prev => Math.max(0, prev - 1));
      const studentName = req?.student?.adminDisplayName || req?.student?.name || '원아';
      const decisionKr = req?.decision === 'APPROVED' ? '승인' : '반려';
      handleIncomingDirectorAlert({
        id: req?.id,
        category: 'PAYMENT_DECISION',
        title: `[결재 ${decisionKr}] ${studentName} 통학 신청 ${decisionKr}`,
        message: `${studentName} 원아의 통학 신청이 최종 ${decisionKr}되었습니다.`,
        timestamp: new Date().toISOString(),
        data: req,
      });
      const stId = req?.studentId || req?.student?.id;
      if (stId) {
        setStudents(prev => prev.map(s => s.id === stId ? { ...s, dailyApprovalStatus: req.decision, raw: { ...(s.raw || {}), approvalStatus: req.decision } } : s));
        setHighlightedStudentId(prev => prev === stId ? null : prev);
      }
      loadInitialStateRef.current?.(undefined, { silent: true });
    });

    socket.on('childBoardStatusChanged', (data) => {
      const stId = Number(data?.studentId);
      if (stId && data?.boardStatus) {
        setStudents(prev => prev.map(s => s.id === stId ? {
          ...s,
          boardStatus: data.boardStatus,
          raw: { ...(s.raw || {}), boardStatus: data.boardStatus }
        } : s));
      }
    });

    socket.on('attendanceSubmitted', () => {
      loadInitialStateRef.current?.(undefined, { silent: true });
    });

    socket.on('changeRequestCancelled', (data) => {
      setPendingApprovalCount(prev => Math.max(0, prev - 1));
      const studentName = data?.studentName || '원아';
      handleIncomingDirectorAlert({
        id: data?.requestId || Date.now(),
        category: 'SHUTTLE_REQUEST',
        title: `[신청 취소] ${studentName} 탑승 신청 취소`,
        message: `${studentName} 원아의 당일 탑승 신청이 취소되었습니다.`,
        timestamp: new Date().toISOString(),
        data,
      });
      if (data?.studentId) {
        setStudents(prev => prev.map(s => {
          if (s.id !== data.studentId) return s;
          const updatedRaw = { ...(s.raw || {}) };
          delete updatedRaw.isTemporaryRide;
          delete updatedRaw.rideType;
          delete updatedRaw.temporaryRideDate;
          delete updatedRaw.tempRide;
          delete updatedRaw.approvalStatus;
          return {
            ...s,
            isOneTimeRide: false,
            oneTimeType: null,
            isNotRiding: data?.isNotRiding !== undefined ? data.isNotRiding : (updatedRaw.originalIsNotRiding !== undefined ? updatedRaw.originalIsNotRiding : s.isNotRiding),
            boardStatus: data?.boardStatus || 'WAITING',
            dailyApprovalStatus: null,
            raw: updatedRaw,
          };
        }));
      }
      loadInitialStateRef.current?.(undefined, { silent: true });
    });
    socket.on('routeUpdated', () => {
      loadInitialStateRef.current?.(undefined, { silent: true });
    });
    socket.on('studentStatusChanged', () => {
      loadInitialStateRef.current?.(undefined, { silent: true });
    });

    return () => {
      socket.off('emergencyAlert');
      socket.off('directorAlert', handleDedupedDirectorAlert);
      socket.off('globalDirectorAlert', handleDedupedDirectorAlert);
      socket.off('academyArrivalSoon');
      setSocketInstance(null);
      socket.off('changeRequestCreated');
      socket.off('changeRequestDecided');
      socket.off('changeRequestCancelled');
      socket.off('childBoardStatusChanged');
      socket.off('attendanceSubmitted');
      socket.off('routeUpdated');
      socket.off('studentStatusChanged');
      socket.disconnect();
      socketRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (socketRef.current && socketRef.current.connected && selectedAcademyId) {
      socketRef.current.emit('joinAcademyRoom', { academyId: Number(selectedAcademyId) });
    }
  }, [selectedAcademyId]);

  useEffect(() => {
    if (socketRef.current && socketRef.current.connected && buses && buses.length > 0) {
      buses.forEach(b => {
        socketRef.current.emit('joinVehicleRoom', { vehicleId: Number(b.id) });
      });
    }
  }, [buses]);

  // 60-second Stale Timeout for real-time bus GPS markers
  useEffect(() => {
    const staleInterval = setInterval(() => {
      const now = Date.now();
      const STALE_TIMEOUT_MS = 60 * 1000;
      setBusLocations(prev => {
        let changed = false;
        const next = { ...prev };
        Object.entries(prev).forEach(([vid, loc]) => {
          if (loc && loc.timestamp) {
            const locTime = typeof loc.timestamp === 'number' ? loc.timestamp : new Date(loc.timestamp).getTime();
            if (now - locTime > STALE_TIMEOUT_MS) {
              delete next[vid];
              changed = true;
            }
          }
        });
        return changed ? next : prev;
      });
    }, 15000);

    return () => clearInterval(staleInterval);
  }, []);

  const handleLogout = () => {
    if (window.confirm('로그아웃 하시겠습니까?')) {
      localStorage.removeItem('takeme_token');
      localStorage.removeItem('takeme_refresh_token');
      localStorage.removeItem('takeme_user');
      localStorage.removeItem('takeme_selected_academy_id');
      localStorage.removeItem('takeme_academy');
      localStorage.removeItem('takeme_buses');
      navigate('/');
    }
  };

  // 교육 부문별 기관 분류 헬퍼
  const getAcademyLevel = (acad) => {
    const rawLevel = String(acad?.educationLevel || '').toUpperCase();
    if (rawLevel === 'ELEMENTARY' || acad?.educationLevel === '초등부') return '초등부';
    if (rawLevel === 'MIDDLE_HIGH' || acad?.educationLevel === '중,고등부' || acad?.educationLevel === '중등부') return '중,고등부';
    if (rawLevel === 'KINDERGARTEN' || acad?.educationLevel === '유치원') return '유치원';
    const name = acad?.name || '';
    if (name.includes('중등') || name.includes('고등') || name.includes('중학교') || name.includes('고등학교') || name.includes('Middle') || name.includes('High')) return '중,고등부';
    if (name.includes('초등') || name.includes('초교') || name.includes('Elementary')) return '초등부';
    if (name.includes('유치원') || name.includes('어린이집') || name.includes('Kinder')) return '유치원';
    return '유치원';
  };

  // 현재 활성화된 교육 부문에 해당하는 기관만 엄격 필터링
  const visibleAcademies = useMemo(() => {
    return allAcademies.filter(ac => getAcademyLevel(ac) === activeEducationLevel);
  }, [allAcademies, activeEducationLevel]);

  // 슈퍼 관리자: 전체 기관 목록 최초 로드
  useEffect(() => {
    if (isSuperAdmin) {
      fetch(`${API_BASE_URL}/routing/academies`)
        .then(res => res.json())
        .then(data => {
          if (Array.isArray(data) && data.length > 0) {
            setAllAcademies(data);
          }
        })
        .catch(err => console.error('Failed to load academies', err));
    }
  }, [isSuperAdmin]);

  // 교육 부문(activeEducationLevel) 변경 시 해당 부문의 기관으로 자동 스위칭 및 데이터 완전 격리
  useEffect(() => {
    if (!isSuperAdmin) {
      const userEdu = currentUser?.educationLevel || '유치원';
      if (userEdu !== activeEducationLevel) {
        setSelectedAcademyId(null);
        setAcademy(null);
        setBuses([]);
        setStudents([]);
      } else if (currentUser?.academyId && selectedAcademyId !== currentUser.academyId) {
        setSelectedAcademyId(currentUser.academyId);
        localStorage.setItem(`takeme_selected_academy_id_${activeEducationLevel}`, String(currentUser.academyId));
        loadInitialState(currentUser.academyId);
      }
      return;
    }
    if (allAcademies.length === 0) return;

    const matched = allAcademies.filter(ac => getAcademyLevel(ac) === activeEducationLevel);
    if (matched.length > 0) {
      // 현재 선택된 기관이 해당 부문에 속해있지 않다면 해당 부문의 첫 번째 기관으로 교체
      const isCurrentSelectedValid = matched.some(m => m.id === selectedAcademyId);
      if (!isCurrentSelectedValid) {
        const nextId = matched[0].id;
        setSelectedAcademyId(nextId);
        localStorage.setItem(`takeme_selected_academy_id_${activeEducationLevel}`, String(nextId));
        loadInitialState(nextId);
      }
    } else {
      // 해당 부문(예: 초등부, 중·고등부)에 등록된 기관이 없으면 다른 부문(유치원)의 데이터가 화면에 남지 않도록 완전 초기화
      setSelectedAcademyId(null);
      setAcademy(null);
      setBuses([]);
      setStudents([]);
    }
  }, [activeEducationLevel, allAcademies, isSuperAdmin]);

  // 부문 전용 샘플/신규 기관 원클릭 생성 핸들러
  const handleCreateSampleAcademy = async () => {
    const isElem = activeEducationLevel === '초등부';
    const isMidHigh = activeEducationLevel === '중,고등부';
    const defaultName = isElem 
      ? '마곡 안심 초등학교' 
      : (isMidHigh ? '마곡 안심 중·고등학교' : '마곡 꿈나무 유치원');
    const defaultAddress = '서울특별시 강서구 마곡서로 101';

    const inputName = prompt(`새로운 [${activeEducationLevel}] 기관명을 입력해 주세요:`, defaultName);
    if (!inputName || !inputName.trim()) return;

    try {
      setIsProcessing(true);
      const res = await fetch(`${API_BASE_URL}/routing/setup-academy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: inputName.trim(),
          address: defaultAddress,
          lat: 37.55805,
          lng: 126.82408,
          businessNumber: '123-88-00001',
          educationLevel: activeEducationLevel
        })
      });
      const data = await res.json();
      alert(`[${inputName.trim()}] ${terms.institution}이(가) 성공적으로 등록되었습니다.`);
      
      const acadRes = await fetch(`${API_BASE_URL}/routing/academies`);
      const allData = await acadRes.json();
      if (Array.isArray(allData)) {
        setAllAcademies(allData);
        if (data.id) {
          setSelectedAcademyId(data.id);
          localStorage.setItem('takeme_selected_academy_id', String(data.id));
          loadInitialState(data.id);
        }
      }
    } catch (e) {
      console.error(e);
      alert('기관 생성 중 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };


  // Explicit Save All Changes Handler
  const [isSavingAll, setIsSavingAll] = useState(false);
  const handleSaveAllChanges = async () => {
    setIsSavingAll(true);
    try {
      // Persist current vehicle mappings / student assignments
      const token = localStorage.getItem('takeme_token');
      const activeAcadId = selectedAcademyId || currentUser?.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/save-dispatch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
          ...(activeAcadId ? { 'x-academy-id': String(activeAcadId) } : {}),
        },
        body: JSON.stringify({
          buses,
          students: students.map(s => ({
            id: s.id,
            assignedBusId: s.assignedBusId,
            assignedDepartureBusId: s.assignedDepartureBusId,
            isNotRiding: s.isNotRiding,
            boardingLocation: s.boardingLocation,
          }))
        })
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        alert(errData.message || '서버 저장에 실패했습니다.');
        return;
      }
      alert('모든 배차 및 원생 변경사항이 서버에 안전하게 저장되었습니다.');
    } catch (e) {
      alert('변경사항이 로컬 상태에 적용되었습니다.');
    } finally {
      setIsSavingAll(false);
    }
  };

  const handleSwitchAcademy = (newAcademyId) => {
    setSelectedAcademyId(newAcademyId);
    localStorage.setItem('takeme_selected_academy_id', String(newAcademyId));
    loadInitialState(newAcademyId);
  };

  const handleGenerateAuthCode = async () => {
    if (!window.confirm('새로운 원 인증코드를 발급하시겠습니까? 기존 코드는 사용할 수 없게 됩니다.')) return;
    try {
      setIsProcessing(true);
      const targetAcademyId = selectedAcademyId || currentUser.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/generate-auth-code`, { 
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ academyId: targetAcademyId })
      });
      const data = await res.json();
      if (res.ok && data.authCode) {
        setAcademy(prev => {
          const updated = { ...prev, authCode: data.authCode };
          localStorage.setItem('takeme_academy', JSON.stringify(updated));
          return updated;
        });
        alert('새로운 인증코드가 발급되었습니다!');
      } else {
        alert(data.message || '인증코드 발급에 실패했습니다. 유치원 정보를 먼저 설정해주세요.');
      }
    } catch (e) {
      console.error(e);
      alert('오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleApproveStudent = async (studentId) => {
    try {
      const res = await fetch(`${API_BASE_URL}/routing/approve-student`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ studentId })
      });
      if (res.ok) {
        setStudents(prev => prev.map(s => s.id === studentId ? { ...s, approvalStatus: 'APPROVED', raw: { ...(s.raw || {}), approvalStatus: 'APPROVED' } } : s));
        if (highlightedStudentId === studentId) {
          setHighlightedStudentId(null);
          setHighlightedStudentLocation(null);
        }
      }
    } catch (e) {
      console.error(e);
      alert('승인 처리 중 오류가 발생했습니다.');
    }
  };

  const handleRevokeStudent = async (studentId, isPending = false) => {
    if (!window.confirm(isPending ? '가입 승인을 거절하시겠습니까?' : '이 원아의 앱 접근 권한을 해제(탈퇴)하시겠습니까?')) return;
    try {
      const res = await fetch(`${API_BASE_URL}/routing/revoke-student`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ studentId })
      });
      if (res.ok) {
        setStudents(students.map(s => s.id === studentId ? { ...s, approvalStatus: 'UNREGISTERED', isRegistered: false } : s));
      }
    } catch (e) {
      console.error(e);
      alert('처리 중 오류가 발생했습니다.');
    }
  };

  const handleApproveStaff = async (vehicleId, role) => {
    try {
      const res = await fetch(`${API_BASE_URL}/routing/approve-staff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vehicleId, role })
      });
      if (res.ok) {
        setBuses(buses.map(b => {
          if (b.id !== vehicleId) return b;
          return role === 'DRIVER' ? { ...b, driverApprovalStatus: 'APPROVED' } : { ...b, teacherApprovalStatus: 'APPROVED' };
        }));
      }
    } catch (e) {
      console.error(e);
      alert('승인 처리 중 오류가 발생했습니다.');
    }
  };

  const handleRevokeStaff = async (vehicleId, role, isPending = false) => {
    if (!window.confirm(isPending ? '가입 승인을 거절하시겠습니까?' : '이 직원의 앱 접근 권한을 해제(탈퇴)하시겠습니까?')) return;
    try {
      const res = await fetch(`${API_BASE_URL}/routing/revoke-staff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vehicleId, role })
      });
      if (res.ok) {
        setBuses(buses.map(b => {
          if (b.id !== vehicleId) return b;
          return role === 'DRIVER' 
            ? { ...b, driverApprovalStatus: 'UNREGISTERED', isDriverRegistered: false } 
            : { ...b, teacherApprovalStatus: 'UNREGISTERED', isTeacherRegistered: false };
        }));
      }
    } catch (e) {
      console.error(e);
      alert('처리 중 오류가 발생했습니다.');
    }
  };

  const handleApproveTeacher = async (teacherId) => {
    try {
      const res = await fetch(`${API_BASE_URL}/routing/approve-teacher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teacherId })
      });
      if (res.ok) {
        setTeachers(prev => prev.map(t => t.id === teacherId ? { ...t, approvalStatus: 'APPROVED' } : t));
        if (typeof fetchTeachers === 'function') await fetchTeachers();
      } else {
        const data = await res.json().catch(() => ({}));
        alert(data.message || '교사 승인 처리 중 오류가 발생했습니다.');
      }
    } catch (e) {
      console.error(e);
      alert('처리 중 오류가 발생했습니다.');
    }
  };

  const handlePreRegisterStaff = async (payload) => {
    const targetAcademyId = selectedAcademyId || currentUser?.academyId;
    const res = await fetch(`${API_BASE_URL}/routing/staff/pre-register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, academyId: targetAcademyId })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || '스태프 사전 등록 중 오류가 발생했습니다.');
    }
    if (typeof refreshAllData === 'function') await refreshAllData();
    if (typeof fetchTeachers === 'function') await fetchTeachers();
    return data;
  };

  const handleRevokeTeacher = async (teacherId) => {
    if (!window.confirm('이 교사의 앱 연동 권한을 해제(탈퇴)하시겠습니까?')) return;
    try {
      const res = await fetch(`${API_BASE_URL}/routing/revoke-teacher`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teacherId })
      });
      if (res.ok) {
        setTeachers(prev => prev.filter(t => t.id !== teacherId));
        if (typeof refreshAllData === 'function') {
          await refreshAllData();
        }
      } else {
        const data = await res.json().catch(() => ({}));
        alert(data.message || '교사 연동 해제 처리 중 오류가 발생했습니다.');
      }
    } catch (e) {
      console.error(e);
      alert('처리 중 오류가 발생했습니다.');
    }
  };

  const handleUnlockUser = async (userId) => {
    if (!userId) {
      alert('연동된 사용자 계정 정보를 찾을 수 없습니다.');
      return;
    }
    if (!window.confirm('이 사용자의 계정 잠금을 해제하시겠습니까?')) return;
    try {
      const res = await fetch(`${API_BASE_URL}/routing/unlock-user`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        alert(data.message || '계정 잠금이 성공적으로 해제되었습니다.');
        if (typeof refreshAllData === 'function') {
          await refreshAllData();
        }
        if (typeof fetchTeachers === 'function') {
          await fetchTeachers();
        }
      } else {
        alert(data.message || '잠금 해제 처리 중 오류가 발생했습니다.');
      }
    } catch (e) {
      console.error(e);
      alert('처리 중 오류가 발생했습니다.');
    }
  };

  const fetchTeachers = async () => {
    const targetAcademyId = selectedAcademyId || currentUser.academyId;
    if (!targetAcademyId) return;
    try {
      const res = await fetch(`${API_BASE_URL}/routing/teachers?academyId=${targetAcademyId}`);
      if (res.ok) {
        const data = await res.json();
        setTeachers(data);
      }
    } catch (e) {
      console.error('Failed to fetch teachers', e);
    }
  };

  const refreshAllData = async () => {
    try {
      if (typeof loadInitialState === 'function') await loadInitialState();
      if (typeof fetchTeachers === 'function') await fetchTeachers();
    } catch (e) {
      console.error('Refresh all data failed', e);
    }
  };

  const handleAssignClass = async (teacherId) => {
    const assignedClass = selectedTeacherClasses[teacherId];
    if (!assignedClass) {
      alert('배정할 반을 선택해주세요.');
      return;
    }
    setIsAssigningClass(true);
    try {
      const res = await fetch(`${API_BASE_URL}/routing/teacher/assign-class`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teacherId, assignedClass })
      });
      const result = await res.json();
      if (res.ok && result.success) {
        alert(`담당 반이 [${assignedClass}] (으)로 배정되었습니다.`);
        fetchTeachers();
      } else {
        alert(result.message || '반 배정에 실패했습니다.');
      }
    } catch (e) {
      console.error(e);
      alert('반 배정 처리 중 오류가 발생했습니다.');
    } finally {
      setIsAssigningClass(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'auth' || activeTab === 'classes' || activeTab === 'settings') {
      fetchTeachers();
    }
  }, [activeTab, selectedAcademyId]);

  const handleDeleteAcademy = async () => {
    if (!window.confirm('정말 유치원 계정을 탈퇴(삭제)하시겠습니까?\n원아 명단, 통학차량 정보 등 모든 데이터가 영구적으로 삭제됩니다.')) return;
    try {
      setIsProcessing(true);
      const targetAcademyId = selectedAcademyId || currentUser.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/delete-academy`, { 
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ academyId: targetAcademyId })
      });
      if (res.ok) {
        localStorage.removeItem('takeme_academy');
        localStorage.removeItem('takeme_buses');
        localStorage.removeItem('takeme_user');
        setAcademy(null);
        setBuses([]);
        setStudents([]);
        setActiveTab('status');
        setShowAcademyModal(true);
        alert('유치원 회원 탈퇴 및 데이터 초기화가 완료되었습니다. 로그인 화면으로 돌아갑니다.');
        navigate('/');
      } else {
        alert('탈퇴 처리 중 오류가 발생했습니다.');
      }
    } catch (e) {
      console.error(e);
      alert('처리 중 서버 통신 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  // 엑셀 다운로드 시작 (대상 검증 후 OTP 인증 모달 띄우기)
  const handleInitiateExcelExport = () => {
    const hasTarget = exportTargets.students || exportTargets.teachers || exportTargets.drivers;
    if (!hasTarget) {
      alert('다운로드할 항목(원생, 교사, 기사)을 1개 이상 선택해주세요.');
      return;
    }
    if (!currentUser || !currentUser.id) {
      alert('사용자 계정 정보가 확인되지 않습니다. 다시 로그인해주세요.');
      return;
    }
    // 슈퍼 관리자(SUPER_ADMIN)는 OTP 검증 절차 없이 즉시 엑셀 다운로드 실행
    if (currentUser.role === 'SUPER_ADMIN') {
      handleExportMasterExcel();
      return;
    }
    setOtpCode('');
    setOtpError('');
    setIsOtpModalOpen(true);
  };

  // OTP 인증 검증 후 실제 엑셀 파일 생성 실행
  const handleVerifyOtpAndExport = async (e) => {
    if (e && e.preventDefault) e.preventDefault();

    // 슈퍼 관리자(SUPER_ADMIN)인 경우 모달에서 즉시 승인 및 다운로드
    if (currentUser && currentUser.role === 'SUPER_ADMIN') {
      setIsOtpModalOpen(false);
      setOtpCode('');
      await handleExportMasterExcel();
      return;
    }

    if (!otpCode || otpCode.trim().length !== 6) {
      setOtpError('Google OTP 6자리 번호를 정확히 입력해주세요.');
      return;
    }
    setIsVerifyingOtp(true);
    setOtpError('');

    try {
      const res = await fetch(`${API_BASE_URL}/auth/otp/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: currentUser.id,
          token: otpCode.trim()
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setOtpError(data.message || 'OTP 번호가 올바르지 않습니다. 다시 입력해주세요.');
        return;
      }

      // OTP 검증 성공 시 모달 닫고 실제 엑셀 생성 및 다운로드 수행
      setIsOtpModalOpen(false);
      setOtpCode('');
      await handleExportMasterExcel();
    } catch (err) {
      console.error('OTP 인증 통신 오류:', err);
      setOtpError('OTP 인증 서버 통신 중 오류가 발생했습니다.');
    } finally {
      setIsVerifyingOtp(false);
    }
  };

  const handleExportMasterExcel = async () => {
    try {
      setIsExportingExcel(true);

      // 최신 교사 목록 동기화 시도 (교사가 선택된 경우)
      let currentTeachers = teachers;
      const targetAcademyId = selectedAcademyId || currentUser.academyId;
      if (exportTargets.teachers && targetAcademyId) {
        try {
          const res = await fetch(`${API_BASE_URL}/routing/teachers?academyId=${targetAcademyId}`);
          if (res.ok) {
            currentTeachers = await res.json();
            setTeachers(currentTeachers);
          }
        } catch (fetchErr) {
          console.warn('최신 교사 목록 조회 실패, 기존 캐시 사용:', fetchErr);
        }
      }

      // 1. 학생(원생) 데이터 - '원아_정보_입력_시트.xlsx' 2행 헤더 공식 규격 적용
      const aoaData = [
        // Row 0 (헤더 1행)
        ['반명', '학생이름/영문이름', '유치원명', '연령', '성별', '보호자 성함', '부모연락처', '주소', '담임명', '하원정보', '', '', '등원시간', '하원시간', '알레르기', '비고'],
        // Row 1 (헤더 2행 - 하원정보 서브헤더)
        ['', '', '', '', '', '', '', '', '', '정규하원', '방과후하원', '종일반하원', '', '', '', '']
      ];

      if (exportTargets.students) {
        const safeBuses = Array.isArray(buses) ? buses : [];
        const safeTeachers = Array.isArray(currentTeachers) ? currentTeachers : [];

        students.forEach(st => {
          const raw = getStudentRaw(st);
          const bus = safeBuses.find(b => b.id === st.assignedBusId);
          const depBus = safeBuses.find(b => b.id === (st.assignedDepartureBusId || st.assignedBusId));
          const busName = bus ? (bus.busNumber || bus.name || `${bus.id}호차`) : (raw['등원차량'] || '');
          const depBusName = depBus ? (depBus.busNumber || depBus.name || `${depBus.id}호차`) : (raw['하원차량'] || busName);

          // 1. 반명 (st.className 우선 참조)
          const className = st.className || raw['반명'] || raw['반'] || raw['학급'] || '';

          // 2. 원아명
          const studentName = st.realName || st.name || raw['학생이름/영문이름'] || raw['원아명'] || raw['이름'] || '';

          // 3. 유치원명
          const academyName = academy?.name || raw['유치원명'] || raw['소속원명'] || raw['학교명'] || '';

          // 4. 연령 (생년월일 기반 자동 계산 fallback)
          let age = (raw['연령'] !== undefined && raw['연령'] !== null && String(raw['연령']).trim()) 
            ? String(raw['연령']).trim() 
            : (raw['학년'] || raw['나이'] || '');
          if (!age && st.birthDate) {
            const birthYear = parseInt(String(st.birthDate).slice(0, 4), 10);
            if (!isNaN(birthYear)) {
              age = `${new Date().getFullYear() - birthYear + 1}세`;
            }
          }

          // 5. 성별 (st.gender 우선 참조)
          const gender = st.gender || raw['성별'] || '';

          // 6. 보호자 성함 (st.parentName 우선 참조)
          const parentName = st.parentName || raw['보호자 성함'] || raw['보호자1 성함'] || raw['보호자성함'] || raw['보호자명'] || raw['학부모성함'] || raw['학부모 성함'] || '';

          // 7. 부모 연락처 (st.parentPhone, st.phone 우선 참조)
          const parentPhone = st.parentPhone || st.phone || raw['부모연락처'] || raw['보호자연락처'] || raw['보호자 연락처'] || raw['보호자1 연락처'] || raw['학부모연락처'] || raw['연락처'] || raw['전화번호'] || '';

          // 8. 주소 및 등하원 위치
          const address = st.address || raw['주소'] || st.boardingLocation || raw['등원지'] || raw['탑승지'] || '';
          const dropLoc = st.dropoffLocation || raw['하원지'] || raw['하차지'] || address;

          // 9. 담임교사 (raw -> st.teacherName -> 반 매핑 담임교사 자동 탐색)
          let rawTeacher = raw['담임명'] || raw['담임'] || raw['담임교사'] || raw['선생님'] || raw['교사'] || st.teacherName || '';
          if (!rawTeacher && className && safeTeachers.length > 0) {
            const assignedTeacher = safeTeachers.find(t => t.assignedClass && t.assignedClass.trim() === className.trim());
            if (assignedTeacher) {
              rawTeacher = assignedTeacher.name;
            }
          }
          const teacherName = formatTeacherName(rawTeacher);

          // 10. 하원정보 구분 매핑
          const depType = raw['하원구분'] || raw['하원정보'] || st.departureType || '';
          let regularDrop = raw['정규하원'] || '';
          let afterSchoolDrop = raw['방과후하원'] || '';
          let fullDayDrop = raw['종일반하원'] || '';

          if (!regularDrop && !afterSchoolDrop && !fullDayDrop) {
            if (depType === '방과후하원') {
              afterSchoolDrop = dropLoc || 'O';
            } else if (depType === '종일반하원') {
              fullDayDrop = dropLoc || 'O';
            } else {
              regularDrop = dropLoc || (depType === '정규하원' ? 'O' : (dropLoc ? dropLoc : ''));
            }
          }

          // 11. 등하원 시간
          const pickupTime = st.inTime || raw['등원시간'] || '';
          const dropoffTime = st.outTime || raw['하원시간'] || '';

          // 12. 비고 구성 (배정차량 및 메모)
          const noteParts = [];
          if (busName) noteParts.push(`등원: ${busName}`);
          if (depBusName && depBusName !== busName) noteParts.push(`하원: ${depBusName}`);
          if (st.teacherMemo) noteParts.push(st.teacherMemo);
          if (raw['비고']) noteParts.push(raw['비고']);
          if (st.isNotRiding) noteParts.push('미탑승(자차/도보)');
          const note = noteParts.join(' / ');

          // 13. 알레르기
          const allergies = st.allergies || raw['알레르기'] || raw['알러지'] || '';

          aoaData.push([
            className,
            studentName,
            academyName,
            age,
            gender,
            parentName,
            parentPhone,
            address,
            teacherName,
            regularDrop,
            afterSchoolDrop,
            fullDayDrop,
            pickupTime,
            dropoffTime,
            allergies,
            note
          ]);
        });
      }

      // 2. 교사 데이터 추출 및 정제 (가입 교사 + 차량 동승 교사)
      const registeredTeacherNames = new Set();
      const teachersData = [];
      const safeBusesForStaff = Array.isArray(buses) ? buses : [];
      const safeStudentsForStaff = Array.isArray(students) ? students : [];

      if (exportTargets.teachers) {
        if (Array.isArray(currentTeachers)) {
          currentTeachers.forEach((t, idx) => {
            const assignedBus = safeBusesForStaff.find(b => b.teacherName === t.name || (t.phone && b.teacherPhone === t.phone));
            registeredTeacherNames.add(t.name);
            teachersData.push({
              'No': idx + 1,
              '교사 성명': formatTeacherName(t.name) || '',
              '담당 반': t.assignedClass || '미배정',
              '이메일(아이디)': t.email || '',
              '동승 차량': assignedBus ? (assignedBus.busNumber || assignedBus.name) : '미배정',
              '가입 일시': t.createdAt ? new Date(t.createdAt).toLocaleDateString('ko-KR') : '-'
            });
          });
        }

        // 차량에 등록되어 있으나 교사 회원 목록에 없는 차량선생님 보완
        safeBusesForStaff.forEach(b => {
          if (b.teacherName && b.teacherName !== '미지정' && !registeredTeacherNames.has(b.teacherName)) {
            registeredTeacherNames.add(b.teacherName);
            teachersData.push({
              'No': teachersData.length + 1,
              '교사 성명': formatTeacherName(b.teacherName),
              '담당 반': '차량선생님',
              '이메일(아이디)': '미가입 (차량 동승 교사)',
              '동승 차량': b.busNumber || b.name,
              '가입 일시': '-'
            });
          }
        });
      }

      // 3. 기사 및 차량 데이터 추출 및 정제
      const driversData = [];
      if (exportTargets.drivers) {
        (Array.isArray(sortedBuses) ? sortedBuses : safeBusesForStaff).forEach((b, idx) => {
          const assignedStudentCount = safeStudentsForStaff.filter(st => st.assignedBusId === b.id).length;
          const driverStatus = b.driverApprovalStatus === 'APPROVED' 
            ? '승인완료' 
            : b.driverApprovalStatus === 'PENDING' 
              ? '승인대기' 
              : (b.isDriverRegistered ? '가입됨' : '미가입');
          const teacherStatus = b.teacherApprovalStatus === 'APPROVED'
            ? '승인완료'
            : b.teacherApprovalStatus === 'PENDING'
              ? '승인대기'
              : (b.isTeacherRegistered ? '가입됨' : '미가입');

          driversData.push({
            'No': idx + 1,
            '호차명': b.busNumber || b.name || `${idx + 1}호차`,
            '차량 번호판': b.plateNumber || '미등록',
            '승차 정원': b.capacity ? `${b.capacity}인승` : '미설정',
            '담당 기사 성명': b.driverName || '미지정',
            '기사 연락처': b.driverPhone || '미등록',
            '기사 앱 승인상태': driverStatus,
            '동승 교사 성명': b.teacherName ? formatTeacherName(b.teacherName) : '미지정',
            '동승 교사 연락처': b.teacherPhone || '미등록',
            '동승 교사 앱 승인상태': teacherStatus,
            '배정 원생 수': `${assignedStudentCount}명`
          });
        });
      }

      // 엑셀 워크북 생성
      const wb = XLSX.utils.book_new();

      // 시트 1: 원아 명단 (선택된 경우)
      if (exportTargets.students) {
        const wsStudents = XLSX.utils.aoa_to_sheet(aoaData);
        wsStudents['!merges'] = [
          { s: { r: 0, c: 0 }, e: { r: 1, c: 0 } },   // 반명
          { s: { r: 0, c: 1 }, e: { r: 1, c: 1 } },   // 학생이름/영문이름
          { s: { r: 0, c: 2 }, e: { r: 1, c: 2 } },   // 유치원명
          { s: { r: 0, c: 3 }, e: { r: 1, c: 3 } },   // 연령
          { s: { r: 0, c: 4 }, e: { r: 1, c: 4 } },   // 성별
          { s: { r: 0, c: 5 }, e: { r: 1, c: 5 } },   // 보호자 성함
          { s: { r: 0, c: 6 }, e: { r: 1, c: 6 } },   // 부모연락처
          { s: { r: 0, c: 7 }, e: { r: 1, c: 7 } },   // 주소
          { s: { r: 0, c: 8 }, e: { r: 1, c: 8 } },   // 담임명
          { s: { r: 0, c: 9 }, e: { r: 0, c: 11 } },  // 하원정보 (정규하원, 방과후하원, 종일반하원 상위 병합)
          { s: { r: 0, c: 12 }, e: { r: 1, c: 12 } }, // 등원시간
          { s: { r: 0, c: 13 }, e: { r: 1, c: 13 } }, // 하원시간
          { s: { r: 0, c: 14 }, e: { r: 1, c: 14 } }, // 알레르기
          { s: { r: 0, c: 15 }, e: { r: 1, c: 15 } }  // 비고
        ];
        wsStudents['!cols'] = [
          { wch: 12 }, // 반명
          { wch: 18 }, // 학생이름/영문이름
          { wch: 16 }, // 유치원명
          { wch: 8 },  // 연령
          { wch: 8 },  // 성별
          { wch: 14 }, // 보호자 성함
          { wch: 18 }, // 부모연락처
          { wch: 34 }, // 주소
          { wch: 12 }, // 담임명
          { wch: 12 }, // 정규하원
          { wch: 12 }, // 방과후하원
          { wch: 12 }, // 종일반하원
          { wch: 12 }, // 등원시간
          { wch: 12 }, // 하원시간
          { wch: 20 }, // 알레르기
          { wch: 26 }, // 비고
        ];
        XLSX.utils.book_append_sheet(wb, wsStudents, '유치원부');
      }

      // 시트 2: 교사 명단 (선택된 경우)
      if (exportTargets.teachers) {
        const wsTeachers = XLSX.utils.json_to_sheet(
          teachersData.length > 0 ? teachersData : [{ '안내': '등록된 교사 데이터가 없습니다.' }]
        );
        wsTeachers['!cols'] = [
          { wch: 6 },  // No
          { wch: 16 }, // 교사 성명
          { wch: 16 }, // 담당 반
          { wch: 28 }, // 이메일
          { wch: 16 }, // 동승 차량
          { wch: 16 }, // 가입 일시
        ];
        XLSX.utils.book_append_sheet(wb, wsTeachers, '교사 명단');
      }

      // 시트 3: 기사 및 차량 명단 (선택된 경우)
      if (exportTargets.drivers) {
        const wsDrivers = XLSX.utils.json_to_sheet(
          driversData.length > 0 ? driversData : [{ '안내': '등록된 통학차량/기사 데이터가 없습니다.' }]
        );
        wsDrivers['!cols'] = [
          { wch: 6 },  // No
          { wch: 14 }, // 호차명
          { wch: 16 }, // 차량 번호판
          { wch: 12 }, // 승차 정원
          { wch: 16 }, // 담당 기사 성명
          { wch: 18 }, // 기사 연락처
          { wch: 16 }, // 기사 앱 승인상태
          { wch: 16 }, // 동승 교사 성명
          { wch: 18 }, // 동승 교사 연락처
          { wch: 16 }, // 동승 교사 앱 승인상태
          { wch: 14 }, // 배정 원생 수
        ];
        XLSX.utils.book_append_sheet(wb, wsDrivers, '기사 및 차량 명단');
      }

      const dateStr = new Date().toISOString().slice(0, 10);
      const safeName = (academy?.name || '').replace(/[\/\\:*?"<>|]/g, '_').trim();
      const academyTitle = safeName ? `${safeName.replace(/\s+/g, '_')}_` : '';
      const selectedParts = [];
      if (exportTargets.students) selectedParts.push('원생');
      if (exportTargets.teachers) selectedParts.push('교사');
      if (exportTargets.drivers) selectedParts.push('기사');
      const suffix = selectedParts.length === 3 ? '원생_교사_기사_통합명단' : `${selectedParts.join('_')}_명단`;
      const fileName = `${academyTitle}${suffix}_${dateStr}.xlsx`;

      XLSX.writeFile(wb, fileName);
    } catch (err) {
      console.error('엑셀 다운로드 중 오류 발생:', err);
      alert('엑셀 파일 생성 중 오류가 발생했습니다.');
    } finally {
      setIsExportingExcel(false);
    }
  };

  const handleAddPickupPoint = async (latlng) => {
    const name = window.prompt('탑승지 이름을 입력하세요 (예: 한신아파트 정문):');
    if (!name) {
      setIsAddingPickupPoint(false);
      return;
    }
    
    setIsProcessing(true);
    try {
      const targetAcademyId = selectedAcademyId || currentUser.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/pickup-point`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, latitude: latlng[0], longitude: latlng[1], academyId: targetAcademyId })
      });
      if (res.ok) {
        const newPoint = await res.json();
        setPickupPoints([...pickupPoints, newPoint]);
        setShowPickupPoints(true);
        alert('탑승지가 추가되었습니다.');
      }
    } catch (e) {
      alert('오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
      setIsAddingPickupPoint(false);
    }
  };

  const handleDeletePickupPoint = async (id) => {
    if (!window.confirm('이 탑승지를 삭제하시겠습니까?')) return;
    try {
      const res = await fetch(`${API_BASE_URL}/routing/pickup-point/${id}`, { method: 'DELETE' });
      if (res.ok) {
        setPickupPoints(pickupPoints.filter(p => p.id !== id));
      }
    } catch (e) {}
  };

  const handleAddBus = async (e) => {
    e.preventDefault();
    const busName = (newBusForm.name || newBusForm.busNumber || `${buses.length + 1}호차`).trim();
    setIsProcessing(true);

    try {
      const targetAcademyId = selectedAcademyId || currentUser.academyId || 1;
      const res = await fetch(`${API_BASE_URL}/routing/vehicle`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-academy-id': String(targetAcademyId),
        },
        body: JSON.stringify({
          academyId: targetAcademyId,
          name: busName,
          busNumber: newBusForm.busNumber || busName,
          plateNumber: newBusForm.plateNumber || '',
          driverName: newBusForm.driverName || '',
          driverPhone: newBusForm.driverPhone || '',
          teacherName: formatTeacherName(newBusForm.teacherName) || '',
          teacherPhone: newBusForm.teacherPhone || '',
          capacity: parseInt(newBusForm.capacity) || 25,
          color: newBusForm.color || '#2563eb',
        })
      }).catch(() => null);

      let createdBus;
      if (res && res.ok) {
        createdBus = await res.json();
      } else {
        // Fallback local persistence if backend remote endpoint is unavailable
        createdBus = {
          id: Date.now(),
          name: busName,
          busNumber: newBusForm.busNumber || busName,
          plateNumber: newBusForm.plateNumber || '',
          driverName: newBusForm.driverName || '',
          driverPhone: newBusForm.driverPhone || '',
          teacherName: formatTeacherName(newBusForm.teacherName) || '',
          teacherPhone: newBusForm.teacherPhone || '',
          capacity: parseInt(newBusForm.capacity) || 25,
          color: newBusForm.color || '#2563eb',
          polygonCoordinates: '[]',
          operatingSchedule: '[]',
        };
      }

      const updated = [...buses, createdBus];
      setBuses(typeof computePolygons === 'function' ? computePolygons(updated) : updated);
      localStorage.setItem('takeme_buses', JSON.stringify(updated));
      setShowAddBusModal(false);
      setNewBusForm({
        name: '',
        busNumber: '',
        plateNumber: '',
        driverName: '',
        driverPhone: '',
        teacherName: '',
        teacherPhone: '',
        capacity: 25,
        color: '#2563eb',
      });
      alert(`[${busName}] 차량이 성공적으로 등록되었습니다.`);

      try {
        const eduQuery = activeEducationLevel ? `&educationLevel=${encodeURIComponent(activeEducationLevel)}` : '';
        const stateRes = await fetch(`${API_BASE_URL}/routing/initial-state?academyId=${targetAcademyId}${eduQuery}`);
        if (stateRes.ok) {
          const stateData = await stateRes.json();
          if (Array.isArray(stateData.buses) && typeof computePolygons === 'function') setBuses(computePolygons(stateData.buses));
          if (Array.isArray(stateData.students)) setStudents(stateData.students);
        }
      } catch (_) {}
    } catch (err) {
      console.error(err);
      alert('차량 등록 중 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleDeleteBus = async (bus) => {
    if (!bus) return;
    const busStudents = students.filter(st => st.assignedBusId === bus.id);
    const confirmMsg = busStudents.length > 0
      ? `정말 [${bus.name}] 차량을 삭제하시겠습니까?\n\n※ 해당 차량에 배정된 원아 ${busStudents.length}명은 안전하게 '배정 대기' 상태로 전환됩니다.`
      : `정말 [${bus.name}] 차량을 삭제하시겠습니까?`;

    if (!window.confirm(confirmMsg)) return;

    setIsProcessing(true);
    try {
      const targetAcademyId = selectedAcademyId || currentUser.academyId || 1;
      await fetch(`${API_BASE_URL}/routing/vehicle/${bus.id}?academyId=${targetAcademyId}&userId=${currentUser.id}`, { method: 'DELETE' }).catch(() => {});

      const updatedBuses = buses.filter(b => b.id !== bus.id);
      setBuses(typeof computePolygons === 'function' ? computePolygons(updatedBuses) : updatedBuses);
      localStorage.setItem('takeme_buses', JSON.stringify(updatedBuses));

      if (busStudents.length > 0) {
        const updatedStudents = students.map(st => st.assignedBusId === bus.id ? { ...st, assignedBusId: null } : st);
        setStudents(updatedStudents);
        localStorage.setItem('takeme_students', JSON.stringify(updatedStudents));
      }

      if (selectedBusId === bus.id) {
        setSelectedBusId(null);
      }

      alert(`[${bus.name}] 차량이 삭제되었습니다.`);
    } catch (err) {
      console.error(err);
      alert('차량 삭제 중 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleUpdateBus = async (e) => {
    e.preventDefault();
    if (!editingBus) return;
    setIsProcessing(true);
    try {
      const res = await fetch(`${API_BASE_URL}/routing/vehicle/${editingBus.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          busNumber: editingBus.busNumber,
          plateNumber: editingBus.plateNumber,
          driverName: editingBus.driverName,
          driverPhone: editingBus.driverPhone,
          teacherName: formatTeacherName(editingBus.teacherName),
          teacherPhone: editingBus.teacherPhone,
          capacity: parseInt(editingBus.capacity) || 25,
        })
      });
      const data = await res.json();
      if (res.ok) {
        alert('버스 정보가 성공적으로 수정되었습니다.');
        // Update local buses array
        const updatedBuses = buses.map(b => b.id === data.id ? { ...b, ...data } : b);
        setBuses(updatedBuses);
        localStorage.setItem('takeme_buses', JSON.stringify(updatedBuses));
        setEditingBus(null);
      } else {
        alert(data.message || '오류가 발생했습니다.');
      }
    } catch (err) {
      console.error(err);
      alert('서버 통신 오류');
    } finally {
      setIsProcessing(false);
    }
  };

  const formatPhoneNumber = (value) => {
    if (!value) return '';
    const onlyNums = value.replace(/[^\d]/g, '');
    if (onlyNums.length <= 3) return onlyNums;
    if (onlyNums.length <= 7) return `${onlyNums.slice(0, 3)}-${onlyNums.slice(3)}`;
    return `${onlyNums.slice(0, 3)}-${onlyNums.slice(3, 7)}-${onlyNums.slice(7, 11)}`;
  };

  const maskPhoneNumber = (value) => {
    if (!value || typeof value !== 'string') return '';
    return value.replace(/(\d{2,3})[-.]?(\d{3,4})[-.]?(\d{4})/, '$1-****-$3');
  };

  // Custom dynamic icon for Academy (지도 학원 마커 커스텀 아이콘 / 로고 이미지)
  const academyIcon = useMemo(() => {
    const isImage = academyIconSettings.type === 'image' && !!academyIconSettings.imageUrl;
    const symbol = academyIconSettings.symbol || '🏫';
    const bg = academyIconSettings.bgColor || '#2563eb';
    const showLabel = false; // 유치원 아이콘 상단 설명/말풍선 라벨 제거
    const academyName = academy?.name || '우리 학원';

    const innerHtml = isImage ? `
      <img src="${academyIconSettings.imageUrl}" alt="${academyName}" style="width: 100%; height: 100%; object-fit: cover; border-radius: 50%; display: block;" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';" />
      <span style="display: none; width: 100%; height: 100%; align-items: center; justify-content: center; font-size: 20px;">${symbol}</span>
    ` : `
      <span style="display: flex; align-items: center; justify-content: center; font-size: 22px; line-height: 1;">${symbol}</span>
    `;

    return L.divIcon({
      html: `
        <div style="position: relative; display: flex; flex-direction: column; align-items: center; cursor: pointer; transform: translateZ(0);">
          <div style="position: relative; width: 44px; height: 44px; border-radius: 50%; background: ${isImage ? '#ffffff' : bg}; border: 3px solid ${isImage ? bg : '#ffffff'}; box-shadow: 0 6px 16px rgba(0,0,0,0.35); display: flex; align-items: center; justify-content: center; overflow: hidden; transition: transform 0.2s ease;">
            ${innerHtml}
          </div>
          <div style="width: 0; height: 0; border-left: 6px solid transparent; border-right: 6px solid transparent; border-top: 7px solid ${bg}; transform: translateY(-1px); filter: drop-shadow(0 2px 2px rgba(0,0,0,0.25));"></div>
        </div>
      `,
      className: 'custom-academy-marker-wrapper',
      iconSize: [44, 54],
      iconAnchor: [22, 54],
      popupAnchor: [0, -56]
    });
  }, [academyIconSettings, academy?.name]);

  const computePolygons = (busArray) => {
    const sorted = [...(busArray || [])].sort((a, b) => {
      const aName = a.busNumber || a.name || ('호차 ' + a.id);
      const bName = b.busNumber || b.name || ('호차 ' + b.id);
      return aName.localeCompare(bName, 'ko-KR', { numeric: true });
    });
    return sorted.map(bus => {
      let poly = bus.polygon || bus.polygonCoordinates || bus.points;
      while (typeof poly === 'string') {
        try { poly = JSON.parse(poly); } catch(e) { break; }
      }
      if (Array.isArray(poly) && poly.length >= 3) {
        try {
          const closedCoords = poly.map(p => [p[1], p[0]]);
          if (closedCoords[0][0] !== closedCoords[closedCoords.length - 1][0] ||
              closedCoords[0][1] !== closedCoords[closedCoords.length - 1][1]) {
            closedCoords.push(closedCoords[0]);
          }
          const turfPoly = turf.polygon([closedCoords]);
          return {
            ...bus,
            points: poly,
            polygon: poly,
            polygonCoordinates: poly,
            turfPolygon: turfPoly
          };
        } catch (e) {
          return {
            ...bus,
            points: poly,
            polygon: poly,
            polygonCoordinates: poly
          };
        }
      }
      return { ...bus, points: [], polygon: [], polygonCoordinates: [] };
    });
  };

  const loadInitialState = async (overrideAcademyId, options = {}) => {
    if (!isAuthenticated) return;
    try {
      if (!options?.silent) {
        setIsInitializing(true);
      }

      // 교육 부문(activeEducationLevel)과 기관 테넌트 엄격 일치 검증
      let targetAcademyId = overrideAcademyId !== undefined ? overrideAcademyId : selectedAcademyId;

      if (!isSuperAdmin) {
        const userEdu = currentUser?.educationLevel || '유치원';
        if (userEdu === activeEducationLevel) {
          targetAcademyId = currentUser?.academyId || targetAcademyId;
        } else {
          // 타 부문 조회 시 타 기관(유치원) 데이터 노출 완전 차단
          targetAcademyId = null;
        }
      } else {
        if (allAcademies.length > 0) {
          const matched = allAcademies.filter(ac => getAcademyLevel(ac) === activeEducationLevel);
          if (matched.length > 0) {
            const isValid = matched.some(m => m.id === targetAcademyId);
            if (!isValid) targetAcademyId = matched[0].id;
          } else {
            targetAcademyId = null;
          }
        }
      }

      if (!targetAcademyId) {
        setSelectedAcademyId(null);
        setAcademy(null);
        setBuses([]);
        setStudents([]);
        return;
      }

      const eduQuery = activeEducationLevel ? `&educationLevel=${encodeURIComponent(activeEducationLevel)}` : '';
      const url = `${API_BASE_URL}/routing/initial-state?academyId=${targetAcademyId}${eduQuery}`;
      const res = await fetch(url);
      const data = await res.json();
      
      if (data.academy && data.academy.name && data.academy.roadAddress && !isNaN(parseFloat(data.academy.latitude))) {
        const dbRadius = Number(data.academy.operatingRadiusKm);
        const resolvedRadius = Number.isFinite(dbRadius) && dbRadius > 0 ? dbRadius : 6;
        const formattedAcademy = {
          id: data.academy.id,
          name: data.academy.name,
          address: data.academy.roadAddress,
          businessNumber: data.academy.businessNumber || '',
          lat: parseFloat(data.academy.latitude),
          lng: parseFloat(data.academy.longitude),
          authCode: data.academy.authCode,
          operatingRadiusKm: resolvedRadius
        };
        setAcademy(formattedAcademy);
        setAcademyRadiusKm(resolvedRadius);
        try {
          localStorage.setItem('takeme_academy_radius_km', String(resolvedRadius));
          localStorage.setItem(`takeme_academy_radius_km_${data.academy.id}`, String(resolvedRadius));
        } catch (_) {}
        setAcademyForm({
          name: formattedAcademy.name,
          address: formattedAcademy.address,
          businessNumber: formattedAcademy.businessNumber
        });
      } else {
        setAcademy(null);
      }
      
      if (data.buses && data.buses.length > 0) {
        setBuses(computePolygons(data.buses));
        setShowAcademyModal(false);
      } else if (location.state && location.state.buses && location.state.buses.length > 0) {
        setBuses(computePolygons(location.state.buses));
        setShowAcademyModal(false);
      } else {
        setBuses([]);
        if (!isTeacherRole && !isSuperAdmin && (!data.academy || !data.academy.id)) {
          setShowAcademyModal(true);
          setSetupStep(1);
        } else {
          setShowAcademyModal(false);
        }
      }
      
      if (data.students && data.students.length > 0) {
        setStudents(data.students);
      } else {
        setStudents([]);
      }
      
      try {
        const ptRes = await fetch(`${API_BASE_URL}/routing/pickup-points`);
        if (ptRes.ok) {
          setPickupPoints(await ptRes.json());
        }
      } catch (e) {
        console.error('Failed to fetch pickup points', e);
      }
    } catch (err) {
      console.error('Failed to load initial state', err);
    } finally {
      setIsInitializing(false);
    }
  };

  useEffect(() => {
    loadInitialState();
  }, [location.state, activeEducationLevel]);

  const handleAcademySubmit = async (e) => {
    e.preventDefault();
    const targetRoad = academyForm.roadAddress || academyForm.address;
    if (!academyForm.name || !targetRoad) return alert('유치원명과 도로명 주소를 입력해주세요.');

    setIsProcessing(true);
    try {
      const res = await fetch(`${API_BASE_URL}/routing/geocode-bulk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ addresses: [targetRoad] })
      });
      const geocoded = await res.json();
      
      if (geocoded.length > 0 && geocoded[0].coords && !isNaN(geocoded[0].coords.lat) && !isNaN(geocoded[0].coords.lng)) {
        const fullAddress = `${targetRoad} ${academyForm.detailAddress || ''}`.trim();
        const newAcademy = {
          name: academyForm.name,
          address: fullAddress,
          roadAddress: targetRoad,
          detailAddress: academyForm.detailAddress || '',
          businessNumber: academyForm.businessNumber ? academyForm.businessNumber.trim() : '',
          educationLevel: activeEducationLevel,
          lat: geocoded[0].coords.lat,
          lng: geocoded[0].coords.lng
        };
        
        // Save to backend
        try {
          const targetAcademyId = selectedAcademyId || currentUser.academyId;
          await fetch(`${API_BASE_URL}/routing/setup-academy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...newAcademy, academyId: targetAcademyId })
          });
        } catch (e) {
          console.error('Failed to save academy to backend', e);
        }
        
        setAcademy(newAcademy);
        localStorage.setItem('takeme_academy', JSON.stringify(newAcademy));
        setShowAcademyModal(false);
      } else {
        alert('주소를 좌표로 변환할 수 없습니다. (카카오 API 키가 만료되었거나 일일 한도를 초과했을 수 있습니다.)');
      }
    } catch (err) {
      alert('주소 변환 중 에러가 발생했습니다.');
      console.error(err);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleChangeAcademySubmit = async (e) => {
    e.preventDefault();
    const targetRoad = academyChangeForm.roadAddress || academyChangeForm.address;
    if (!academyChangeForm.name || !targetRoad) return alert('유치원명과 도로명 주소를 입력해주세요.');

    setIsProcessing(true);
    try {
      const res = await fetch(`${API_BASE_URL}/routing/geocode-bulk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ addresses: [targetRoad] })
      });
      const geocoded = await res.json();
      
      if (geocoded.length > 0 && geocoded[0].coords && !isNaN(geocoded[0].coords.lat) && !isNaN(geocoded[0].coords.lng)) {
        const fullAddress = `${targetRoad} ${academyChangeForm.detailAddress || ''}`.trim();
        const newAcademy = {
          name: academyChangeForm.name,
          address: fullAddress,
          roadAddress: targetRoad,
          detailAddress: academyChangeForm.detailAddress || '',
          businessNumber: academyChangeForm.businessNumber ? academyChangeForm.businessNumber.trim() : '',
          lat: geocoded[0].coords.lat,
          lng: geocoded[0].coords.lng
        };
        
        try {
          const targetAcademyId = selectedAcademyId || currentUser.academyId;
          await fetch(`${API_BASE_URL}/routing/setup-academy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...newAcademy, academyId: targetAcademyId })
          });
        } catch (err) {
          console.error('Failed to save academy to backend', err);
        }
        
        setAcademy(newAcademy);
        localStorage.setItem('takeme_academy', JSON.stringify(newAcademy));
        setIsChangingAcademy(false);
        alert('유치원 정보가 성공적으로 변경되었습니다!');
      } else {
        alert('주소를 좌표로 변환할 수 없습니다. 정확한 도로명 주소를 입력해주세요.');
      }
    } catch (err) {
      alert('주소 변환 중 에러가 발생했습니다.');
      console.error(err);
    } finally {
      setIsProcessing(false);
    }
  };

// Kindergarten Excel 2-Row Header Parser
const parseKindergartenExcelSheet = (sheet) => {
  if (!sheet) return [];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 });
  if (!rows || rows.length === 0) return [];

  const row0 = rows[0] || [];
  const row1 = rows[1] || [];

  // Check if row 1 contains sub-headers like '정규하원', '방과후하원', '종일반하원', '승차지', '하차지'
  const isTwoRowHeader = row1.some(cell => 
    cell && typeof cell === 'string' && (cell.includes('하원') || cell.includes('정규') || cell.includes('종일') || cell.includes('승차') || cell.includes('하차'))
  );

  let headerRowIndex = 0;
  let headers = [];

  if (isTwoRowHeader) {
    headerRowIndex = 2; // Data rows start at index 2
    for (let c = 0; c < Math.max(row0.length, row1.length); c++) {
      const top = row0[c] ? String(row0[c]).trim() : '';
      const sub = row1[c] ? String(row1[c]).trim() : '';
      if (top.includes('호차') || top.includes('차량') || (top && (sub.includes('승차') || sub.includes('하차')))) {
        if (sub.includes('하차')) {
          headers.push('탑승차량_하차지');
        } else {
          headers.push('탑승차량_승차지');
        }
      } else if (sub) {
        headers.push(sub);
      } else if (top) {
        headers.push(top);
      } else {
        headers.push(`COL_${c}`);
      }
    }
  } else {
    headerRowIndex = 1;
    headers = row0.map((c, idx) => c ? String(c).trim() : `COL_${idx}`);
  }

  const cleanVehicle = (str) => {
    if (!str) return '';
    const m = String(str).match(/([0-9]+)\s*호차/);
    return m ? `${m[1]}호차` : '';
  };

  const cleanStopName = (str) => {
    if (!str) return '';
    return String(str)
      .replace(/\([0-9]+\s*호차\)/g, '')
      .replace(/\[[0-9]+\s*호차\]/g, '')
      .replace(/^[0-9]+\s*호차\s*/, '')
      .replace(/^[0-9]+\s*코스\s*/, '')
      .replace(/^[0-9]+\s*노선\s*/, '')
      .replace(/^\s*\(\s*|\s*\)\s*$/g, '')
      .trim();
  };

  const result = [];
  for (let r = headerRowIndex; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length === 0) continue;
    if (row.every(cell => cell === null || cell === undefined || String(cell).trim() === '')) continue;
    
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = row[idx] !== undefined && row[idx] !== null ? String(row[idx]).trim() : '';
    });

    // Detect departure type
    let depType = obj['하원구분'] || obj['하원정보'] || '';
    if (!depType) {
      if (obj['정규하원'] && String(obj['정규하원']).trim()) depType = '정규하원';
      else if (obj['방과후하원'] && String(obj['방과후하원']).trim()) depType = '방과후하원';
      else if (obj['종일반하원'] && String(obj['종일반하원']).trim()) depType = '종일반하원';
    }
    obj['하원구분'] = depType || '정규하원';

    // Normalize field aliases
    const name = obj['원아명'] || obj['학생이름/영문이름'] || obj['이름'] || obj['원생명'] || obj['학생명'] || obj['원생이름'] || '';
    const kindergartenName = (academy?.name && academy.name.trim()) || obj['유치원명'] || obj['소속원명'] || obj['학교명'] || '';
    const age = obj['연령'] || obj['학년'] || '';
    const parentPhone = obj['부모연락처'] || obj['보호자연락처'] || obj['보호자 연락처'] || '';

    // CRITICAL: Road name address is in '주소' / '도로명주소' (Column 7)
    const roadAddress = obj['주소'] || obj['도로명주소'] || '';

    // Vehicle & Stop parsing
    const rawBoarding = obj['탑승차량_승차지'] || obj['승차지'] || obj['등원지'] || obj['탑승지'] || '';
    const rawDropoff = obj['탑승차량_하차지'] || obj['하차지'] || obj['하원지'] || '';
    const noteStr = obj['비고'] || obj['노선'] || obj['코스'] || '';

    const detectedBus = cleanVehicle(rawBoarding) || cleanVehicle(rawDropoff) || cleanVehicle(noteStr) || cleanVehicle(obj['등원차량']) || cleanVehicle(obj['차량']) || cleanVehicle(obj['호차']);
    if (detectedBus) {
      obj['등원차량'] = detectedBus;
      obj['하원차량'] = detectedBus;
      obj['호차'] = detectedBus;
      obj['차량'] = detectedBus;
    }

    const boardingStopName = cleanStopName(rawBoarding) || cleanStopName(rawDropoff) || '';

    const allergies = obj['알레르기'] || obj['알러지'] || obj['특이사항(알레르기)'] || '';
    obj['알레르기'] = allergies;

    obj['원아명'] = name;
    obj['이름'] = name;
    obj['유치원명'] = kindergartenName;
    obj['학교명'] = kindergartenName;

    // Normalize teacher name from Excel
    const rawTeacherFromExcel = obj['담임명'] || obj['담임'] || obj['담임교사'] || obj['선생님'] || obj['교사'] || obj['교사성명'] || obj['교사명'] || '';
    if (rawTeacherFromExcel) {
      obj['담임명'] = formatTeacherName(rawTeacherFromExcel);
    }

    // Preserve existing class teacher if already registered in system
    const studentClass = (obj['반명'] || obj['반'] || '').toString().trim();
    if (studentClass && Array.isArray(teachers)) {
      const existingT = teachers.find(t => t.assignedClass && t.assignedClass.trim() === studentClass);
      if (existingT && existingT.name) {
        obj['담임명'] = formatTeacherName(existingT.name);
      }
    }
    obj['연령'] = age;
    obj['부모연락처'] = parentPhone;
    obj['보호자연락처'] = parentPhone;

    // Road address is preserved as primary address; boardingStopName is preserved as stop
    obj['주소'] = roadAddress || boardingStopName;
    obj['도로명주소'] = roadAddress;
    obj['등원지'] = boardingStopName || roadAddress;
    obj['탑승지'] = boardingStopName || roadAddress;
    obj['승차지'] = boardingStopName || roadAddress;
    obj['하차지'] = cleanStopName(rawDropoff) || boardingStopName || roadAddress;

    result.push(obj);
  }
  return result;
};

  const handleStudentUpload = (e) => {
    const file = e.target.files[0];
    if (!file) return;

    setIsProcessing(true);
    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        const bstr = evt.target.result;
        const wb = XLSX.read(bstr, { type: 'binary' });
        
        let data = [];
        wb.SheetNames.forEach(sheetName => {
          const sheet = wb.Sheets[sheetName];
          const sheetData = parseKindergartenExcelSheet(sheet);
          if (Array.isArray(sheetData) && sheetData.length > 0) {
            const hasRelevantColumns = sheetData.some(r => 
              r['원아명'] || r['학생이름/영문이름'] || r['이름'] || r['주소'] || r['등원지'] || r['탑승지'] || r['반명']
            );
            if (hasRelevantColumns) {
              data = data.concat(sheetData);
            }
          }
        });

        if (data.length === 0 && wb.SheetNames.length > 0) {
          data = parseKindergartenExcelSheet(wb.Sheets[wb.SheetNames[0]]) || [];
        }

        if (data.length === 0) {
          alert('엑셀 파일에서 유효한 원아 명단 데이터를 찾을 수 없습니다.');
          setIsProcessing(false);
          return;
        }

        const addressMap = data.map((row, idx) => {
          const name = row['학생이름/영문이름'] || row['이름'] || row['원아명'] || row['원생명'] || row['학생명'] || row['원생이름'] || `원생${idx + 1}`;
          const roadAddress = (row['도로명주소'] || row['주소'] || '').toString().trim();
          const stopLocation = (row['탑승차량_승차지'] || row['승차지'] || row['등원지'] || row['탑승지'] || row['승차지(주소)'] || '').toString().trim();
          const dropLocation = (row['하차차량_하차지'] || row['하차지'] || row['하원지'] || row['하차지(주소)'] || '').toString().trim();
          const boardingLocation = stopLocation || roadAddress;
          const dropoffLocation = dropLocation || roadAddress;
          const address = roadAddress || stopLocation;
          // 승하차지(탑승지 우선) 기준으로 지오코딩 타겟 설정
          const targetGeocode = stopLocation || dropLocation || roadAddress;
          return {
            name: name.toString().trim(),
            address: address,
            boardingLocation: boardingLocation,
            dropoffLocation: dropoffLocation,
            targetGeocode: targetGeocode,
            raw: row
          };
        }).filter(item => item.name);

        if (addressMap.length === 0) {
          alert('엑셀 파일에서 등록할 원아 데이터를 찾을 수 없습니다.');
          setIsProcessing(false);
          return;
        }

        const validAddressesToGeocode = Array.from(new Set([
          ...addressMap.map(a => a.targetGeocode).filter(Boolean),
          ...addressMap.map(a => a.address).filter(Boolean)
        ]));
        let geocodeLookup = new Map();
        if (validAddressesToGeocode.length > 0) {
          const res = await fetch(`${API_BASE_URL}/routing/geocode-bulk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ addresses: validAddressesToGeocode })
          });
          if (res.ok) {
            const list = await res.json();
            list.forEach(item => {
              if (item.coords && !isNaN(item.coords.lat) && !isNaN(item.coords.lng)) {
                geocodeLookup.set(item.address, item.coords);
              }
            });
          }
        }

        let successCount = 0;
        let failedCount = 0;
        const newStudents = [];
        const busLoadTracker = {};
        buses.forEach(b => {
          busLoadTracker[b.id] = students.filter(s => s.assignedBusId === b.id && !s.isNotRiding).length;
        });

        addressMap.forEach((item, idx) => {
          const targetAddr = (item.targetGeocode || '').trim();
          const homeAddr = (item.address || '').trim();
          const cleanAddr = (homeAddr || targetAddr || '').trim();
          const coords = (targetAddr ? (geocodeLookup.get(targetAddr) || geocodeLookup.get(item.targetGeocode)) : null) ||
                         (homeAddr ? (geocodeLookup.get(homeAddr) || geocodeLookup.get(item.address)) : null);
          const isGeocoded = Boolean(coords && coords.lat && coords.lng);

          let lat = null;
          let lng = null;
          let address = cleanAddr;
          let boardingLocation = item.boardingLocation || cleanAddr;
          let dropoffLocation = item.dropoffLocation || cleanAddr;
          let assignedBus = null;

          if (isGeocoded) {
            lat = coords.lat;
            lng = coords.lng;
            address = cleanAddr;
            boardingLocation = item.boardingLocation || cleanAddr;
            successCount++;

            const pt = turf.point([lng, lat]);
            // 1. Point in polygon (구역 내 위치한 학생은 해당 구역 차량에 즉시 배정)
            for (const bus of buses) {
              if (bus.turfPolygon && turf.booleanPointInPolygon(pt, bus.turfPolygon)) {
                assignedBus = bus;
                break;
              }
            }

            // 2. 구역 밖인 경우: 엑셀에 명시된 차량이 있으면 해당 차량으로 배정 (구역 확장 대상)
            if (!assignedBus) {
              const rawRow = item.raw || {};
              const explicitBusRaw = (rawRow['등원차량'] || rawRow['하원차량'] || rawRow['차량'] || rawRow['호차'] || '').toString().trim();
              if (explicitBusRaw) {
                const numOnly = explicitBusRaw.replace(/[^0-9]/g, '');
                assignedBus = buses.find(b => b.name === explicitBusRaw || (numOnly && (b.name || '').replace(/[^0-9]/g, '') === numOnly)) || null;
              }
            }

            // 3. Proximity fallback
            if (!assignedBus) {
              let minDistance = Infinity;
              for (const bus of buses) {
                if (bus.points && bus.points.length > 0) {
                  for (const bPt of bus.points) {
                    const busNode = turf.point([bPt[1], bPt[0]]);
                    const dist = turf.distance(pt, busNode);
                    if (dist < minDistance) {
                      minDistance = dist;
                      assignedBus = bus;
                    }
                  }
                }
              }
            }

            // 4. 만석 검사 (정원 도달 시 추가 배정 없이 미배차/증차 필요 유지)
            if (assignedBus) {
              const capacity = Number(assignedBus.capacity) || 25;
              const currentBusCount = busLoadTracker[assignedBus.id] || 0;
              if (currentBusCount >= capacity) {
                assignedBus = null;
              } else {
                busLoadTracker[assignedBus.id] = currentBusCount + 1;
              }
            }
          } else {
            // Geocoding failed: keep address text intact, mark for coordinate input if necessary
            failedCount++;
            address = cleanAddr;
            boardingLocation = item.boardingLocation || cleanAddr;
            lat = null;
            lng = null;
            assignedBus = null;
          }

          const rawObj = { ...(item.raw || {}) };
          if (!isGeocoded) {
            rawObj['주소입력필요'] = true;
            if (item.address) {
              rawObj['실패주소'] = item.address;
            }
          }

          newStudents.push({
            id: idx + 1,
            name: item.name,
            address: address,
            boardingLocation: boardingLocation,
            lat: lat,
            lng: lng,
            addressNeedsInput: !isGeocoded,
            assignedBusId: assignedBus ? assignedBus.id : null,
            color: assignedBus ? (assignedBus.color || '#64748b') : '#64748b',
            raw: rawObj
          });
        });

        // Save to backend
        const targetAcademyId = selectedAcademyId || currentUser.academyId;
        const saveRes = await fetch(`${API_BASE_URL}/routing/save-students`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ students: newStudents, academyId: targetAcademyId })
        });
        if (!saveRes.ok) {
          const errData = await saveRes.json().catch(() => ({}));
          throw new Error(errData.message || '원생 데이터 저장 실패');
        }

        // Refresh initial state so DB-assigned IDs and relations are fresh
        const stateRes = await fetch(`${API_BASE_URL}/routing/initial-state?academyId=${targetAcademyId}`);
        if (stateRes.ok) {
          const stateData = await stateRes.json();
          if (Array.isArray(stateData.buses)) {
            setBuses(computePolygons(stateData.buses));
          }
          if (Array.isArray(stateData.students)) {
            setStudents(stateData.students);
          } else {
            setStudents(newStudents);
          }
        } else {
          setStudents(newStudents);
        }
        
        alert(
          `총 ${newStudents.length}명의 원아 등록이 완료되었습니다!\n\n` +
          `• 정상 배차: ${successCount}명\n` +
          `• 주소 수동 입력 필요: ${failedCount}명\n\n` +
          (failedCount > 0 
            ? '※ 주소 읽기에 실패한 원아는 목록에 [빨간색 테두리]로 표시됩니다. 클릭하여 올바른 도로명 주소를 수동으로 입력해 주세요.'
            : '모든 원아의 주소가 정상적으로 지도 구역에 배차되었습니다.')
        );
      } catch (err) {
        alert(`원생 명단 처리 중 에러가 발생했습니다: ${err.message}`);
        console.error(err);
      } finally {
        setIsProcessing(false);
        if (e.target) e.target.value = '';
      }
    };
    reader.readAsBinaryString(file);
  };

  const handleZoneResetUpload = (e) => {
    const file = e.target.files[0];
    if (!file) return;

    setIsProcessing(true);
    const reader = new FileReader();
    reader.onload = async (evt) => {
      const bstr = evt.target.result;
      const wb = XLSX.read(bstr, { type: 'binary' });
      
      // Multi-sheet support: extract data across sheets or first non-empty sheet
      let data = [];
      wb.SheetNames.forEach(sheetName => {
        const sheet = wb.Sheets[sheetName];
        const sheetData = parseKindergartenExcelSheet(sheet);
        if (Array.isArray(sheetData) && sheetData.length > 0) {
          const hasRelevantColumns = sheetData.some(r => 
            r['등원차량'] || r['하원차량'] || r['차량'] || r['호차'] || r['등원지'] || r['주소'] || r['승차지'] || r['원아명'] || r['학생이름/영문이름'] || r['이름']
          );
          if (hasRelevantColumns) {
            data = data.concat(sheetData);
          }
        }
      });

      if (data.length === 0 && wb.SheetNames.length > 0) {
        data = parseKindergartenExcelSheet(wb.Sheets[wb.SheetNames[0]]) || [];
      }

      if (data.length === 0) {
        alert('엑셀 파일에서 유효한 원아/배차 데이터 행을 찾을 수 없습니다. 시트에 내용이 입력되어 있는지 확인해주세요.');
        setIsProcessing(false);
        return;
      }
      
      const busSet = new Set();
      data.forEach(row => {
        const b1 = row['등원차량'] || row['차량'] || row['호차'] || row['등원_차량'];
        const b2 = row['하원차량'] || row['하원_차량'];
        if (b1) busSet.add(b1.toString().trim());
        if (b2) busSet.add(b2.toString().trim());

        // Check '비고', '노선', '코스', '승차지', '탑승차량_승차지' for vehicle patterns
        const note = (row['비고'] || row['노선'] || row['코스'] || row['탑승차량_승차지'] || row['승차지'] || '').toString();
        const match = note.match(/([0-9]+)\s*(?:호차|코스|노선)/);
        if (match) busSet.add(`${match[1]}호차`);
      });

      const busList = Array.from(busSet).sort((a, b) => {
        const na = parseInt(a.replace(/[^0-9]/g, ''), 10) || 0;
        const nb = parseInt(b.replace(/[^0-9]/g, ''), 10) || 0;
        return na - nb;
      });

      // Preserve all registered vehicles of the academy!
      const existingCount = Array.isArray(buses) && buses.length > 0 ? buses.length : (academy?.vehicleCount || 1);
      const count = Math.max(existingCount, busList.length, academy?.vehicleCount || 1);
      const vehicles = Array.from({ length: count }).map((_, i) => ({
        id: buses[i]?.id || (i + 1),
        busNumber: buses[i]?.name || (busList[i] || `${i + 1}호차`),
        plateNumber: buses[i]?.plateNumber || '',
        driverName: buses[i]?.driverName || '미정',
        driverPhone: buses[i]?.driverPhone || '000-0000-0000',
        teacherName: buses[i]?.teacherName || '미정',
        teacherPhone: buses[i]?.teacherPhone || '000-0000-0000',
        capacity: buses[i]?.capacity || 25
      }));

      try {
        const targetAcademyId = selectedAcademyId || currentUser.academyId;
        const res = await fetch(`${API_BASE_URL}/routing/init-zones`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vehicles, parsedData: data, academyId: targetAcademyId })
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.message || '서버 처리 실패');
        }
        const geocodedBuses = await res.json();
        
        // Process polygons before updating state
        const processedBuses = computePolygons(geocodedBuses);
        
        // Immediately update state, map, and localStorage
        setBuses(processedBuses);
        localStorage.setItem('takeme_buses', JSON.stringify(geocodedBuses));
        
        // Reload state to ensure all existing students are retained, merged, and displayed with new zone assignments
        await loadInitialState(targetAcademyId);
        
        if (showAcademyModal) {
          alert('구역 세팅이 완료되었습니다!\n왼쪽 메뉴의 [버스 정보 관리] 탭에서 기사님과 교사님 정보를 등록해주세요.');
          setSetupStep(2); // Go to Academy Info Input
        } else {
          setIsResettingZones(false);
          alert('구역 매핑이 완료되었습니다!\n기존에 등록된 원생들이 새로운 구역에 자동으로 병합 배차되었습니다.');
        }
      } catch (e) {
        alert(`구역 매핑 재설정에 실패했습니다: ${e.message}`);
        console.error(e);
      } finally {
        setIsProcessing(false);
      }
    };
    reader.readAsBinaryString(file);
  };

  const enforceConvexHull = (points) => {
    if (points.length < 3) return points;
    const turfPoints = turf.featureCollection(
      points.map(p => turf.point([p[1], p[0]]))
    );
    const hull = turf.convex(turfPoints);
    if (!hull) return points;
    const leafletCoords = hull.geometry.coordinates[0].map(coord => [coord[1], coord[0]]);
    // Remove duplicate last coordinate to prevent overlapping markers
    if (leafletCoords.length > 1) {
      const first = leafletCoords[0];
      const last = leafletCoords[leafletCoords.length - 1];
      if (first[0] === last[0] && first[1] === last[1]) {
        leafletCoords.pop();
      }
    }
    return leafletCoords;
  };

  const fetchYearlyZoneMappings = async () => {
    try {
      setIsLoadingYearlyMappings(true);
      const targetAcademyId = selectedAcademyId || currentUser?.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/yearly-zone-mappings?academyId=${targetAcademyId || ''}`, {
        headers: {
          'Authorization': `Bearer ${localStorage.getItem('takeme_token') || localStorage.getItem('token') || ''}`,
          'x-academy-id': String(targetAcademyId || '')
        }
      });
      if (res.ok) {
        const data = await res.json();
        setYearlyZoneMappings(Array.isArray(data) ? data : []);
      }
    } catch (e) {
      console.error('Failed to fetch yearly zone mappings', e);
    } finally {
      setIsLoadingYearlyMappings(false);
    }
  };

  const handleResetZones = async () => {
    if (!window.confirm(
      '현재 지도 구역 매핑을 전년도 구역 매핑 DB에 안전하게 보관하고, 지도의 구역을 초기화하시겠습니까?\n\n' +
      '• 관리자 및 기사/교사 계정 정보는 안전하게 보존됩니다.\n' +
      '• 초기화 후 새 엑셀 시트를 업로드하여 새로운 구역 정보를 저장할 수 있습니다.'
    )) {
      return;
    }

    try {
      setIsProcessing(true);
      const targetAcademyId = selectedAcademyId || currentUser?.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/reset-zones`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${localStorage.getItem('takeme_token') || localStorage.getItem('token') || ''}`,
          'x-academy-id': String(targetAcademyId || '')
        },
        body: JSON.stringify({ academyId: targetAcademyId })
      });
      const result = await res.json();
      if (res.ok && result.success) {
        alert(result.message || '구역 매핑이 전년도 DB에 보관되었으며, 활성 구역이 초기화되었습니다.');
        setActiveTab('status');
        setIsResettingZones(true);
        await loadInitialState(targetAcademyId);
        await fetchYearlyZoneMappings();
      } else {
        alert(result.message || '초기화 처리 중 오류가 발생했습니다.');
      }
    } catch (e) {
      console.error(e);
      alert('초기화 요청 중 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleExpandZonesToStudents = async () => {
    if (!window.confirm(
      '현재 매핑된 구역을 기반으로 근처 학생들 위치까지 구역을 확장하고 차량 배차를 자동 재배정하시겠습니까?\n\n' +
      '• 각 차량의 운행 구역이 배정된 원아의 탑승 위치까지 자동으로 확장됩니다.\n' +
      '• 각 차량의 구역 폴리곤이 학생 위치를 포함하도록 자연스럽게 확장됩니다.\n' +
      '• 구역 간 경계는 서로 겹치지 않고 정확하게 맞닿게 유지됩니다.'
    )) {
      return;
    }

    try {
      setIsProcessing(true);
      const targetAcademyId = selectedAcademyId || currentUser?.academyId;
      const token = localStorage.getItem('takeme_token') || localStorage.getItem('token') || '';
      const res = await fetch(`${API_BASE_URL}/routing/expand-zones-to-students`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
          'x-academy-id': String(targetAcademyId || '')
        },
        body: JSON.stringify({ academyId: targetAcademyId })
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || '구역 확장 처리에 실패했습니다.');
      }

      const data = await res.json();
      await loadInitialState(targetAcademyId);

      const summaryText = (data.vehicles || [])
        .map(v => `${v.busNumber}: ${v.studentCount}명`)
        .join(', ');

      alert(
        `구역 확장 및 학생 재배차가 완료되었습니다!\n\n` +
        `• 재배차 원아 수: 총 ${data.count || 0}명\n` +
        `• 차량별 배차 현황: ${summaryText || '완료'}`
      );
    } catch (e) {
      console.error(e);
      alert(`구역 확장 및 재배차 중 오류가 발생했습니다: ${e.message}`);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleArchiveCurrentMapping = async () => {
    const title = window.prompt('전년도 구역 매핑으로 저장할 제목을 입력해주세요:', `${new Date().getFullYear() - 1}학년도 구역 매핑`);
    if (title === null) return;

    try {
      setIsProcessing(true);
      const targetAcademyId = selectedAcademyId || currentUser?.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/yearly-zone-mappings/archive`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${localStorage.getItem('takeme_token') || localStorage.getItem('token') || ''}`,
          'x-academy-id': String(targetAcademyId || '')
        },
        body: JSON.stringify({
          academyId: targetAcademyId,
          academicYear: '전년도',
          title: title.trim() || '전년도 구역 매핑 이력'
        })
      });
      const result = await res.json();
      if (res.ok && result) {
        alert('현재 구역 매핑이 전년도 구역 매핑 DB에 성공적으로 보관되었습니다.');
        await fetchYearlyZoneMappings();
      } else {
        alert('보관할 활성 구역 매핑이 없거나 저장에 실패했습니다.');
      }
    } catch (e) {
      console.error(e);
      alert('보관 처리 중 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleRestoreYearlyMapping = async (mappingId, title) => {
    if (!window.confirm(`'${title}' 구역 매핑을 현재 지도에 복원하시겠습니까?\n\n• 복원 전 현재 구역 매핑은 자동 백업됩니다.\n• 계정 및 차량 ID는 안전하게 보존됩니다.`)) {
      return;
    }
    try {
      setIsProcessing(true);
      const targetAcademyId = selectedAcademyId || currentUser?.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/yearly-zone-mappings/${mappingId}/restore`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${localStorage.getItem('takeme_token') || localStorage.getItem('token') || ''}`,
          'x-academy-id': String(targetAcademyId || '')
        },
        body: JSON.stringify({ academyId: targetAcademyId })
      });
      const result = await res.json();
      if (res.ok && result.success) {
        alert(result.message || '전년도 구역 매핑이 성공적으로 복원되었습니다.');
        setShowYearlyMappingModal(false);
        await loadInitialState(targetAcademyId);
        await fetchYearlyZoneMappings();
      } else {
        alert(result.message || '복원 처리 중 오류가 발생했습니다.');
      }
    } catch (e) {
      console.error(e);
      alert('복원 요청 중 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleDeleteYearlyMapping = async (mappingId, title) => {
    if (!window.confirm(`'${title}' 전년도 구역 매핑 이력을 삭제하시겠습니까?`)) {
      return;
    }
    try {
      const targetAcademyId = selectedAcademyId || currentUser?.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/yearly-zone-mappings/${mappingId}?academyId=${targetAcademyId || ''}`, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${localStorage.getItem('takeme_token') || localStorage.getItem('token') || ''}`,
          'x-academy-id': String(targetAcademyId || '')
        }
      });
      const result = await res.json();
      if (res.ok && result.success) {
        alert('삭제되었습니다.');
        await fetchYearlyZoneMappings();
        if (selectedYearlyMapping?.id === mappingId) {
          setSelectedYearlyMapping(null);
        }
      }
    } catch (e) {
      console.error(e);
      alert('삭제 중 오류가 발생했습니다.');
    }
  };

  const handleSelectEditBus = (busId) => {
    setEditingZoneBusId(busId);
    setIsAddingPoint(false);
    const bus = buses.find(b => b.id === busId);
    if (bus && bus.polygon) {
      setEditingPolygon(enforceConvexHull([...bus.polygon]));
    } else {
      setEditingPolygon([]);
    }
  };

  const handleDragEndPoint = (index, e) => {
    const newPos = [e.target.getLatLng().lat, e.target.getLatLng().lng];
    setEditingPolygon(prev => {
      const copy = [...prev];
      copy[index] = newPos;
      // Option: to keep it strictly convex even on drag, uncomment below:
      // return enforceConvexHull(copy);
      return copy;
    });
  };

  const handleAddPoint = (latlng) => {
    setEditingPolygon(prev => enforceConvexHull([...prev, latlng]));
    setIsAddingPoint(false); // turn off add mode after 1 click
  };

  const handleDeletePoint = (index) => {
    setEditingPolygon(prev => {
      const copy = [...prev];
      copy.splice(index, 1);
      return copy;
    });
  };

  const handleSavePolygon = async () => {
    if (!editingZoneBusId) return;
    try {
      setIsProcessing(true);
      const res = await fetch(`${API_BASE_URL}/routing/vehicle/${editingZoneBusId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ polygonCoordinates: editingPolygon })
      });
      if (res.ok) {
        // 1. 수정된 버스 폴리곤 및 turfPolygon 업데이트
        let updatedBuses = buses.map(b => {
          if (b.id === editingZoneBusId) {
            let turfPoly = null;
            if (editingPolygon && editingPolygon.length >= 3) {
              const closed = editingPolygon.map(p => [p[1], p[0]]);
              closed.push(closed[0]);
              try { turfPoly = turf.polygon([closed]); } catch (_) {}
            }
            return {
              ...b,
              polygon: editingPolygon,
              points: editingPolygon,
              polygonCoordinates: editingPolygon,
              turfPolygon: turfPoly
            };
          }
          return b;
        });

        // 2. 수동 구역 변경에 따른 원아 재배정 (수동 확장 시 반경 밖 미배정 원아 자동 편입 + 수동 폴리곤 보존)
        let expandedVehiclesCount = 0;
        let extraBusRequiredCount = 0;
        let outside6kmCount = 0;
        let manualAssignedCount = 0;
        let updatedStudents = [...students];
        const pendingSaves = [];
        const targetAcademyId = selectedAcademyId || currentUser?.academyId;
        const editedBusObj = updatedBuses.find(b => b.id === editingZoneBusId);

        for (let i = 0; i < updatedStudents.length; i++) {
          const st = updatedStudents[i];
          const stBType = getStudentBoardingType(st);
          if (st.isNotRiding || stBType === 'NONE') continue;
          if (!st.lat || !st.lng) continue;

          const stPoint = turf.point([Number(st.lng), Number(st.lat)]);

          // (A) 원장이 방금 수동으로 확장/편집한 구역 내부에 포함된 원아 -> 구역 외 미배정/미배정 상태였다면 자동으로 해당 차량에 배정!
          let isInsideEditedZone = false;
          if (editedBusObj?.turfPolygon) {
            try {
              isInsideEditedZone = turf.booleanPointInPolygon(stPoint, editedBusObj.turfPolygon);
            } catch (_) {}
          }

          if (isInsideEditedZone) {
            const curBusId = stBType === 'AFTERNOON_ONLY'
              ? (st.assignedDepartureBusId || st.assignedDepartureVehicle?.id)
              : (st.assignedBusId || st.assignedVehicle?.id);
            if (curBusId !== editedBusObj.id) {
              const editedBusRiders = updatedStudents.filter(s => {
                const sb = getStudentBoardingType(s);
                if (s.isNotRiding || sb === 'NONE' || s.id === st.id) return false;
                return s.assignedBusId === editedBusObj.id || s.assignedDepartureBusId === editedBusObj.id;
              });
              const cap = Number(editedBusObj.capacity) || 25;
              if (editedBusRiders.length < cap) {
                const nextInBusId = stBType === 'AFTERNOON_ONLY' ? null : editedBusObj.id;
                const nextOutBusId = stBType === 'MORNING_ONLY' ? null : editedBusObj.id;
                updatedStudents[i] = {
                  ...st,
                  assignedBusId: nextInBusId,
                  assignedDepartureBusId: nextOutBusId,
                  assignedVehicle: nextInBusId ? editedBusObj : null,
                  assignedDepartureVehicle: nextOutBusId ? editedBusObj : null,
                  needsExtraBus: false
                };
                pendingSaves.push(fetch(`${API_BASE_URL}/routing/student/${st.id}${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`, {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    assignedVehicleId: nextInBusId,
                    assignedDepartureVehicleId: nextOutBusId,
                    isNotRiding: false,
                    skipZoneExpansion: true,
                    academyId: targetAcademyId
                  })
                }).catch(err => console.error('Manual zone auto-assign save error:', err)));
                manualAssignedCount++;
              } else {
                updatedStudents[i] = {
                  ...st,
                  assignedBusId: null,
                  assignedDepartureBusId: null,
                  assignedVehicle: null,
                  needsExtraBus: true
                };
                if (st.assignedBusId || st.assignedDepartureBusId) {
                  pendingSaves.push(fetch(`${API_BASE_URL}/routing/student/${st.id}${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      assignedVehicleId: null,
                      assignedDepartureVehicleId: null,
                      skipZoneExpansion: true,
                      academyId: targetAcademyId
                    })
                  }).catch(err => console.error('Capacity exceeded unassign save error:', err)));
                }
                extraBusRequiredCount++;
              }
            }
            continue;
          }

          // (B) 학원 운행 반경 밖 + 어떤 차량 구역에도 미포함 -> 도보/자차 미탑승(isNotRiding)으로 바꾸지 않고 '구역 외 미배정' 상태 유지
          const sixKm = checkSixKmRule(st, updatedBuses, academy, academyRadiusKm);
          if (sixKm.isOutside6km) {
            if (st.assignedBusId || st.assignedDepartureBusId) {
              pendingSaves.push(fetch(`${API_BASE_URL}/routing/student/${st.id}${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  assignedVehicleId: null,
                  assignedDepartureVehicleId: null,
                  skipZoneExpansion: true,
                  academyId: targetAcademyId
                })
              }).catch(err => console.error('Outside-radius unassign save error:', err)));
            }
            updatedStudents[i] = {
              ...st,
              assignedBusId: null,
              assignedDepartureBusId: null,
              assignedVehicle: null,
              assignedDepartureVehicle: null,
              needsExtraBus: false
            };
            outside6kmCount++;
            continue;
          }

          // (C) 반경 이내 원아: 현재 배정된 버스 구역 내부인지 확인
          const currentAssignedBusId = stBType === 'AFTERNOON_ONLY'
            ? (st.assignedDepartureBusId || st.assignedDepartureVehicle?.id)
            : (st.assignedBusId || st.assignedVehicle?.id);
          const currentAssignedBus = updatedBuses.find(b => b.id === currentAssignedBusId);
          let isInsideCurrentZone = false;
          if (currentAssignedBus?.turfPolygon) {
            try {
              isInsideCurrentZone = turf.booleanPointInPolygon(stPoint, currentAssignedBus.turfPolygon);
            } catch (_) {}
          }

          if (!currentAssignedBus || !isInsideCurrentZone) {
            // 근처 5KM 이내의 다른 여유있는(정원 25명 미만) 차량 탐색 (방금 수동 축소한 구역은 제외)
            const availableNearbyBuses = updatedBuses.filter(b => {
              if (b.id === editingZoneBusId) return false;
              const busRiders = updatedStudents.filter(s => !s.isNotRiding && (s.assignedBusId === b.id || s.assignedVehicle?.id === b.id));
              const capacity = Number(b.capacity) || 25;
              if (busRiders.length >= capacity) return false;
              const dist = calcDistToBusKm(st.lat, st.lng, b);
              return dist <= 5.0;
            }).sort((a, b) => calcDistToBusKm(st.lat, st.lng, a) - calcDistToBusKm(st.lat, st.lng, b));

            if (availableNearbyBuses.length > 0) {
              const targetBus = availableNearbyBuses[0];
              const expandedPoints = enforceConvexHull([...targetBus.polygon, [st.lat, st.lng]]);
              
              let newTurfPoly = null;
              if (expandedPoints.length >= 3) {
                const closed = expandedPoints.map(p => [p[1], p[0]]);
                closed.push(closed[0]);
                try { newTurfPoly = turf.polygon([closed]); } catch (_) {}
              }

              updatedBuses = updatedBuses.map(b => b.id === targetBus.id ? {
                ...b,
                polygon: expandedPoints,
                points: expandedPoints,
                polygonCoordinates: expandedPoints,
                turfPolygon: newTurfPoly
              } : b);

              pendingSaves.push(fetch(`${API_BASE_URL}/routing/vehicle/${targetBus.id}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ polygonCoordinates: expandedPoints })
              }).catch(err => console.error('Auto-expand vehicle save error:', err)));

              const nextInBusId = stBType === 'AFTERNOON_ONLY' ? null : targetBus.id;
              const nextOutBusId = stBType === 'MORNING_ONLY' ? null : targetBus.id;
              updatedStudents[i] = {
                ...st,
                assignedBusId: nextInBusId,
                assignedDepartureBusId: nextOutBusId,
                assignedVehicle: nextInBusId ? targetBus : null,
                assignedDepartureVehicle: nextOutBusId ? targetBus : null,
                needsExtraBus: false
              };

              pendingSaves.push(fetch(`${API_BASE_URL}/routing/student/${st.id}${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  assignedVehicleId: nextInBusId,
                  assignedDepartureVehicleId: nextOutBusId,
                  skipZoneExpansion: true,
                  academyId: targetAcademyId
                })
              }).catch(err => console.error('Student vehicle reassign save error:', err)));

              expandedVehiclesCount++;
            } else {
              updatedStudents[i] = {
                ...st,
                needsExtraBus: true,
                assignedBusId: null,
                assignedDepartureBusId: null,
                assignedVehicle: null
              };
              if (st.assignedBusId || st.assignedDepartureBusId) {
                pendingSaves.push(fetch(`${API_BASE_URL}/routing/student/${st.id}${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`, {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    assignedVehicleId: null,
                    assignedDepartureVehicleId: null,
                    skipZoneExpansion: true,
                    academyId: targetAcademyId
                  })
                }).catch(err => console.error('No-nearby-bus unassign save error:', err)));
              }
              extraBusRequiredCount++;
            }
          }
        }

        if (pendingSaves.length > 0) {
          await Promise.all(pendingSaves);
        }

        setBuses(updatedBuses);
        setStudents(updatedStudents);
        localStorage.setItem('takeme_buses', JSON.stringify(updatedBuses));
        
        let feedbackMsg = '구역이 저장되었습니다.';
        if (manualAssignedCount > 0 || expandedVehiclesCount > 0 || extraBusRequiredCount > 0 || outside6kmCount > 0) {
          feedbackMsg += `\n\n[구역 변경에 따른 원아 자동 조정 안내]`;
          if (manualAssignedCount > 0) {
            feedbackMsg += `\n- 수동 확장 구역에 포함되어 자동 배정 완료: ${manualAssignedCount}명`;
          }
          if (expandedVehiclesCount > 0) {
            feedbackMsg += `\n- 주변 5km 여유 차량 구역 자동 확장 및 배정: ${expandedVehiclesCount}명`;
          }
          if (extraBusRequiredCount > 0) {
            feedbackMsg += `\n- 주변 5km 내 여유 차량 부재/만석으로 '증차 필요' 등록: ${extraBusRequiredCount}명`;
          }
          if (outside6kmCount > 0) {
            feedbackMsg += `\n- 학원 반경 ${academyRadiusKm}km 초과 '구역 외 미배정' 대기: ${outside6kmCount}명`;
          }
        }
        alert(feedbackMsg);
        setEditingZoneBusId(null);
      } else {
        alert('구역 저장에 실패했습니다.');
      }
    } catch (e) {
      console.error(e);
      alert('구역 저장 중 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handleExportExcel = async () => {
    try {
      setIsProcessing(true);
      const targetAcademyId = selectedAcademyId || currentUser.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/export-excel${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`);
      if (!res.ok) throw new Error('다운로드 실패');
      
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `유치원_원아_명단_${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (e) {
      console.error(e);
      alert('엑셀 다운로드 중 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  const openPostcodeSearch = (onSelect) => {
    const triggerPostcode = () => {
      new window.daum.Postcode({
        oncomplete: (data) => {
          const selectedAddr = data.roadAddress || data.jibunAddress || data.address;
          if (selectedAddr && typeof onSelect === 'function') {
            onSelect(selectedAddr);
          }
        }
      }).open();
    };

    if (window.daum && window.daum.Postcode) {
      triggerPostcode();
    } else {
      const script = document.createElement('script');
      script.src = '//t1.daumcdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';
      script.onload = triggerPostcode;
      document.head.appendChild(script);
    }
  };

  const handleSearchAddress = () => {
    openPostcodeSearch((selectedAddr) => {
      setStudentForm(prev => ({
        ...prev,
        address: selectedAddr,
      }));
    });
  };

  const calcAgeFromBirthDate = (birthStr) => {
    const digits = String(birthStr || '').replace(/[^0-9]/g, '');
    if (digits.length !== 8) return '';
    const y = Number(digits.slice(0, 4));
    const m = Number(digits.slice(4, 6));
    const d = Number(digits.slice(6, 8));
    if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return '';
    const now = new Date();
    let age = now.getFullYear() - y;
    if (now.getMonth() + 1 < m || (now.getMonth() + 1 === m && now.getDate() < d)) age -= 1;
    if (age < 0) age = 0;
    return `만 ${age}세`;
  };

  const deriveDayBoardingType = (dayObj = {}, fallbackType = 'BOTH') => {
    if (dayObj.boardingType) return dayObj.boardingType;
    if (dayObj.enabled === false) return 'NONE';
    const inOn = dayObj.inEnabled !== false;
    const outOn = dayObj.outEnabled !== false;
    if (!inOn && !outOn) return 'NONE';
    if (inOn && !outOn) return 'MORNING_ONLY';
    if (!inOn && outOn) return 'AFTERNOON_ONLY';
    return fallbackType || 'BOTH';
  };

  const deriveOverallBoardingType = (weekly = {}) => {
    const days = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
    const types = days.map(d => deriveDayBoardingType(weekly?.[d] || {}));
    const ridingTypes = types.filter(t => t !== 'NONE');
    if (ridingTypes.length === 0) return 'NONE';
    if (ridingTypes.every(t => t === 'MORNING_ONLY')) return 'MORNING_ONLY';
    if (ridingTypes.every(t => t === 'AFTERNOON_ONLY')) return 'AFTERNOON_ONLY';
    return 'BOTH';
  };

  const handleAddStudentSubmit = async (e) => {
    e.preventDefault();
    if (!studentForm.name.trim()) {
      alert('원아 이름을 입력해주세요.');
      return;
    }

    const derivedOverallBType = deriveOverallBoardingType(studentForm.weeklySchedules);
    const derivedIsNotRiding = derivedOverallBType === 'NONE';
    const daysOrder = ['MON', 'TUE', 'WED', 'THU', 'FRI'];
    const firstActiveDay = daysOrder
      .map(d => studentForm.weeklySchedules?.[d])
      .find(dayObj => dayObj && deriveDayBoardingType(dayObj) !== 'NONE') || studentForm.weeklySchedules?.MON || {};
    const anyStopLoc = daysOrder.some(d => {
      const o = studentForm.weeklySchedules?.[d];
      return o && deriveDayBoardingType(o) !== 'NONE' && (String(o.inLocation || '').trim() || String(o.outLocation || '').trim());
    });

    if (!derivedIsNotRiding && !studentForm.address.trim() && !anyStopLoc) {
      alert('거주지 주소 또는 요일별 승하차지 위치를 입력해주세요.');
      return;
    }

    setIsProcessing(true);
    try {
      const targetAcademyId = selectedAcademyId || currentUser.academyId;

      // 1. 기존 원아 수정 시 주소·승차지가 그대로이면 기존 DB 좌표 보존 (재지오코딩 좌표 이탈 원천 차단)
      //    신규 추가 또는 변경 시 동일 정류장/주소 원아의 기존 좌표를 우선 재사용
      let coords = null;
      const inLocInput = (firstActiveDay.inLocation || studentForm.inLocation || studentForm.boardingLocation || '').trim();
      const outLocInput = (firstActiveDay.outLocation || studentForm.outLocation || studentForm.dropoffLocation || '').trim();
      const homeAddrInput = studentForm.address.trim();
      const normalizeStop = (str) => String(str || '').replace(/^\s*[\[\(]\s*\d+\s*호차[^\]\)]*[\]\)]\s*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

      const existingSt = editingStudentId ? students.find(s => s.id === editingStudentId) : null;
      const existingLat = Number(existingSt?.lat);
      const existingLng = Number(existingSt?.lng);
      const hasExistingCoords = Boolean(
        existingSt && Number.isFinite(existingLat) && Number.isFinite(existingLng) && !(existingLat === 0 && existingLng === 0)
      );
      const prevAddrNorm = String(existingSt?.address || '').replace(/\s+/g, ' ').trim().toLowerCase();
      const nextAddrNorm = homeAddrInput.replace(/\s+/g, ' ').trim().toLowerCase();
      const prevStopNorm = normalizeStop(existingSt?.boardingLocation);
      const primaryStopText = derivedOverallBType === 'AFTERNOON_ONLY' ? (outLocInput || inLocInput || homeAddrInput) : (inLocInput || outLocInput || homeAddrInput);
      const nextStopNorm = normalizeStop(primaryStopText);
      const isSameLocation = hasExistingCoords && prevAddrNorm === nextAddrNorm && (!nextStopNorm || !prevStopNorm || prevStopNorm === nextStopNorm);

      if (isSameLocation) {
        coords = { lat: existingLat, lng: existingLng };
      } else if (!derivedIsNotRiding) {
        // 동일 정류장/주소를 쓰는 기존 원아 좌표 재사용 (한 지점 여러 원아 좌표 일치 보장)
        const sharedPeer = students.find(s => {
          if (s.id === editingStudentId) return false;
          const sLat = Number(s.lat);
          const sLng = Number(s.lng);
          if (!Number.isFinite(sLat) || !Number.isFinite(sLng) || (sLat === 0 && sLng === 0)) return false;
          if (nextStopNorm && normalizeStop(s.boardingLocation) === nextStopNorm) return true;
          if (nextAddrNorm && !inLocInput && !outLocInput && String(s.address || '').replace(/\s+/g, ' ').trim().toLowerCase() === nextAddrNorm) return true;
          return false;
        });

        if (sharedPeer) {
          coords = { lat: Number(sharedPeer.lat), lng: Number(sharedPeer.lng) };
        } else {
          // 실제 승차지/하차지 위치를 우선 지오코딩하고, 비어있거나 실패하면 거주지 주소로 폴백
          const addrsToTry = Array.from(new Set([primaryStopText, inLocInput, outLocInput, homeAddrInput].filter(Boolean)));
          if (addrsToTry.length > 0) {
            try {
              const geoRes = await fetch(`${API_BASE_URL}/routing/geocode-bulk`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ addresses: addrsToTry })
              });
              if (geoRes.ok) {
                const geocoded = await geoRes.json();
                const stopMatch = primaryStopText ? geocoded.find(g => g.address === primaryStopText && g.coords) : null;
                const roadMatch = homeAddrInput ? geocoded.find(g => g.address === homeAddrInput && g.coords) : null;
                const fallbackMatch = geocoded.find(g => g.coords);
                coords = stopMatch?.coords || roadMatch?.coords || fallbackMatch?.coords || null;
              }
            } catch (geoErr) {
              console.warn('Geocoding error:', geoErr);
            }
          }
        }
      }

      const bType = derivedOverallBType;
      const isNone = bType === 'NONE';
      const isMorningOnly = bType === 'MORNING_ONLY';
      const isAfternoonOnly = bType === 'AFTERNOON_ONLY';

      // 자동 배차: 등원/하원 배정 차량은 수동 선택 없이 위치·구역·반경 기준으로 자동 매핑
      let assignedBusId = null;
      let assignedDepartureBusId = null;
      let isOutsideRadiusUnassigned = false;

      // 2. 반경(academyRadiusKm) 및 기존 차량 구역 포함 여부 판별
      //    - 반경 밖 + 모든 기존 차량 구역 밖 -> 자동 배정/자동 확장하지 않고 구역 외 미배정(null)
      //    - 반경 내(또는 이미 확장된 구역 내) -> 명시적 선택 차량 보존 > 포함 구역 > 5km 이내 여유 차량 (없으면 증차 필요)
      if (!isNone && coords && coords.lat && coords.lng) {
        const pt = turf.point([Number(coords.lng), Number(coords.lat)]);
        let matchedBus = null;

        for (const bus of buses) {
          if (bus.turfPolygon) {
            try {
              if (turf.booleanPointInPolygon(pt, bus.turfPolygon)) {
                matchedBus = bus;
                break;
              }
            } catch (_) {}
          }
        }

        const radiusCheck = checkSixKmRule({ lat: coords.lat, lng: coords.lng }, buses, academy, academyRadiusKm);

        if (matchedBus) {
          if (!isAfternoonOnly) {
            assignedBusId = matchedBus.id;
          }
          if (!isMorningOnly) {
            assignedDepartureBusId = matchedBus.id;
          }
        } else if (radiusCheck.isOutside6km) {
          // 반경 초과 & 모든 기존 구역 밖 -> 수동 구역 확장 전까지 구역 외 미배정 유지
          assignedBusId = null;
          assignedDepartureBusId = null;
          isOutsideRadiusUnassigned = true;
        } else {
          // 반경 이내 & 구역 밖 -> 5km 이내 여유(정원 미만) 차량 탐색 후 확장/배정 (없으면 증차 필요로 null 유지)
          let minDistance = Infinity;
          let nearestAvailBusId = null;
          for (const bus of buses) {
            const cap = Number(bus.capacity) || 25;
            const ridersCount = students.filter(s => !s.isNotRiding && s.id !== editingStudentId && (s.assignedBusId === bus.id || s.assignedDepartureBusId === bus.id)).length;
            if (ridersCount >= cap) continue;
            const dist = calcDistToBusKm(coords.lat, coords.lng, bus);
            if (dist < minDistance && dist <= 5.0) {
              minDistance = dist;
              nearestAvailBusId = bus.id;
            }
          }
          if (nearestAvailBusId) {
            if (!isAfternoonOnly) assignedBusId = nearestAvailBusId;
            if (!isMorningOnly) assignedDepartureBusId = nearestAvailBusId;
          }
        }
      }

      let assignedBus = buses.find(b => b.id === assignedBusId);
      let assignedDepartureBus = buses.find(b => b.id === assignedDepartureBusId);

      // 만석 차량(25인승 기준) 검사 (정원 도달 시 미배차/증차 필요 상태로 등록)
      let rebalanceNotice = '';
      if (!isNone && !isAfternoonOnly && assignedBus) {
        const capacity = Number(assignedBus.capacity) || 25;
        const currentBusStudents = students.filter(st => st.assignedBusId === assignedBus.id && !st.isNotRiding && st.id !== editingStudentId);
        
        if (currentBusStudents.length >= capacity) {
          assignedBusId = null;
          assignedBus = null;
          rebalanceNotice = `\n\n[만석 차량 안내]\n배정 구역의 차량이 이미 정원(${capacity}명) 만석 상태입니다. 해당 원아는 미배차(! 증차 필요) 상태로 등록됩니다.`;
        }
      }

      // 3. Prepare payload matching all 17 Excel columns (요일별 자동배차: 개별 차량 강제값 제거)
      const cleanedWeeklySchedules = {};
      ['MON', 'TUE', 'WED', 'THU', 'FRI'].forEach(d => {
        const o = studentForm.weeklySchedules?.[d] || {};
        const dType = deriveDayBoardingType(o);
        cleanedWeeklySchedules[d] = {
          boardingType: dType,
          enabled: dType !== 'NONE',
          inEnabled: dType === 'BOTH' || dType === 'MORNING_ONLY',
          outEnabled: dType === 'BOTH' || dType === 'AFTERNOON_ONLY',
          inLocation: (o.inLocation || '').trim(),
          outLocation: (o.outLocation || '').trim(),
          inTime: (o.inTime || '').trim(),
          outTime: (o.outTime || '').trim(),
          inBusId: '',
          outBusId: '',
        };
      });
      const inLoc = firstActiveDay.inLocation?.trim() || studentForm.inLocation?.trim() || studentForm.address.trim();
      const outLoc = firstActiveDay.outLocation?.trim() || studentForm.dropoffLocation?.trim() || studentForm.outLocation?.trim() || studentForm.address.trim();
      const inTime = firstActiveDay.inTime?.trim() || studentForm.inTime?.trim() || '';
      const outTime = firstActiveDay.outTime?.trim() || studentForm.outTime?.trim() || '';

      const derivedAgeStr = calcAgeFromBirthDate(studentForm.birthDate) || studentForm.age.trim();
      const payload = {
        id: editingStudentId || undefined,
        editingStudentId: editingStudentId || undefined,
        name: studentForm.name.trim(),
        address: studentForm.address.trim(),
        boardingLocation: inLoc,
        dropoffLocation: outLoc,
        lat: coords ? coords.lat : undefined,
        lng: coords ? coords.lng : undefined,
        assignedBusId: assignedBusId,
        assignedVehicleId: assignedBusId,
        inBusId: assignedBusId,
        assignedDepartureBusId: assignedDepartureBusId,
        assignedDepartureVehicleId: assignedDepartureBusId,
        outBusId: assignedDepartureBusId,
        boardingType: bType,
        isNotRiding: isNone,
        // 기존 수정 시 반관리에서 배정된 반명·담임명·유치원명이 지워지지 않도록 값이 있을 때만 유지 전송
        ...(editingStudentId
          ? {
              ...(studentForm.className?.trim() ? { className: studentForm.className.trim() } : {}),
              ...(studentForm.teacherName?.trim() ? { teacherName: formatTeacherName(studentForm.teacherName.trim()) } : {}),
            }
          : {
              kindergartenName: academy?.name || '',
              schoolName: academy?.name || '',
            }),
        birthDate: (studentForm.birthDate || '').trim(),
        age: derivedAgeStr,
        gender: studentForm.gender,
        parentName: studentForm.parentName.trim(),
        parentPhone: studentForm.parentPhone.trim(),
        parentRelation: studentForm.parentRelation?.trim() || '모',
        departureType: studentForm.departureType || '정규하원',
        inLocation: inLoc,
        outLocation: outLoc,
        inBus: (isNone || isAfternoonOnly) ? '' : (assignedBus?.name || ''),
        outBus: (isNone || isMorningOnly) ? '' : (assignedDepartureBus?.name || assignedBus?.name || ''),
        inTime: inTime,
        outTime: outTime,
        allergies: studentForm.allergies.trim(),
        note: studentForm.note.trim(),
        weeklySchedules: cleanedWeeklySchedules,
        academyId: targetAcademyId
      };

      const res = editingStudentId
        ? await fetch(`${API_BASE_URL}/routing/student/${editingStudentId}${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          })
        : await fetch(`${API_BASE_URL}/routing/add-student`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.message || (editingStudentId ? '원생 정보 수정 실패' : '원생 등록 실패'));
      }

      const resData = await res.json();
      
      // Refresh students and buses from initial-state to keep everything synced with DB
      const eduQuery = activeEducationLevel ? `&educationLevel=${encodeURIComponent(activeEducationLevel)}` : '';
      const stateRes = await fetch(`${API_BASE_URL}/routing/initial-state?academyId=${targetAcademyId}${eduQuery}`);
      if (stateRes.ok) {
        const stateData = await stateRes.json();
        if (Array.isArray(stateData.buses)) {
          setBuses(computePolygons(stateData.buses));
        }
        if (Array.isArray(stateData.students)) {
          setStudents(stateData.students.map(s => {
            if (s.id === (editingStudentId || resData.student?.id)) {
              const serverWeekly = s.raw?.['요일별일정'] || s.raw?.weeklySchedules || resData.student?.raw?.['요일별일정'] || studentForm.weeklySchedules;
              const rawObj = { ...(s.raw || {}), '요일별일정': serverWeekly, weeklySchedules: serverWeekly };
              return { ...s, boardingType: bType, isNotRiding: isNone, raw: rawObj };
            }
            return s;
          }));
        }
      } else if (resData.student) {
        const mergedWeekly = resData.student?.raw?.['요일별일정'] || resData.student?.raw?.weeklySchedules || studentForm.weeklySchedules;
        setStudents(prev =>
          editingStudentId
            ? prev.map(s => s.id === editingStudentId ? { ...s, ...resData.student, boardingType: bType, isNotRiding: isNone, raw: { ...(s.raw || {}), ...(resData.student?.raw || {}), '요일별일정': mergedWeekly, weeklySchedules: mergedWeekly } } : s)
            : [...prev, { ...resData.student, boardingType: bType, isNotRiding: isNone, raw: { ...(resData.student?.raw || {}), '요일별일정': mergedWeekly, weeklySchedules: mergedWeekly } }]
        );
      }

      const busName =
        (isAfternoonOnly ? assignedDepartureBus?.name : assignedBus?.name) ||
        assignedBus?.name ||
        assignedDepartureBus?.name ||
        (resData.student?.assignedBusId ? buses.find(b => b.id === resData.student.assignedBusId)?.name : '');
      const busInfo = isNone
        ? '[셔틀 미탑승] 도보/자차 등하원으로 저장되었으며, 기존 차량 구역이 남은 탑승 원아 기준으로 자동 조정되었습니다.'
        : busName
        ? `[${busName}]에 배정되었으며, 차량 운행 구역이 원아 위치까지 반영되었습니다!`
        : isOutsideRadiusUnassigned
        ? `[구역 외 미배정] 학원 반경 ${academyRadiusKm}km 밖이며 기존 구역에 미포함되어 구역 확장 없이 대기 상태로 저장되었습니다.\n학원 반경을 확장하거나 수동으로 구역을 원아 위치까지 확장하면 배정됩니다.`
        : '[증차 필요 / 미배정] 주변 5km 내 여유 차량이 없어 미배정 상태로 등록되었습니다.';
      alert(
        editingStudentId
          ? `'${studentForm.name}' 원아 정보 및 주소가 성공적으로 수정되었습니다!\n${busInfo}${rebalanceNotice}`
          : `'${studentForm.name}' 원아가 성공적으로 추가되었습니다!\n${busInfo}${rebalanceNotice}`
      );
      setShowAddStudentModal(false);
      setEditingStudentId(null);
      setStudentForm({
        name: '',
        address: '',
        inLocation: '',
        outLocation: '',
        className: '',
        kindergartenName: '',
        age: '',
        gender: '남',
        parentName: '',
        parentPhone: '',
        parentRelation: '모',
        parent2Name: '',
        parent2Phone: '',
        parent2Relation: '부',
        teacherName: '',
        departureType: '정규하원',
        assignedBusId: '',
        inTime: '',
        outTime: '',
        allergies: '',
        note: ''
      });
    } catch (err) {
      console.error(err);
      alert(`원생 처리 중 오류가 발생했습니다: ${err.message}`);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleOpenAddStudentModal = () => {
    setEditingStudentId(null);
    setScheduleDayTab('MON');
    const defaultWeekly = {
      MON: { boardingType: 'BOTH', enabled: true, inEnabled: true, outEnabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' },
      TUE: { boardingType: 'BOTH', enabled: true, inEnabled: true, outEnabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' },
      WED: { boardingType: 'BOTH', enabled: true, inEnabled: true, outEnabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' },
      THU: { boardingType: 'BOTH', enabled: true, inEnabled: true, outEnabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' },
      FRI: { boardingType: 'BOTH', enabled: true, inEnabled: true, outEnabled: true, inLocation: '', outLocation: '', inTime: '08:30', outTime: '17:00' }
    };
    setStudentForm({
      name: '',
      address: '',
      inLocation: '',
      outLocation: '',
      className: '',
      kindergartenName: academy?.name || '',
      birthDate: '',
      age: '',
      gender: '남',
      parentName: '',
      parentPhone: '',
      parentRelation: '모',
      parent2Name: '',
      parent2Phone: '',
      parent2Relation: '부',
      teacherName: '',
      departureType: '정규하원',
      assignedBusId: '',
      assignedDepartureBusId: '',
      boardingType: 'BOTH',
      isNotRiding: false,
      dropoffLocation: '',
      inTime: '08:30',
      outTime: '17:00',
      allergies: '',
      note: '',
      weeklySchedules: defaultWeekly
    });
    setShowAddStudentModal(true);
  };

  const handleOpenEditStudentModal = (student) => {
    setEditingStudentId(student.id);
    setScheduleDayTab('MON');
    const raw = student.raw || {};
    const bType = getStudentBoardingType(student);
    const baseInLoc = student.boardingLocation || raw['등원지'] || raw['탑승지'] || student.address || '';
    const baseOutLoc = student.dropoffLocation || raw['하원지'] || raw['하차지'] || student.boardingLocation || student.address || '';
    const baseInTime = raw['등원시간'] || '08:30';
    const baseOutTime = raw['하원시간'] || '17:00';
    const existingWeekly = raw['요일별일정'] || raw.weeklySchedules || null;

    const initialWeekly = {};
    ['MON', 'TUE', 'WED', 'THU', 'FRI'].forEach(d => {
      const dbBoarding = student.schedules?.find(s => s.dayOfWeek === d && s.type === 'BOARDING');
      const dbAlighting = student.schedules?.find(s => s.dayOfWeek === d && s.type === 'ALIGHTING');
      const ex = existingWeekly?.[d] || null;
      const inEnabled = ex?.inEnabled !== undefined
        ? Boolean(ex.inEnabled)
        : (dbBoarding ? dbBoarding.isRiding !== false : (bType !== 'AFTERNOON_ONLY' && bType !== 'NONE'));
      const outEnabled = ex?.outEnabled !== undefined
        ? Boolean(ex.outEnabled)
        : (dbAlighting ? dbAlighting.isRiding !== false : (bType !== 'MORNING_ONLY' && bType !== 'NONE'));
      const enabled = ex?.enabled !== undefined
        ? Boolean(ex.enabled)
        : (dbBoarding || dbAlighting ? (inEnabled || outEnabled) : bType !== 'NONE');
      const dayBoardingType = !enabled || (!inEnabled && !outEnabled)
        ? 'NONE'
        : (inEnabled && !outEnabled)
        ? 'MORNING_ONLY'
        : (!inEnabled && outEnabled)
        ? 'AFTERNOON_ONLY'
        : 'BOTH';

      initialWeekly[d] = {
        boardingType: dayBoardingType,
        enabled: dayBoardingType !== 'NONE',
        inEnabled: dayBoardingType === 'BOTH' || dayBoardingType === 'MORNING_ONLY',
        outEnabled: dayBoardingType === 'BOTH' || dayBoardingType === 'AFTERNOON_ONLY',
        inLocation: dbBoarding?.stopName || dbBoarding?.address || ex?.inLocation || baseInLoc,
        outLocation: dbAlighting?.stopName || dbAlighting?.address || ex?.outLocation || baseOutLoc,
        inTime: dbBoarding?.time || ex?.inTime || baseInTime,
        outTime: dbAlighting?.time || ex?.outTime || baseOutTime,
        resolvedInBusId: dbBoarding?.assignedVehicle?.id ?? ex?.resolvedInBusId ?? null,
        resolvedInBusName: dbBoarding?.assignedVehicle?.busNumber ?? ex?.resolvedInBusName ?? null,
        resolvedOutBusId: dbAlighting?.assignedVehicle?.id ?? ex?.resolvedOutBusId ?? null,
        resolvedOutBusName: dbAlighting?.assignedVehicle?.busNumber ?? ex?.resolvedOutBusName ?? null,
      };
    });

    setStudentForm({
      name: student.realName || student.name || '',
      address: student.address || raw['주소'] || raw['실패주소'] || '',
      inLocation: initialWeekly.MON.inLocation || baseInLoc,
      outLocation: initialWeekly.MON.outLocation || baseOutLoc,
      className: student.className || raw['반명'] || raw['반'] || '',
      kindergartenName: raw['유치원명'] || raw['소속원명'] || raw['학교명'] || academy?.name || '',
      birthDate: (() => {
        const b = String(student.birthDate || raw['생년월일'] || raw['생일'] || '').replace(/[^0-9]/g, '');
        return b.length === 8 ? `${b.slice(0, 4)}-${b.slice(4, 6)}-${b.slice(6, 8)}` : (student.birthDate || raw['생년월일'] || '');
      })(),
      age: student.age || (raw['연령'] !== undefined && raw['연령'] !== null ? String(raw['연령']) : (raw['학년'] ? String(raw['학년']) : '')),
      gender: student.gender || raw['성별'] || '남',
      parentName: raw['보호자 성함'] || raw['학부모 성함'] || raw['학부모명'] || raw['보호자1 성함'] || student.parentName || '',
      parentPhone: raw['부모연락처'] || raw['보호자연락처'] || raw['보호자 연락처'] || raw['보호자1 연락처'] || student.parentPhone || '',
      parentRelation: raw['보호자 관계'] || raw['보호자1 관계'] || raw['관계'] || '모',
      parent2Name: raw['보호자2 성함'] || raw['보호자2성함'] || raw['부보호자 성함'] || raw['비상연락인 성함'] || raw['아버지 성함'] || '',
      parent2Phone: raw['보호자2 연락처'] || raw['보호자2연락처'] || raw['부모연락처2'] || raw['비상연락처'] || raw['아버지연락처'] || '',
      parent2Relation: raw['보호자2 관계'] || raw['보호자2관계'] || raw['부보호자 관계'] || '부',
      teacherName: formatTeacherName(raw['담임명'] || raw['담임'] || raw['담임교사'] || raw['선생님'] || raw['교사'] || ''),
      departureType: raw['하원구분'] || raw['하원정보'] || '정규하원',
      assignedBusId: student.assignedBusId ? String(student.assignedBusId) : '',
      assignedDepartureBusId: student.assignedDepartureBusId ? String(student.assignedDepartureBusId) : '',
      boardingType: bType,
      isNotRiding: bType === 'NONE',
      dropoffLocation: initialWeekly.MON.outLocation || student.dropoffLocation || raw['하차지'] || raw['하원지'] || '',
      inTime: initialWeekly.MON.inTime || baseInTime,
      outTime: initialWeekly.MON.outTime || baseOutTime,
      allergies: student.allergies || raw['알레르기'] || '',
      note: raw['비고'] || student.teacherMemo || '',
      weeklySchedules: initialWeekly
    });
    setShowAddStudentModal(true);
  };

  const handleDeleteStudent = async (student) => {
    if (!window.confirm(`'${student.name}' 원생을 삭제하시겠습니까?`)) return;
    try {
      setIsProcessing(true);
      const targetAcademyId = selectedAcademyId || currentUser.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/student/${student.id}${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`, {
        method: 'DELETE'
      });
      if (!res.ok) throw new Error('삭제 실패');
      setStudents(prev => prev.filter(s => s.id !== student.id));
      try {
        const eduQuery = activeEducationLevel ? `&educationLevel=${encodeURIComponent(activeEducationLevel)}` : '';
        const stateRes = await fetch(`${API_BASE_URL}/routing/initial-state?academyId=${targetAcademyId}${eduQuery}`);
        if (stateRes.ok) {
          const stateData = await stateRes.json();
          if (Array.isArray(stateData.buses)) {
            setBuses(computePolygons(stateData.buses));
          }
        }
      } catch (_) {}
      alert(`'${student.name}' 원생이 삭제되었습니다.`);
    } catch (e) {
      console.error(e);
      alert('원생 삭제 중 오류가 발생했습니다.');
    } finally {
      setIsProcessing(false);
    }
  };

  if (!isAuthenticated) {
    return null;
  }

  if (isInitializing) {
    return (
      <div className="flex h-screen bg-slate-50 items-center justify-center">
        <div className="text-center">
          <div className="w-12 h-12 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mb-4 mx-auto"></div>
          <div className="font-bold text-slate-500 text-lg">데이터를 불러오는 중입니다...</div>
        </div>
      </div>
    );
  }

  // Dedicated Teacher Dashboard Mode
  if (isTeacherRole) {
    return (
      <TeacherDashboard
        currentUser={currentUser}
        academy={academy}
        buses={buses}
        busLocations={busLocations}
        operatingBuses={operatingBuses}
        students={students}
        availableClasses={availableClasses}
        selectedAcademyId={selectedAcademyId}
        activeEducationLevel={activeEducationLevel}
        socket={socketInstance || socketRef.current}
        onLogout={handleLogout}
        onRefreshData={() => {
          loadInitialState(selectedAcademyId, { silent: true });
        }}
        boardPosts={boardPosts}
        setBoardPosts={setBoardPosts}
      />
    );
  }

  return (
    <div className="w-full h-screen overflow-x-auto overflow-y-hidden bg-slate-50 dashboard-scroll-shell">
      <div className="flex w-full min-w-[1440px] h-full bg-slate-50 overflow-hidden font-sans relative">
      {/* Yearly Zone Mapping History Modal */}
      {showYearlyMappingModal && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden animate-in fade-in zoom-in duration-150">
            {/* Header */}
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-gradient-to-r from-slate-50 to-blue-50/40">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center font-bold">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                </div>
                <div>
                  <h3 className="font-bold text-slate-900 text-base">전년도 구역 매핑 보관함</h3>
                  <p className="text-xs text-slate-500">과거 구역 매핑 내역을 확인하거나 필요 시 현재 지도로 복원할 수 있습니다.</p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleArchiveCurrentMapping}
                  disabled={isProcessing}
                  className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold transition-colors flex items-center gap-1 shadow-xs"
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7H5a2 2 0 00-2 2v9a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1 4l-3 3m0 0l-3-3m3 3V4" />
                  </svg>
                  현재 구역 보관하기
                </button>
                <button
                  type="button"
                  onClick={() => setShowYearlyMappingModal(false)}
                  className="w-8 h-8 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 flex items-center justify-center font-bold"
                >
                  ✕
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="p-5 overflow-y-auto space-y-3.5 flex-1 bg-slate-50/50">
              {isLoadingYearlyMappings ? (
                <div className="py-12 text-center text-slate-400 text-sm">
                  전년도 구역 매핑 내역을 불러오는 중입니다...
                </div>
              ) : yearlyZoneMappings.length === 0 ? (
                <div className="py-12 px-4 text-center rounded-xl bg-white border border-dashed border-slate-200">
                  <p className="text-sm font-bold text-slate-600 mb-1">보관된 전년도 구역 매핑이 없습니다</p>
                  <p className="text-xs text-slate-400 max-w-sm mx-auto">
                    '현재 구역 보관하기' 버튼을 누르거나, 새 엑셀 시트 업로드 및 매핑 초기화 시 이전 구역 매핑이 자동으로 이곳에 안전하게 보관됩니다.
                  </p>
                </div>
              ) : (
                yearlyZoneMappings.map(item => (
                  <div key={item.id} className="p-4 bg-white rounded-xl border border-slate-200 shadow-2xs hover:border-blue-300 transition-all space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2 mb-1">
                          <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200">
                            {item.academicYear || '전년도'}
                          </span>
                          <h4 className="font-bold text-slate-800 text-sm">{item.title}</h4>
                        </div>
                        <p className="text-xs text-slate-400">
                          보관 일시: {new Date(item.archivedAt).toLocaleString('ko-KR')} · 차량 {item.totalVehicles || item.vehicleMappings?.length || 0}대 · 배정 원아 {item.totalStudents || 0}명
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleRestoreYearlyMapping(item.id, item.title)}
                          disabled={isProcessing}
                          className="px-2.5 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg text-xs font-bold border border-blue-200 transition-colors flex items-center gap-1"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                          </svg>
                          구역 복원
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedYearlyMapping(selectedYearlyMapping?.id === item.id ? null : item)}
                          className="px-2.5 py-1.5 bg-slate-50 hover:bg-slate-100 text-slate-600 rounded-lg text-xs font-bold border border-slate-200 transition-colors"
                        >
                          {selectedYearlyMapping?.id === item.id ? '상세 닫기' : '상세 보기'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteYearlyMapping(item.id, item.title)}
                          className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors"
                          title="삭제"
                        >
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                          </svg>
                        </button>
                      </div>
                    </div>

                    {/* Vehicle pill summary */}
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {Array.isArray(item.vehicleMappings) && item.vehicleMappings.map((vm, idx) => (
                        <span
                          key={idx}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-bold bg-slate-50 border border-slate-200 text-slate-700"
                        >
                          <span className="w-2 h-2 rounded-full" style={{ backgroundColor: vm.colorHex || '#3b82f6' }} />
                          {vm.busNumber} ({vm.studentCount || 0}명)
                        </span>
                      ))}
                    </div>

                    {/* Expandable Details */}
                    {selectedYearlyMapping?.id === item.id && (
                      <div className="mt-3 p-3 bg-slate-50 rounded-lg border border-slate-200 text-xs space-y-2">
                        <p className="font-bold text-slate-700">호차별 상세 정보:</p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {item.vehicleMappings.map((vm, idx) => (
                            <div key={idx} className="p-2 bg-white rounded-md border border-slate-200">
                              <div className="flex items-center justify-between font-bold text-slate-800">
                                <span className="flex items-center gap-1.5">
                                  <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: vm.colorHex || '#3b82f6' }} />
                                  {vm.busNumber} {vm.plateNumber ? `(${vm.plateNumber})` : ''}
                                </span>
                                <span className="text-blue-600">{vm.studentCount || 0}명</span>
                              </div>
                              <p className="text-slate-500 text-2xs mt-1">
                                기사: {vm.driverName || '미정'} · 교사: {vm.teacherName || '미정'}
                              </p>
                              <p className="text-slate-400 text-2xs">
                                폴리곤 꼭짓점: {Array.isArray(vm.polygonCoordinates) ? vm.polygonCoordinates.length : 0}개 지점
                              </p>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            {/* Footer */}
            <div className="p-4 border-t border-slate-100 flex items-center justify-between bg-white">
              <span className="text-xs text-slate-400">
                초기화 또는 새 엑셀 시트 업로드 시 기존 매핑이 이 보관함에 자동으로 백업됩니다.
              </span>
              <button
                type="button"
                onClick={() => setShowYearlyMappingModal(false)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold transition-colors"
              >
                닫기
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Academy Registration Modal Overlay */}
      {showAcademyModal && (
        <div className="absolute inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-8 transform transition-all">
            {setupStep === 1 && (
              <>
                <div className="text-center mb-6">
                  
                  <h2 className="text-2xl font-bold text-slate-800">초기 구역 설정</h2>
                  <p className="text-slate-500 text-sm mt-2">전년도 배차 기준 파일을 업로드하여 기본 구역을 세팅해주세요.</p>
                </div>
                
                <div className="p-3 bg-red-100/50 rounded-lg mb-4 text-left">
                  <p className="text-xs text-red-800 font-bold">작성 안내</p>
                  <p className="text-xs text-red-700 mt-1">
                    아래에서 양식을 다운로드한 후, <b>하이라이트 표시된 필수 항목(등원지, 하원지, 차량)</b>만 채워주시면 됩니다.<br/>해당 장소들을 바탕으로 자동으로 픽업/드랍 구역이 나뉩니다.
                  </p>
                </div>

                <a href="/전년도_자료_입력_시트_양식_최종.xlsx" download="전년도_자료_입력_시트_양식_최종.xlsx" className="w-full py-3 mb-3 bg-white text-slate-700 rounded-xl text-sm font-bold border border-slate-200 shadow-sm hover:bg-slate-50 transition-colors flex items-center justify-center gap-2">
                  <svg className="w-4 h-4 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                  </svg>
                  전년도 양식 다운로드 (최종)
                </a>
                
                <input type="file" accept=".xlsx, .xls" className="hidden" ref={setupFileInputRef} onChange={handleZoneResetUpload} />
                <button 
                  onClick={() => setupFileInputRef.current.click()}
                  disabled={isProcessing}
                  className="w-full py-3 bg-blue-600 text-white font-bold rounded-xl hover:bg-blue-700 transition-colors shadow-md disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
                  </svg>
                  {isProcessing ? '구역 세팅 중...' : '엑셀 업로드 및 시작하기'}
                </button>
                <button 
                  type="button"
                  onClick={() => setSetupStep(2)}
                  className="w-full mt-3 py-2 text-xs font-semibold text-slate-500 hover:text-blue-600 transition-colors underline"
                >
                  엑셀 파일 없이 {terms.institution} 정보 직접 등록하기 &rarr;
                </button>
              </>
            )}
            
            {setupStep === 2 && (
              <>
                <div className="text-center mb-6">
                  <h2 className="text-2xl font-bold text-slate-800">{terms.institution} 정보 등록</h2>
                  <p className="text-slate-500 text-sm mt-2">지도의 중심이 될 {terms.institution} 위치와 사업자등록번호를 등록해주세요.</p>
                </div>
                
                <form onSubmit={handleAcademySubmit} className="space-y-4">
                  <div>
                    <label className="block text-sm font-bold text-slate-700 mb-1">{terms.institution}명 <span className="text-red-500">*</span></label>
                    <input 
                      type="text" 
                      value={academyForm.name} 
                      onChange={e => setAcademyForm({...academyForm, name: e.target.value})}
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none transition-all"
                      placeholder={`예: 해솔 ${terms.institution}`}
                      required
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-bold text-slate-700 mb-1">사업자 등록번호</label>
                    <input 
                      type="text" 
                      value={academyForm.businessNumber || ''} 
                      onChange={e => setAcademyForm({...academyForm, businessNumber: formatBusinessNumber(e.target.value)})}
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none transition-all tracking-wider"
                      placeholder="예: 123-45-67890 (10자리)"
                      maxLength={12}
                    />
                    <p className="text-[11px] text-slate-400 mt-1">숫자 10자리를 입력하시면 하이픈(-)이 자동으로 적용됩니다.</p>
                  </div>
                  <div>
                    <label className="block text-sm font-bold text-slate-700 mb-1">{terms.institution} 도로명 주소 <span className="text-red-500">*</span></label>
                    <div className="flex gap-2 mb-2">
                      <input 
                        type="text" 
                        value={academyForm.roadAddress || ''} 
                        readOnly
                        onClick={() => openAcademyAddressSearch(false)}
                        className="flex-1 px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none transition-all cursor-pointer placeholder-slate-400"
                        placeholder="주소 검색 버튼을 눌러 도로명 주소를 선택하세요"
                        required
                      />
                      <button
                        type="button"
                        onClick={() => openAcademyAddressSearch(false)}
                        className={`px-4 py-3 ${terms.themeBtn} rounded-xl text-sm font-bold transition-colors whitespace-nowrap shadow-sm flex items-center gap-1.5 cursor-pointer`}
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                        </svg>
                        주소 검색
                      </button>
                    </div>
                    <input 
                      type="text" 
                      value={academyForm.detailAddress || ''} 
                      onChange={e => {
                        const detail = e.target.value;
                        setAcademyForm(prev => ({
                          ...prev,
                          detailAddress: detail,
                          address: `${prev.roadAddress || ''} ${detail}`.trim()
                        }));
                      }}
                      className="w-full px-4 py-3 bg-white border border-slate-200 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none transition-all placeholder-slate-400"
                      placeholder="상세주소 직접 입력 (예: 101호, 2층)"
                    />
                  </div>
                  <button 
                    type="submit" 
                    disabled={isProcessing}
                    className={`w-full py-3 ${terms.themeBtn} font-bold rounded-xl transition-colors mt-6 disabled:opacity-50 shadow-md`}
                  >
                    {isProcessing ? '위치 확인 및 저장 중...' : '모든 설정 완료하고 메인으로'}
                  </button>
                </form>
              </>
            )}
          </div>
        </div>
      )}

      {/* Bookmark Rail (Left Navigation) */}
      <div className={`w-28 h-full max-h-screen shrink-0 ${terms.themeBg} flex flex-col items-center py-5 gap-3.5 z-20 shadow-xl transition-colors duration-300 overflow-y-auto overflow-x-hidden select-none [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:bg-white/20 [&::-webkit-scrollbar-thumb]:rounded-full hover:[&::-webkit-scrollbar-thumb]:bg-white/40`}>
        <div className="flex items-center gap-1.5 text-white font-black text-base tracking-wider shrink-0 mb-0.5">
          <img src="/favicon.png" alt="Takeme" className="w-5 h-5 rounded-md shadow-xs object-contain" />
          <span>Takeme</span>
        </div>
        <div className="text-[11px] text-white/95 text-center truncate max-w-[104px] mb-2 font-bold shrink-0 px-2 py-0.5 rounded-md bg-black/25" title={currentUser.name}>
          {isSuperAdmin ? '플랫폼관리' : (currentUser.name ? `${currentUser.name} 관리자` : '관리자')}
        </div>
        <button 
          onClick={() => handleTabChange('home')} 
          className={`w-[96px] py-3 px-1 rounded-2xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-2 ${activeTab === 'home' ? `bg-white ${terms.themeText} shadow-md scale-105 font-black` : 'text-white/90 hover:bg-white/15 hover:text-white font-semibold'}`} 
          title="대시보드 메인 홈"
        >
          {/* 홈 아이콘 */}
          <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
          </svg>
          <span className="text-[12.5px] font-black tracking-tight">메인홈</span>
        </button>
        <button 
          onClick={() => handleTabChange('status')} 
          className={`w-[96px] py-3 px-1 rounded-2xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-2 ${activeTab === 'status' ? `bg-white ${terms.themeText} shadow-md scale-105 font-black` : 'text-white/90 hover:bg-white/15 hover:text-white font-semibold'}`} 
          title="차량 및 구역 관리"
        >
          {/* 차량 및 통학버스 아이콘 */}
          <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 17a2 2 0 100 4 2 2 0 000-4zm10 0a2 2 0 100 4 2 2 0 000-4zM4 6a2 2 0 012-2h12a2 2 0 012 2v10a2 2 0 01-2 2H6a2 2 0 01-2-2V6zm0 5h16M9 6v5m6-5v5" />
          </svg>
          <span className="text-[12.5px] font-black tracking-tight">차량·구역</span>
        </button>
        <button 
          onClick={() => handleTabChange('students')} 
          className={`w-[96px] py-3 px-1 rounded-2xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-2 ${activeTab === 'students' || activeTab === 'classes' || activeTab === 'attendance' ? `bg-white ${terms.themeText} shadow-md scale-105 font-black` : 'text-white/90 hover:bg-white/15 hover:text-white font-semibold'}`} 
          title={`${terms.students} 및 ${terms.class} 관리`}
        >
          {/* 학생 아이콘 */}
          <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <ellipse cx="12" cy="4.9" rx="1.3" ry="0.7" />
            <path d="M5.2 14 C4.6 9.2 7.8 5.6 10.7 5.2 M13.3 5.2 C16.2 5.6 19.4 9.2 18.8 14" />
            <path d="M5.2 14 C8 16.2 16 16.2 18.8 14" />
            <path d="M5.2 14 C3.2 14.8 1.8 15.8 1.2 16.8 C4.5 20.6 19.5 20.6 22.8 16.8 C22.2 15.8 20.8 14.8 18.8 14" />
            <path d="M11.2 5.5 C9.8 8.8 8.8 12.2 8.5 15.8" />
            <path d="M12.8 5.5 C14.2 8.8 15.2 12.2 15.5 15.8" />
          </svg>
          <span className="text-[12.5px] font-black tracking-tight">{terms.student}·학급</span>
        </button>
        <button 
          onClick={() => handleTabChange('auth')} 
          className={`w-[96px] py-3 px-1 rounded-2xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-2 ${activeTab === 'auth' ? `bg-white ${terms.themeText} shadow-md scale-105 font-black` : 'text-white/90 hover:bg-white/15 hover:text-white font-semibold'}`} 
          title="가입 승인 및 인증 관리"
        >
          {/* 가입 승인 및 인증 방패 아이콘 */}
          <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
          </svg>
          <span className="text-[12.5px] font-black tracking-tight">가입승인</span>
        </button>
        <button 
          onClick={() => handleTabChange('log')} 
          className={`w-[96px] py-3 px-1 rounded-2xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-2 ${activeTab === 'log' ? `bg-white ${terms.themeText} shadow-md scale-105 font-black` : 'text-white/90 hover:bg-white/15 hover:text-white font-semibold'}`} 
          title="캘린더 및 출석 일지"
        >
          {/* 캘린더 달력 아이콘 */}
          <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <rect x="3" y="4" width="18" height="18" rx="2" strokeWidth={2} />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 2v4M8 2v4M3 10h18M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01M16 18h.01" />
          </svg>
          <span className="text-[12.5px] font-black tracking-tight">출석·일지</span>
        </button>
        <button 
          onClick={() => { setUnreadAlertCount(0); handleTabChange('messages'); }} 
          className={`relative w-[96px] py-3 px-1 rounded-2xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-2 ${activeTab === 'messages' || activeTab === 'board' ? `bg-white ${terms.themeText} shadow-md scale-105 font-black` : 'text-white/90 hover:bg-white/15 hover:text-white font-semibold'}`} 
          title="소통 및 공지사항 (실시간 대화 / 공지·게시판)"
        >
          {/* 대화 및 공지 아이콘 */}
          <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
          </svg>
          <span className="text-[12.5px] font-black tracking-tight">소통·공지</span>
          {unreadAlertCount > 0 && (
            <span className="absolute top-1 right-2 bg-amber-500 text-white text-[11px] font-black w-5 h-5 rounded-full flex items-center justify-center border-2 border-white shadow-sm">
              {unreadAlertCount > 99 ? '99+' : unreadAlertCount}
            </span>
          )}
        </button>
        <button 
          onClick={() => handleTabChange('documents')} 
          className={`relative w-[96px] py-3 px-1 rounded-2xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-2 ${activeTab === 'documents' ? `bg-white ${terms.themeText} shadow-md scale-105 font-black` : 'text-white/90 hover:bg-white/15 hover:text-white font-semibold'}`} 
          title="행정 및 안전 서류 관리"
        >
          <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
          </svg>
          <span className="text-[12.5px] font-black tracking-tight">서류함</span>
          {urgentExpiryCount > 0 && (
            <span className="absolute top-1 right-2 bg-red-600 text-white text-[11px] font-black w-5 h-5 rounded-full flex items-center justify-center border-2 border-white animate-pulse shadow-sm">
              {urgentExpiryCount}
            </span>
          )}
        </button>

        <button 
          onClick={() => handleTabChange('settings')} 
          className={`w-[96px] py-3 px-1 rounded-2xl transition-all mt-auto shrink-0 mb-1 cursor-pointer flex flex-col items-center justify-center gap-2 ${activeTab === 'settings' ? `bg-white ${terms.themeText} shadow-md scale-105 font-black` : 'text-white/90 hover:bg-white/15 hover:text-white font-semibold'}`} 
          title="환경설정"
        >
          <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
          <span className="text-[12.5px] font-black tracking-tight">환경설정</span>
        </button>
      </div>

      {/* Sidebar Content Panel */}
      <div className={`bg-white shadow-lg z-10 flex flex-col w-[450px] shrink-0 break-keep ${activeTab === 'messages' || activeTab === 'home' || activeTab === 'approvals' ? 'hidden' : ''}`}>

        {(activeTab === 'status' || activeTab === 'buses') && (
          <div className="p-6 h-full flex flex-col overflow-y-auto break-keep">
            {/* Header */}
            <div className="mb-4 shrink-0">
              <div className="flex items-center gap-2">
                <h2 className="text-xl font-extrabold text-slate-900 tracking-tight">차량 및 구역 관리</h2>
                <span className={`text-xs px-2.5 py-1 rounded-lg font-black shadow-xs flex items-center gap-1 border ${terms.themeBadge}`}>
                  <span>{terms.icon}</span>
                  <span>{activeEducationLevel}</span>
                </span>
              </div>
            </div>

            {/* Action Buttons: Integrated Zone Mapping & Pickup Points */}
            <div className="space-y-2 mb-3 shrink-0">
              {/* 메인 액션 버튼: 새 통학 차량 추가 */}
              <button
                type="button"
                onClick={() => {
                  const presetColors = ['#1d4ed8', '#059669', '#f97316', '#7c3aed', '#eab308', '#0891b2', '#dc2626', '#78350f'];
                  setNewBusForm({
                    name: `${buses.length + 1}호차`,
                    busNumber: `${buses.length + 1}호차`,
                    plateNumber: '',
                    driverName: '',
                    driverPhone: '',
                    teacherName: '',
                    teacherPhone: '',
                    capacity: 25,
                    color: presetColors[buses.length % presetColors.length] || '#2563eb',
                  });
                  setShowAddBusModal(true);
                }}
                className={`w-full py-2.5 px-3 ${terms.themeBtn} font-extrabold rounded-xl shadow-xs hover:shadow-md transition-all flex items-center justify-center gap-1.5 text-xs sm:text-sm active:scale-[0.99] cursor-pointer`}
              >
                <svg className="w-4 h-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 4v16m8-8H4" />
                </svg>
                <span>새 통학 차량 추가</span>
              </button>

              {/* 1차 빠른 도구 바 (3분할 세그먼트 칩) */}
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  onClick={() => setIsResettingZones(!isResettingZones)}
                  className={`py-1.5 px-1 rounded-lg text-xs font-bold border transition-all flex items-center justify-center gap-1 shadow-2xs whitespace-nowrap cursor-pointer ${
                    isResettingZones
                      ? 'bg-blue-600 text-white border-blue-600 shadow-inner font-extrabold'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-blue-50 hover:text-blue-700 hover:border-blue-200'
                  }`}
                  title="구역 매핑 엑셀 업로드 및 재계산"
                >
                  <span>🗺️</span>
                  <span>구역 매핑</span>
                </button>

                <button 
                  type="button"
                  onClick={() => setShowPickupPoints(!showPickupPoints)} 
                  className={`py-1.5 px-1 rounded-lg text-xs font-bold border transition-all whitespace-nowrap flex items-center justify-center gap-1 shadow-2xs cursor-pointer ${
                    showPickupPoints 
                      ? 'border-orange-500 bg-orange-50 text-orange-700 font-extrabold' 
                      : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-orange-300 hover:text-orange-700 hover:bg-orange-50/50'
                  }`}
                  title="지도에서 탑승지 핀 표시/숨기기"
                >
                  <span>📍</span>
                  <span>{showPickupPoints ? '탑승지 ON' : '탑승지 OFF'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    handleTabChange('auth');
                    setAuthTab('SUBSTITUTE');
                  }}
                  className="py-1.5 px-1 rounded-lg text-xs font-bold border transition-all flex items-center justify-center gap-1 shadow-2xs whitespace-nowrap cursor-pointer bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 hover:text-slate-900"
                  title="대체 기사 임시 계정 일괄 현황 바로가기"
                >
                  <span>📋</span>
                  <span>대체기사</span>
                  {buses.some(b => b.isDriverResting || b.substituteDriver?.isActive) && (
                    <span className="w-1.5 h-1.5 rounded-full bg-blue-600 animate-ping"></span>
                  )}
                </button>
              </div>

              {/* 2차 서브 편집 도구 바 (슬림 2분할) */}
              <div className="flex items-center gap-1.5 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    setIsZoneEditingMode(!isZoneEditingMode);
                    if (isZoneEditingMode) setEditingZoneBusId(null);
                  }}
                  className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-bold border transition-all flex items-center justify-center gap-1 shadow-2xs whitespace-nowrap cursor-pointer ${
                    isZoneEditingMode
                      ? 'bg-amber-500 text-white border-amber-500 shadow-inner font-extrabold'
                      : 'bg-white text-slate-700 border-slate-200 hover:border-amber-300 hover:text-amber-800'
                  }`}
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                  </svg>
                  <span>{isZoneEditingMode ? '구역 수정 종료' : '구역 꼭짓점 직접 수정'}</span>
                </button>

                <button 
                  type="button"
                  onClick={() => setIsAddingPickupPoint(!isAddingPickupPoint)} 
                  className={`py-1.5 px-2.5 rounded-lg text-xs font-bold border transition-all whitespace-nowrap flex items-center justify-center gap-1 shadow-2xs cursor-pointer ${
                    isAddingPickupPoint 
                      ? 'border-purple-500 bg-purple-50 text-purple-700 shadow-inner font-extrabold' 
                      : 'border-slate-200 bg-white text-slate-700 hover:border-purple-300 hover:text-purple-700'
                  }`}
                  title="지도 클릭하여 새 탑승지 등록"
                >
                  <span>{isAddingPickupPoint ? '위치 클릭 중...' : '+ 탑승지 등록'}</span>
                </button>
              </div>

              {/* Integrated Zone Remapping Panel (구역 매핑 엑셀 펼침) */}
              {isResettingZones && (
                <div className="p-3.5 bg-gradient-to-br from-blue-50 to-indigo-50/60 rounded-2xl border border-blue-200 shadow-xs space-y-2.5 animate-fade-in">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-blue-900 text-xs flex items-center gap-1.5">
                      <svg className="w-4 h-4 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 20l-5.447-2.724A1 1 0 013 16.382V5.618a1 1 0 011.447-.894L9 7m0 13l6-3m-6 3V7m6 10l4.553 2.276A1 1 0 0021 18.382V7.618a1 1 0 00-.553-.894L15 4m0 13V4m0 0L9 7" />
                      </svg>
                      구역 매핑 엑셀 업로드 및 원생 자동 병합
                    </span>
                    <button 
                      onClick={() => setIsResettingZones(false)}
                      className="text-xs text-slate-400 hover:text-slate-600 font-bold"
                    >
                      닫기
                    </button>
                  </div>
                  <p className="text-xs text-blue-700 leading-relaxed">
                    새 엑셀 파일의 <b>등원지, 하원지, 차량</b> 데이터를 바탕으로 운행 구역(폴리곤)을 재계산합니다. <b>기존에 등록된 원생 및 선생님 정보는 보존</b>되며 새 구역으로 자동 병합 배차됩니다.
                  </p>
                  <input type="file" accept=".xlsx, .xls" className="hidden" ref={resetFileInputRef} onChange={handleZoneResetUpload} />
                  <div className="pt-2 border-t border-blue-200/60 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        fetchYearlyZoneMappings();
                        setShowYearlyMappingModal(true);
                      }}
                      className="flex-1 py-1.5 px-2 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-lg text-xs font-bold border border-indigo-200 transition-colors flex items-center justify-center gap-1 shadow-2xs whitespace-nowrap"
                    >
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      전년도 구역 매핑 이력
                    </button>
                    <button
                      type="button"
                      onClick={handleResetZones}
                      disabled={isProcessing}
                      className="py-1.5 px-2.5 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded-lg text-xs font-bold border border-rose-200 transition-colors flex items-center justify-center gap-1 shadow-2xs whitespace-nowrap disabled:opacity-50"
                      title="현재 구역 매핑을 전년도 DB에 보관하고 지도를 초기화합니다"
                    >
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                      구역 매핑 초기화
                    </button>
                  </div>
                  <div className="flex gap-2">
                    <a 
                      href="/전년도_자료_입력_시트_양식_최종.xlsx" 
                      download="전년도_자료_입력_시트_양식_최종.xlsx" 
                      className="flex-1 py-2 px-3 bg-white text-slate-700 rounded-xl text-xs border border-slate-200 shadow-xs hover:bg-slate-50 transition-colors flex items-center justify-center font-bold whitespace-nowrap gap-1"
                    >
                      <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                      </svg>
                      양식 다운로드
                    </a>
                    <button 
                      onClick={() => resetFileInputRef.current && resetFileInputRef.current.click()} 
                      disabled={isProcessing}
                      className="flex-1 py-2 px-3 bg-blue-600 text-white rounded-xl text-xs font-bold shadow-xs hover:bg-blue-700 disabled:opacity-50 transition-colors whitespace-nowrap flex items-center justify-center gap-1.5"
                    >
                      {isProcessing ? '구역 매핑 처리 중...' : '새 엑셀 업로드'}
                    </button>
                  </div>
                  <div className="p-2.5 bg-blue-50/70 border border-blue-200/60 rounded-xl text-xs text-blue-800 space-y-1">
                    <div className="font-bold flex items-center gap-1 text-blue-900">
                      <svg className="w-3.5 h-3.5 text-blue-600 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      <span>전년도 매핑 엑셀 작성 안내</span>
                    </div>
                    <p className="text-[11px] leading-relaxed text-blue-700">
                      승차지/하차지 또는 비고란에 <b>'1호차 (도로명 주소)'</b> 형태로 호차를 표기해주시면, 호차별 실제 운행 거점이 0% 겹침으로 정확하게 지도에 매핑됩니다.
                    </p>
                  </div>
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={handleExpandZonesToStudents}
                      disabled={isProcessing}
                      className="w-full py-2 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-xs transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap disabled:opacity-50"
                      title="현재 매핑된 구역을 등록된 원아 위치 기준으로 확장하고 차량 배차를 자동 재배정합니다"
                    >
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
                      </svg>
                      {isProcessing ? '구역 확장 및 재배차 중...' : '구역 확장 및 자동 재배차'}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Operation Mode Selector & Bus Cards Header */}
            <div className="mb-2 p-2 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between gap-1.5 shrink-0">
              <span className="text-xs font-black text-slate-700">운행 모드</span>
              <div className="flex items-center bg-white p-0.5 rounded-lg border border-slate-200 shadow-2xs">
                <button
                  type="button"
                  onClick={() => setOperationMode('ALL')}
                  className={`px-2.5 py-1 rounded text-xs font-extrabold transition-all ${operationMode === 'ALL' ? 'bg-slate-900 text-white shadow-2xs' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'}`}
                >
                  전체
                </button>
                <button
                  type="button"
                  onClick={() => setOperationMode('MORNING')}
                  className={`px-2.5 py-1 rounded text-xs font-extrabold transition-all ${operationMode === 'MORNING' ? 'bg-amber-600 text-white shadow-2xs' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'}`}
                >
                  등원
                </button>
                <button
                  type="button"
                  onClick={() => setOperationMode('AFTERNOON')}
                  className={`px-2.5 py-1 rounded text-xs font-extrabold transition-all ${operationMode === 'AFTERNOON' ? 'bg-indigo-600 text-white shadow-2xs' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'}`}
                >
                  하원
                </button>
              </div>
            </div>

            {/* Bus Cards List */}
            <div className="space-y-3.5 overflow-y-auto pr-0.5 flex-1">
            {/* Helper to determine if a student needs extra bus */}
            {(() => {
              const isExtraBusStudent = (st) => {
                return Boolean(getStudentExtraBusInfo(st, buses, students, operationMode, selectedDay, academy, academyRadiusKm)?.needsExtraBus);
              };

              const unassignedList = students.filter(st => {
                if (st.isNotRiding || getStudentBoardingType(st) === 'NONE') return false;
                const assignedBid = (operationMode === 'AFTERNOON') ? (st.assignedDepartureBusId || st.assignedBusId) : st.assignedBusId;
                if (assignedBid || st.assignedVehicle?.id) return false;
                if (isExtraBusStudent(st)) return false;
                const sixKm = checkSixKmRule(st, buses, academy, academyRadiusKm);
                if (sixKm.isOutside6km) return false;
                return true;
              });

              const extraBusList = students.filter(isExtraBusStudent);

              // 구역 외 미배정 원아 (학원 설정 반경 밖 + 모든 기존 구역 밖 -> 원장 수동 구역 확장 대기)
              const outsideRadiusList = students
                .map(st => {
                  const bType = getStudentBoardingType(st);
                  const isOneTime = Boolean(
                    st.isOneTimeRide || st.oneTimeType || st.raw?.isTemporaryRide || st.raw?.rideType === 'TODAY_ONLY' || st.raw?.isTemporaryLocation
                  );
                  if (st.isNotRiding || bType === 'NONE' || isOneTime) return null;
                  if (operationMode === 'MORNING' && bType === 'AFTERNOON_ONLY') return null;
                  if (operationMode === 'AFTERNOON' && bType === 'MORNING_ONLY') return null;
                  const slot = resolveStudentSlot(st, operationMode, selectedDay);
                  if (selectedDay !== 'ALL' && slot.isSlotOff) return null;
                  if (!Number.isFinite(slot.lat) || !Number.isFinite(slot.lng) || (slot.lat === 0 && slot.lng === 0)) return null;
                  const sixKm = checkSixKmRule({ lat: slot.lat, lng: slot.lng }, buses, academy, academyRadiusKm);
                  if (!sixKm.isOutside6km) return null;
                  return { st, distKm: sixKm.distKm, stopName: slot.stopName };
                })
                .filter(Boolean);

              // 미탑승 원아 (자발적 도보/자차 미탑승 또는 선택 요일 미탑승, 당일 1회 탑승 제외)
              const notRidingList = students.filter(st => {
                const isOneTime = Boolean(
                  st.isOneTimeRide || st.oneTimeType || st.raw?.isTemporaryRide || st.raw?.rideType === 'TODAY_ONLY' || st.raw?.isTemporaryLocation
                );
                if (isOneTime) return false;
                const bType = getStudentBoardingType(st);
                if (st.isNotRiding || bType === 'NONE') return true;
                if (selectedDay !== 'ALL') {
                  const slot = resolveStudentSlot(st, operationMode, selectedDay);
                  if (slot.isSlotOff) return true;
                }
                return false;
              });

              const allExtraSelected = extraBusList.length > 0 && (
                selectedExtraBusStudentIds.size === 0 ||
                (!selectedExtraBusStudentIds.has('__NONE__') && extraBusList.every(s => selectedExtraBusStudentIds.has(s.id)))
              );

              const selectedCount = selectedExtraBusStudentIds.size === 0
                ? extraBusList.length
                : (selectedExtraBusStudentIds.has('__NONE__') ? 0 : extraBusList.filter(s => selectedExtraBusStudentIds.has(s.id)).length);

              const handleToggleSelectAllExtra = () => {
                if (allExtraSelected) {
                  setSelectedExtraBusStudentIds(new Set(['__NONE__']));
                } else {
                  setSelectedExtraBusStudentIds(new Set(extraBusList.map(s => s.id)));
                }
              };

              const handleToggleStudentCheck = (id) => {
                setSelectedExtraBusStudentIds(prev => {
                  let next;
                  if (prev.size === 0) {
                    next = new Set(extraBusList.map(s => s.id));
                    next.delete(id);
                  } else if (prev.has('__NONE__')) {
                    next = new Set([id]);
                  } else {
                    next = new Set(prev);
                    if (next.has(id)) next.delete(id);
                    else next.add(id);
                  }
                  return next;
                });
              };

              const handleConvertSelectedToNotRiding = async () => {
                const targetIds = selectedExtraBusStudentIds.size > 0
                  ? new Set([...selectedExtraBusStudentIds].filter(id => extraBusList.some(s => s.id === id)))
                  : new Set(extraBusList.map(s => s.id));

                if (targetIds.size === 0) {
                  alert('미탑승으로 전환할 원아가 없습니다.');
                  return;
                }

                if (!window.confirm(`선택한 중차(증차) 필요 원아 ${targetIds.size}명을 전원 '미탑승'(도보/자차)으로 전환하시겠습니까?`)) {
                  return;
                }

                try {
                  setIsProcessing(true);
                  const targetList = extraBusList.filter(s => targetIds.has(s.id));
                  const targetAcademyId = selectedAcademyId || currentUser?.academyId;

                  setStudents(prev => prev.map(s => {
                    if (targetIds.has(s.id)) {
                      return {
                        ...s,
                        isNotRiding: true,
                        boardingType: 'NONE',
                        assignedBusId: null,
                        assignedVehicle: null,
                        needsExtraBus: false,
                        raw: { ...(s.raw || {}), 차량미탑승: true, 미탑승: true, 탑승구분: 'NONE' }
                      };
                    }
                    return s;
                  }));

                  await Promise.allSettled(
                    targetList.map(st =>
                      fetch(`${API_BASE_URL}/routing/student/${st.id}${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          isNotRiding: true,
                          boardingType: 'NONE',
                          assignedVehicleId: null,
                          academyId: targetAcademyId
                        })
                      })
                    )
                  );

                  try {
                    const eduQuery = activeEducationLevel ? `&educationLevel=${encodeURIComponent(activeEducationLevel)}` : '';
                    const stateRes = await fetch(`${API_BASE_URL}/routing/initial-state?academyId=${targetAcademyId}${eduQuery}`);
                    if (stateRes.ok) {
                      const stateData = await stateRes.json();
                      if (Array.isArray(stateData.buses)) {
                        setBuses(computePolygons(stateData.buses));
                      }
                    }
                  } catch (_) {}

                  setSelectedExtraBusStudentIds(new Set());
                  alert(`중차(증차) 필요 원아 ${targetIds.size}명이 '미탑승'으로 정상 전환되었습니다.\n지도에 회색(미탑승)으로 표시됩니다.`);
                } catch (e) {
                  console.error(e);
                  alert('미탑승 전환 중 오류가 발생했습니다.');
                } finally {
                  setIsProcessing(false);
                }
              };

              return (
                <>
                  {/* Persistent Unassigned Students Panel (미배정 원아 아코디언) */}
                  <div className="mt-3 p-3 bg-amber-50/80 border border-amber-300 rounded-2xl shadow-xs shrink-0 transition-all">
                    <div 
                      onClick={() => setIsUnassignedCollapsed(!isUnassignedCollapsed)}
                      className="flex items-center justify-between cursor-pointer select-none"
                      title={isUnassignedCollapsed ? '클릭하여 미배정 원아 명단 펼치기' : '클릭하여 접기'}
                    >
                      <div className="flex items-center gap-2">
                        {unassignedList.length > 0 && (
                          <span className="w-2 h-2 rounded-full bg-amber-500 animate-ping"></span>
                        )}
                        <h4 className="font-extrabold text-amber-950 text-xs">
                          미배정 {terms.student} ({unassignedList.length}명)
                        </h4>
                      </div>
                      <div className="flex items-center gap-1.5 text-xs font-bold text-amber-800">
                        <span className="text-[11px] bg-amber-100 hover:bg-amber-200 px-2 py-0.5 rounded-md border border-amber-200 transition-colors">
                          {isUnassignedCollapsed ? '+ 펼치기' : '− 접기'}
                        </span>
                      </div>
                    </div>

                    {!isUnassignedCollapsed && (
                      <div className="mt-2.5 pt-2 border-t border-amber-200/80 animate-fade-in">
                        {unassignedList.length === 0 ? (
                          <p className="text-[11px] text-amber-800/80 font-medium py-1">현재 모든 {terms.student}이 통학 차량에 배정되어 있습니다.</p>
                        ) : (
                          <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1">
                            {unassignedList.map(st => {
                              const homonym = getHomonymInfo(st, students);
                              const isHomonym = Boolean(homonym?.isHomonym);
                              return (
                              <div key={st.id} className={`flex items-center justify-between p-2 rounded-xl text-xs shadow-2xs ${isHomonym ? 'bg-amber-50/70 border-2 border-amber-400 ring-1 ring-amber-300' : 'bg-white border border-amber-200'}`}>
                                <div className="min-w-0 pr-2">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span 
                                      onClick={() => handleStudentMapClick(st)}
                                      className="font-extrabold text-slate-800 hover:text-blue-600 underline cursor-pointer truncate"
                                      title="지도에서 위치 보기"
                                    >
                                      {isHomonym ? homonym.baseName : st.name}
                                      {isHomonym && homonym.phoneLast4 && (
                                        <span className="ml-1 text-amber-700 font-bold">({homonym.phoneLast4})</span>
                                      )}
                                    </span>
                                    {isHomonym && (
                                      <span className="px-1.5 py-0.2 rounded bg-amber-100 text-amber-900 border border-amber-400 font-black text-[10px] shrink-0" title={homonym.subLabel}>
                                        {homonym.label}
                                      </span>
                                    )}
                                  </div>
                                  {isHomonym && homonym.subLabel && (
                                    <div className="text-[10px] text-amber-800 font-bold mt-0.5">{homonym.subLabel}</div>
                                  )}
                                  <span className="text-[10px] text-slate-500 block truncate font-medium">{st.address || '주소 미등록'}</span>
                                </div>
                                <select
                                  onChange={(e) => {
                                    const targetBid = Number(e.target.value);
                                    if (!targetBid) return;
                                    setStudents(prev => prev.map(s => s.id === st.id ? { ...s, assignedBusId: targetBid } : s));
                                    const targetAcademyId = selectedAcademyId || currentUser?.academyId;
                                    fetch(`${API_BASE_URL}/routing/student/${st.id}${targetAcademyId ? `?academyId=${targetAcademyId}` : ''}`, {
                                      method: 'PUT',
                                      headers: { 'Content-Type': 'application/json' },
                                      body: JSON.stringify({ assignedVehicleId: targetBid, academyId: targetAcademyId })
                                    }).catch(err => console.error(err));
                                  }}
                                  defaultValue=""
                                  className="text-[11px] font-bold py-1 px-1.5 bg-blue-50 border border-blue-200 text-blue-700 rounded-lg shrink-0 cursor-pointer"
                                >
                                  <option value="" disabled>차량 배정</option>
                                  {buses.map(b => (
                                    <option key={b.id} value={b.id}>{b.name}</option>
                                  ))}
                                </select>
                              </div>
                            );})}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Persistent Extra Bus Needed Students Panel (증차 필요 원아 아코디언 및 미탑승 일괄 전환) */}
                  <div className="mt-2.5 p-3 bg-orange-50/90 border border-orange-300 rounded-2xl shadow-xs shrink-0 transition-all">
                    <div 
                      onClick={() => setIsExtraBusCollapsed(!isExtraBusCollapsed)}
                      className="flex items-center justify-between cursor-pointer select-none"
                      title={isExtraBusCollapsed ? '클릭하여 증차 필요 원아 명단 펼치기' : '클릭하여 접기'}
                    >
                      <div className="flex items-center gap-2">
                        {extraBusList.length > 0 && (
                          <span className="w-2.5 h-2.5 rounded-full bg-orange-600 animate-ping"></span>
                        )}
                        <div className="flex items-center gap-1.5">
                          <span className="px-1.5 py-0.5 rounded-md bg-orange-200 text-orange-900 text-[10px] font-black">!</span>
                          <h4 className="font-extrabold text-orange-950 text-xs">
                            증차 필요 {terms.student} ({extraBusList.length}명)
                          </h4>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 text-xs font-bold text-orange-800">
                        <span className="text-[11px] bg-orange-100 hover:bg-orange-200 px-2 py-0.5 rounded-md border border-orange-200 transition-colors">
                          {isExtraBusCollapsed ? '+ 펼치기' : '− 접기'}
                        </span>
                      </div>
                    </div>

                    {!isExtraBusCollapsed && (
                      <div className="mt-2.5 pt-2 border-t border-orange-200 animate-fade-in">
                        {extraBusList.length === 0 ? (
                          <p className="text-[11px] text-orange-800/80 font-medium py-1">현재 증차가 필요한 원아가 없습니다.</p>
                        ) : (
                          <div className="space-y-2">
                            <div className="flex items-center justify-between bg-orange-100/70 p-1.5 rounded-xl border border-orange-200 text-[11px]">
                              <label className="flex items-center gap-1.5 cursor-pointer font-bold text-orange-950">
                                <input 
                                  type="checkbox" 
                                  checked={allExtraSelected} 
                                  onChange={handleToggleSelectAllExtra}
                                  className="w-3.5 h-3.5 rounded text-orange-600 cursor-pointer"
                                />
                                <span>전체 선택 ({selectedCount}/{extraBusList.length})</span>
                              </label>
                              <button
                                type="button"
                                onClick={handleConvertSelectedToNotRiding}
                                className="px-2.5 py-1 bg-red-600 hover:bg-red-700 active:scale-95 text-white font-black text-[11px] rounded-lg shadow-xs transition-all flex items-center gap-1 cursor-pointer"
                                title="선택한 증차 필요 원아를 미탑승(도보/자차)으로 일괄 전환합니다"
                              >
                                <span>전원 미탑승으로 전환</span>
                              </button>
                            </div>

                            <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1">
                              {extraBusList.map(st => {
                                const isChecked = selectedExtraBusStudentIds.size === 0 ? true : (!selectedExtraBusStudentIds.has('__NONE__') && selectedExtraBusStudentIds.has(st.id));
                                const homonym = getHomonymInfo(st, students);
                                const isHomonym = Boolean(homonym?.isHomonym);
                                const exInfo = getStudentExtraBusInfo(st, buses, students, operationMode, selectedDay, academy, academyRadiusKm);
                                return (
                                  <div 
                                    key={st.id} 
                                    className={`flex items-center justify-between p-2 rounded-xl text-xs shadow-2xs transition-colors ${
                                      isHomonym 
                                        ? 'bg-amber-50/70 border-2 border-amber-400 ring-1 ring-amber-300' 
                                        : 'bg-white border border-orange-200 hover:border-orange-400'
                                    }`}
                                  >
                                    <label className="flex items-center gap-2 min-w-0 pr-2 cursor-pointer flex-1">
                                      <input 
                                        type="checkbox"
                                        checked={isChecked}
                                        onChange={() => handleToggleStudentCheck(st.id)}
                                        className="w-3.5 h-3.5 rounded text-orange-600 cursor-pointer shrink-0"
                                      />
                                      <div className="min-w-0">
                                        <div className="flex items-center gap-1.5 flex-wrap">
                                          <span 
                                            onClick={(e) => { e.preventDefault(); handleStudentMapClick(st); }}
                                            className="font-black text-slate-900 hover:text-blue-600 underline cursor-pointer truncate"
                                            title="지도에서 위치 확인"
                                          >
                                            {isHomonym ? homonym.baseName : st.name}
                                            {isHomonym && homonym.phoneLast4 && (
                                              <span className="ml-1 text-amber-700 font-bold">({homonym.phoneLast4})</span>
                                            )}
                                          </span>
                                          {isHomonym ? (
                                            <span className="px-1.5 py-0.2 rounded bg-amber-100 text-amber-900 border border-amber-400 font-black text-[10px] shrink-0" title={homonym.subLabel}>
                                              {homonym.label}
                                            </span>
                                          ) : (
                                            <span className="text-[10px] font-bold text-orange-700 bg-orange-100 px-1.5 py-0.2 rounded shrink-0">
                                              증차 필요
                                            </span>
                                          )}
                                        </div>
                                        {isHomonym && homonym.subLabel && (
                                          <div className="text-[10px] text-amber-800 font-bold mt-0.5">{homonym.subLabel}</div>
                                        )}
                                        <span className="text-[10px] text-slate-500 block truncate font-medium">
                                          {st.address || st.boardingLocation || '주소 미등록'}
                                        </span>
                                      </div>
                                    </label>
                                    <button
                                      type="button"
                                      onClick={() => handleStudentMapClick(st)}
                                      className="text-[10px] font-bold text-slate-600 bg-slate-100 hover:bg-slate-200 px-2 py-1 rounded-lg shrink-0 transition"
                                    >
                                      위치보기
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 구역 외 미배정 원아 아코디언 (지도 범례 '구역 외 미배정' slate-600 색상 매칭) */}
                  <div className="mt-2.5 p-3 bg-slate-200/75 border border-slate-400 rounded-2xl shadow-xs shrink-0 transition-all">
                    <div
                      onClick={() => setIsOutsideRadiusCollapsed(!isOutsideRadiusCollapsed)}
                      className="flex items-center justify-between cursor-pointer select-none"
                      title={isOutsideRadiusCollapsed ? '클릭하여 구역 외 미배정 원아 명단 펼치기' : '클릭하여 접기'}
                    >
                      <div className="flex items-center gap-2">
                        <span className="w-3 h-3 rounded-full bg-slate-600 border border-white shadow-xs shrink-0"></span>
                        <h4 className="font-extrabold text-slate-900 text-xs">
                          구역 외 미배정 {terms.student} ({outsideRadiusList.length}명)
                        </h4>
                      </div>
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                        <span className="text-[11px] bg-slate-300/80 hover:bg-slate-300 px-2 py-0.5 rounded-md border border-slate-400/80 transition-colors">
                          {isOutsideRadiusCollapsed ? '+ 펼치기' : '− 접기'}
                        </span>
                      </div>
                    </div>

                    {!isOutsideRadiusCollapsed && (
                      <div className="mt-2.5 pt-2 border-t border-slate-300 animate-fade-in">
                        {outsideRadiusList.length === 0 ? (
                          <p className="text-[11px] text-slate-600 font-medium py-1">
                            현재 반경({academyRadiusKm}km) 외 미배정 대기 중인 {terms.student}이 없습니다.
                          </p>
                        ) : (
                          <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1">
                            {outsideRadiusList.map(({ st, distKm, stopName }) => {
                              const homonym = getHomonymInfo(st, students);
                              const isHomonym = Boolean(homonym?.isHomonym);
                              return (
                                <div key={st.id} className={`flex items-center justify-between p-2 rounded-xl text-xs shadow-2xs ${isHomonym ? 'bg-amber-50/70 border-2 border-amber-400 ring-1 ring-amber-300' : 'bg-white border border-slate-300'}`}>
                                  <div className="min-w-0 pr-2">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span
                                        onClick={() => handleStudentMapClick(st)}
                                        className="font-extrabold text-slate-900 hover:text-blue-600 underline cursor-pointer truncate"
                                        title="지도에서 위치 보기"
                                      >
                                        {isHomonym ? homonym.baseName : st.name}
                                        {isHomonym && homonym.phoneLast4 && (
                                          <span className="ml-1 text-amber-700 font-bold">({homonym.phoneLast4})</span>
                                        )}
                                      </span>
                                      <span className="text-[10px] font-bold text-slate-700 bg-slate-200 border border-slate-300 px-1.5 py-0.2 rounded shrink-0">
                                        {distKm.toFixed(1)}km · 반경 외
                                      </span>
                                    </div>
                                    <span className="text-[10px] text-slate-500 block truncate font-medium">
                                      {stopName || st.address || '주소 미등록'}
                                    </span>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => handleStudentMapClick(st)}
                                    className="text-[10px] font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 px-2 py-1 rounded-lg shrink-0 transition cursor-pointer"
                                  >
                                    위치보기
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 미탑승 원아 아코디언 (지도 범례 '미탑승 (도보/자차)' slate-400 색상 매칭) */}
                  <div className="mt-2.5 p-3 bg-slate-100/85 border border-slate-300 rounded-2xl shadow-xs shrink-0 transition-all">
                    <div
                      onClick={() => setIsNotRidingCollapsed(!isNotRidingCollapsed)}
                      className="flex items-center justify-between cursor-pointer select-none"
                      title={isNotRidingCollapsed ? '클릭하여 미탑승 원아 명단 펼치기' : '클릭하여 접기'}
                    >
                      <div className="flex items-center gap-2">
                        <span className="w-3 h-3 rounded-full bg-slate-400 border border-white shadow-xs shrink-0"></span>
                        <h4 className="font-extrabold text-slate-700 text-xs">
                          미탑승 {terms.student} ({notRidingList.length}명)
                        </h4>
                      </div>
                      <div className="flex items-center gap-1.5 text-xs font-bold text-slate-600">
                        <span className="text-[11px] bg-slate-200/80 hover:bg-slate-200 px-2 py-0.5 rounded-md border border-slate-300 transition-colors">
                          {isNotRidingCollapsed ? '+ 펼치기' : '− 접기'}
                        </span>
                      </div>
                    </div>

                    {!isNotRidingCollapsed && (
                      <div className="mt-2.5 pt-2 border-t border-slate-200 animate-fade-in">
                        {notRidingList.length === 0 ? (
                          <p className="text-[11px] text-slate-500 font-medium py-1">현재 미탑승 {terms.student}이 없습니다.</p>
                        ) : (
                          <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1">
                            {notRidingList.map(st => {
                              const homonym = getHomonymInfo(st, students);
                              const isHomonym = Boolean(homonym?.isHomonym);
                              const isPureWalk = st.isNotRiding || getStudentBoardingType(st) === 'NONE';
                              const dayLabels = { MON: '월', TUE: '화', WED: '수', THU: '목', FRI: '금' };
                              return (
                                <div key={st.id} className={`flex items-center justify-between p-2 rounded-xl text-xs shadow-2xs ${isHomonym ? 'bg-amber-50/70 border-2 border-amber-400 ring-1 ring-amber-300' : 'bg-white border border-slate-200'}`}>
                                  <div className="min-w-0 pr-2">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      <span
                                        onClick={() => handleStudentMapClick(st)}
                                        className="font-extrabold text-slate-700 hover:text-blue-600 underline cursor-pointer truncate"
                                        title="지도에서 위치 보기"
                                      >
                                        {isHomonym ? homonym.baseName : st.name}
                                        {isHomonym && homonym.phoneLast4 && (
                                          <span className="ml-1 text-amber-700 font-bold">({homonym.phoneLast4})</span>
                                        )}
                                      </span>
                                      <span className="text-[10px] font-bold text-slate-600 bg-slate-100 border border-slate-200 px-1.5 py-0.2 rounded shrink-0">
                                        {isPureWalk ? '도보/자차' : `${dayLabels[selectedDay] || ''}요일 미탑승`}
                                      </span>
                                    </div>
                                    <span className="text-[10px] text-slate-500 block truncate font-medium">
                                      {st.address || st.boardingLocation || '주소 미등록'}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1 shrink-0">
                                    {st.lat && st.lng && (
                                      <button
                                        type="button"
                                        onClick={() => handleStudentMapClick(st)}
                                        className="text-[10px] font-bold text-slate-600 bg-slate-100 hover:bg-slate-200 px-2 py-1 rounded-lg transition cursor-pointer"
                                      >
                                        위치
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => handleOpenEditStudentModal(st)}
                                      className="text-[10px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 px-2 py-1 rounded-lg transition cursor-pointer"
                                    >
                                      수정
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              );
            })()}

              {sortedBuses.length === 0 ? (
                <div className="text-slate-400 text-sm text-center py-10">등록된 버스가 없습니다.</div>
              ) : (
                sortedBuses.map(bus => {
                  const isSelected = selectedBusId === bus.id;
                  const { totalRiders, regularStudents, oneTimeStudents, isFull, totalCount, capacity: busCapacity } = getBusRiderDetails(bus, students, operationMode, selectedDay);

                  return (
                    <div 
                      key={bus.id} 
                      className={`p-4 border rounded-2xl transition-all shadow-xs ${
                        isSelected 
                          ? 'border-blue-500 bg-blue-50/20 ring-2 ring-blue-100' 
                          : 'border-slate-200 bg-white hover:border-slate-300'
                      }`}
                    >
                      {/* Bus Card Header */}
                      <div className="flex items-center justify-between mb-2.5 border-b border-slate-100 pb-2">
                        <div 
                          className="flex items-center gap-2 cursor-pointer min-w-0"
                          onClick={() => setSelectedBusId(isSelected ? null : bus.id)}
                        >
                          <div className="w-3.5 h-3.5 rounded-full shadow-xs shrink-0" style={{ backgroundColor: bus.color }}></div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-extrabold text-slate-900 text-base">{bus.name}</span>
                              {bus.plateNumber && (
                                <span className="text-xs text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded font-mono font-medium">
                                  {bus.plateNumber}
                                </span>
                              )}
                              {operatingBuses[bus.id] && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[11px] font-extrabold bg-emerald-500 text-white animate-pulse shadow-xs">
                                  운행중
                                </span>
                              )}
                              {isFull && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-300 shadow-2xs">
                                  <span className="w-1.5 h-1.5 rounded-full bg-slate-400"></span>
                                  만석
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button 
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingBus(bus);
                            }}
                            className="text-xs bg-slate-100 hover:bg-blue-50 text-slate-700 hover:text-blue-700 font-bold px-2 py-1 rounded-lg transition-colors whitespace-nowrap shrink-0 border border-slate-200 cursor-pointer"
                          >
                            상세 설정
                          </button>
                          <button 
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteBus(bus);
                            }}
                            className="text-xs bg-white text-slate-400 hover:text-red-600 hover:bg-red-50 font-bold px-1.5 py-1 rounded-lg transition-colors whitespace-nowrap border border-slate-200 hover:border-red-200 cursor-pointer"
                            title="차량 삭제"
                          >
                            삭제
                          </button>
                        </div>
                      </div>

                      {/* Compact Staff Info Bar (기사/지도교사 컴팩트 바) */}
                      <div className="bg-slate-50/90 rounded-xl p-2 border border-slate-200 mb-2 space-y-1.5 text-xs">
                        {/* 기사님 행 */}
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-slate-400 font-bold shrink-0 text-[11px]">기사</span>
                            <span className="font-extrabold text-slate-900 truncate">
                              {bus.driverName || '미등록'}
                            </span>
                            {bus.isDriverResting || bus.substituteDriver?.isActive ? (
                              <span className="text-[10px] bg-amber-100 text-amber-900 font-extrabold px-1.5 py-0.2 rounded border border-amber-300 shrink-0">
                                대체: {bus.substituteDriver?.name || '휴식중'}
                              </span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleOpenSubstituteModal(bus);
                            }}
                            className="text-[11px] font-bold text-blue-600 hover:text-blue-800 hover:underline px-1 py-0.5 shrink-0 flex items-center gap-0.5 cursor-pointer"
                            title="기사님 휴식 처리 및 대체 기사 배정 관리"
                          >
                            <span>휴식·대체 관리</span>
                          </button>
                        </div>
                        {/* 차량선생님 행 */}
                        <div className="flex items-center justify-between border-t border-slate-200/60 pt-1.5">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-slate-400 font-bold shrink-0 text-[11px]">차량선생님</span>
                            <span className="font-extrabold text-slate-900 truncate">
                              {bus.teacherName || '미등록'}
                            </span>
                            {bus.isTeacherResting || bus.substituteTeacher?.isActive ? (
                              <span className="text-[10px] bg-blue-100 text-blue-900 font-extrabold px-1.5 py-0.2 rounded border border-blue-200 shrink-0">
                                대체: {bus.substituteTeacher?.name || '휴식중'}
                              </span>
                            ) : null}
                          </div>
                          {bus.isDriverResting || bus.substituteDriver?.isActive || bus.isTeacherResting || bus.substituteTeacher?.isActive ? (
                            <span className="text-[10px] text-amber-700 font-bold">운행 조정 중</span>
                          ) : (
                            <span className="text-[10px] text-emerald-700 font-bold flex items-center gap-0.5">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                              정상
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Integrated Riders Status & Visual Progress Bar (통합 인원 바) */}
                      <div 
                        className="p-2.5 rounded-xl bg-slate-50/90 hover:bg-slate-100 transition-colors border border-slate-200 cursor-pointer"
                        onClick={() => setSelectedBusId(isSelected ? null : bus.id)}
                      >
                        <div className="flex items-center justify-between text-xs mb-1.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-extrabold text-slate-800">탑승 인원</span>
                            <span className={`font-bold px-1.5 py-0.2 rounded text-xs ${isFull ? 'bg-slate-100 text-slate-700 border border-slate-300' : 'bg-blue-100 text-blue-800 border border-blue-200'}`}>
                              {totalCount}/{busCapacity}명 {isFull ? '(만석)' : ''}
                            </span>
                            <span className="text-[11px] text-slate-500 font-medium">
                              (정규 {regularStudents.length} · 1회 {oneTimeStudents.length})
                            </span>
                          </div>
                          <div className="flex items-center gap-1 text-slate-600 font-bold shrink-0">
                            <span className="text-xs">{isSelected ? '접기' : '명단보기'}</span>
                            <svg className={`w-3.5 h-3.5 transition-transform ${isSelected ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M19 9l-7 7-7-7" />
                            </svg>
                          </div>
                        </div>

                        {/* Visual Progress Gauge */}
                        <div className="w-full bg-slate-200 rounded-full h-1.5 overflow-hidden">
                          <div 
                            className={`h-full rounded-full transition-all duration-300 ${isFull ? 'bg-slate-600' : 'bg-blue-600'}`}
                            style={{ width: `${Math.min(100, Math.round((totalCount / (busCapacity || 25)) * 100))}%` }}
                          ></div>
                        </div>
                      </div>

                      {/* Expandable Students List */}
                      {isSelected && (
                        <div className="mt-3 border-t border-slate-200 pt-3 space-y-2">
                          <div className="text-xs font-bold text-slate-700 flex justify-between items-center px-1">
                            <span>탑승 원아 명단 (총 {totalCount}명)</span>
                            <div className="flex items-center gap-1 text-xs">
                              <span className="px-1.5 py-0.5 bg-blue-50 text-blue-800 rounded font-bold border border-blue-200">정규 {regularStudents.length}</span>
                              <span className="px-1.5 py-0.5 bg-rose-50 text-rose-800 rounded font-bold border border-rose-200">1회 {oneTimeStudents.length}</span>
                            </div>
                          </div>

                          {/* 1회 탑승자 목록 (상단 강조) */}
                          {oneTimeStudents.length > 0 && (
                            <div className="space-y-1">
                              <div className="text-xs font-black text-rose-700 flex items-center gap-1 px-1">
                                <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-ping"></span>
                                <span>당일 1회 탑승자 ({oneTimeStudents.length}명)</span>
                              </div>
                              {oneTimeStudents.map(st => {
                                const homonym = getHomonymInfo(st, students);
                                const isHomonym = Boolean(homonym?.isHomonym);
                                const exInfo = getStudentExtraBusInfo(st, buses, students, operationMode, selectedDay, academy, academyRadiusKm);
                                return (
                                <div key={st.id} className={`text-xs flex justify-between items-center p-2 rounded-xl shadow-2xs ${isHomonym ? 'bg-amber-50/70 border-2 border-amber-400 ring-1 ring-amber-300' : 'bg-rose-50 border border-rose-200'}`}>
                                  <div className="flex flex-col min-w-0 pr-1">
                                    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                      <span className="px-1.5 py-0.2 bg-rose-500 text-white rounded text-[11px] font-black">1회</span>
                                      <span className="font-extrabold text-rose-950 truncate">
                                        {isHomonym ? homonym.baseName : st.name}
                                        {isHomonym && homonym.phoneLast4 && (
                                          <span className="ml-1 text-amber-700 font-bold">({homonym.phoneLast4})</span>
                                        )}
                                      </span>
                                      {isHomonym && (
                                        <span className="px-1.5 py-0.2 rounded bg-amber-100 text-amber-900 border border-amber-400 font-black text-[10px] shrink-0" title={homonym.subLabel}>
                                          {homonym.label}
                                        </span>
                                      )}
                                    </div>
                                    {isHomonym && homonym.subLabel && (
                                      <span className="text-[10px] text-amber-800 font-bold mt-0.5">{homonym.subLabel}</span>
                                    )}
                                  </div>
                                  <div className="flex items-center gap-1.5 shrink-0">
                                    <span className="text-rose-700 font-medium text-xs truncate max-w-[110px]" title={st.address || st.boardingLocation}>
                                      {st.boardingLocation || st.address || '위치 미등록'}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={async (e) => {
                                        e.stopPropagation();
                                        if (!window.confirm(`[${st.name}] 원아의 일일 탑승 신청 및 배정을 취소하시겠습니까?\n취소 시 미탑승/원래 상태로 즉시 복원됩니다.`)) return;
                                        try {
                                          const token = localStorage.getItem('takeme_token') || localStorage.getItem('token') || '';
                                          const res = await fetch(`${API_BASE_URL}/approval/cancel-today-boarding`, {
                                            method: 'POST',
                                            headers: {
                                              'Content-Type': 'application/json',
                                              'Authorization': token ? `Bearer ${token}` : '',
                                              'x-academy-id': String(selectedAcademyId || ''),
                                            },
                                            body: JSON.stringify({ studentId: st.id, requestId: st.approvalRequestId || st.requestId }),
                                          });
                                          const data = await res.json();
                                          if (res.ok && data.success) {
                                            alert(`[${st.name}] 원아의 일일 탑승이 성공적으로 취소되었습니다.`);
                                            setHighlightedStudentId(null);
                                            setHighlightedStudentLocation(null);
                                            loadInitialState();
                                          } else {
                                            alert(data.message || '일일 탑승 취소에 실패했습니다.');
                                          }
                                        } catch (err) {
                                          console.error(err);
                                          alert('일일 탑승 취소 처리 중 오류가 발생했습니다.');
                                        }
                                      }}
                                      className="px-1.5 py-0.5 bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-bold rounded shadow-2xs transition-colors shrink-0"
                                      title="일일 탑승 취소"
                                    >
                                      취소
                                    </button>
                                  </div>
                                </div>
                              );})}
                            </div>
                          )}

                          {/* 정규 탑승자 목록 */}
                          <div className="space-y-1">
                            {oneTimeStudents.length > 0 && (
                              <div className="text-xs font-black text-slate-600 flex items-center gap-1 px-1 pt-1">
                                <span className="w-1.5 h-1.5 rounded-full bg-blue-500"></span>
                                <span>정규 탑승자 ({regularStudents.length}명)</span>
                              </div>
                            )}
                            <div className="max-h-48 overflow-y-auto space-y-1 pr-1">
                              {regularStudents.map(st => {
                                const homonym = getHomonymInfo(st, students);
                                const isHomonym = Boolean(homonym?.isHomonym);
                                const exInfo = getStudentExtraBusInfo(st, buses, students, operationMode, selectedDay, academy, academyRadiusKm);
                                const bType = getStudentBoardingType(st);
                                const dayKey = selectedDay !== 'ALL' ? selectedDay : null;
                                const weekly = st.raw?.['요일별일정'] || st.raw?.weeklySchedules || st.weeklySchedules;
                                const daySched = dayKey && weekly ? weekly[dayKey] : null;
                                const dayStop = daySched
                                  ? (operationMode === 'AFTERNOON' ? (daySched.outLocation || daySched.inLocation) : (daySched.inLocation || daySched.outLocation))
                                  : null;
                                const dayTime = daySched
                                  ? (operationMode === 'AFTERNOON' ? daySched.outTime : daySched.inTime)
                                  : (operationMode === 'AFTERNOON' ? st.dropoffTime : st.boardingTime);
                                const stopName = dayStop || (operationMode === 'AFTERNOON' ? (st.dropoffLocation || st.address) : (st.boardingLocation || st.address)) || '위치 미등록';
                                return (
                                  <div key={st.id} className={`text-xs flex justify-between items-center p-2 rounded-xl border ${isHomonym ? 'bg-amber-50/70 border-2 border-amber-400 ring-1 ring-amber-300' : 'bg-slate-50 border-slate-200'}`}>
                                    <div className="flex flex-col min-w-0 pr-1">
                                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                                        <span className={`px-1.5 py-0.2 rounded text-[10px] font-extrabold ${
                                          bType === 'MORNING_ONLY'
                                            ? 'bg-amber-100 text-amber-800 border border-amber-200'
                                            : bType === 'AFTERNOON_ONLY'
                                            ? 'bg-indigo-100 text-indigo-800 border border-indigo-200'
                                            : 'bg-slate-200 text-slate-800'
                                        }`}>
                                          {bType === 'MORNING_ONLY' ? '등원만' : bType === 'AFTERNOON_ONLY' ? '하원만' : '등·하원'}
                                        </span>
                                        <span className="font-extrabold text-slate-900 truncate">
                                          {isHomonym ? homonym.baseName : st.name}
                                          {isHomonym && homonym.phoneLast4 && (
                                            <span className="ml-1 text-amber-700 font-bold">({homonym.phoneLast4})</span>
                                          )}
                                        </span>
                                        {isHomonym && (
                                          <span className="px-1.5 py-0.2 rounded bg-amber-100 text-amber-900 border border-amber-400 font-black text-[10px] shrink-0" title={homonym.subLabel}>
                                            {homonym.label}
                                          </span>
                                        )}
                                      </div>
                                      {isHomonym && homonym.subLabel && (
                                        <span className="text-[10px] text-amber-800 font-bold mt-0.5">{homonym.subLabel}</span>
                                      )}
                                    </div>
                                    <span className="text-slate-600 font-medium text-xs truncate max-w-[140px] shrink-0" title={`${stopName}${dayTime ? ` (${dayTime})` : ''}`}>
                                      {stopName}
                                      {dayTime ? <span className="text-blue-600 font-bold ml-1 text-[11px]">({dayTime})</span> : null}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}



            </div>
          </div>
        )}

        {activeTab === 'students' && (() => {
          // Helper: Clean, Slim & High-readability Student Card
          const renderCleanStudentCard = (st, showBusBadge = true) => {
            const isExpanded = expandedStudentDetailIds.has(st.id);
            const bus = buses.find(b => b.id === st.assignedBusId);
            const isNotRiding = Boolean(st.isNotRiding || st.raw?.['미탑승'] || st.raw?.['차량미탑승']);
            const needsAddress = !isNotRiding && (!st.address || !st.lat || !st.lng || st.addressNeedsInput || st.raw?.['주소입력필요']);
            const depBus = st.assignedDepartureBusId ? buses.find(b => b.id === st.assignedDepartureBusId) : null;
            const rawClass = st.raw?.['반명'];
            const rawAge = st.raw?.['연령'] !== undefined && st.raw?.['연령'] !== null ? st.raw['연령'] : st.raw?.['학년'];
            const hasAllergy = Boolean(st.allergies || st.raw?.['알레르기']);
            const homonym = getHomonymInfo(st, students);
            const isHomonym = Boolean(homonym?.isHomonym);

            return (
              <div
                key={st.id}
                onClick={() => handleStudentMapClick(st)}
                title="클릭 시 지도에서 위치를 확인합니다"
                className={`p-2.5 rounded-xl transition-all group cursor-pointer ${
                  highlightedStudentId === st.id
                    ? 'relative ring-2 ring-indigo-500 border-indigo-500 bg-indigo-50/40 z-1 shadow-xs'
                    : isHomonym
                    ? 'border-2 border-amber-400 bg-amber-50/20 ring-2 ring-amber-300 shadow-xs'
                    : needsAddress
                    ? 'bg-rose-50/40 border border-rose-300 ring-1 ring-rose-100 shadow-2xs'
                    : 'bg-white border border-slate-200 hover:border-blue-400 hover:shadow-xs shadow-2xs'
                }`}
              >
                {/* Compact Row 1: Dot + Name + Class/Homonym + Badges / Bus Badge + Toggle */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <div 
                      className="w-3 h-3 rounded-full shrink-0" 
                      style={{ backgroundColor: needsAddress ? '#ef4444' : (st.color || bus?.color || '#3b82f6') }} 
                    />
                    <span className="font-black text-slate-900 text-[16px] shrink-0 tracking-tight">
                      {isHomonym ? homonym.baseName : st.name}
                      {isHomonym && homonym.phoneLast4 && (
                        <span className="ml-1 text-amber-700 text-[13px] font-bold">({homonym.phoneLast4})</span>
                      )}
                    </span>
                    {isHomonym ? (
                      <span 
                        className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-900 border border-amber-400 font-black text-[11px] shadow-2xs shrink-0 flex items-center gap-1"
                        title={homonym.subLabel ? `${homonym.label} (${homonym.subLabel})` : homonym.label}
                      >
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-500"></span>
                        <span>{homonym.label}</span>
                      </span>
                    ) : rawClass ? (
                      <span className="text-[13px] text-slate-600 font-bold truncate shrink-0">
                        {rawClass}
                      </span>
                    ) : null}

                    {/* Urgent Status Badges Only */}
                    {st.boardStatus === 'ABSENT' && (
                      <span className="text-[11px] bg-red-50 text-red-600 font-bold px-1.5 py-0.5 rounded border border-red-200 shrink-0">
                        결석
                      </span>
                    )}
                    {st.boardStatus === 'SELF_PICKUP' && (
                      <span className="text-[11px] bg-blue-50 text-blue-600 font-bold px-1.5 py-0.5 rounded border border-blue-200 shrink-0">
                        개별픽업
                      </span>
                    )}
                    {needsAddress && (
                      <span className="text-[11px] bg-red-500 text-white font-bold px-1.5 py-0.5 rounded shrink-0">
                        주소필요
                      </span>
                    )}
                    {(() => {
                      const ex = getStudentExtraBusInfo(st, buses, students, operationMode, selectedDay, academy, academyRadiusKm);
                      if (ex.needsExtraBus) {
                        return (
                          <span 
                            className="text-[11px] bg-orange-100 text-orange-700 font-black px-1.5 py-0.5 rounded border border-orange-300 shrink-0"
                            title={ex.reason || '증차 필요'}
                          >
                            증차 필요
                          </span>
                        );
                      }
                      return null;
                    })()}
                    {hasAllergy && (
                      <span 
                        className="text-sm text-amber-600 font-bold shrink-0 cursor-help" 
                        title={`알레르기: ${st.allergies || st.raw?.['알레르기']}`}
                      >
                        ⚠️
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {showBusBadge && (
                      <span 
                        className="font-black text-[12px] px-2.5 py-0.5 rounded-lg border shrink-0" 
                        style={{ 
                          color: isNotRiding ? '#64748b' : (needsAddress ? '#dc2626' : (st.color || bus?.color || '#2563eb')), 
                          borderColor: isNotRiding ? '#cbd5e1' : (needsAddress ? '#fca5a5' : `${st.color || bus?.color || '#93c5fd'}80`), 
                          backgroundColor: isNotRiding ? '#f1f5f9' : (needsAddress ? '#fee2e2' : `${st.color || bus?.color || '#dbeafe'}30`) 
                        }}
                      >
                        {isNotRiding ? '미탑승' : (needsAddress ? '배정 대기' : (bus && depBus && bus.id !== depBus.id ? `등:${bus.name}/하:${depBus.name}` : (bus ? bus.name : (depBus ? `하원:${depBus.name}` : '배정 대기'))))}
                      </span>
                    )}

                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); toggleStudentDetail(st.id); }}
                      className="text-sm font-black text-slate-400 hover:text-blue-600 p-1 rounded transition-colors"
                      title={isExpanded ? '상세 접기' : '상세 보기'}
                    >
                      {isExpanded ? '▲' : '▼'}
                    </button>
                  </div>
                </div>

                {/* 동명이인 식별: 성함도 같은 경우 전화번호를 아래에 표기 */}
                {isHomonym && homonym.subLabel && (
                  <div className="mt-1 px-2.5 py-1 bg-amber-100/90 border border-amber-300 rounded-lg text-amber-950 font-bold text-[11px] flex items-center justify-between shadow-2xs">
                    <span className="text-amber-800 font-medium">동명이인 식별:</span>
                    <span className="font-black text-amber-900">{homonym.subLabel}</span>
                  </div>
                )}

                {/* Compact Row 2: Address (간결한 1줄) */}
                {needsAddress ? (
                  <div className="mt-1 text-[13px] text-rose-600 font-bold flex items-center justify-between">
                    <span>도로명 주소 입력 필요</span>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); handleOpenEditStudentModal(st); }}
                      className="text-xs text-blue-600 underline font-bold cursor-pointer"
                    >
                      입력
                    </button>
                  </div>
                ) : st.address ? (
                  <div className="text-[13px] text-slate-600 font-medium truncate mt-1 pl-4" title={st.address}>
                    {st.address}
                  </div>
                ) : null}

                {/* Row 3: Guardian Info & Class */}
                <div className="flex justify-between items-center text-xs pt-1 border-t border-slate-100">
                  <span className="text-slate-600 font-semibold text-[11px] flex items-center gap-1 truncate">
                    <span className="text-slate-400 font-normal">보호자:</span>
                    {(() => {
                      const gName = st.raw?.['보호자 성함'] || st.raw?.['보호자성함'] || st.raw?.['보호자'] || st.parentName;
                      const gPhone = maskPhoneNumber(st.raw?.['부모연락처'] || st.raw?.['보호자연락처'] || st.raw?.['보호자 연락처'] || st.parentPhone);
                      if (gName && gPhone) return `${gName} (${gPhone})`;
                      if (gName) return gName;
                      if (gPhone) return gPhone;
                      return <span className="text-slate-400 font-normal">미등록</span>;
                    })()}
                  </span>
                  {(st.raw?.['반명'] || st.raw?.['반']) && (
                    <span className="text-[11px] font-bold text-slate-500 bg-slate-100 px-2 py-0.5 rounded-md shrink-0">
                      {st.raw?.['반명'] || st.raw?.['반']}
                    </span>
                  )}
                </div>

                {/* Expandable Details */}
                {isExpanded && (
                  <div className="mt-2.5 pt-2.5 border-t border-slate-100 text-xs text-slate-700 bg-slate-50 p-3 rounded-xl border border-slate-200 animate-fade-in space-y-2">
                    <div className="grid grid-cols-2 gap-x-3 gap-y-2 text-[12.5px]">
                      {(() => {
                        const additionalGuardians = Array.isArray(st.guardians) && st.guardians.length > 0
                          ? st.guardians
                          : (Array.isArray(st.raw?.guardians) && st.raw.guardians.length > 0
                              ? st.raw.guardians
                              : ((st.raw?.['보호자2 성함'] || st.raw?.['보호자2 연락처'])
                                  ? [{
                                      relation: st.raw?.['보호자2 관계'] || st.raw?.['보호자2관계'] || '',
                                      name: st.raw?.['보호자2 성함'] || st.raw?.['보호자2성함'] || '',
                                      phone: st.raw?.['보호자2 연락처'] || st.raw?.['보호자2연락처'] || st.raw?.['부모연락처2'] || st.raw?.['비상연락처'] || '',
                                    }]
                                  : []));
                        return (
                          <div className="col-span-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 bg-white p-2 rounded-lg border border-slate-200/80">
                            <div>
                              <span className="text-slate-500 font-medium">보호자1{st.raw?.['보호자 관계'] || st.raw?.['보호자1 관계'] ? `(${st.raw['보호자 관계'] || st.raw['보호자1 관계']})` : ''}: </span>
                              <span className="font-bold text-slate-900">
                                {st.raw?.['보호자1 성함'] || st.raw?.['보호자 성함'] || st.raw?.['학부모 성함'] || st.parentName || '-'}
                              </span>
                              <span className="text-slate-600 font-semibold ml-1 text-xs">
                                {maskPhoneNumber(st.raw?.['보호자1 연락처'] || st.raw?.['부모연락처'] || st.raw?.['보호자연락처'] || st.raw?.['보호자 연락처'] || st.phone || st.parentPhone)}
                              </span>
                            </div>
                            {additionalGuardians.map((g, gIdx) => (
                              <div key={gIdx} className="border-l border-slate-200 pl-3">
                                <span className="text-slate-500 font-medium">
                                  보호자{gIdx + 2}{g.relation ? `(${g.relation})` : ''}:{' '}
                                </span>
                                <span className="font-bold text-slate-900">{g.name || '-'}</span>
                                {g.phone && (
                                  <span className="text-slate-600 font-semibold ml-1 text-xs">
                                    {maskPhoneNumber(g.phone)}
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        );
                      })()}
                      {(st.birthDate || st.raw?.['생년월일']) && (
                        <div>
                          <span className="text-slate-500 font-medium">생년월일: </span>
                          <span className="font-bold text-slate-900">
                            {st.birthDate || st.raw?.['생년월일']}
                            {calcAgeFromBirthDate(st.birthDate || st.raw?.['생년월일']) ? ` (${calcAgeFromBirthDate(st.birthDate || st.raw?.['생년월일'])})` : ''}
                          </span>
                        </div>
                      )}
                      {rawAge && !(st.birthDate || st.raw?.['생년월일']) && (
                        <div>
                          <span className="text-slate-500 font-medium">연령/학년: </span>
                          <span className="font-bold text-slate-900">{rawAge}</span>
                        </div>
                      )}
                      {st.raw?.['담임명'] && (
                        <div>
                          <span className="text-slate-500 font-medium">담임: </span>
                          <span className="font-bold text-slate-900">{formatTeacherName(st.raw['담임명'])}</span>
                        </div>
                      )}
                      {(st.boardingLocation || st.raw?.['등원지']) && (
                        <div className="col-span-2 truncate">
                          <span className="text-slate-500 font-medium">등원지: </span>
                          <span className="font-bold text-slate-900">{st.raw?.['등원지'] || st.boardingLocation}</span>
                        </div>
                      )}
                      {st.raw?.['하원지'] && (
                        <div className="col-span-2 truncate">
                          <span className="text-slate-500 font-medium">하원지: </span>
                          <span className="font-bold text-slate-900">{st.raw['하원지']}</span>
                        </div>
                      )}
                      {(st.raw?.['등원시간'] || st.raw?.['하원시간']) && (
                        <div className="col-span-2">
                          <span className="text-slate-500 font-medium">등/하원시간: </span>
                          <span className="font-bold text-slate-900">{st.raw?.['등원시간'] || '-'} / {st.raw?.['하원시간'] || '-'}</span>
                        </div>
                      )}
                      {hasAllergy && (
                        <div className="col-span-2 bg-amber-50 p-2.5 rounded-lg border border-amber-200 text-amber-900 text-xs">
                          <span className="font-extrabold text-amber-950">[알레르기]: </span>
                          <span className="font-bold">{st.allergies || st.raw['알레르기']}</span>
                        </div>
                      )}
                      {st.raw?.['비고'] && (
                        <div className="col-span-2 text-slate-700 bg-white p-2.5 rounded-lg border border-slate-200 text-xs">
                          <span className="font-medium text-slate-400">비고: </span>
                          <span>{st.raw['비고']}</span>
                        </div>
                      )}
                    </div>

                    {/* Expanded Bottom Actions */}
                    <div className="pt-2 border-t border-slate-200 flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); handleOpenEditStudentModal(st); }}
                        className="text-xs font-bold text-blue-600 hover:text-blue-700 bg-white hover:bg-blue-50 px-2.5 py-1.5 rounded-lg border border-slate-200 hover:border-blue-300 flex items-center gap-1 transition cursor-pointer"
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                        </svg>
                        <span>정보 수정</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedPaymentStudent(st);
                          handleTabChange('messages');
                        }}
                        className="text-[11px] font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 px-2 py-1 rounded-md border border-indigo-200 flex items-center gap-1 transition"
                      >
                        <svg className="w-3 h-3 text-indigo-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
                        </svg>
                        <span>상담 탑승지/결재 신청</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); handleDeleteStudent(st); }}
                        className="text-[11px] font-bold text-red-600 hover:text-red-700 bg-red-50 hover:bg-red-100 px-2 py-1 rounded-md border border-red-200 flex items-center gap-1 transition"
                      >
                        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                        </svg>
                        <span>삭제</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          };

          return (
            <div className="p-6 h-full flex flex-col break-keep">
              {/* Header */}
              <div className="mb-4 shrink-0">
                <div className="flex items-center gap-2">
                  <h2 className="text-xl font-extrabold text-slate-900 tracking-tight">{terms.student} 정보</h2>
                  <span className={`text-xs px-2.5 py-1 rounded-lg font-black shadow-xs flex items-center gap-1 border ${terms.themeBadge}`}>
                    <span>{terms.icon}</span>
                    <span>{activeEducationLevel}</span>
                  </span>
                </div>
              </div>

              {/* 원아 명단 <-> 반 관리 <-> 출결부 전환 탭 */}
              <div className="flex p-1 bg-slate-100 rounded-xl mb-3 border border-slate-200/80 shrink-0 select-none shadow-2xs">
                <button
                  type="button"
                  onClick={() => handleTabChange('students')}
                  className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-black transition-all cursor-pointer ${
                    activeTab === 'students'
                      ? 'bg-white text-blue-600 shadow-xs border border-slate-200'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  👶 {terms.student} 명단
                </button>
                <button
                  type="button"
                  onClick={() => handleTabChange('classes')}
                  className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-black transition-all cursor-pointer ${
                    activeTab === 'classes'
                      ? 'bg-white text-blue-600 shadow-xs border border-slate-200'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  🏫 {terms.class} 관리
                </button>
                <button
                  type="button"
                  onClick={() => handleTabChange('attendance')}
                  className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-black transition-all cursor-pointer ${
                    activeTab === 'attendance'
                      ? 'bg-white text-blue-600 shadow-xs border border-slate-200'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  📋 {terms.student} 출결부
                </button>
              </div>

              <input 
                type="file" 
                accept=".xlsx, .xls" 
                className="hidden" 
                ref={fileInputRef} 
                onChange={handleStudentUpload} 
              />

              {/* 1. Header Action Row: 메인 추가 + 엑셀/양식 툴바 */}
              <div className="flex gap-1.5 mb-1.5 shrink-0">
                <button
                  onClick={handleOpenAddStudentModal}
                  className={`flex-1 py-2 px-3 ${terms.themeBtn} font-bold rounded-xl shadow-xs transition-all flex items-center justify-center gap-1.5 text-xs active:scale-[0.99]`}
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 4v16m8-8H4" />
                  </svg>
                  <span>{terms.student} 추가</span>
                </button>
                <button 
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isProcessing}
                  className="px-2.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl border border-slate-200 transition-colors disabled:opacity-50 text-xs flex items-center gap-1 shrink-0"
                  title="원아 명단 엑셀 일괄 등록"
                >
                  <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l4-4m0 0l4 4m-4-4v12" />
                  </svg>
                  <span>{isProcessing ? '처리중' : '엑셀 업로드'}</span>
                </button>
                <a 
                  href="/원아_정보_입력_시트.xlsx" 
                  download="원아_정보_입력_시트.xlsx" 
                  className="px-2 py-2 bg-white hover:bg-slate-50 text-slate-600 font-bold rounded-xl border border-slate-200 shadow-2xs transition-colors text-xs flex items-center justify-center shrink-0"
                  title="원아 등록 양식(.xlsx) 다운로드"
                >
                  <svg className="w-3.5 h-3.5 text-slate-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                  </svg>
                </a>
              </div>

              {/* 2. Sub Quick Action: 상담 결재 슬림 바 */}
              <button
                type="button"
                onClick={() => {
                  setSelectedPaymentStudent(null);
                  handleTabChange('messages');
                }}
                className="w-full py-1.5 mb-2 bg-indigo-50/70 hover:bg-indigo-100 text-indigo-700 rounded-lg text-xs font-bold border border-indigo-200/80 transition-all flex items-center justify-center gap-1.5 shrink-0"
              >
                <svg className="w-3.5 h-3.5 text-indigo-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
                </svg>
                <span>상담 탑승지 등록 및 결재 신청</span>
              </button>

              {students.length > 0 ? (
                <div className="flex-1 flex flex-col min-h-0">
                  {/* 3. Search and Class Filter Bar */}
                  <div className="flex items-center gap-1.5 mb-1.5 shrink-0">
                    <div className="relative flex-1">
                      <input
                        type="text"
                        value={studentSearchKeyword}
                        onChange={(e) => setStudentSearchKeyword(e.target.value)}
                        placeholder="원아명, 전화번호 검색..."
                        className="w-full pl-7 pr-6 py-1.5 text-xs font-bold bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 focus:bg-white transition"
                      />
                      <svg className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                      </svg>
                      {studentSearchKeyword && (
                        <button
                          type="button"
                          onClick={() => setStudentSearchKeyword('')}
                          className="absolute right-2 top-1 text-slate-400 hover:text-slate-600 text-xs font-bold"
                        >
                          ×
                        </button>
                      )}
                    </div>
                    <select
                      value={studentClassFilter}
                      onChange={(e) => setStudentClassFilter(e.target.value)}
                      className="w-24 py-1.5 px-2 text-xs font-bold bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500 text-slate-700 shrink-0"
                    >
                      <option value="ALL">전체 반</option>
                      {availableClasses.map(cls => (
                        <option key={cls} value={cls}>{cls}</option>
                      ))}
                    </select>
                  </div>

                  {/* 4. Compact Segment & Sort Row */}
                  <div className="flex items-center justify-between mb-2 pb-1.5 border-b border-slate-100 text-xs shrink-0">
                    {/* Filter Tabs */}
                    <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
                      {[
                        { id: 'ALL', label: '전체' },
                        { id: 'EXTRA_BUS', label: '증차 필요' },
                        { id: 'CLASS', label: '반별' },
                        { id: 'AGE', label: '연령' },
                        { id: 'BUS', label: '차량' }
                      ].map(tab => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setStudentFilterMode(tab.id)}
                          className={`px-2 py-0.5 rounded text-xs font-bold transition-all ${
                            studentFilterMode === tab.id
                              ? 'bg-white text-blue-700 shadow-2xs font-extrabold'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    {/* Sort Dropdown / Toggle & Count */}
                    <div className="flex items-center gap-1.5 text-xs font-bold">
                      <select
                        value={studentSortBy}
                        onChange={(e) => setStudentSortBy(e.target.value)}
                        className="py-1 px-1.5 text-[11px] font-bold bg-slate-50 border border-slate-200 rounded text-slate-700 focus:outline-none focus:ring-1 focus:ring-blue-500 shrink-0"
                      >
                        <option value="NAME">이름순</option>
                        <option value="AGE">나이순</option>
                        <option value="CLASS">반순</option>
                      </select>
                      <span className="text-blue-600 font-extrabold bg-blue-50 px-1.5 py-0.5 rounded border border-blue-200 text-[11px]">
                        {filteredStudents.length}명
                      </span>
                    </div>
                  </div>

                  {/* Group Accordion Controls (when not ALL and not EXTRA_BUS) */}
                  {studentFilterMode !== 'ALL' && studentFilterMode !== 'EXTRA_BUS' && (
                    <div className="flex justify-between items-center px-1 mb-1.5 shrink-0">
                      <span className="text-xs font-bold text-slate-500">
                        {studentFilterMode === 'CLASS' && '반별 분류'}
                        {studentFilterMode === 'AGE' && '연령별 분류'}
                        {studentFilterMode === 'BUS' && '차량별 분류'}
                      </span>
                      <button 
                        type="button"
                        onClick={handleToggleAllGroups}
                        className="text-xs font-bold text-blue-600 hover:text-blue-700 hover:underline flex items-center gap-0.5"
                      >
                        {getGroupedStudents().some(g => collapsedGroups[g.key]) ? '+ 모두 펼치기' : '− 모두 접기'}
                      </button>
                    </div>
                  )}

                  {/* Students Content Area */}
                  <div className="flex-1 overflow-y-auto space-y-2 px-0.5 py-1">
                    {studentFilterMode === 'ALL' || studentFilterMode === 'EXTRA_BUS' ? (
                      filteredStudents.length === 0 ? (
                        <div className="text-xs text-slate-400 text-center py-8 font-bold">
                          {studentFilterMode === 'EXTRA_BUS' ? '현재 증차가 필요한 원아가 없습니다.' : '해당 조건의 원아가 없습니다.'}
                        </div>
                      ) : (
                        sortStudentsList(filteredStudents).map(st => renderCleanStudentCard(st, true))
                      )
                    ) : (
                      getGroupedStudents().map(group => {
                        const isCollapsed = Boolean(collapsedGroups[group.key]);
                        return (
                          <div key={group.key} className="border border-slate-200 rounded-xl bg-white overflow-hidden shadow-2xs">
                            <div 
                              onClick={() => toggleGroupCollapse(group.key)}
                              className="p-2.5 bg-slate-50 hover:bg-slate-100 flex items-center justify-between cursor-pointer transition-colors border-b border-slate-100 select-none"
                            >
                              <div className="flex items-center gap-2">
                                {group.bus && (
                                  <div className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: group.bus.color }}></div>
                                )}
                                <span className="text-sm font-bold text-slate-800">{group.name}</span>
                                <span className="text-[12px] font-bold text-blue-600 bg-blue-50 px-1.5 py-0.2 rounded border border-blue-200">
                                  {group.list.length}명
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-bold text-slate-400">
                                  {isCollapsed ? '펼치기' : '접기'}
                                </span>
                                <span className="w-5 h-5 flex items-center justify-center rounded-md bg-white border border-slate-200 text-xs font-black text-slate-600 shadow-2xs">
                                  {isCollapsed ? '+' : '−'}
                                </span>
                              </div>
                            </div>

                            {!isCollapsed && (
                              <div className="p-2 space-y-2 bg-slate-50/40">
                                {group.list.length === 0 ? (
                                  <div className="text-xs text-slate-400 text-center py-2">배정된 원아가 없습니다.</div>
                                ) : (
                                  group.list.map(st => renderCleanStudentCard(st, studentFilterMode !== 'BUS'))
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              ) : (
                <div className="mt-2 flex-1 flex flex-col items-center justify-center text-center p-4 bg-slate-50 rounded-xl border border-dashed border-slate-200">
                  <h4 className="font-bold text-slate-700 text-sm mb-1 text-center">등록된 원생이 없습니다</h4>
                  <p className="text-[13px] text-slate-500 mb-3 text-center max-w-xs leading-relaxed">
                    [원아 추가] 버튼을 눌러 직접 등록하거나, 엑셀 파일을 업로드하여 구역에 맞추어 자동으로 배차해보세요.
                  </p>
                  <div className="flex gap-2">
                    <button 
                      onClick={handleOpenAddStudentModal}
                      className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-bold hover:bg-blue-700 shadow-sm transition text-center"
                    >
                      원아 추가하기
                    </button>
                    <button 
                      onClick={() => fileInputRef.current?.click()}
                      className="px-3 py-1.5 bg-white border border-slate-200 text-slate-700 rounded-lg text-xs font-bold hover:bg-slate-50 shadow-sm transition text-center"
                    >
                      엑셀 파일 업로드
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {activeTab === 'classes' && (
          <div className="p-6 h-full flex flex-col">
            <div className="mb-4 shrink-0">
              <div className="flex items-center gap-2">
                <h2 className="text-xl font-extrabold text-slate-900 tracking-tight">반 및 분반 관리</h2>
                <span className={`text-xs px-2.5 py-1 rounded-lg font-black shadow-xs flex items-center gap-1 border ${terms.themeBadge}`}>
                  <span>{terms.icon}</span>
                  <span>{activeEducationLevel}</span>
                </span>
              </div>
              <p className="text-xs text-slate-600 font-medium mt-1">
                새로운 {terms.class}을 개설하고, {terms.students}을 배정하며 담당 담임교사를 매칭합니다.
              </p>
            </div>

            {/* 원아 명단 <-> 반 관리 <-> 출결부 전환 탭 */}
            <div className="flex p-1 bg-slate-100 rounded-xl mb-3 border border-slate-200/80 shrink-0 select-none shadow-2xs">
              <button
                type="button"
                onClick={() => handleTabChange('students')}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-black transition-all cursor-pointer ${
                  activeTab === 'students'
                    ? 'bg-white text-blue-600 shadow-xs border border-slate-200'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                👶 {terms.student} 명단
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('classes')}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-black transition-all cursor-pointer ${
                  activeTab === 'classes'
                    ? 'bg-white text-blue-600 shadow-xs border border-slate-200'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                🏫 {terms.class} 관리
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('attendance')}
                className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-black transition-all cursor-pointer ${
                  activeTab === 'attendance'
                    ? 'bg-white text-blue-600 shadow-xs border border-slate-200'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                📋 {terms.student} 출결부
              </button>
            </div>

              <div className="bg-blue-50 border border-blue-200 rounded-2xl p-4 mb-4 text-xs space-y-2">
              <div className="flex justify-between font-bold">
                <span className="text-blue-900">개설된 {terms.class}:</span>
                <span className="text-blue-700">{availableClasses.length}개 {terms.class}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">전체 {terms.students}:</span>
                <span className="font-bold text-slate-800">{students.length}명</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">담임 교사:</span>
                <span className="font-bold text-slate-800">{teachers.filter(t => t.assignedClass).length}명 배정</span>
              </div>
            </div>

            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-extrabold text-slate-800">개설된 {terms.class} 목록</h3>
                <span className="text-xs font-bold text-slate-400">총 {availableClasses.length}개</span>
              </div>
              <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                {availableClasses.map(cls => {
                  const count = students.filter(st => (st.raw?.['반명'] || st.raw?.['반'] || '').trim() === cls.trim()).length;
                  const teacher = teachers.find(t => t.assignedClass && t.assignedClass.trim() === cls.trim());

                  return (
                    <div key={cls} className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1 hover:border-slate-300 transition-colors">
                      <div className="flex items-center justify-between font-bold text-xs text-slate-900">
                        <span>{cls}</span>
                        <span className="bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full text-xs font-black">{count}명</span>
                      </div>
                      <div className="text-xs text-slate-500 flex justify-between">
                        <span>담당 교사:</span>
                        <span className="font-semibold text-slate-700">{teacher ? formatTeacherName(teacher.name) : '미배정'}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {activeTab === 'attendance' && (
          <div className="p-6 h-full flex flex-col break-keep">
            <div className="mb-4 shrink-0">
              <div className="flex items-center gap-2">
                <h2 className="text-xl font-extrabold text-slate-900 tracking-tight">{terms.student} 실시간 출결부</h2>
                <span className={`text-xs px-2.5 py-1 rounded-lg font-black shadow-xs flex items-center gap-1 border ${terms.themeBadge}`}>
                  <span>{terms.icon}</span>
                  <span>{activeEducationLevel}</span>
                </span>
              </div>
              <p className="text-xs text-slate-600 font-medium mt-1">
                담임교사의 교실 출석 체크와 통학차량 탑승·하차 상태를 통합 실시간 모니터링합니다.
              </p>
            </div>

            {/* 원아 명단 <-> 반 관리 <-> 출결부 전환 탭 */}
            <div className="flex p-1 bg-slate-100 rounded-xl mb-3 border border-slate-200/80 shrink-0 select-none shadow-2xs">
              <button
                type="button"
                onClick={() => handleTabChange('students')}
                className="flex-1 py-1.5 px-2 rounded-lg text-xs font-black transition-all cursor-pointer text-slate-500 hover:text-slate-800"
              >
                👶 {terms.student} 명단
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('classes')}
                className="flex-1 py-1.5 px-2 rounded-lg text-xs font-black transition-all cursor-pointer text-slate-500 hover:text-slate-800"
              >
                🏫 {terms.class} 관리
              </button>
              <button
                type="button"
                onClick={() => handleTabChange('attendance')}
                className="flex-1 py-1.5 px-2 rounded-lg text-xs font-black transition-all cursor-pointer bg-white text-blue-600 shadow-xs border border-slate-200"
              >
                📋 {terms.student} 출결부
              </button>
            </div>

            <div className="bg-gradient-to-br from-blue-50 to-indigo-50/60 border border-blue-200 rounded-2xl p-4 mb-4 text-xs space-y-2.5 shadow-2xs">
              <div className="flex justify-between items-center font-bold">
                <span className="text-blue-900">출결부 동기화 상태:</span>
                <span className="inline-flex items-center gap-1 text-[11px] font-extrabold text-emerald-700 bg-emerald-100/80 px-2 py-0.5 rounded-full border border-emerald-200">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                  실시간 수신 중
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">등록된 {terms.student}:</span>
                <span className="font-bold text-slate-800">{students.length}명</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-600">개설된 {terms.class}:</span>
                <span className="font-bold text-slate-800">{availableClasses.length}개 반</span>
              </div>
              <p className="text-[11px] text-slate-500 mt-1 border-t border-blue-100 pt-2 leading-relaxed">
                담임교사가 교사용 앱에서 출석부를 제출하면 원장실 화면에 실시간 자동 반영됩니다.
              </p>
            </div>

            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-extrabold text-slate-800">개설된 반별 출결 바로가기</h3>
                <span className="text-xs font-bold text-slate-400">총 {availableClasses.length}개 반</span>
              </div>
              <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                {availableClasses.map(cls => {
                  const count = students.filter(st => (st.raw?.['반명'] || st.raw?.['반'] || '').trim() === cls.trim()).length;
                  const teacher = teachers.find(t => t.assignedClass && t.assignedClass.trim() === cls.trim());
                  return (
                    <div key={cls} className="p-3 bg-slate-50 border border-slate-200 rounded-xl space-y-1 hover:border-slate-300 transition-colors">
                      <div className="flex items-center justify-between font-bold text-xs text-slate-900">
                        <span>{cls}</span>
                        <span className="bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full text-xs font-black">{count}명</span>
                      </div>
                      <div className="text-xs text-slate-500 flex justify-between">
                        <span>담당 교사:</span>
                        <span className="font-semibold text-slate-700">{teacher ? formatTeacherName(teacher.name) : '미배정'}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {activeTab === 'auth' && (
          <div className="flex flex-col h-full bg-white">
            {/* Header */}
            <div className="p-5 border-b border-slate-100 bg-white">
              <h2 className="text-xl font-extrabold text-slate-900 tracking-tight flex items-center gap-2">
                키 인증 관리
              </h2>
            </div>

            <div className="p-4 flex flex-col gap-4 overflow-y-auto">
              {/* 원 인증코드 카드 */}
              <div className="bg-gradient-to-br from-blue-50 to-indigo-50/60 border border-blue-200/80 rounded-2xl p-4 text-center shadow-xs">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-sm font-bold text-blue-900 flex items-center gap-1">
                    원 인증코드
                  </span>
                  <span className="text-xs bg-blue-100 text-blue-700 font-bold px-2 py-0.5 rounded-full">공용</span>
                </div>
                {academy?.authCode ? (
                  <div className="text-2xl font-black text-blue-600 tracking-widest font-mono select-all bg-white py-2 px-3 rounded-xl border border-blue-100 shadow-xs mb-2.5">
                    {academy.authCode}
                  </div>
                ) : (
                  <div className="text-slate-500 mb-2.5 text-xs py-2">현재 발급된 코드가 없습니다.</div>
                )}
                <div className="flex items-center gap-2">
                  <button 
                    onClick={() => {
                      if (academy?.authCode) {
                        navigator.clipboard?.writeText(academy.authCode);
                        alert('인증코드가 클립보드에 복사되었습니다.');
                      }
                    }}
                    disabled={!academy?.authCode}
                    className="flex-1 py-2 bg-white hover:bg-blue-50 text-blue-700 font-bold rounded-xl text-xs border border-blue-200 transition shadow-xs flex items-center justify-center gap-1"
                  >
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                    </svg>
                    코드 복사
                  </button>
                  <button 
                    onClick={handleGenerateAuthCode}
                    disabled={isProcessing}
                    className="py-2 px-3 bg-blue-600 text-white font-bold rounded-xl hover:bg-blue-700 transition shadow-xs text-xs whitespace-nowrap"
                  >
                    {academy?.authCode ? '재발급' : '발급'}
                  </button>
                </div>
                <p className="text-xs text-blue-600/80 mt-2 text-left">
                  학부모와 교직원이 앱 회원가입 시 이 코드를 입력해야 해당 원으로 연동됩니다.
                </p>
              </div>

              {/* 3대 셀 버튼 (휴업일 셀 느낌) */}
              <div className="flex flex-col gap-2.5">
                <button 
                  onClick={() => setAuthTab('STUDENT')} 
                  className={`w-full p-3.5 rounded-2xl font-bold transition-all flex items-center justify-between text-left ${
                    authTab === 'STUDENT' 
                      ? 'bg-blue-600 text-white shadow-md ring-2 ring-blue-400/30' 
                      : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border border-slate-200/70'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    
                    <div className="min-w-0">
                      <div className="text-sm font-bold truncate">전체 원생</div>
                      <div className={`text-xs ${authTab === 'STUDENT' ? 'text-blue-100' : 'text-slate-500'} truncate`}>
                        학부모 및 원아 가입 승인
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 ml-2">
                    {students.filter(s => s.approvalStatus === 'PENDING').length > 0 && (
                      <span className="bg-orange-500 text-white text-xs font-black px-2 py-0.5 rounded-full animate-pulse shadow-xs">
                        대기 {students.filter(s => s.approvalStatus === 'PENDING').length}
                      </span>
                    )}
                    <span className={`text-xs font-bold px-2 py-0.5 rounded-lg ${
                      authTab === 'STUDENT' ? 'bg-blue-700/60 text-white' : 'bg-slate-200 text-slate-600'
                    }`}>
                      {students.length}명
                    </span>
                  </div>
                </button>

                <button 
                  onClick={() => setAuthTab('STAFF')} 
                  className={`w-full p-3.5 rounded-2xl font-bold transition-all flex items-center justify-between text-left ${
                    authTab === 'STAFF' 
                      ? 'bg-emerald-600 text-white shadow-md ring-2 ring-emerald-400/30' 
                      : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border border-slate-200/70'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    
                    <div className="min-w-0">
                      <div className="text-sm font-bold truncate">차량 스태프</div>
                      <div className={`text-xs ${authTab === 'STAFF' ? 'text-emerald-100' : 'text-slate-500'} truncate`}>
                        기사님 & 차량선생님
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 ml-2">
                    {buses.some(b => b.driverApprovalStatus === 'PENDING' || b.teacherApprovalStatus === 'PENDING') && (
                      <span className="bg-orange-500 text-white text-xs font-black px-2 py-0.5 rounded-full animate-pulse shadow-xs">
                        대기
                      </span>
                    )}
                    <span className={`text-xs font-bold px-2 py-0.5 rounded-lg ${
                      authTab === 'STAFF' ? 'bg-emerald-700/60 text-white' : 'bg-slate-200 text-slate-600'
                    }`}>
                      {buses.length}대
                    </span>
                  </div>
                </button>

                <button 
                  onClick={() => setAuthTab('TEACHER')} 
                  className={`w-full p-3.5 rounded-2xl font-bold transition-all flex items-center justify-between text-left ${
                    authTab === 'TEACHER' 
                      ? 'bg-indigo-600 text-white shadow-md ring-2 ring-indigo-400/30' 
                      : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border border-slate-200/70'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    
                    <div className="min-w-0">
                      <div className="text-sm font-bold truncate">유치원 교사</div>
                      <div className={`text-xs ${authTab === 'TEACHER' ? 'text-indigo-100' : 'text-slate-500'} truncate`}>
                        담당 교사 연동 및 배정 현황
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 ml-2">
                    <span className={`text-xs font-bold px-2 py-0.5 rounded-lg ${
                      authTab === 'TEACHER' ? 'bg-indigo-700/60 text-white' : 'bg-slate-200 text-slate-600'
                    }`}>
                      {teachers.length}명
                    </span>
                  </div>
                </button>

                <button 
                  onClick={() => setAuthTab('SUBSTITUTE')} 
                  className={`w-full p-3.5 rounded-2xl font-bold transition-all flex items-center justify-between text-left cursor-pointer ${
                    authTab === 'SUBSTITUTE' 
                      ? 'bg-slate-900 text-white shadow-md ring-2 ring-slate-400/30' 
                      : 'bg-slate-50 hover:bg-slate-100 text-slate-700 border border-slate-200/70'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="min-w-0">
                      <div className="text-sm font-bold truncate">대체 기사 임시 계정</div>
                      <div className={`text-xs ${authTab === 'SUBSTITUTE' ? 'text-slate-300' : 'text-slate-500'} truncate`}>
                        기사 휴식 및 대체 인력 일괄 관리
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 ml-2">
                    {buses.some(b => b.isDriverResting || b.substituteDriver?.isActive) && (
                      <span className="bg-blue-600 text-white text-xs font-bold px-2 py-0.5 rounded-full shadow-xs">
                        운행중 {buses.filter(b => b.isDriverResting || b.substituteDriver?.isActive).length}
                      </span>
                    )}
                    <span className={`text-xs font-bold px-2 py-0.5 rounded-lg ${
                      authTab === 'SUBSTITUTE' ? 'bg-slate-800 text-slate-200' : 'bg-slate-200 text-slate-600'
                    }`}>
                      {buses.length}호차
                    </span>
                  </div>
                </button>
              </div>

              {/* 하단 팁 */}
              <div className="mt-auto p-3.5 bg-slate-50 rounded-xl border border-slate-200/70 text-xs text-slate-500 space-y-1">
                <div className="font-bold text-slate-700 flex items-center gap-1">
                  인증 안내
                </div>
                <p className="text-[13px] text-slate-500 leading-relaxed">
                  상단 버튼을 누르면 우측 화면에 각 대상별 상세 승인 및 연동 목록이 나타납니다.
                </p>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'settings' && (
          <div className="p-6 h-full flex flex-col overflow-y-auto break-keep">
            <div className="mb-4 shrink-0">
              <h2 className="text-xl font-extrabold text-slate-900 tracking-tight">환경설정</h2>
            </div>
            
            <div className="space-y-4">
              <div className="p-4 bg-orange-50 rounded-xl border border-orange-100 transition-all">
                <div className="flex items-center justify-between mb-1">
                  <h3 className="text-sm font-extrabold text-orange-950">{terms.institution} 정보 관리</h3>
                  {academy?.businessNumber && (
                    <span className="text-[11px] bg-orange-200/70 text-orange-800 font-semibold px-2 py-0.5 rounded-full">
                      사업자번호: {academy.businessNumber}
                    </span>
                  )}
                </div>
                <p className="text-xs text-orange-600 mb-3 opacity-80 leading-relaxed">{terms.institution}명, 주소 및 사업자 등록번호를 확인하고 변경할 수 있습니다.</p>
                
                {!isChangingAcademy ? (
                  <div className="space-y-2">
                    {academy && (
                      <div className="text-xs text-slate-600 bg-white/80 p-2.5 rounded-lg border border-orange-200/50 mb-2 space-y-1">
                        <div><span className="font-bold text-slate-700">기관명:</span> {academy.name || '미등록'}</div>
                        <div><span className="font-bold text-slate-700">주소:</span> {academy.address || '미등록'}</div>
                        <div><span className="font-bold text-slate-700">사업자 등록번호:</span> {academy.businessNumber || '미등록'}</div>
                      </div>
                    )}
                    <button onClick={() => {
                      const curAddr = academy?.address || '';
                      setAcademyChangeForm({ 
                        name: academy?.name || '', 
                        roadAddress: academy?.roadAddress || curAddr,
                        detailAddress: academy?.detailAddress || '',
                        address: curAddr,
                        businessNumber: academy?.businessNumber || ''
                      });
                      setIsChangingAcademy(true);
                    }} className="w-full py-2.5 px-3 bg-white text-orange-600 rounded-xl text-sm font-bold border border-orange-200 shadow-xs hover:bg-orange-600 hover:text-white transition-colors whitespace-nowrap">
                      유치원 정보 수정 모드
                    </button>
                  </div>
                ) : (
                  <form onSubmit={handleChangeAcademySubmit} className="space-y-3 mt-4 pt-4 border-t border-orange-200">
                    <div>
                      <label className="block text-xs font-bold text-orange-800 mb-1">새 유치원명 <span className="text-red-500">*</span></label>
                      <input 
                        type="text" 
                        value={academyChangeForm.name} 
                        onChange={e => setAcademyChangeForm({...academyChangeForm, name: e.target.value})}
                        className="w-full px-3 py-2 bg-white border border-orange-200 rounded-xl text-sm outline-none"
                        placeholder="유치원명"
                        required
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-orange-800 mb-1">사업자 등록번호</label>
                      <input 
                        type="text" 
                        value={academyChangeForm.businessNumber || ''} 
                        onChange={e => setAcademyChangeForm({...academyChangeForm, businessNumber: formatBusinessNumber(e.target.value)})}
                        className="w-full px-3 py-2 bg-white border border-orange-200 rounded-xl text-sm outline-none tracking-wider"
                        placeholder="예: 123-45-67890 (10자리)"
                        maxLength={12}
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-orange-800 mb-1">새 원 주소 (도로명 주소 검색) <span className="text-red-500">*</span></label>
                      <div className="flex gap-2 mb-2">
                        <input 
                          type="text" 
                          value={academyChangeForm.roadAddress || ''} 
                          readOnly
                          onClick={() => openAcademyAddressSearch(true)}
                          className="flex-1 px-3 py-2 bg-slate-50 border border-orange-200 rounded-xl text-sm outline-none cursor-pointer placeholder-slate-400"
                          placeholder="주소 검색 버튼을 눌러 도로명 주소를 선택하세요"
                          required
                        />
                        <button
                          type="button"
                          onClick={() => openAcademyAddressSearch(true)}
                          className="px-3.5 py-2 bg-orange-600 hover:bg-orange-700 text-white rounded-xl text-xs font-bold transition-colors whitespace-nowrap shadow-xs flex items-center gap-1 cursor-pointer"
                        >
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                          </svg>
                          주소 검색
                        </button>
                      </div>
                      <input 
                        type="text" 
                        value={academyChangeForm.detailAddress || ''} 
                        onChange={e => {
                          const detail = e.target.value;
                          setAcademyChangeForm(prev => ({
                            ...prev,
                            detailAddress: detail,
                            address: `${prev.roadAddress || ''} ${detail}`.trim()
                          }));
                        }}
                        className="w-full px-3 py-2 bg-white border border-orange-200 rounded-xl text-sm outline-none placeholder-slate-400"
                        placeholder="상세주소 직접 입력 (예: 101호, 2층, 원장실)"
                      />
                    </div>
                    <button 
                      type="submit" 
                      disabled={isProcessing}
                      className="w-full py-2.5 px-3 bg-orange-600 text-white rounded-xl text-sm font-bold shadow-xs hover:bg-orange-700 disabled:opacity-50 transition-colors whitespace-nowrap"
                    >
                      {isProcessing ? '변경 중...' : '변경 완료'}
                    </button>
                    <button type="button" onClick={() => setIsChangingAcademy(false)} className="w-full py-2 mt-1 bg-transparent text-orange-600 rounded-lg text-xs hover:underline whitespace-nowrap">
                      취소
                    </button>
                  </form>
                )}
              </div>

              {/* 지도 학원 마커 아이콘 설정 카드 */}
              <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-xs transition-all space-y-3.5">
                {/* Header (Compact) */}
                <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                  <div className="flex items-center gap-2.5">
                    <div 
                      className="w-8 h-8 rounded-xl flex items-center justify-center text-white text-base shadow-xs overflow-hidden shrink-0 border"
                      style={{ 
                        backgroundColor: academyIconSettings.type === 'image' && academyIconSettings.imageUrl ? '#ffffff' : (academyIconSettings.bgColor || '#2563eb'),
                        borderColor: academyIconSettings.bgColor || '#2563eb'
                      }}
                    >
                      {academyIconSettings.type === 'image' && academyIconSettings.imageUrl ? (
                        <img src={academyIconSettings.imageUrl} alt="학원 로고" className="w-full h-full object-cover" />
                      ) : (
                        academyIconSettings.symbol || '🏫'
                      )}
                    </div>
                    <div>
                      <h3 className="font-extrabold text-slate-800 text-sm leading-tight">
                        지도 학원 마커 설정
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        관제 지도 중심 핀 및 로고 커스텀
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      updateAcademyIconSettings({
                        type: 'emoji',
                        imageUrl: '',
                        symbol: '🏫',
                        bgColor: '#2563eb',
                        showLabel: true,
                        customEmoji: ''
                      });
                    }}
                    className="text-[11px] font-semibold text-slate-500 hover:text-slate-800 bg-slate-50 hover:bg-slate-100 border border-slate-200 px-2 py-1 rounded-lg transition-colors cursor-pointer"
                    title="기본값 초기화"
                  >
                    초기화
                  </button>
                </div>

                {/* Mini Map Preview: 가로로 안정적이고 컴팩트한 와이드 뷰포트 (높이 120px) */}
                <div className="relative w-full h-[120px] rounded-xl overflow-hidden border border-slate-200 shadow-inner flex items-center justify-center bg-slate-100 select-none">
                  {/* Map Grid & Simulated Vector Roads */}
                  <div className="absolute inset-0 opacity-40 pointer-events-none">
                    <svg className="w-full h-full" xmlns="http://www.w3.org/2000/svg">
                      <defs>
                        <pattern id="compact-map-grid" width="30" height="30" patternUnits="userSpaceOnUse">
                          <path d="M 30 0 L 0 0 0 30" fill="none" stroke="#cbd5e1" strokeWidth="1" />
                        </pattern>
                      </defs>
                      <rect width="100%" height="100%" fill="#f8fafc" />
                      <rect width="100%" height="100%" fill="url(#compact-map-grid)" />
                      <path d="M -20 60 L 380 60" fill="none" stroke="#ffffff" strokeWidth="16" />
                      <path d="M -20 60 L 380 60" fill="none" stroke="#e2e8f0" strokeWidth="8" />
                      <path d="M 160 -10 L 160 130" fill="none" stroke="#ffffff" strokeWidth="16" />
                      <path d="M 160 -10 L 160 130" fill="none" stroke="#e2e8f0" strokeWidth="8" />
                      <rect x="20" y="15" width="60" height="35" rx="6" fill="#ecfdf5" stroke="#a7f3d0" strokeWidth="1" />
                      <rect x="240" y="70" width="70" height="40" rx="6" fill="#f1f5f9" stroke="#cbd5e1" strokeWidth="1" />
                    </svg>
                  </div>

                  {/* Center Target Wave Ring */}
                  <div 
                    className="absolute w-20 h-20 rounded-full border border-dashed opacity-40 pointer-events-none"
                    style={{ borderColor: academyIconSettings.bgColor || '#2563eb' }}
                  />

                  {/* Center Pin Marker */}
                  <div className="relative z-10 flex flex-col items-center">
                    {academyIconSettings.showLabel !== false && (
                      <div 
                        className="px-2 py-0.5 rounded-full text-[10px] font-black shadow-sm mb-1 border backdrop-blur-xs whitespace-nowrap leading-none"
                        style={{
                          backgroundColor: 'rgba(255, 255, 255, 0.96)',
                          color: academyIconSettings.bgColor || '#2563eb',
                          borderColor: academyIconSettings.bgColor || '#2563eb'
                        }}
                      >
                        📍 {academy?.name || '우리 학원'}
                      </div>
                    )}

                    {/* Pin Head */}
                    <div 
                      className="w-11 h-11 rounded-full border-2 shadow-md flex items-center justify-center text-xl transition-all overflow-hidden bg-white"
                      style={{ 
                        backgroundColor: academyIconSettings.type === 'image' && academyIconSettings.imageUrl ? '#ffffff' : (academyIconSettings.bgColor || '#2563eb'),
                        borderColor: academyIconSettings.type === 'image' && academyIconSettings.imageUrl ? (academyIconSettings.bgColor || '#2563eb') : '#ffffff'
                      }}
                    >
                      {academyIconSettings.type === 'image' && academyIconSettings.imageUrl ? (
                        <img 
                          src={academyIconSettings.imageUrl} 
                          alt="학원 로고" 
                          className="w-full h-full object-cover" 
                          onError={(e) => { e.currentTarget.style.display = 'none'; }}
                        />
                      ) : (
                        <span className="drop-shadow-xs">{academyIconSettings.symbol || '🏫'}</span>
                      )}
                    </div>

                    {/* Pin Pointer Tip */}
                    <div 
                      className="w-0 h-0 border-l-[5px] border-l-transparent border-r-[5px] border-r-transparent border-t-[7px] -mt-[1px]"
                      style={{ borderTopColor: academyIconSettings.bgColor || '#2563eb' }}
                    />
                    {/* Ground Shadow */}
                    <div className="w-6 h-1.5 rounded-full bg-slate-900/20 blur-[1px] mt-0.5" />
                  </div>

                  <span className="absolute bottom-1.5 right-2 text-[9px] font-bold text-slate-400 bg-white/80 px-1.5 py-0.5 rounded border border-slate-200/60">
                    실시간 미리보기
                  </span>
                </div>

                {/* Segment Tabs (아이콘 vs 로고 이미지) */}
                <div className="flex p-1 bg-slate-100 rounded-xl border border-slate-200/70 text-xs font-bold">
                  <button
                    type="button"
                    onClick={() => updateAcademyIconSettings({ type: 'emoji' })}
                    className={`flex-1 py-1.5 rounded-lg transition-all flex items-center justify-center gap-1 cursor-pointer ${
                      academyIconSettings.type !== 'image'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <span>🏫</span>
                    <span>기본 아이콘</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => updateAcademyIconSettings({ type: 'image' })}
                    className={`flex-1 py-1.5 rounded-lg transition-all flex items-center justify-center gap-1 cursor-pointer ${
                      academyIconSettings.type === 'image'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <span>🖼️</span>
                    <span>로고 이미지</span>
                  </button>
                </div>

                {/* Tab 1 Content: Emoji Grid + Custom Input */}
                {academyIconSettings.type !== 'image' ? (
                  <div className="space-y-2">
                    <div className="grid grid-cols-8 gap-1">
                      {['🏫', '🏛️', '🏰', '🎓', '🚌', '🌟', '🎈', '📚', '🎨', '🔬', '🎵', '⚽', '🧸', '🌈', '💡', '🏆'].map((emoji) => {
                        const isSelected = academyIconSettings.symbol === emoji;
                        return (
                          <button
                            key={emoji}
                            type="button"
                            onClick={() => updateAcademyIconSettings({ symbol: emoji, customEmoji: '' })}
                            className={`h-8 rounded-lg flex items-center justify-center text-base transition-all cursor-pointer ${
                              isSelected
                                ? 'bg-blue-50 border-2 border-blue-600 shadow-xs scale-105'
                                : 'bg-slate-50 hover:bg-slate-100 border border-slate-200'
                            }`}
                          >
                            {emoji}
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-1.5 pt-1">
                      <span className="text-[11px] font-bold text-slate-500 shrink-0">직접 입력:</span>
                      <input
                        type="text"
                        maxLength={4}
                        value={academyIconSettings.customEmoji || ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateAcademyIconSettings(prev => ({
                            ...prev,
                            customEmoji: val,
                            symbol: val.trim() ? val.trim() : prev.symbol
                          }));
                        }}
                        placeholder="이모지 또는 글자 (예: 🚀, 園)"
                        className="flex-1 px-2.5 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs font-semibold text-slate-800 outline-none focus:border-blue-500 focus:bg-white"
                      />
                    </div>
                  </div>
                ) : (
                  /* Tab 2 Content: Image Upload & Preview */
                  <div className="space-y-2">
                    {academyIconSettings.imageUrl ? (
                      <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <div className="w-9 h-9 rounded-lg bg-white border border-slate-200 overflow-hidden shrink-0 p-0.5">
                            <img src={academyIconSettings.imageUrl} alt="로고" className="w-full h-full object-contain" />
                          </div>
                          <div className="min-w-0">
                            <span className="text-xs font-bold text-slate-800 block truncate">등록된 로고 적용 중</span>
                            <span className="text-[10px] text-emerald-600 font-semibold block">마커에 원형 표시</span>
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <label
                            htmlFor="academy-logo-file-input"
                            className="px-2 py-1 bg-white hover:bg-slate-100 text-slate-700 text-xs font-bold rounded-lg border border-slate-200 cursor-pointer"
                          >
                            교체
                          </label>
                          <button
                            type="button"
                            onClick={() => updateAcademyIconSettings({ imageUrl: '', type: 'emoji' })}
                            className="px-2 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-bold rounded-lg border border-rose-200 cursor-pointer"
                          >
                            삭제
                          </button>
                        </div>
                      </div>
                    ) : (
                      <label 
                        htmlFor="academy-logo-file-input"
                        className="flex flex-col items-center justify-center p-3.5 bg-slate-50 hover:bg-blue-50/40 border-2 border-dashed border-slate-300 hover:border-blue-400 rounded-xl transition-all cursor-pointer text-center"
                      >
                        <span className="text-base mb-0.5">📁</span>
                        <span className="text-xs font-bold text-slate-700">이미지 파일 선택</span>
                        <span className="text-[10px] text-slate-400 mt-0.5">PNG, JPG, SVG, WebP (2MB 이하)</span>
                      </label>
                    )}

                    <input
                      id="academy-logo-file-input"
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        if (file.size > 2 * 1024 * 1024) {
                          alert('이미지 파일 크기는 2MB 이하여야 합니다.');
                          return;
                        }
                        const reader = new FileReader();
                        reader.onload = (ev) => {
                          const base64 = ev.target?.result;
                          if (base64) {
                            updateAcademyIconSettings({
                              type: 'image',
                              imageUrl: base64
                            });
                          }
                        };
                        reader.readAsDataURL(file);
                      }}
                    />

                    <input
                      type="url"
                      value={academyIconSettings.imageUrl || ''}
                      onChange={(e) => updateAcademyIconSettings({ type: 'image', imageUrl: e.target.value.trim() })}
                      placeholder="또는 이미지 웹 링크 (https://...)"
                      className="w-full px-2.5 py-1 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono text-slate-800 outline-none focus:border-blue-500 focus:bg-white"
                    />
                  </div>
                )}

                {/* Theme Color Swatches (10 colors in 2 rows of 5) */}
                <div className="pt-2 border-t border-slate-100 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-700">마커 테마 색상</span>
                    <div className="flex items-center gap-1">
                      <span className="text-[10px] font-mono text-slate-400">{academyIconSettings.bgColor || '#2563eb'}</span>
                      <input
                        type="color"
                        value={academyIconSettings.bgColor || '#2563eb'}
                        onChange={(e) => updateAcademyIconSettings({ bgColor: e.target.value })}
                        className="w-4 h-4 rounded cursor-pointer border border-slate-200 p-0"
                        title="사용자 지정 색상"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-5 gap-1.5">
                    {[
                      { name: '로열블루', color: '#2563eb' },
                      { name: '인디고', color: '#4f46e5' },
                      { name: '바이올렛', color: '#9333ea' },
                      { name: '핑크', color: '#db2777' },
                      { name: '로즈', color: '#e11d48' },
                      { name: '오렌지', color: '#ea580c' },
                      { name: '앰버', color: '#d97706' },
                      { name: '에메랄드', color: '#059669' },
                      { name: '틸', color: '#0d9488' },
                      { name: '슬레이트', color: '#1e293b' }
                    ].map((c) => {
                      const isSelected = (academyIconSettings.bgColor || '#2563eb').toLowerCase() === c.color.toLowerCase();
                      return (
                        <button
                          key={c.color}
                          type="button"
                          onClick={() => updateAcademyIconSettings({ bgColor: c.color })}
                          title={c.name}
                          className={`h-7 rounded-lg transition-all flex items-center justify-center cursor-pointer shadow-2xs ${
                            isSelected ? 'ring-2 ring-offset-1 ring-slate-800 scale-105' : 'hover:opacity-90'
                          }`}
                          style={{ backgroundColor: c.color }}
                        >
                          {isSelected && (
                            <svg className="w-3.5 h-3.5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                            </svg>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Name Label Toggle */}
                <div className="pt-2 border-t border-slate-100 flex items-center justify-between">
                  <div>
                    <span className="text-xs font-bold text-slate-800 block">학원명 말풍선 상시 표시</span>
                    <span className="text-[10px] text-slate-400">마커 핀 상단에 [{academy?.name || '우리 학원'}] 노출</span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={academyIconSettings.showLabel !== false}
                      onChange={(e) => updateAcademyIconSettings({ showLabel: e.target.checked })}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-300 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-blue-600 shadow-inner"></div>
                  </label>
                </div>
              </div>

              {/* 전체 명단 엑셀 다운로드 카드 - Compact & Slim Design */}
              <div className="relative overflow-hidden bg-white rounded-2xl p-4 border border-slate-200 shadow-xs hover:shadow-sm transition-all">
                {/* Background ambient glow effect */}
                <div className="pointer-events-none absolute -top-12 -right-12 w-36 h-36 bg-gradient-to-br from-emerald-200/30 to-teal-100/20 rounded-full blur-xl" />

                {/* Header */}
                <div className="relative flex items-center justify-between mb-3">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <h3 className="font-bold text-slate-800 text-sm">
                        원 전체 명단 엑셀 다운로드
                      </h3>
                      <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.2 rounded-md">
                        .xlsx
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      원생 · 교사 · 기사 명단을 시트별로 분리하여 다운로드합니다.
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      const allSelected = exportTargets.students && exportTargets.teachers && exportTargets.drivers;
                      setExportTargets({
                        students: !allSelected,
                        teachers: !allSelected,
                        drivers: !allSelected,
                      });
                    }}
                    className="text-[11px] font-bold text-emerald-700 hover:text-emerald-800 bg-emerald-50 hover:bg-emerald-100/70 border border-emerald-200/60 px-2.5 py-1 rounded-lg transition-colors cursor-pointer shrink-0"
                  >
                    {exportTargets.students && exportTargets.teachers && exportTargets.drivers ? '선택 해제' : '전체 선택'}
                  </button>
                </div>

                {/* Compact Target Selection Pills (No Icons, No Clipping) */}
                <div className="grid grid-cols-3 gap-1.5 mb-3">
                  {/* 1. 원생 */}
                  <button
                    type="button"
                    onClick={() => setExportTargets(prev => ({ ...prev, students: !prev.students }))}
                    className={`h-9 px-1 rounded-lg border text-xs font-bold flex items-center justify-center transition-all cursor-pointer whitespace-nowrap ${
                      exportTargets.students
                        ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
                        : 'bg-slate-50 text-slate-500 border-slate-200 hover:bg-slate-100 hover:text-slate-700'
                    }`}
                  >
                    <span>원생</span>
                    <span className={`text-[11px] ml-1 font-medium ${
                      exportTargets.students ? 'text-emerald-100' : 'text-slate-400'
                    }`}>
                      ({students.length}명)
                    </span>
                  </button>

                  {/* 2. 교사 */}
                  <button
                    type="button"
                    onClick={() => setExportTargets(prev => ({ ...prev, teachers: !prev.teachers }))}
                    className={`h-9 px-1 rounded-lg border text-xs font-bold flex items-center justify-center transition-all cursor-pointer whitespace-nowrap ${
                      exportTargets.teachers
                        ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                        : 'bg-slate-50 text-slate-500 border-slate-200 hover:bg-slate-100 hover:text-slate-700'
                    }`}
                  >
                    <span>교사</span>
                    <span className={`text-[11px] ml-1 font-semibold ${
                      exportTargets.teachers ? 'text-blue-100' : 'text-slate-400'
                    }`}>
                      ({teachers.length}명)
                    </span>
                  </button>

                  {/* 3. 기사 */}
                  <button
                    type="button"
                    onClick={() => setExportTargets(prev => ({ ...prev, drivers: !prev.drivers }))}
                    className={`h-9 px-1 rounded-lg border text-xs font-bold flex items-center justify-center transition-all cursor-pointer whitespace-nowrap ${
                      exportTargets.drivers
                        ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
                        : 'bg-slate-50 text-slate-500 border-slate-200 hover:bg-slate-100 hover:text-slate-700'
                    }`}
                  >
                    <span>기사</span>
                    <span className={`text-[11px] ml-1 font-semibold ${
                      exportTargets.drivers ? 'text-amber-100' : 'text-slate-400'
                    }`}>
                      ({buses.length}대)
                    </span>
                  </button>
                </div>

                {/* Security Note & CTA Button */}
                {(() => {
                  const selectedCount = (exportTargets.students ? 1 : 0) + (exportTargets.teachers ? 1 : 0) + (exportTargets.drivers ? 1 : 0);
                  const hasSelection = selectedCount > 0;
                  return (
                    <button
                      onClick={handleInitiateExcelExport}
                      disabled={isExportingExcel || !hasSelection}
                      className={`w-full py-2.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-all cursor-pointer whitespace-nowrap ${
                        hasSelection && !isExportingExcel
                          ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs hover:shadow-sm active:scale-[0.99]'
                          : 'bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed shadow-none'
                      }`}
                    >
                      {isExportingExcel ? (
                        <>
                          <svg className="animate-spin h-3.5 w-3.5 text-white" viewBox="0 0 24 24" fill="none">
                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
                          </svg>
                          <span>엑셀 생성 중...</span>
                        </>
                      ) : !hasSelection ? (
                        <span>다운로드할 대상을 1개 이상 선택하세요</span>
                      ) : (
                        <>
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
                          </svg>
                          <span>Google OTP 인증 후 엑셀 다운로드 ({selectedCount}개 선택됨)</span>
                        </>
                      )}
                    </button>
                  );
                })()}
              </div>

              {/* 시스템 이용 가이드 & FAQ 카드 */}
              <HelpManualCard />

              <div className="p-4 bg-slate-50 rounded-xl border border-slate-200 mt-auto space-y-2">
                <h3 className="text-sm font-extrabold text-slate-800 mb-1">계정 관리</h3>
                <button 
                  onClick={handleLogout}
                  className="w-full py-2.5 px-3 bg-white text-slate-700 rounded-xl text-sm font-bold border border-slate-300 shadow-xs hover:bg-slate-100 transition-colors whitespace-nowrap"
                >
                  로그아웃
                </button>
                <button 
                  onClick={handleDeleteAcademy}
                  disabled={isProcessing}
                  className="w-full py-2.5 px-3 bg-white text-slate-500 rounded-xl text-sm font-bold border border-slate-300 shadow-xs hover:bg-red-50 hover:text-red-600 hover:border-red-200 disabled:opacity-50 transition-colors whitespace-nowrap"
                >
                  {isProcessing ? '처리 중...' : '유치원 데이터 삭제 및 탈퇴'}
                </button>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'log' && (
            <div className="flex flex-col h-full">
              <div className="p-5 border-b border-slate-100 bg-white">
                <h2 className="text-xl font-extrabold text-slate-900 tracking-tight flex items-center gap-2">
                  캘린더 및 로그
                </h2>
              </div>
              <div className="p-4 flex flex-col gap-2.5">
                <button onClick={() => setLogTab('ABSENCE_VARIABLE')} className={`w-full py-3 px-3 rounded-xl font-bold transition-all text-xs sm:text-sm whitespace-nowrap truncate ${logTab === 'ABSENCE_VARIABLE' || logTab === 'ALL' || logTab === 'EVENT_HOLIDAY' ? 'bg-rose-500 text-white shadow-md' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>원아 결석 및 통학 변동</button>
                <button onClick={() => setLogTab('LOG')} className={`w-full py-3 px-3 rounded-xl font-bold transition-all text-xs sm:text-sm whitespace-nowrap truncate ${logTab === 'LOG' ? 'bg-slate-800 text-white shadow-md' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>차량 운행 일지</button>
                <button onClick={() => setLogTab('PAYMENT_APPROVAL')} className={`w-full py-3 px-3 rounded-xl font-bold transition-all text-xs sm:text-sm whitespace-nowrap truncate ${logTab === 'PAYMENT_APPROVAL' ? 'bg-emerald-600 text-white shadow-md' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>호차별 결재함</button>
              </div>
            </div>
          )}

          {activeTab === 'documents' && (
            <div className="flex flex-col h-full bg-white select-none">
              <div className="p-5 border-b border-slate-100 bg-white">
                <h2 className="text-xl font-extrabold text-slate-900 tracking-tight flex items-center gap-2">
                  서류함
                </h2>
              </div>
              <div className="p-4 flex flex-col gap-3 text-xs text-slate-600">
                <div className="p-3.5 bg-blue-50/80 border border-blue-200/80 rounded-xl text-blue-900 font-bold leading-snug shadow-2xs">
                  통학차량 행정 및 법정 서식 관리함
                </div>
                <div className="p-3 bg-slate-50 border border-slate-200/70 rounded-xl space-y-2 text-slate-600 font-medium">
                  <div className="flex items-center gap-1.5 font-bold text-slate-800">
                    <span className="w-2 h-2 rounded-full bg-blue-500"></span>
                    <span>주요 제공 서식</span>
                  </div>
                  <ul className="list-disc list-inside space-y-1 text-[11px] text-slate-500 pl-1">
                    <li>일일 안전점검표 (운행 전·후)</li>
                    <li>동승보호자 탑승일지 및 승하차 명부</li>
                    <li>통학차량 비상연락망 명부</li>
                    <li>호차별 운행 노선표 및 시간표</li>
                    <li>영유아 귀가 및 응급처치 동의서</li>
                  </ul>
                </div>
                <div className="p-3 bg-rose-50/70 border border-rose-200/70 rounded-xl text-[11px] text-rose-800 font-semibold space-y-1">
                  <div className="font-bold flex items-center gap-1 text-rose-900">
                    <span>안전 점검 안내</span>
                  </div>
                  <p>우측 서류 관리함에서 차량별 서류를 발급하거나 검사증 및 보험 증권을 안전하게 보관할 수 있습니다.</p>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'board' && (
            <div className="flex flex-col h-full bg-white">
              {/* Main Page Header */}
              <div className="p-6 pb-4 border-b border-slate-100 bg-white shrink-0">
                <div className="flex items-center justify-between">
                  <h2 className="text-xl font-extrabold text-slate-900 tracking-tight">
                    소통·공지
                  </h2>
                </div>
              </div>

              {/* 소통/공지 전환 탭 */}
              <div className="p-3 bg-white border-b border-slate-200 shrink-0">
                <div className="flex p-1 bg-slate-100 rounded-xl border border-slate-200/80 shrink-0 select-none shadow-2xs">
                  <button
                    type="button"
                    onClick={() => handleTabChange('messages')}
                    className="flex-1 py-1.5 px-3 rounded-lg text-xs font-black transition-all cursor-pointer text-slate-500 hover:text-slate-800 flex items-center justify-center gap-1.5"
                  >
                    💬 실시간 대화
                  </button>
                  <button
                    type="button"
                    className="flex-1 py-1.5 px-3 rounded-lg text-xs font-black transition-all cursor-pointer bg-white text-blue-600 shadow-xs border border-slate-200 flex items-center justify-center gap-1.5"
                  >
                    📢 공지·게시판
                  </button>
                </div>
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto">
                <BoardSidebar 
                  selectedClass={boardSelectedClass}
                  setSelectedClass={setBoardSelectedClass}
                  availableClasses={availableClasses}
                  searchKeyword={boardSearchKeyword}
                  setSearchKeyword={setBoardSearchKeyword}
                  onOpenNewPost={() => setIsCreatingBoardPost(true)}
                  posts={boardPosts}
                  activeEducationLevel={activeEducationLevel}
                />
              </div>
            </div>
          )}
        </div>

      {/* Map Area */}
      <div className="flex-1 relative z-0 overflow-hidden">
        
        {activeTab === 'home' && (
          <AdminMainHome 
            academy={academy}
            currentUser={currentUser}
            buses={buses}
            students={students}
            activeEducationLevel={activeEducationLevel}
            terms={terms}
            onNavigateTab={handleTabChange}
            setSelectedBusId={setSelectedBusId}
            operationMode={operationMode}
            selectedDay={selectedDay}
            urgentExpiryCount={urgentExpiryCount}
            onRefreshData={loadInitialState}
          />
        )}

        {activeTab === 'log' && (
          <LogViewer 
            buses={sortedBuses} 
            students={students}
            currentTab={logTab} 
            onTabChange={setLogTab}
            isClosing={isLogClosing}
            currentUser={currentUser}
            availableClasses={availableClasses}
            academyId={selectedAcademyId}
            activeEducationLevel={activeEducationLevel}
            socket={socketInstance || socketRef.current}
          />
        )}

        {activeTab === 'messages' && (
          <MessagePanel 
            currentUser={currentUser}
            selectedAcademyId={selectedAcademyId}
            socket={socketRef.current}
            initialStudent={selectedPaymentStudent}
            onClearInitialStudent={() => setSelectedPaymentStudent(null)}
            isClosing={isMessageClosing}
            activeEducationLevel={activeEducationLevel}
            initialRoomType={messageInitialRoomType}
            onSwitchToBoard={() => handleTabChange('board')}
          />
        )}

        {activeTab === 'documents' && (
          <DocumentManager 
            academyId={selectedAcademyId} 
            academyName={academy?.name}
            currentUser={currentUser}
            isClosing={isDocumentsClosing}
            buses={buses}
            students={students}
            activeEducationLevel={activeEducationLevel}
          />
        )}

        {activeTab === 'board' && (
          <BoardViewer 
            isClosing={isBoardClosing}
            currentUser={currentUser}
            selectedAcademyId={selectedAcademyId}
            availableClasses={availableClasses}
            selectedClass={boardSelectedClass}
            activeEducationLevel={activeEducationLevel}
            setSelectedClass={setBoardSelectedClass}
            searchKeyword={boardSearchKeyword}
            setSearchKeyword={setBoardSearchKeyword}
            isCreatingPost={isCreatingBoardPost}
            setIsCreatingPost={setIsCreatingBoardPost}
            posts={boardPosts}
            setPosts={setBoardPosts}
          />
        )}

        {activeTab === 'classes' && (
          <ClassManager 
            academyId={selectedAcademyId} 
            academy={academy}
            currentUser={currentUser}
            students={students}
            setStudents={setStudents}
            teachers={teachers}
            setTeachers={setTeachers}
            availableClasses={availableClasses}
            customClasses={customClasses}
            setCustomClasses={setCustomClasses}
            onRefreshData={refreshAllData}
            isClosing={isClassesClosing}
            onClose={() => handleTabChange('students')}
            onDirtyChange={setHasUnsavedClassChanges}
          />
        )}

        {activeTab === 'attendance' && (
          <StudentAttendanceViewer
            academyId={selectedAcademyId}
            currentUser={currentUser}
            students={students}
            activeEducationLevel={activeEducationLevel}
            socket={socketRef.current}
            isOverlay={true}
            isClosing={isAttendanceClosing}
            onClose={() => handleTabChange('students')}
            onNavigateTab={handleTabChange}
          />
        )}

        {activeTab === 'auth' && (
          <AuthViewer 
            isClosing={isAuthClosing}
            currentTab={authTab}
            setCurrentTab={setAuthTab}
            students={students}
            buses={buses}
            teachers={teachers}
            academy={academy}
            handleApproveStudent={handleApproveStudent}
            handleRevokeStudent={handleRevokeStudent}
            handleApproveStaff={handleApproveStaff}
            handleRevokeStaff={handleRevokeStaff}
            handleApproveTeacher={handleApproveTeacher}
            handleRevokeTeacher={handleRevokeTeacher}
            handlePreRegisterStaff={handlePreRegisterStaff}
            fetchTeachers={fetchTeachers}
            refreshAllData={refreshAllData}
            handleGenerateAuthCode={handleGenerateAuthCode}
            handleUnlockUser={handleUnlockUser}
            onOpenSubstituteModal={handleOpenSubstituteModal}
            isProcessing={isProcessing}
          />
        )}

        {activeTab === 'approvals' && (
          <ApprovalRequestManager 
            selectedAcademyId={selectedAcademyId}
            currentUser={currentUser}
            socket={socketRef.current}
            onCountsChange={(count) => setPendingApprovalCount(count)}
            onClose={() => handleTabChange('home')}
          />
        )}

        {/* Zone Editing Overlay */}
        {isZoneEditingMode && (
          <div className="absolute top-4 left-16 z-[1000] bg-white/95 backdrop-blur-sm p-4 rounded-2xl shadow-xl border border-blue-100 flex flex-col gap-3 min-w-[210px]">
            <div className="flex items-center justify-between gap-3 border-b border-slate-100 pb-2">
              <h3 className="font-black text-slate-800 text-sm">구역 꼭짓점 수정</h3>
              <button
                type="button"
                onClick={() => {
                  setIsZoneEditingMode(false);
                  setEditingZoneBusId(null);
                }}
                className="text-xs text-slate-400 hover:text-slate-700 font-bold px-2 py-0.5 rounded hover:bg-slate-100 transition cursor-pointer"
                title="수정 종료"
              >
                ✕ 종료
              </button>
            </div>
            <div className="text-[11px] font-bold text-slate-500">수정할 호차 선택:</div>
            <div className="flex flex-col gap-1 max-h-48 overflow-y-auto">
              {sortedBuses.map(bus => (
                <button
                  key={bus.id}
                  onClick={() => handleSelectEditBus(bus.id)}
                  className={`flex items-center gap-2 px-3 py-2 rounded-xl text-sm font-bold transition-all ${editingZoneBusId === bus.id ? 'bg-blue-50 border-blue-200 shadow-inner text-blue-800' : 'hover:bg-slate-50 border-transparent text-slate-600'} border cursor-pointer`}
                >
                  <span className="w-3 h-3 rounded-full shadow-sm shrink-0" style={{ backgroundColor: bus.color }}></span>
                  <span className="truncate">{bus.name}</span>
                </button>
              ))}
            </div>
            {editingZoneBusId && (
              <div className="mt-1 pt-3 border-t border-slate-200 flex flex-col gap-2">
                <button 
                  onClick={() => setIsAddingPoint(!isAddingPoint)}
                  className={`w-full py-2.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${isAddingPoint ? 'bg-blue-600 text-white shadow-inner font-black' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}
                >
                  {isAddingPoint ? '지도 빈곳 클릭 시 점 추가' : '+ 새 꼭짓점 추가'}
                </button>
                <button 
                  onClick={handleSavePolygon}
                  disabled={isProcessing}
                  className="w-full py-2.5 bg-green-600 text-white rounded-lg text-xs font-black shadow-md hover:bg-green-700 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {isProcessing ? '저장 중...' : '수정 내역 저장'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Top Active Operating Status Pill Banner (소속 기관 차량만 기준) */}
        {(activeTab === 'status' || activeTab === 'buses') && buses.some(b => operatingBuses[b.id]) && (
          <div className="absolute top-4 left-16 z-[1000] bg-emerald-600/95 backdrop-blur-sm text-white px-4 py-2 rounded-xl shadow-xl flex items-center gap-2 border border-emerald-400 text-xs font-bold animate-pulse">
            <span className="w-2.5 h-2.5 rounded-full bg-white animate-ping"></span>
            <span>
              실시간 운행 중: {
                buses
                  .filter(b => operatingBuses[b.id])
                  .map(b => b.name)
                  .join(', ') || '차량'
              }
            </span>
          </div>
        )}

        {/* Top-Right Controls: SuperAdmin Switcher & Day Filter */}
        {(activeTab === 'status' || activeTab === 'buses') && (
        <div className="absolute top-4 right-4 z-[1000] flex items-center gap-2 flex-wrap">
          {/* Explicit Save Changes Button */}
          <button
            type="button"
            onClick={handleSaveAllChanges}
            disabled={isSavingAll}
            className="px-4 py-2 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white rounded-xl shadow-lg text-xs font-black flex items-center gap-1.5 active:scale-95 transition border border-blue-400"
          >
            <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
            </svg>
            <span>{isSavingAll ? '저장 중...' : '변경사항 저장'}</span>
          </button>

          {/* 슈퍼 관리자 전용 교육 부문 스위처 */}
          {isSuperAdmin && (
            <div className="flex items-center bg-slate-900/95 backdrop-blur-md p-1 rounded-xl shadow-lg border border-slate-700 text-xs font-bold gap-1">
              {[
                { id: 'kindergarten', label: '유치원', icon: '🏫', path: '/dashboard/kindergarten' },
                { id: 'elementary', label: '초등부', icon: '🎒', path: '/dashboard/elementary' },
                { id: 'middle_high', label: '중,고등부', icon: '🎓', path: '/dashboard/middle-high' },
              ].map(lvl => (
                <button
                  key={lvl.id}
                  type="button"
                  onClick={() => {
                    localStorage.setItem('takeme_selected_education_level', lvl.label);
                    navigate(lvl.path);
                  }}
                  className={`px-3 py-1.5 rounded-lg transition-all flex items-center gap-1.5 cursor-pointer ${
                    activeEducationLevel === lvl.label
                      ? (lvl.id === 'elementary' ? 'bg-emerald-600 text-white shadow-md font-black' : (lvl.id === 'middle_high' ? 'bg-indigo-600 text-white shadow-md font-black' : 'bg-blue-600 text-white shadow-md font-black'))
                      : 'text-slate-200 hover:text-white hover:bg-slate-800 font-bold'
                  }`}
                  title={`${lvl.label} 대시보드로 즉시 전환`}
                >
                  <span>{lvl.icon}</span>
                  <span>{lvl.label}</span>
                </button>
              ))}
            </div>
          )}

          {isSuperAdmin && (
            <div className="flex items-center gap-2 bg-indigo-700 text-white px-3 py-1.5 rounded-lg shadow-lg text-xs font-bold border border-indigo-500">
              <span className="whitespace-nowrap font-extrabold">{terms.institution} 선택:</span>
              <select
                value={selectedAcademyId || ''}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  if (val) handleSwitchAcademy(val);
                }}
                className="bg-white text-slate-900 px-2.5 py-1 rounded font-extrabold text-xs outline-none cursor-pointer border border-indigo-300"
              >
                {visibleAcademies.length > 0 ? (
                  visibleAcademies.map(ac => (
                    <option key={ac.id} value={ac.id}>
                      {ac.name} ({ac.vehicleCount}대 / {ac.studentCount}명)
                    </option>
                  ))
                ) : (
                  <option value="">등록된 {terms.institution} 없음</option>
                )}
              </select>
              {visibleAcademies.length === 0 && (
                <button
                  type="button"
                  onClick={handleCreateSampleAcademy}
                  className="bg-amber-500 hover:bg-amber-600 text-white px-2 py-0.5 rounded font-black text-[11px] shadow-sm transition-all whitespace-nowrap flex items-center gap-1 cursor-pointer"
                  title={`테스트용 ${activeEducationLevel} 기관 즉시 개설`}
                >
                  <span>➕</span>
                  <span>{activeEducationLevel} 기관 개설</span>
                </button>
              )}
            </div>
          )}

          {/* 운행 모드 (전체 / 등원 / 하원) */}
          <div className="flex bg-white rounded-lg shadow-lg border border-slate-300 overflow-hidden text-xs font-bold divide-x divide-slate-200">
            <div className="px-2.5 py-2 bg-slate-50 text-slate-500 font-extrabold flex items-center select-none">
              운행:
            </div>
            <button
              type="button"
              onClick={() => setOperationMode('ALL')}
              className={`px-3 py-2 transition-colors ${operationMode === 'ALL' ? 'bg-slate-900 text-white font-black shadow-xs' : 'hover:bg-slate-100 text-slate-700'}`}
            >
              전체
            </button>
            <button
              type="button"
              onClick={() => setOperationMode('MORNING')}
              className={`px-3 py-2 transition-colors ${operationMode === 'MORNING' ? 'bg-amber-600 text-white font-black shadow-xs' : 'hover:bg-slate-100 text-slate-700'}`}
            >
              등원 (오전)
            </button>
            <button
              type="button"
              onClick={() => setOperationMode('AFTERNOON')}
              className={`px-3 py-2 transition-colors ${operationMode === 'AFTERNOON' ? 'bg-indigo-600 text-white font-black shadow-xs' : 'hover:bg-slate-100 text-slate-700'}`}
            >
              하원 (오후)
            </button>
          </div>

          <div className="flex bg-white rounded-lg shadow-lg border border-slate-300 overflow-hidden text-sm font-bold">
            {[
              { id: 'ALL', label: '전체' },
              { id: 'MON', label: '월' },
              { id: 'TUE', label: '화' },
              { id: 'WED', label: '수' },
              { id: 'THU', label: '목' },
              { id: 'FRI', label: '금' },
            ].map(day => (
              <button
                key={day.id}
                onClick={() => setSelectedDay(day.id)}
                className={`px-3 py-2 transition-colors ${selectedDay === day.id ? 'bg-blue-600 text-white font-black shadow-xs' : 'hover:bg-slate-100 text-slate-800 font-bold border-l first:border-l-0 border-slate-200'}`}
              >
                {day.label}
              </button>
            ))}
          </div>

        </div>
        )}

        {/* 해당 부문에 등록된 기관이 없을 때의 데이터 격리 안내 오버레이 */}
        {isSuperAdmin && visibleAcademies.length === 0 && (
          <div className="absolute inset-0 z-[999] bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 pointer-events-auto">
            <div className="bg-white/95 backdrop-blur-md rounded-2xl shadow-2xl border border-slate-200 max-w-md p-6 text-center space-y-4">
              <div className="w-16 h-16 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center text-3xl mx-auto shadow-inner">
                {terms.icon}
              </div>
              <div>
                <h3 className="text-lg font-black text-slate-800">
                  등록된 {activeEducationLevel} 기관이 없습니다
                </h3>
                <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">
                  현재 DB의 유치원 정보가 <b>{activeEducationLevel} 화면에 섞여 나오지 않도록 안전하게 분리 격리</b>되었습니다.
                  <br />
                  새로운 {terms.institution}을 개설하여 {activeEducationLevel} 전용 통학차량과 학생 명단을 등록해 보세요!
                </p>
              </div>
              <div className="pt-2 flex flex-col gap-2">
                <button
                  type="button"
                  onClick={handleCreateSampleAcademy}
                  className={`w-full py-3 px-4 bg-gradient-to-r ${terms.themeGradient} text-white rounded-xl font-black text-sm shadow-md transition-all active:scale-[0.99] flex items-center justify-center gap-2 cursor-pointer hover:opacity-95`}
                >
                  <span>✨</span>
                  <span>{activeEducationLevel} 신규 기관 개설하기</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Universal SVG Hatch Pattern Defs for Leaflet Polygons */}
        <svg style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none', opacity: 0 }} aria-hidden="true">
          <defs>
            {buses.map(bus => {
              const busColor = bus.color || '#2563eb';
              const darkStripeColor = getDarkerColor(busColor, 26);
              return (
                <pattern key={`global-stripe-${bus.id}`} id={`stripe-pattern-${bus.id}`} patternUnits="userSpaceOnUse" width="16" height="16" patternTransform="rotate(45 0 0)">
                  <rect width="16" height="16" fill={busColor} fillOpacity="0.22" />
                  <line x1="0" y1="0" x2="0" y2="16" stroke={darkStripeColor} strokeWidth="4" strokeOpacity="0.95" strokeLinecap="square" />
                  <line x1="16" y1="0" x2="16" y2="16" stroke={darkStripeColor} strokeWidth="4" strokeOpacity="0.95" strokeLinecap="square" />
                </pattern>
              );
            })}
          </defs>
        </svg>

        <MapContainer 
          center={academy && Number.isFinite(Number(academy.lat)) && Number.isFinite(Number(academy.lng)) && (Number(academy.lat) !== 0 || Number(academy.lng) !== 0) ? [Number(academy.lat), Number(academy.lng)] : [37.5650, 126.9750]} 
          zoom={14} 
          className="w-full h-full"
          key={academy && Number.isFinite(Number(academy.lat)) && Number.isFinite(Number(academy.lng)) ? `${academy.lat}-${academy.lng}` : 'default-map'} // Re-center map when academy updates
        >
          <TileLayer
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />

          <MapPatternDefs buses={buses} />
          <MapBoundsFit buses={buses} academy={academy} />
          <MapCenterOnStudent selectedStudentLocation={highlightedStudentLocation} />
          <MapFocusHandler focusTarget={mapFocusTarget} />

          {/* Draw Academy Marker */}
          {academy && Number.isFinite(Number(academy.lat)) && Number.isFinite(Number(academy.lng)) && (Number(academy.lat) !== 0 || Number(academy.lng) !== 0) && (
            <Marker position={[Number(academy.lat), Number(academy.lng)]} icon={academyIcon}>
              <Popup>
                <div className="font-bold text-lg text-center text-blue-700">{academy.name}</div>
                <div className="text-xs text-slate-500 mt-1">{academy.address}</div>
              </Popup>
            </Marker>
          )}

          {/* Draw Academy Operating Radius Circle (실선 원, 지도 클릭 시 팝업 미노출 / 범례에서만 설정) */}
          {academy && Number.isFinite(Number(academy.lat)) && Number.isFinite(Number(academy.lng)) && (Number(academy.lat) !== 0 || Number(academy.lng) !== 0) && (
            <Circle
              key={`academy-circle-${academyRadiusKm}`}
              center={[Number(academy.lat), Number(academy.lng)]}
              radius={academyRadiusKm * 1000}
              pathOptions={{
                color: '#6366f1',
                weight: 1.5,
                opacity: 0.35,
                fillColor: '#818cf8',
                fillOpacity: 0.03,
                dashArray: null,
                interactive: false,
              }}
            />
          )}
          
          <ZoneEditEvents isAddingPoint={isAddingPoint} onAddPoint={handleAddPoint} />
          <PickupPointEvents isAddingPickupPoint={isAddingPickupPoint} onAddPickupPoint={handleAddPickupPoint} />

          {/* Draw Pickup Points */}
          {showPickupPoints && (() => {
            const allPickupPoints = [];
            const uniqueNames = new Set();
            
            pickupPoints.forEach(p => {
              uniqueNames.add(p.name);
              allPickupPoints.push({ ...p, isDb: true });
            });

            students.forEach(st => {
              const locName = st.boardingLocation || st.address;
              if (locName && st.lat && st.lng && !uniqueNames.has(locName)) {
                uniqueNames.add(locName);
                allPickupPoints.push({
                  id: `st-${st.id}`,
                  name: locName,
                  latitude: st.lat,
                  longitude: st.lng
                });
              }
            });

            const visiblePickupPoints = allPickupPoints.filter(p => {
              if (selectedBusId) {
                const bus = buses.find(b => b.id === selectedBusId);
                if (!bus) return false;
                const poly = (isZoneEditingMode && editingZoneBusId === bus.id) ? editingPolygon : bus.polygon;
                if (!poly || poly.length < 3) return false;
                
                try {
                  const coords = poly.map(coord => [coord[1], coord[0]]);
                  coords.push(coords[0]); // close polygon
                  const polygon = turf.polygon([coords]);
                  const pt = turf.point([p.longitude, p.latitude]);
                  return turf.booleanPointInPolygon(pt, polygon);
                } catch (e) {
                  return false;
                }
              }
              return true;
            });

            return visiblePickupPoints.map(p => {
            const pLat = Number(p.latitude);
            const pLng = Number(p.longitude);
            if (!Number.isFinite(pLat) || !Number.isFinite(pLng) || (pLat === 0 && pLng === 0)) return null;
            const ptIcon = L.divIcon({
              className: 'pickup-marker',
              html: `<div style="display:flex;align-items:center;justify-content:center;width:24px;height:24px;background:#f97316;color:white;border-radius:50%;font-weight:bold;font-size:12px;box-shadow:0 2px 4px rgba(0,0,0,0.3);">BUS</div>`,
              iconSize: [24, 24],
              iconAnchor: [12, 24]
            });
            return (
              <Marker key={`pickup-${p.id}`} position={[pLat, pLng]} icon={ptIcon}>
                <Popup>
                  <div className="text-left p-1 w-48 max-h-56 overflow-y-auto">
                    <div className="font-bold text-sm text-slate-800 border-b pb-1 mb-1">{p.name}</div>
                    
                    {(() => {
                      const boardingStudents = students.filter(st => (st.boardingLocation || st.address) === p.name);
                      const servingBusIds = new Set();
                      boardingStudents.forEach(st => {
                        if (st.assignedBusId) servingBusIds.add(st.assignedBusId);
                        if (st.assignedDepartureBusId) servingBusIds.add(st.assignedDepartureBusId);
                      });
                      const servingBuses = buses.filter(b => servingBusIds.has(b.id));
                      return (
                        <div className="mb-2 pb-1 border-b border-slate-100 text-xs">
                          <span className="font-bold text-slate-500 block mb-1">경유 호차:</span>
                          {servingBuses.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {servingBuses.map(b => (
                                <span key={b.id} className="px-1.5 py-0.5 rounded text-[11px] font-bold text-white shadow-xs" style={{ backgroundColor: b.color || '#3b82f6' }}>
                                  {b.name}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-slate-400 text-[11px]">배정 호차 없음</span>
                          )}
                        </div>
                      );
                    })()}

                    <div className="text-xs text-slate-600 mb-2">
                      <div className="font-bold text-slate-500 mb-1">
                        탑승원아 ({(() => {
                          const boardingStudents = students.filter(st => (st.boardingLocation || st.address) === p.name);
                          return boardingStudents.length;
                        })()}명)
                      </div>
                      {(() => {
                        const boardingStudents = students.filter(st => (st.boardingLocation || st.address) === p.name);
                        if (boardingStudents.length > 0) {
                          return (
                            <ul className="list-disc pl-4 space-y-0.5">
                              {boardingStudents.map(st => <li key={st.id}>{st.name}</li>)}
                            </ul>
                          );
                        } else {
                          return <span className="text-slate-400">없음</span>;
                        }
                      })()}
                    </div>
                    
                    {p.isDb && (
                      <div className="text-right border-t pt-1 mt-1">
                        <button onClick={() => handleDeletePickupPoint(p.id)} className="w-full py-1 bg-red-50 text-red-600 border border-red-200 text-xs font-bold rounded shadow-sm hover:bg-red-500 hover:text-white transition-colors">삭제</button>
                      </div>
                    )}
                  </div>
                </Popup>
              </Marker>
            );
          })})()}
          
          {/* Draw Convex Hull Polygon */}
          {(selectedBusId ? buses.filter(b => b.id === selectedBusId) : buses).map(bus => {
            const isEditingThis = isZoneEditingMode && editingZoneBusId === bus.id;
            const polygonPoints = isEditingThis ? editingPolygon : bus.polygon;
            
            const { totalRiders, regularStudents, oneTimeStudents, isFull, totalCount, capacity: busCapacity } = getBusRiderDetails(bus, students, operationMode, selectedDay);

            return (
            <Fragment key={bus.id}>
              {polygonPoints && polygonPoints.length > 0 ? (
                <>
                  <Polygon 
                    positions={polygonPoints} 
                    pathOptions={{ 
                      color: bus.color, 
                      fillColor: (isFull && legendVisibility.fullBus) ? `url(#stripe-pattern-${bus.id})` : bus.color, 
                      fillOpacity: (isFull && legendVisibility.fullBus) ? 0.95 : (isEditingThis ? 0.1 : 0.3),
                      weight: isEditingThis ? 3 : 2.5,
                      dashArray: isEditingThis ? '5, 10' : null
                    }} 
                  >
                    <Popup>
                      <div className="p-2.5 text-center min-w-[210px]">
                        <div className="font-extrabold text-sm" style={{ color: bus.color }}>{bus.name}</div>
                        <div className="text-xs text-slate-700 mt-1.5 font-bold">
                          총 탑승 인원: <span className="text-slate-900 font-black">{totalCount}명</span> / 정원 {busCapacity}명
                        </div>

                        {/* 정규 vs 1회 탑승자 분리 안내 */}
                        <div className="mt-2 grid grid-cols-2 gap-1.5 text-[11px]">
                          <div className="bg-blue-50/80 border border-blue-200 rounded-lg p-1.5 text-blue-900 font-bold">
                            <span className="block text-[10px] text-blue-600 font-medium">정규 탑승자</span>
                            <span className="text-xs font-black">{regularStudents.length}명</span>
                          </div>
                          <div className="bg-rose-50/80 border border-rose-200 rounded-lg p-1.5 text-rose-900 font-bold">
                            <span className="block text-[10px] text-rose-600 font-medium">당일 1회 탑승자</span>
                            <span className="text-xs font-black text-rose-600">{oneTimeStudents.length}명</span>
                          </div>
                        </div>

                        {isFull ? (
                          <div className="mt-2 p-2 bg-slate-100 border border-slate-300 rounded-xl text-slate-700 text-xs font-bold flex flex-col items-center justify-center gap-1 shadow-2xs">
                            <div className="flex items-center gap-1.5 text-[11px] font-black">
                              <span className="w-2 h-2 rounded-full bg-slate-400"></span>
                              <span>만석 구역</span>
                            </div>
                            <p className="text-[10px] text-slate-600 font-normal leading-tight">
                              25명 정원 도달 완료(정규 {regularStudents.length}명 + 1회 {oneTimeStudents.length}명). 만석 차량입니다.
                            </p>
                          </div>
                        ) : (
                          <div className="mt-1.5 text-[11px] text-emerald-600 font-bold">
                            잔여 좌석: {busCapacity - totalCount}석 여유
                          </div>
                        )}
                      </div>
                    </Popup>
                  </Polygon>
                  {isEditingThis && polygonPoints.map((pt, i) => {
                    const editIcon = L.divIcon({
                      className: 'edit-marker',
                      html: `<div style="background-color: white; width: 16px; height: 16px; border-radius: 50%; border: 4px solid ${bus.color}; box-shadow: 0 2px 4px rgba(0,0,0,0.3); cursor: move;"></div>`,
                      iconSize: [16, 16],
                      iconAnchor: [8, 8]
                    });
                    return (
                      <Marker 
                        key={`edit-pt-${i}`} 
                        position={pt} 
                        icon={editIcon}
                        draggable={true}
                        eventHandlers={{
                          dragend: (e) => handleDragEndPoint(i, e)
                        }}
                      >
                        <Popup>
                          <div className="text-center p-1">
                            <p className="text-xs text-slate-500 mb-2">이 꼭짓점을 지우시겠습니까?</p>
                            <button onClick={() => handleDeletePoint(i)} className="px-3 py-1 bg-red-500 text-white text-xs font-bold rounded shadow-sm hover:bg-red-600">삭제</button>
                          </div>
                        </Popup>
                      </Marker>
                    );
                  })}
                </>
              ) : (
                /* Fallback markers if polygon cannot be formed */
                !isEditingThis && bus.points && bus.points.map((pt, i) => {
                  const fallbackIcon = L.divIcon({
                    className: 'fallback-marker',
                    html: `<div style="background-color: ${bus.color}; width: 24px; height: 24px; border-radius: 50%; border: 3px solid white; box-shadow: 0 4px 6px rgba(0,0,0,0.4); display: flex; align-items: center; justify-content: center; color: white; font-size: 10px; font-weight: bold;">${bus.name.replace(/[^0-9]/g, '')}</div>`,
                    iconSize: [24, 24],
                    iconAnchor: [12, 12]
                  });
                  return (
                    <Marker key={i} position={pt} icon={fallbackIcon}>
                      <Popup><b style={{color: bus.color}}>{bus.name}</b><br/>구역(도형)을 생성하려면 최소 3개 이상의 다른 위치가 필요합니다.</Popup>
                    </Marker>
                  );
                })
              )}
            </Fragment>
          )})}

          {/* Draw New Students (동일 좌표 다중 탑승지는 1개 마커로 묶고 명단형 팝업 표시 · 요일/방향 슬롯 반영) */}
          {(() => {
            const visibleStudents = selectedBusId ? students.filter(s => {
              const bType = getStudentBoardingType(s);
              if (s.isNotRiding || bType === 'NONE' || s.isAbsence || s.boardStatus === 'ABSENT') {
                return false; // 결석 또는 미탑승 원아는 해당 호차 탑승자 명단 및 지도에서 제외
              }
              if (selectedDay !== 'ALL') {
                if (operationMode === 'ALL') {
                  const mSlot = resolveStudentSlot(s, 'MORNING', selectedDay);
                  const aSlot = resolveStudentSlot(s, 'AFTERNOON', selectedDay);
                  return (mSlot.isRiding && mSlot.busId === selectedBusId) || (aSlot.isRiding && aSlot.busId === selectedBusId);
                }
                const slot = resolveStudentSlot(s, operationMode, selectedDay);
                return slot.isRiding && slot.busId === selectedBusId;
              }
              if (operationMode === 'MORNING') {
                return s.assignedBusId === selectedBusId && bType !== 'AFTERNOON_ONLY';
              } else if (operationMode === 'AFTERNOON') {
                const depId = s.assignedDepartureBusId || s.assignedBusId;
                return depId === selectedBusId && bType !== 'MORNING_ONLY';
              }
              return s.assignedBusId === selectedBusId || s.assignedDepartureBusId === selectedBusId;
            }) : students;

            const ONE_TIME_COLOR = '#f43f5e'; // 핫핑크 (당일 1회)
            const NOT_RIDING_COLOR = '#94a3b8'; // 회색 (미탑승 학생)
            const EXTRA_BUS_COLOR = '#ea580c'; // 선명한 주황색 (증차 필요)
            const APPROVAL_PENDING_COLOR = '#f59e0b'; // 호박색 (결재 대기)

            // 1. 각 원아의 좌표 및 상태 계산 후 동일 좌표(소수점 5자리, ~1m) 단위로 그룹화
            const stopGroupMap = new Map();
            for (const st of visibleStudents) {
              const bType = getStudentBoardingType(st);
              if (operationMode === 'MORNING' && bType === 'AFTERNOON_ONLY') continue;
              if (operationMode === 'AFTERNOON' && bType === 'MORNING_ONLY') continue;

              const slot = resolveStudentSlot(st, operationMode, selectedDay);
              if (selectedDay !== 'ALL' && slot.isSlotOff) {
                continue; // 해당 요일·방향 미탑승 원아는 해당 요일 지도에서 제외
              }

              let displayLat = slot.lat;
              let displayLng = slot.lng;
              let displayBusId = slot.busId;

              const numDisplayLat = Number(displayLat);
              const numDisplayLng = Number(displayLng);
              if (!Number.isFinite(numDisplayLat) || !Number.isFinite(numDisplayLng) || (numDisplayLat === 0 && numDisplayLng === 0)) continue;
              displayLat = numDisplayLat;
              displayLng = numDisplayLng;

              const extraBusInfo = getStudentExtraBusInfo(st, buses, students, operationMode, selectedDay, academy, academyRadiusKm);
              const isOneTimeStudent = extraBusInfo.isOneTimeStudent;
              const isOutside6kmNotRiding = extraBusInfo.isOutside6kmNotRiding;
              const isPureNotRiding = extraBusInfo.isPureNotRiding;
              const isApprovalPending = extraBusInfo.isApprovalPending;
              const assignedBus = extraBusInfo.assignedBus;
              const isInsideAssignedZone = extraBusInfo.isInsideAssignedZone;
              const isOverCapacity = extraBusInfo.isOverCapacity;
              const isUnassigned = extraBusInfo.isUnassigned;
              const needsExtraBus = extraBusInfo.needsExtraBus;

              if (!legendVisibility.extraBus && needsExtraBus) continue;
              if (!legendVisibility.oneTime && isOneTimeStudent) continue;
              if (!legendVisibility.notRiding && isPureNotRiding) continue;
              if (!legendVisibility.unassigned && isUnassigned && !needsExtraBus && !isPureNotRiding && !isOneTimeStudent) continue;

              const stColor = isApprovalPending
                ? APPROVAL_PENDING_COLOR
                : needsExtraBus
                ? EXTRA_BUS_COLOR
                : isPureNotRiding
                ? NOT_RIDING_COLOR
                : isOneTimeStudent
                ? ONE_TIME_COLOR
                : displayBusId
                ? (assignedBus?.color || '#64748b')
                : '#64748b';

              const homonym = getHomonymInfo(st, students);
              const isHomonym = Boolean(homonym?.isHomonym);
              const isHighlighted = highlightedStudentId === st.id;
              const isNonRidingEntry = Boolean(
                isPureNotRiding ||
                st.isAbsence ||
                st.overrideType === 'ABSENCE' ||
                st.isPickup ||
                st.overrideType === 'PICKUP' ||
                st.overrideType === 'INDIVIDUAL_DISMISSAL'
              );

              const coordKey = `${displayLat.toFixed(5)},${displayLng.toFixed(5)}`;
              if (!stopGroupMap.has(coordKey)) {
                stopGroupMap.set(coordKey, {
                  key: coordKey,
                  lat: displayLat,
                  lng: displayLng,
                  items: [],
                });
              }
              stopGroupMap.get(coordKey).items.push({
                st,
                bType,
                displayLat,
                displayLng,
                displayBusId,
                extraBusInfo,
                isOneTimeStudent,
                isOutside6kmNotRiding,
                isPureNotRiding,
                isApprovalPending,
                assignedBus,
                isInsideAssignedZone,
                isOverCapacity,
                isUnassigned,
                needsExtraBus,
                stColor,
                homonym,
                isHomonym,
                isHighlighted,
                isNonRidingEntry,
              });
            }

            return Array.from(stopGroupMap.values()).map(group => {
              // 다중 원아 탑승지 (2명 이상): 명단형 팝업(탑승 원아 / 미탑승 원아 구분) 렌더링
              if (group.items.length >= 2) {
                const ridingItems = group.items
                  .filter(item => !item.isNonRidingEntry)
                  .sort((a, b) => {
                    const pA = a.isApprovalPending ? 0 : a.isOneTimeStudent ? 1 : a.needsExtraBus ? 2 : 3;
                    const pB = b.isApprovalPending ? 0 : b.isOneTimeStudent ? 1 : b.needsExtraBus ? 2 : 3;
                    if (pA !== pB) return pA - pB;
                    return (a.st.name || '').localeCompare(b.st.name || '', 'ko');
                  });
                const notRidingItems = group.items
                  .filter(item => item.isNonRidingEntry)
                  .sort((a, b) => (a.st.name || '').localeCompare(b.st.name || '', 'ko'));

                const pendingItem = group.items.find(i => i.isApprovalPending);
                const highlightedItem = group.items.find(i => i.isHighlighted);
                const extraBusItem = group.items.find(i => i.needsExtraBus);
                const oneTimeItem = group.items.find(i => i.isOneTimeStudent);
                const primaryRiding = ridingItems[0] || null;
                const primaryItem = highlightedItem || pendingItem || primaryRiding || group.items[0];
                const stopTitle =
                  (operationMode === 'AFTERNOON'
                    ? (primaryItem.st.dropoffLocation || primaryItem.st.boardingLocation)
                    : (primaryItem.st.boardingLocation || primaryItem.st.dropoffLocation)) ||
                  primaryItem.st.address ||
                  '공동 탑승지';
                const stopAddress = primaryItem.st.address || '';

                const markerBg = primaryRiding ? primaryRiding.stColor : NOT_RIDING_COLOR;
                const countBadgeText = ridingItems.length > 0 ? String(ridingItems.length) : String(group.items.length);

                const multiIcon = L.divIcon({
                  className: pendingItem
                    ? 'custom-student-marker-approval-pending'
                    : highlightedItem
                    ? 'custom-student-marker-highlighted'
                    : extraBusItem
                    ? 'custom-student-marker-extrabus'
                    : oneTimeItem
                    ? 'custom-student-marker-onetime'
                    : ridingItems.length > 0
                    ? 'custom-student-marker-multi'
                    : 'custom-student-marker-notriding',
                  html: pendingItem ? `
                    <div style="position: relative; display: flex; flex-direction: column; align-items: center; z-index: 1000;">
                      <div style="position: absolute; top: -30px; background: #d97706; color: white; padding: 2.5px 8px; border-radius: 9999px; font-size: 11px; font-weight: 900; white-space: nowrap; box-shadow: 0 4px 12px rgba(217,119,6,0.5); border: 2px solid #fde68a; animation: bounce 1s infinite;">
                        ★ ${formatStudentName(pendingItem.st, students)} 외 ${group.items.length - 1}명 (결재 대기)
                      </div>
                      <div style="position: absolute; width: 42px; height: 42px; border-radius: 50%; background: #f59e0b; opacity: 0.35; animation: ping 1.4s cubic-bezier(0, 0, 0.2, 1) infinite;"></div>
                      <div style="position: relative; background: #f59e0b; width: 28px; height: 28px; border-radius: 50%; border: 3px solid white; box-shadow: 0 4px 14px rgba(245,158,11,0.8); display: flex; align-items: center; justify-content: center; color: white; font-size: 10px; font-weight: 900;">
                        ${group.items.length}명
                      </div>
                    </div>
                  ` : highlightedItem ? `
                    <div style="position: relative; display: flex; flex-direction: column; align-items: center; z-index: 1000;">
                      <div style="position: absolute; top: -30px; background: #312e81; color: white; padding: 2.5px 8px; border-radius: 9999px; font-size: 11px; font-weight: 900; white-space: nowrap; box-shadow: 0 4px 12px rgba(49,46,129,0.5); border: 2px solid #818cf8; animation: bounce 1s infinite;">
                        ★ ${formatStudentName(highlightedItem.st, students)} 탑승지 (${group.items.length}명)
                      </div>
                      <div style="position: absolute; width: 42px; height: 42px; border-radius: 50%; background: #4f46e5; opacity: 0.35; animation: ping 1.4s cubic-bezier(0, 0, 0.2, 1) infinite;"></div>
                      <div style="position: relative; background: #4f46e5; width: 26px; height: 26px; border-radius: 50%; border: 3px solid white; box-shadow: 0 4px 14px rgba(79,70,229,0.8); display: flex; align-items: center; justify-content: center; color: white; font-size: 11px; font-weight: 900;">
                        ${countBadgeText}
                      </div>
                    </div>
                  ` : extraBusItem ? `
                    <div style="position: relative; width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;">
                      <span style="position: absolute; inset: -3px; border-radius: 50%; background: #ea580c; opacity: 0.4; animation: ping 1.5s cubic-bezier(0, 0, 0.2, 1) infinite;"></span>
                      <div style="position: relative; background: #ea580c; width: 22px; height: 22px; border-radius: 50%; border: 2.5px solid white; box-shadow: 0 3px 10px rgba(234,88,12,0.8); display: flex; align-items: center; justify-content: center; color: white; font-size: 12px; font-weight: 900; line-height: 1;">
                        !
                      </div>
                    </div>
                  ` : oneTimeItem ? `
                    <div style="position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; z-index: 900;">
                      <div style="position: absolute; top: -18px; background: #e11d48; color: white; padding: 1.5px 6px; border-radius: 6px; font-size: 10px; font-weight: 900; white-space: nowrap; box-shadow: 0 2px 6px rgba(225,29,72,0.5); border: 1px solid #fecdd3;">
                        ★ 일일 탑승지 (${group.items.length}명)
                      </div>
                      <div style="position: relative; width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;">
                        <span style="position: absolute; inset: -2px; border-radius: 50%; background: #e11d48; opacity: 0.45; animation: ping 1.8s cubic-bezier(0, 0, 0.2, 1) infinite;"></span>
                        <div style="position: relative; background: linear-gradient(135deg, #e11d48, #be123c); width: 22px; height: 22px; border-radius: 50%; border: 2.5px solid #fde047; box-shadow: 0 3px 8px rgba(225,29,72,0.7); display: flex; align-items: center; justify-content: center; color: #fde047; font-size: 11px; font-weight: 900; line-height: 1;">
                          ${countBadgeText}
                        </div>
                      </div>
                    </div>
                  ` : `
                    <div style="background-color: ${markerBg}; width: 22px; height: 22px; border-radius: 50%; border: 2.5px solid white; box-shadow: 0 2px 6px rgba(0,0,0,0.45); display: flex; align-items: center; justify-content: center; color: white; font-size: 10px; font-weight: 900; line-height: 1;" title="${stopTitle} (탑승 ${ridingItems.length}명 / 미탑승 ${notRidingItems.length}명)">
                      ${countBadgeText}
                    </div>
                  `,
                  iconSize: (pendingItem || highlightedItem) ? [44, 44] : (extraBusItem || oneTimeItem) ? [26, 26] : [22, 22],
                  iconAnchor: (pendingItem || highlightedItem) ? [22, 22] : (extraBusItem || oneTimeItem) ? [13, 13] : [11, 11],
                });

                const getNonRidingReasonLabel = (item) => {
                  if (item.st.isAbsence || item.st.overrideType === 'ABSENCE') return '결석';
                  if (item.st.isPickup || item.st.overrideType === 'PICKUP') return '직접 픽업';
                  if (item.st.overrideType === 'INDIVIDUAL_DISMISSAL') return '개별 하원';
                  if (item.isOutside6kmNotRiding) return '구역 외 미배정';
                  return '미탑승';
                };

                const getRidingSubBadge = (item) => {
                  if (item.isApprovalPending) return { text: '결재 대기', cls: 'bg-amber-100 text-amber-800 border-amber-300' };
                  if (item.isOneTimeStudent) return { text: '당일 1회', cls: 'bg-rose-100 text-rose-700 border-rose-300' };
                  if (item.needsExtraBus) return { text: '증차 필요', cls: 'bg-orange-100 text-orange-700 border-orange-300' };
                  if (item.bType === 'MORNING_ONLY') return { text: '등원만', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
                  if (item.bType === 'AFTERNOON_ONLY') return { text: '하원만', cls: 'bg-indigo-50 text-indigo-800 border-indigo-200' };
                  return { text: '등·하원', cls: 'bg-blue-50 text-blue-700 border-blue-200' };
                };

                return (
                  <Marker key={`stop-group-${group.key}`} position={[group.lat, group.lng]} icon={multiIcon}>
                    <Popup className="student-popup">
                      <div className="min-w-[260px] max-w-[300px]">
                        {/* 정류장 헤더 */}
                        <div className="pb-2 mb-2 border-b border-slate-200">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-sm font-black text-slate-900 leading-snug break-keep">
                                {stopTitle}
                              </div>
                              {stopAddress && stopAddress !== stopTitle && (
                                <div className="text-[11px] text-slate-500 mt-0.5 truncate" title={stopAddress}>
                                  {stopAddress}
                                </div>
                              )}
                            </div>
                            <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200 shrink-0">
                              총 {group.items.length}명
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 mt-1.5 text-[11px] font-bold">
                            <span className="px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 border border-blue-200">
                              탑승 {ridingItems.length}명
                            </span>
                            {notRidingItems.length > 0 && (
                              <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-200">
                                미탑승 {notRidingItems.length}명
                              </span>
                            )}
                          </div>
                        </div>

                        {/* 명단 스크롤 영역 */}
                        <div className="max-h-64 overflow-y-auto space-y-2.5 pr-0.5">
                          {/* 1. 탑승 원아 명단 */}
                          <div>
                            <div className="flex items-center justify-between mb-1">
                              <span className="text-[11px] font-black text-blue-800 flex items-center gap-1.5">
                                <span className="w-2 h-2 rounded-full bg-blue-600"></span>
                                탑승 원아 명단 ({ridingItems.length}명)
                              </span>
                            </div>
                            {ridingItems.length === 0 ? (
                              <div className="text-[11px] text-slate-400 bg-slate-50 border border-dashed border-slate-200 rounded-lg py-2 px-2.5 text-center">
                                현재 탑승 원아가 없습니다.
                              </div>
                            ) : (
                              <div className="space-y-1">
                                {ridingItems.map(item => {
                                  const busLabel = item.assignedBus?.name || (item.displayBusId ? `${item.displayBusId}호차` : '미배정');
                                  const subBadge = getRidingSubBadge(item);
                                  const clsName = item.st.className || item.st.raw?.['반명'] || '';
                                  return (
                                    <div
                                      key={item.st.id}
                                      className={`flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border text-xs ${
                                        item.isHighlighted
                                          ? 'bg-indigo-50 border-indigo-300'
                                          : item.isHomonym
                                          ? 'bg-amber-50/70 border-amber-300'
                                          : 'bg-white border-slate-200'
                                      }`}
                                    >
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <span
                                          className="w-2.5 h-2.5 rounded-full shrink-0"
                                          style={{ backgroundColor: item.stColor }}
                                        ></span>
                                        <div className="min-w-0">
                                          <div className="flex items-center gap-1 flex-wrap">
                                            <span className="font-extrabold text-slate-900">
                                              {item.isHomonym ? item.homonym.baseName : item.st.name}
                                              {item.isHomonym && item.homonym.phoneLast4 && (
                                                <span className="ml-0.5 text-[11px] font-bold text-amber-700">({item.homonym.phoneLast4})</span>
                                              )}
                                            </span>
                                            {clsName && (
                                              <span className="text-[10px] text-slate-500 font-semibold">{clsName}</span>
                                            )}
                                          </div>
                                        </div>
                                      </div>
                                      <div className="flex items-center gap-1 shrink-0">
                                        <span
                                          className="text-[10px] font-black px-1.5 py-0.5 rounded text-white"
                                          style={{ backgroundColor: item.assignedBus?.color || '#64748b' }}
                                        >
                                          {busLabel}
                                        </span>
                                        <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${subBadge.cls}`}>
                                          {subBadge.text}
                                        </span>
                                        {item.isApprovalPending && (
                                          <button
                                            type="button"
                                            onClick={(e) => { e.stopPropagation(); handleApproveStudent(item.st.id); }}
                                            className="px-1.5 py-0.5 bg-amber-600 hover:bg-amber-700 text-white rounded text-[10px] font-black cursor-pointer"
                                          >
                                            승인
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>

                          {/* 2. 같은 지점 미탑승 / 제외 원아 명단 */}
                          {notRidingItems.length > 0 && (
                            <div className="pt-2 border-t border-slate-200">
                              <div className="flex items-center justify-between mb-1">
                                <span className="text-[11px] font-black text-slate-600 flex items-center gap-1.5">
                                  <span className="w-2 h-2 rounded-full bg-slate-400"></span>
                                  같은 지점 미탑승 원아 ({notRidingItems.length}명)
                                </span>
                              </div>
                              <div className="space-y-1">
                                {notRidingItems.map(item => {
                                  const clsName = item.st.className || item.st.raw?.['반명'] || '';
                                  const reasonLabel = getNonRidingReasonLabel(item);
                                  return (
                                    <div
                                      key={item.st.id}
                                      className={`flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border text-xs ${
                                        item.isHighlighted
                                          ? 'bg-indigo-50 border-indigo-300'
                                          : 'bg-slate-50 border-slate-200'
                                      }`}
                                    >
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <span className="w-2 h-2 rounded-full bg-slate-400 shrink-0"></span>
                                        <span className="font-bold text-slate-600 truncate">
                                          {item.isHomonym ? item.homonym.baseName : item.st.name}
                                          {item.isHomonym && item.homonym.phoneLast4 && (
                                            <span className="ml-0.5 text-[11px] font-bold text-amber-700">({item.homonym.phoneLast4})</span>
                                          )}
                                        </span>
                                        {clsName && (
                                          <span className="text-[10px] text-slate-400 font-semibold shrink-0">{clsName}</span>
                                        )}
                                      </div>
                                      <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border shrink-0 ${
                                        reasonLabel === '결석'
                                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                                          : 'bg-slate-200/70 text-slate-600 border-slate-300'
                                      }`}>
                                        {reasonLabel}
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </Popup>
                  </Marker>
                );
              }

              // 단일 원아 탑승지 (1명): 기존 상세 팝업 그대로 유지
              const {
                st,
                bType,
                displayLat,
                displayLng,
                displayBusId,
                extraBusInfo,
                isOneTimeStudent,
                isOutside6kmNotRiding,
                isPureNotRiding,
                isApprovalPending,
                assignedBus,
                needsExtraBus,
                stColor,
                homonym,
                isHomonym,
                isHighlighted,
              } = group.items[0];
              const sixKmCheck = checkSixKmRule({ lat: displayLat, lng: displayLng }, buses, academy, academyRadiusKm);
              const studentIcon = L.divIcon({
              className: isApprovalPending
                ? 'custom-student-marker-approval-pending'
                : isHighlighted 
                ? 'custom-student-marker-highlighted' 
                : needsExtraBus
                ? 'custom-student-marker-extrabus'
                : isPureNotRiding
                ? 'custom-student-marker-notriding'
                : isOneTimeStudent 
                ? 'custom-student-marker-onetime' 
                : 'custom-student-marker',
              html: isApprovalPending ? `
                <div style="position: relative; display: flex; flex-direction: column; align-items: center; z-index: 1000;">
                  <div style="position: absolute; top: -30px; background: #d97706; color: white; padding: 2.5px 8px; border-radius: 9999px; font-size: 11px; font-weight: 900; white-space: nowrap; box-shadow: 0 4px 12px rgba(217,119,6,0.5); border: 2px solid #fde68a; animation: bounce 1s infinite;">
                    ★ ${formatStudentName(st, students)} (일일 결재 대기)
                  </div>
                  <div style="position: absolute; width: 42px; height: 42px; border-radius: 50%; background: #f59e0b; opacity: 0.35; animation: ping 1.4s cubic-bezier(0, 0, 0.2, 1) infinite;"></div>
                  <div style="position: relative; background: #f59e0b; width: 28px; height: 28px; border-radius: 50%; border: 3px solid white; box-shadow: 0 4px 14px rgba(245,158,11,0.8); display: flex; align-items: center; justify-content: center; color: white; font-size: 10px; font-weight: 900;">
                    일일
                  </div>
                </div>
              ` : isHighlighted ? `
                <div style="position: relative; display: flex; flex-direction: column; align-items: center; z-index: 1000;">
                  <div style="position: absolute; top: -30px; background: #312e81; color: white; padding: 2.5px 8px; border-radius: 9999px; font-size: 11px; font-weight: 900; white-space: nowrap; box-shadow: 0 4px 12px rgba(49,46,129,0.5); border: 2px solid #818cf8; animation: bounce 1s infinite;">
                    ★ ${formatStudentName(st, students)} 탑승지
                  </div>
                  <div style="position: absolute; width: 42px; height: 42px; border-radius: 50%; background: #4f46e5; opacity: 0.35; animation: ping 1.4s cubic-bezier(0, 0, 0.2, 1) infinite;"></div>
                  <div style="position: relative; background: #4f46e5; width: 26px; height: 26px; border-radius: 50%; border: 3px solid white; box-shadow: 0 4px 14px rgba(79,70,229,0.8); display: flex; align-items: center; justify-content: center; color: white; font-size: 11px; font-weight: 900;">
                    선택
                  </div>
                </div>
              ` : needsExtraBus ? `
                <div style="position: relative; width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;">
                  <span style="position: absolute; inset: -3px; border-radius: 50%; background: #ea580c; opacity: 0.4; animation: ping 1.5s cubic-bezier(0, 0, 0.2, 1) infinite;"></span>
                  <div style="position: relative; background: #ea580c; width: 22px; height: 22px; border-radius: 50%; border: 2.5px solid white; box-shadow: 0 3px 10px rgba(234,88,12,0.8); display: flex; align-items: center; justify-content: center; color: white; font-size: 13px; font-weight: 900; line-height: 1;">
                    !
                  </div>
                </div>
              ` : isPureNotRiding ? `
                <div style="background-color: ${NOT_RIDING_COLOR}; width: 14px; height: 14px; border-radius: 50%; border: 2px solid white; box-shadow: 0 2px 4px rgba(0,0,0,0.35);" title="${isOutside6kmNotRiding ? '구역 외 미배정 원아' : '미탑승 원아'}"></div>
              ` : isOneTimeStudent ? `
                <div style="position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; z-index: 900;">
                  <div style="position: absolute; top: -18px; background: #e11d48; color: white; padding: 1.5px 6px; border-radius: 6px; font-size: 10px; font-weight: 900; white-space: nowrap; box-shadow: 0 2px 6px rgba(225,29,72,0.5); border: 1px solid #fecdd3;">
                    ★ 일일 탑승지
                  </div>
                  <div style="position: relative; width: 26px; height: 26px; display: flex; align-items: center; justify-content: center;">
                    <span style="position: absolute; inset: -2px; border-radius: 50%; background: #e11d48; opacity: 0.45; animation: ping 1.8s cubic-bezier(0, 0, 0.2, 1) infinite;"></span>
                    <div style="position: relative; background: linear-gradient(135deg, #e11d48, #be123c); width: 22px; height: 22px; border-radius: 50%; border: 2.5px solid #fde047; box-shadow: 0 3px 8px rgba(225,29,72,0.7); display: flex; align-items: center; justify-content: center; color: #fde047; font-size: 11px; font-weight: 900; line-height: 1;">
                      ★
                    </div>
                  </div>
                </div>
              ` : `
                <div style="background-color: ${stColor}; width: 14px; height: 14px; border-radius: 50%; border: 2px solid white; box-shadow: 0 2px 4px rgba(0,0,0,0.4);" title="${isHomonym ? `[동명이인: ${homonym.label}] ${formatStudentName(st, students)}` : st.name}"></div>
              `,
              iconSize: (isApprovalPending || isHighlighted) ? [44, 44] : needsExtraBus ? [26, 26] : isOneTimeStudent ? [24, 24] : [14, 14],
              iconAnchor: (isApprovalPending || isHighlighted) ? [22, 22] : needsExtraBus ? [13, 13] : isOneTimeStudent ? [12, 12] : [7, 7]
            });
            return (
              <Marker key={st.id} position={[displayLat, displayLng]} icon={studentIcon}>
                <Popup className="student-popup">
                {isHomonym && (
                  <div className="bg-amber-50 border-2 border-amber-400 p-2.5 rounded-xl mb-2 text-amber-950 shadow-2xs">
                    <div className="flex items-center gap-1.5 font-black text-xs text-amber-900">
                      <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span>
                      <span>[동명이인 식별] {homonym.label}</span>
                    </div>
                    {homonym.subLabel && (
                      <div className="text-[11px] font-bold text-amber-800 mt-1 pl-3.5">
                        {homonym.subLabel}
                      </div>
                    )}
                  </div>
                )}
                <div className="font-bold text-lg mb-1 flex items-center justify-between">
                  <span>
                    {isHomonym ? homonym.baseName : st.name}
                    {isHomonym && homonym.phoneLast4 && (
                      <span className="ml-1 text-sm font-bold text-amber-700">({homonym.phoneLast4})</span>
                    )}{' '}
                    <span className="text-sm font-normal text-slate-500">{st.raw?.['성별']} / {st.raw?.['연령'] || st.raw?.['학년'] || ''}</span>
                  </span>
                  {isApprovalPending ? (
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 border border-amber-300">
                      결재 승인 대기
                    </span>
                  ) : needsExtraBus ? (
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-orange-100 text-orange-700 border border-orange-300" title={extraBusInfo?.reason || '증차 필요'}>
                      증차 필요{extraBusInfo?.reason ? ` (${extraBusInfo.reason})` : ''}
                    </span>
                  ) : isOutside6kmNotRiding ? (
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-300">
                      구역 외 미배정
                    </span>
                  ) : isPureNotRiding ? (
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-300">
                      미탑승
                    </span>
                  ) : isOneTimeStudent ? (
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 border border-rose-300">
                      당일 1회 탑승
                    </span>
                  ) : (st.isAbsence || st.overrideType === 'ABSENCE') ? (
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-300">
                      결석
                    </span>
                  ) : (st.isLateness || st.overrideType === 'LATENESS') ? (
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300">
                      등원 지각
                    </span>
                  ) : (st.isPickup || st.overrideType === 'PICKUP') ? (
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 border border-blue-300">
                      직접 픽업
                    </span>
                  ) : st.overrideType === 'INDIVIDUAL_DISMISSAL' ? (
                    <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-purple-100 text-purple-800 border border-purple-300">
                      개별 하원
                    </span>
                  ) : null}
                </div>
                <div className="text-sm text-slate-700 mb-2">{st.raw?.['유치원명'] || st.raw?.['학교명']} {st.raw?.['반명'] ? `(${st.raw?.['반명']})` : ''} {st.raw?.['하원구분'] ? `[${st.raw?.['하원구분']}]` : ''}</div>

                {isApprovalPending && (
                  <div className="bg-amber-50 text-amber-900 border border-amber-300 text-xs font-bold p-2.5 rounded-xl mb-2 flex items-center justify-between shadow-2xs">
                    <div className="flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span>
                      <span>[결재 승인 대기] 학부모 통학/결제 신청 검토 중</span>
                    </div>
                    <button 
                      onClick={(e) => { e.stopPropagation(); handleApproveStudent(st.id); }}
                      className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded text-[11px] font-black transition cursor-pointer"
                    >
                      승인
                    </button>
                  </div>
                )}
                
                {needsExtraBus && !isApprovalPending && (
                  <div className="bg-amber-50 text-amber-950 border border-amber-300 text-xs font-bold p-2.5 rounded-xl mb-2 flex items-start gap-2 shadow-2xs">
                    <span className="w-4 h-4 rounded-full bg-amber-500 text-white flex items-center justify-center text-[10px] font-black shrink-0 mt-0.5">!</span>
                    <div>
                      <div className="font-black text-amber-950">주변 5KM내에 다른 배차 차량이 없어 증차가 필요합니다</div>
                      <div className="text-[11px] text-amber-700 font-medium mt-0.5">
                        (근처 차량 25명 정원 초과 또는 반경 5KM 이내 대체 노선 부재)
                      </div>
                    </div>
                  </div>
                )}

                {isOutside6kmNotRiding && (
                  <div className="bg-slate-100 text-slate-700 border border-slate-300 text-xs font-bold p-2 rounded-lg mb-2 flex items-center justify-center gap-1.5 shadow-2xs">
                    <span className="w-2 h-2 rounded-full bg-slate-400"></span>
                    <span>[구역 외 미배정] 학원 반경 {academyRadiusKm}km 초과 (수동 구역 확장 대기, {sixKmCheck.distKm.toFixed(1)}km)</span>
                  </div>
                )}

                {isPureNotRiding && !isOutside6kmNotRiding && (
                  <div className="bg-slate-100 text-slate-700 border border-slate-200 text-xs font-bold p-2 rounded-lg mb-2 flex items-center justify-center gap-1.5 shadow-2xs">
                    <span className="w-2 h-2 rounded-full bg-slate-400"></span>
                    <span>[셔틀 미탑승] 도보 또는 자가 등하원 원아</span>
                  </div>
                )}

                {(isOneTimeStudent || isApprovalPending || st.isOneTimeRide || st.dailyBoardingLocation) && (
                  <div className="bg-amber-50 text-amber-950 border-2 border-amber-400 text-xs font-bold p-2.5 rounded-xl mb-2 shadow-2xs">
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <div className="flex items-center gap-1.5 font-black text-amber-900">
                        <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span>
                        <span>[일일 통학 정보] {isApprovalPending ? '결재 승인 대기' : '당일 탑승 확정'}</span>
                      </div>
                      <button
                        type="button"
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (!window.confirm(`[${st.name}] 원아의 일일 탑승 신청 및 배정을 취소하시겠습니까?\n취소 시 미탑승/원래 상태로 즉시 복원됩니다.`)) return;
                          try {
                            const token = localStorage.getItem('takeme_token') || localStorage.getItem('token') || '';
                            const res = await fetch(`${API_BASE_URL}/approval/cancel-today-boarding`, {
                              method: 'POST',
                              headers: {
                                'Content-Type': 'application/json',
                                'Authorization': token ? `Bearer ${token}` : '',
                                'x-academy-id': String(selectedAcademyId || ''),
                              },
                              body: JSON.stringify({ studentId: st.id, requestId: st.approvalRequestId || st.requestId }),
                            });
                            const data = await res.json();
                            if (res.ok && data.success) {
                              alert(`[${st.name}] 원아의 일일 탑승이 성공적으로 취소되었습니다.`);
                              setHighlightedStudentId(null);
                              setHighlightedStudentLocation(null);
                              loadInitialState();
                            } else {
                              alert(data.message || '일일 탑승 취소에 실패했습니다.');
                            }
                          } catch (err) {
                            console.error(err);
                            alert('일일 탑승 취소 처리 중 오류가 발생했습니다.');
                          }
                        }}
                        className="px-2 py-0.5 bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold rounded-lg shadow-2xs transition-colors flex items-center gap-1 shrink-0"
                        title="일일 탑승을 취소하고 미탑승 상태로 되돌립니다"
                      >
                        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M6 18L18 6M6 6l12 12" />
                        </svg>
                        일일 탑승 취소
                      </button>
                    </div>
                    <div className="text-slate-800">
                      <b>일일 탑승지:</b> <span className="text-blue-700 font-extrabold">{st.dailyBoardingLocation || st.boardingLocation || st.newAddress || st.address || '유치원/원내'}</span>
                    </div>
                    <div className="text-slate-800 mt-1">
                      <b>일일 하차지:</b> <span className="text-emerald-700 font-extrabold">{st.dailyDropoffLocation || st.dropoffLocation || (operationMode === 'AFTERNOON' ? (st.dailyBoardingLocation || st.boardingLocation) : '유치원/원내')}</span>
                    </div>
                    {displayBusId && (
                      <div className="text-amber-800 text-[11px] font-semibold mt-1">
                        <b>배정 차량:</b> {buses.find(b => b.id === displayBusId)?.name || `${displayBusId}호차`}
                      </div>
                    )}
                  </div>
                )}

                {(st.isAbsence || st.overrideType === 'ABSENCE') && (
                  <div className="bg-rose-50 text-rose-800 border border-rose-200 text-xs font-black p-2 rounded-lg mb-2 flex items-center justify-center gap-1.5 shadow-2xs">
                    <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse"></span>
                    <span>[결석] 원아 결석 신청 완료 {st.overrideReason ? `(${st.overrideReason})` : ''}</span>
                  </div>
                )}

                {(st.isLateness || st.overrideType === 'LATENESS') && (
                  <div className="bg-amber-50 text-amber-800 border border-amber-200 text-xs font-black p-2 rounded-lg mb-2 flex items-center justify-center gap-1.5 shadow-2xs">
                    <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse"></span>
                    <span>[등원 지각] 병원/개인 사유 개별 등원 {st.overrideReason ? `(${st.overrideReason})` : ''}</span>
                  </div>
                )}

                {(st.isPickup || st.overrideType === 'PICKUP') && (
                  <div className="bg-blue-50 text-blue-800 border border-blue-200 text-xs font-black p-2 rounded-lg mb-2 flex items-center justify-center gap-1.5 shadow-2xs">
                    <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse"></span>
                    <span>[직접 픽업] 보호자 직접 하원 픽업 (셔틀 미탑승) {st.overrideReason ? `(${st.overrideReason})` : ''}</span>
                  </div>
                )}

                {(st.overrideType === 'INDIVIDUAL_DISMISSAL') && (
                  <div className="bg-purple-50 text-purple-800 border border-purple-200 text-xs font-black p-2 rounded-lg mb-2 flex items-center justify-center gap-1.5 shadow-2xs">
                    <span className="w-2 h-2 rounded-full bg-purple-500 animate-pulse"></span>
                    <span>[개별 하원/연장보육] 셔틀 미탑승 {st.overrideReason ? `(${st.overrideReason})` : ''}</span>
                  </div>
                )}

                <div className="bg-slate-50 p-2 rounded border border-slate-100 text-xs mb-2">
                  <div className="mb-1"><b>주소:</b> {st.address}</div>
                  {(() => {
                    const slotInfo = extraBusInfo.slot || resolveStudentSlot(st, operationMode, selectedDay);
                    const curLoc = slotInfo.stopName;
                    const curTime = slotInfo.time;
                    const dayLabels = { MON: '월', TUE: '화', WED: '수', THU: '목', FRI: '금' };
                    return (
                      <>
                        {curLoc ? (
                          <div className="mb-1 text-blue-600 font-bold">
                            <b>{selectedDay !== 'ALL' ? `${dayLabels[selectedDay] || ''} ` : ''}{operationMode === 'AFTERNOON' ? '하차지:' : '탑승지:'}</b> {curLoc} {curTime ? `(${curTime})` : ''}
                          </div>
                        ) : null}
                        {slotInfo.hasVaryingSchedule && (
                          <div className="mb-1 text-[11px] bg-indigo-50 text-indigo-700 border border-indigo-200 rounded px-1.5 py-1">
                            <div className="font-bold mb-0.5">요일별 상이 일정 (상단 요일 필터로 위치 확인):</div>
                            <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[10px]">
                              {['MON', 'TUE', 'WED', 'THU', 'FRI'].map(dk => {
                                const ds = resolveStudentSlot(st, operationMode === 'AFTERNOON' ? 'AFTERNOON' : 'MORNING', dk);
                                const bName = ds.busId ? (buses.find(b => b.id === ds.busId)?.name || '') : '';
                                return (
                                  <span key={dk} className={ds.isSlotOff ? 'text-slate-400 line-through' : 'text-indigo-800'}>
                                    {dayLabels[dk]}: {ds.isSlotOff ? '미탑승' : `${ds.stopName || '기본'}${bName ? `(${bName})` : ''}`}
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </>
                    );
                  })()}
                  <div className="mb-1">
                    <b>탑승구분:</b> {bType === 'MORNING_ONLY' ? '등원만 탑승' : bType === 'AFTERNOON_ONLY' ? '하원만 탑승' : bType === 'NONE' ? '차량 미탑승' : '등·하원 모두 탑승'}
                  </div>
                  <div className="mb-1"><b>학부모:</b> {st.raw?.['보호자 성함']} ({maskPhoneNumber(st.raw?.['보호자연락처'])})</div>
                  <div><b>담임:</b> {formatTeacherName(st.raw?.['담임명'])}</div>
                </div>
                
                <div className="text-sm font-bold text-center p-2 rounded border mb-2" style={{ 
                  backgroundColor: isApprovalPending ? '#fef3c7' : needsExtraBus ? '#fff7ed' : isPureNotRiding ? '#f1f5f9' : isOneTimeStudent ? '#fff1f2' : (stColor + '20'), 
                  color: isApprovalPending ? '#92400e' : needsExtraBus ? '#c2410c' : isPureNotRiding ? '#475569' : isOneTimeStudent ? '#e11d48' : stColor,
                  borderColor: isApprovalPending ? '#fde68a' : needsExtraBus ? '#fdba74' : isPureNotRiding ? '#cbd5e1' : isOneTimeStudent ? '#fecdd3' : 'transparent'
                }}>
                  {isApprovalPending
                    ? '결재 승인 대기 중'
                    : needsExtraBus
                    ? '증차 필요 (주변 5KM 내 다른 배차 차량 없음)'
                    : isOutside6kmNotRiding
                    ? `구역 외 미배정 (학원 기준 ${sixKmCheck.distKm.toFixed(1)}km, ${academyRadiusKm}km 초과 · 수동 구역 확장 시 자동 배정)`
                    : isPureNotRiding
                    ? '셔틀 미탑승 (도보/자차)'
                    : isOneTimeStudent 
                    ? `당일 임시 탑승: ${displayBusId ? buses.find(b=>b.id===displayBusId)?.name : '임시 셔틀'} (1일)`
                    : (displayBusId ? `배차: ${buses.find(b=>b.id===displayBusId)?.name}` : '배차 없음 (구역 밖)')
                  }
                </div>
              </Popup>
            </Marker>
            );
          });
          })()}

          {/* Draw Real-Time Bus Locations */}
          {Object.entries(busLocations).map(([vid, loc]) => {
            const bus = buses.find(b => b.id.toString() === vid.toString());
            if (!bus || (selectedBusId && bus.id !== selectedBusId)) return null;
            if (operatingBuses[bus.id] === false) return null; // Immediately remove if stopped!
            const bLat = Number(loc?.lat);
            const bLng = Number(loc?.lng);
            if (!Number.isFinite(bLat) || !Number.isFinite(bLng) || (bLat === 0 && bLng === 0)) return null;
            const busIcon = L.divIcon({
              className: 'custom-bus-marker',
              html: `<div style="position: relative; display: flex; align-items: center; justify-content: center;">
                <div style="background-color: ${bus.color || '#ef4444'}; font-size: 16px; width: 34px; height: 34px; display: flex; align-items: center; justify-content: center; border-radius: 50%; border: 3px solid white; box-shadow: 0 4px 12px rgba(0,0,0,0.4);">🚌</div>
                <div style="position: absolute; top: -10px; right: -12px; background: #10b981; color: white; font-size: 9px; font-weight: 800; padding: 1px 5px; border-radius: 9999px; border: 1.5px solid white; box-shadow: 0 2px 4px rgba(0,0,0,0.25); white-space: nowrap;">● LIVE</div>
              </div>`,
              iconSize: [34, 34],
              iconAnchor: [17, 17]
            });
            return (
              <Marker key={`realtime-bus-${vid}`} position={[bLat, bLng]} icon={busIcon}>
                <Popup className="font-bold">
                  <div className="text-center p-1">
                    <div className="font-extrabold text-blue-800 text-sm">{bus.name}</div>
                    <div className="text-xs text-emerald-600 font-bold mt-1">실시간 운행 중</div>
                    <div className="text-[10px] text-slate-400 mt-0.5">{new Date(loc.timestamp).toLocaleTimeString()} 수신</div>
                  </div>
                </Popup>
              </Marker>
            );
          })}

          {/* If operating but no GPS points yet, show starting indicator */}
          {buses.map(bus => {
            if (!operatingBuses[bus.id] || busLocations[bus.id]) return null;
            if (selectedBusId && bus.id !== selectedBusId) return null;
            const initialPt = (bus.points && bus.points[0]) || (academy && Number.isFinite(Number(academy.lat)) && Number.isFinite(Number(academy.lng)) ? [Number(academy.lat), Number(academy.lng)] : null);
            if (!initialPt) return null;
            const initLat = Number(Array.isArray(initialPt) ? initialPt[0] : initialPt?.lat);
            const initLng = Number(Array.isArray(initialPt) ? initialPt[1] : initialPt?.lng);
            if (!Number.isFinite(initLat) || !Number.isFinite(initLng) || (initLat === 0 && initLng === 0)) return null;
            const startingIcon = L.divIcon({
              className: 'custom-bus-marker-starting',
              html: `<div style="position: relative; display: flex; align-items: center; justify-content: center;">
                <div style="background-color: ${bus.color || '#3b82f6'}; font-size: 15px; width: 32px; height: 32px; display: flex; align-items: center; justify-content: center; border-radius: 50%; border: 2.5px dashed white; box-shadow: 0 4px 10px rgba(0,0,0,0.3);">🚌</div>
                <div style="position: absolute; top: -8px; right: -10px; background: #f59e0b; color: white; font-size: 9px; font-weight: 800; padding: 1px 5px; border-radius: 9999px; border: 1.5px solid white; white-space: nowrap;">운행시작</div>
              </div>`,
              iconSize: [32, 32],
              iconAnchor: [16, 16]
            });
            return (
              <Marker key={`starting-bus-${bus.id}`} position={[initLat, initLng]} icon={startingIcon}>
                <Popup className="font-bold">
                  <div className="text-center p-1">
                    <div className="font-extrabold text-blue-800 text-sm">{bus.name}</div>
                    <div className="text-xs text-amber-600 font-bold mt-1">운행 시작됨 (GPS 위치 수신 대기 중)</div>
                  </div>
                </Popup>
              </Marker>
            );
          })}
        </MapContainer>

        {/* Floating Map Legend (지도 고대비 범례 안내 - 우측 하단 배치로 구역 수정 툴과의 겹침 완벽 방지) */}
        {(activeTab === 'status' || activeTab === 'buses') && (
        <div className="absolute bottom-6 right-6 z-[1000] bg-white/95 backdrop-blur-md rounded-2xl shadow-xl border border-slate-200 transition-all pointer-events-auto">
          {isLegendCollapsed ? (
            <button
              type="button"
              onClick={() => setIsLegendCollapsed(false)}
              className="flex items-center gap-2 px-3 py-2 text-xs font-black text-slate-700 hover:text-blue-600 cursor-pointer"
              title="지도 범례 펼치기"
            >
              <svg className="w-4 h-4 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M9 20l-5.447-2.724A1 1 0 013 16.382V5.618a1 1 0 011.447-.894L9 7m0 13l6-3m-6 3V7m6 10l4.553 2.276A1 1 0 0021 18.382V7.618a1 1 0 00-.553-.894L15 4m0 13V4m0 0L9 7" />
              </svg>
              <span>지도 범례</span>
              <span className="text-[10px] text-blue-600 font-extrabold bg-blue-50 px-1.5 py-0.5 rounded border border-blue-200">▲ 펼치기</span>
            </button>
          ) : (
            <div className="p-2.5 max-w-[240px]">
              <div className="text-[11px] font-black text-slate-500 uppercase tracking-wider mb-2 flex items-center justify-between px-1">
                <span className="flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M9 20l-5.447-2.724A1 1 0 013 16.382V5.618a1 1 0 011.447-.894L9 7m0 13l6-3m-6 3V7m6 10l4.553 2.276A1 1 0 0021 18.382V7.618a1 1 0 00-.553-.894L15 4m0 13V4m0 0L9 7" />
                  </svg>
                  <span>지도 범례</span>
                </span>
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] text-blue-600 font-extrabold">ON/OFF</span>
                  <button
                    type="button"
                    onClick={() => setIsLegendCollapsed(true)}
                    className="text-[10px] font-bold text-slate-400 hover:text-slate-600 px-1.5 py-0.5 rounded hover:bg-slate-100 cursor-pointer"
                    title="범례 접기"
                  >
                    ▼ 접기
                  </button>
                </div>
              </div>
              <div className="space-y-1 text-xs font-bold text-slate-700">
                {/* Academy Operating Radius indicator & controller */}
                <div className="w-full rounded-lg border border-indigo-100 bg-indigo-50/70 text-indigo-950 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setIsRadiusLegendOpen(!isRadiusLegendOpen)}
                    className="w-full flex items-center justify-between gap-1.5 px-2 py-1.5 text-left cursor-pointer hover:bg-indigo-100/60 transition-colors"
                    title="클릭 시 반경 기준 설정 열기/닫기"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="w-3.5 h-3.5 rounded-full border border-indigo-400 bg-indigo-100/90 shrink-0"></span>
                      <span className="text-[11px] font-black truncate">
                        학원 반경 {academyRadiusKm}KM
                      </span>
                    </div>
                    <span className="shrink-0 text-[9px] font-extrabold px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 border border-indigo-200 flex items-center gap-0.5">
                      설정 {isRadiusLegendOpen ? '▲' : '▼'}
                    </span>
                  </button>

                  {isRadiusLegendOpen && (
                    <div className="p-2 border-t border-indigo-100 bg-white/95 space-y-2">
                      <div className="flex items-center justify-between text-[10px] font-bold text-slate-500">
                        <span>기준 반경 변경</span>
                        <span className="font-black text-indigo-700 text-xs">{academyRadiusKm} km</span>
                      </div>
                      <div className="grid grid-cols-5 gap-1">
                        {[3, 5, 6, 8, 10].map(km => (
                          <button
                            key={km}
                            type="button"
                            onClick={() => updateAcademyRadiusKm(km)}
                            className={`py-1 rounded text-center text-[10px] font-black transition-all cursor-pointer ${
                              Number(academyRadiusKm) === km
                                ? 'bg-indigo-600 text-white shadow-xs'
                                : 'bg-indigo-50 hover:bg-indigo-100 text-indigo-800 border border-indigo-200'
                            }`}
                          >
                            {km}k
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => updateAcademyRadiusKm(Math.max(1, academyRadiusKm - 1))}
                          className="w-6 h-6 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-black text-xs flex items-center justify-center cursor-pointer"
                        >
                          -
                        </button>
                        <input
                          type="range"
                          min="1"
                          max="20"
                          step="0.5"
                          value={academyRadiusKm}
                          onChange={(e) => updateAcademyRadiusKm(parseFloat(e.target.value))}
                          className="flex-1 accent-indigo-600 cursor-pointer h-1 bg-slate-200 rounded"
                        />
                        <button
                          type="button"
                          onClick={() => updateAcademyRadiusKm(Math.min(30, academyRadiusKm + 1))}
                          className="w-6 h-6 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 font-black text-xs flex items-center justify-center cursor-pointer"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Needs Extra Bus indicator (!) */}
                <button
                  type="button"
                  onClick={() => toggleLegendItem('extraBus')}
                  title={legendVisibility.extraBus ? "클릭 시 증차 필요(!) 아이콘 숨김" : "클릭 시 증차 필요(!) 아이콘 표시"}
                  className={`w-full text-left flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border transition-all cursor-pointer select-none active:scale-[0.98] ${
                    legendVisibility.extraBus
                      ? 'bg-orange-50/90 border-orange-200 text-orange-950 hover:bg-orange-100/80 shadow-2xs'
                      : 'bg-slate-100/70 border-slate-200 text-slate-400 opacity-50'
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className={`w-4 h-4 rounded-full text-[10px] font-black flex items-center justify-center border border-white shadow-2xs shrink-0 ${
                      legendVisibility.extraBus ? 'bg-orange-600 text-white' : 'bg-slate-400 text-slate-100'
                    }`}>!</span>
                    <span className={`text-[11px] font-black truncate ${!legendVisibility.extraBus ? 'line-through text-slate-400' : ''}`}>
                      증차 필요
                    </span>
                  </div>
                  <span className={`shrink-0 text-[9px] font-extrabold px-1.5 py-0.5 rounded border ${
                    legendVisibility.extraBus ? 'bg-orange-100 text-orange-800 border-orange-300' : 'bg-slate-200 text-slate-500 border-slate-300'
                  }`}>
                    {legendVisibility.extraBus ? '표시' : '숨김'}
                  </span>
                </button>

                {/* Full vehicle hatched pattern indicator (빗금) */}
                <div 
                  onClick={() => toggleLegendItem('fullBus')}
                  role="button"
                  title={legendVisibility.fullBus ? "클릭 시 만석(빗금) 패턴 숨김" : "클릭 시 만석(빗금) 패턴 표시"}
                  className={`w-full flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border transition-all cursor-pointer select-none active:scale-[0.98] ${
                    legendVisibility.fullBus
                      ? 'bg-slate-50/90 hover:bg-slate-100 border-slate-200 text-slate-800 shadow-2xs'
                      : 'bg-slate-100/70 border-slate-200 text-slate-400 opacity-50'
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <div 
                      className={`w-4 h-4 rounded border shrink-0 shadow-2xs ${legendVisibility.fullBus ? 'border-slate-500' : 'border-slate-300 opacity-40'}`}
                      style={{
                        background: legendVisibility.fullBus
                          ? 'repeating-linear-gradient(45deg, #059669 0, #059669 2px, #ecfdf5 2px, #ecfdf5 5px)'
                          : '#e2e8f0'
                      }}
                    ></div>
                    <span className={`text-[11px] font-black truncate ${!legendVisibility.fullBus ? 'line-through text-slate-400' : ''}`}>
                      정원 만석 (빗금)
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleFocusFullBusZone();
                      }}
                      title="만석 구역으로 이동"
                      className="text-[9px] font-bold text-slate-600 hover:text-blue-600 px-1 py-0.5 rounded hover:bg-slate-200 transition-colors"
                    >
                      이동
                    </button>
                    <span className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded border ${
                      legendVisibility.fullBus ? 'bg-slate-200 text-slate-800 border-slate-300' : 'bg-slate-200 text-slate-500 border-slate-300'
                    }`}>
                      {legendVisibility.fullBus ? '표시' : '숨김'}
                    </span>
                  </div>
                </div>

                {/* One-time rider indicator (1) */}
                <div 
                  onClick={() => toggleLegendItem('oneTime')}
                  role="button"
                  title={legendVisibility.oneTime ? "클릭 시 1회 탑승(1) 마커 숨김" : "클릭 시 1회 탑승(1) 마커 표시"}
                  className={`w-full flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border transition-all cursor-pointer select-none active:scale-[0.98] ${
                    legendVisibility.oneTime
                      ? 'bg-rose-50/85 hover:bg-rose-100/90 border-rose-200 text-rose-950 shadow-2xs'
                      : 'bg-slate-100/70 border-slate-200 text-slate-400 opacity-50'
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <div className="relative w-4 h-4 flex items-center justify-center shrink-0">
                      {legendVisibility.oneTime && (
                        <span className="absolute inset-0 rounded-full bg-rose-400 opacity-60 animate-ping"></span>
                      )}
                      <span className={`relative w-3.5 h-3.5 rounded-full text-white text-[8.5px] font-black flex items-center justify-center border border-white ${
                        legendVisibility.oneTime ? 'bg-rose-500' : 'bg-slate-400'
                      }`}>1</span>
                    </div>
                    <span className={`text-[11px] font-black truncate ${!legendVisibility.oneTime ? 'line-through text-slate-400' : ''}`}>
                      당일 1회 탑승
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleFocusOneTimeRiders();
                      }}
                      title="1회 탑승자 위치로 이동"
                      className="text-[9px] font-bold text-rose-700 hover:text-blue-600 px-1 py-0.5 rounded hover:bg-rose-100 transition-colors"
                    >
                      이동
                    </button>
                    <span className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded border ${
                      legendVisibility.oneTime ? 'bg-rose-100 text-rose-800 border-rose-300' : 'bg-slate-200 text-slate-500 border-slate-300'
                    }`}>
                      {legendVisibility.oneTime ? '표시' : '숨김'}
                    </span>
                  </div>
                </div>

                {/* Pure not riding (Walk / Self-pickup) indicator */}
                <button
                  type="button"
                  onClick={() => toggleLegendItem('notRiding')}
                  title={legendVisibility.notRiding ? "클릭 시 미탑승(회색) 마커 숨김" : "클릭 시 미탑승(회색) 마커 표시"}
                  className={`w-full text-left flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border transition-all cursor-pointer select-none active:scale-[0.98] ${
                    legendVisibility.notRiding
                      ? 'bg-slate-50/80 hover:bg-slate-100/90 border-slate-200 text-slate-700'
                      : 'bg-slate-100/70 border-slate-200 text-slate-400 opacity-50'
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className={`w-3 h-3 rounded-full border border-white shadow-xs shrink-0 ${
                      legendVisibility.notRiding ? 'bg-slate-400' : 'bg-slate-300'
                    }`}></span>
                    <span className={`text-[11px] font-black truncate ${!legendVisibility.notRiding ? 'line-through text-slate-400' : ''}`}>
                      미탑승 (도보/자차)
                    </span>
                  </div>
                  <span className={`shrink-0 text-[9px] font-extrabold px-1.5 py-0.5 rounded border ${
                    legendVisibility.notRiding ? 'bg-slate-200 text-slate-700 border-slate-300' : 'bg-slate-200 text-slate-500 border-slate-300'
                  }`}>
                    {legendVisibility.notRiding ? '표시' : '숨김'}
                  </span>
                </button>

                {/* Unassigned regular indicator */}
                <div 
                  onClick={() => toggleLegendItem('unassigned')}
                  role="button"
                  title={legendVisibility.unassigned ? "클릭 시 미배정 마커 숨김" : "클릭 시 미배정 마커 표시"}
                  className={`w-full flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-lg border transition-all cursor-pointer select-none active:scale-[0.98] ${
                    legendVisibility.unassigned
                      ? 'bg-slate-50/80 hover:bg-slate-100/90 border-slate-200 text-slate-700 shadow-2xs'
                      : 'bg-slate-100/70 border-slate-200 text-slate-400 opacity-50'
                  }`}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className={`w-3 h-3 rounded-full border border-white shadow-xs shrink-0 ${
                      legendVisibility.unassigned ? 'bg-slate-600' : 'bg-slate-300'
                    }`}></span>
                    <span className={`text-[11px] font-black truncate ${!legendVisibility.unassigned ? 'line-through text-slate-400' : ''}`}>
                      구역 외 미배정
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleFocusUnassignedRiders();
                      }}
                      title="미배정자 위치로 이동"
                      className="text-[9px] font-bold text-slate-600 hover:text-blue-600 px-1 py-0.5 rounded hover:bg-slate-200 transition-colors"
                    >
                      이동
                    </button>
                    <span className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded border ${
                      legendVisibility.unassigned ? 'bg-slate-200 text-slate-700 border-slate-300' : 'bg-slate-200 text-slate-500 border-slate-300'
                    }`}>
                      {legendVisibility.unassigned ? '표시' : '숨김'}
                    </span>
                  </div>
                </div>

                {/* Bus list with colors: 클릭 시 해당 호차 구역으로 뷰 이동 */}
                {buses.length > 0 && (
                  <div className="pt-2 border-t border-slate-100">
                    <div className="text-[10px] font-bold text-slate-400 mb-1.5 flex items-center justify-between">
                      <span>호차별 운행 구역</span>
                      <span className="text-blue-600 font-bold">호차 클릭 시 이동</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {/* 전체 구역 한눈에 보기 버튼 */}
                      <button
                        type="button"
                        onClick={handleFocusAllZones}
                        title="모든 호차 구역과 기관 위치를 한눈에 봅니다"
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-black text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-300 shadow-2xs hover:shadow-xs hover:scale-105 active:scale-95 transition-all cursor-pointer ring-offset-1 hover:ring-2 hover:ring-slate-400 select-none"
                      >
                        <svg className="w-3.5 h-3.5 text-slate-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.2} d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
                        </svg>
                        <span>전체</span>
                      </button>

                      {buses.map(b => (
                        <button
                          key={b.id}
                          type="button"
                          onClick={() => handleFocusBusZone(b)}
                          title={`[${b.name}] 구역으로 지도 뷰를 이동합니다`}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-black text-white shadow-xs hover:shadow-md hover:scale-105 active:scale-95 transition-all cursor-pointer ring-offset-1 hover:ring-2 hover:ring-blue-400 select-none"
                          style={{ backgroundColor: b.color || '#1d4ed8' }}
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-white"></span>
                          <span>{b.name}</span>
                          <svg className="w-2.5 h-2.5 opacity-75" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M9 5l7 7-7 7" />
                          </svg>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
        )}
      </div>
            {/* Student Addition Modal */}
      {showAddStudentModal && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center p-4">
          {/* backdrop-blur를 모달 카드의 형제 레이어로 분리하여 스크롤 시 크롬 컴포지터 흔들림/밀림 방지 */}
          <div className="absolute inset-0 bg-slate-900/50 backdrop-blur-xs" />
          <div className="relative z-10 bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden border border-slate-100 isolate">
            {/* Header */}
            <div className="shrink-0 px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
              <div>
                <h3 className="text-lg font-bold text-slate-800">
                  {editingStudentId ? '원아 정보 및 주소 수정' : '원아 직접 추가'}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {editingStudentId
                    ? '올바른 도로명 주소를 입력하고 저장하면 지도 구역이 자동으로 확장됩니다.'
                    : '유치원 엑셀 양식 항목을 작성하여 원아를 등록합니다. (추가 시 차량 구역 자동 확장)'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => { setShowAddStudentModal(false); setEditingStudentId(null); }}
                className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100 transition-colors"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Form */}
            <form onSubmit={handleAddStudentSubmit} className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-6 flex flex-col gap-4 [scrollbar-gutter:stable]">
              {/* Section 1: 유치원 및 원아 기본 정보 */}
              <div>
                <h4 className="text-xs font-bold text-blue-600 uppercase tracking-wider mb-2.5 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-600"></span>
                  기본 인적사항
                </h4>
                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      원아 이름 <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      required
                      placeholder="예: 김민수"
                      value={studentForm.name}
                      onChange={e => setStudentForm({ ...studentForm, name: e.target.value })}
                      className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">성별</label>
                    <select
                      value={studentForm.gender}
                      onChange={e => setStudentForm({ ...studentForm, gender: e.target.value })}
                      className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 bg-white"
                    >
                      <option value="남">남</option>
                      <option value="여">여</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1 flex items-center justify-between">
                      <span>생년월일</span>
                      {calcAgeFromBirthDate(studentForm.birthDate) && (
                        <span className="text-[10px] font-bold text-blue-600 bg-blue-50 px-1.5 py-0.2 rounded">
                          {calcAgeFromBirthDate(studentForm.birthDate)}
                        </span>
                      )}
                    </label>
                    <input
                      type="date"
                      value={studentForm.birthDate || ''}
                      onChange={e => {
                        const bd = e.target.value;
                        setStudentForm({ ...studentForm, birthDate: bd, age: calcAgeFromBirthDate(bd) || studentForm.age });
                      }}
                      className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 bg-white"
                    />
                  </div>
                </div>

                {/* 거주지 주소 */}
                <div className="mt-3">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    거주지 주소
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      placeholder="주소 검색 버튼을 눌러 거주지 주소를 선택하세요"
                      value={studentForm.address}
                      onChange={e => setStudentForm({ ...studentForm, address: e.target.value })}
                      className="flex-1 px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                    />
                    <button
                      type="button"
                      onClick={handleSearchAddress}
                      className="px-3.5 py-2 bg-slate-800 text-white text-xs font-semibold rounded-lg hover:bg-slate-700 transition shrink-0 shadow-xs"
                    >
                      주소 검색
                    </button>
                  </div>
                </div>
              </div>

              {/* Section 2: 학부모 정보 (가입자 1인) & 하원 구분 */}
              <div className="pt-2.5 border-t border-slate-100">
                <div className="flex items-center justify-between mb-2 flex-wrap gap-1">
                  <h4 className="text-xs font-bold text-blue-600 uppercase tracking-wider flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full bg-blue-600"></span>
                    학부모 정보 (가입자 1인)
                  </h4>
                  <span className="text-[11px] text-slate-500 font-medium">※ 추가 보호자(보호자 2, 3...)는 학부모 앱에서 등록 시 상세보기에 자동 표시됩니다</span>
                </div>

                {/* 보호자 1 (주보호자 / 회원가입 인증 기준) */}
                <div className="bg-slate-50/90 p-3 rounded-xl border border-slate-200/80 mb-2.5">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-black text-slate-800 flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-blue-600"></span>
                      보호자 1 (가입자 / 주보호자)
                    </span>
                    <span className="text-[10px] text-blue-700 font-bold bg-blue-100/80 px-2 py-0.5 rounded border border-blue-200">
                      회원가입 인증 기준
                    </span>
                  </div>
                  <div className="grid grid-cols-5 gap-2.5">
                    <div className="col-span-1">
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">관계</label>
                      <input
                        type="text"
                        placeholder="예: 모, 부"
                        value={studentForm.parentRelation}
                        onChange={e => setStudentForm({ ...studentForm, parentRelation: e.target.value })}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 bg-white font-medium"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">보호자 성함</label>
                      <input
                        type="text"
                        placeholder="예: 김영희"
                        value={studentForm.parentName}
                        onChange={e => setStudentForm({ ...studentForm, parentName: e.target.value })}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 bg-white font-medium"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="block text-[11px] font-semibold text-slate-600 mb-1">연락처</label>
                      <input
                        type="text"
                        placeholder="010-0000-0000"
                        value={studentForm.parentPhone}
                        onChange={e => setStudentForm({ ...studentForm, parentPhone: formatPhoneNumber(e.target.value) })}
                        maxLength={13}
                        className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 bg-white font-medium"
                      />
                    </div>
                  </div>
                </div>

                {/* 하원 구분 */}
                <div className="pt-1">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">하원구분</label>
                  <select
                    value={studentForm.departureType}
                    onChange={e => setStudentForm({ ...studentForm, departureType: e.target.value })}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 bg-white font-bold text-slate-800"
                  >
                    <option value="정규하원">정규하원</option>
                    <option value="방과후하원">방과후하원</option>
                    <option value="종일반하원">종일반하원</option>
                  </select>
                </div>
              </div>

              {/* Section 3: 요일별 승하차 위치 및 탑승 구분 (자동 배차) */}
              <div className="pt-2 border-t border-slate-100">
                <div className="flex items-center justify-between mb-2 flex-wrap gap-1.5">
                  <h4 className="text-xs font-bold text-blue-600 uppercase tracking-wider flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full bg-blue-600"></span>
                    요일별 승하차 위치 및 탑승 설정
                  </h4>
                  <span className="text-[11px] text-slate-500 font-medium">※ 요일별 탑승지 입력 시 해당 구역 차량으로 자동 배차됩니다</span>
                </div>

                {/* 요일별 승하차지 및 탑승/하차 시간 설정 */}
                <div className="p-3 bg-slate-50/90 rounded-xl border border-slate-200">
                  <div className="flex items-center justify-between mb-2.5 pb-2 border-b border-slate-200 flex-wrap gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-black text-slate-800">등교 요일 및 승하차 상세</span>
                      <span className="text-[11px] text-slate-500 font-medium">(요일별 탑승구분·승하차지·시간)</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const mon = studentForm.weeklySchedules?.MON || {};
                        const monBType = deriveDayBoardingType(mon);
                        setStudentForm(prev => {
                          const nextWeekly = { ...prev.weeklySchedules };
                          ['TUE', 'WED', 'THU', 'FRI'].forEach(d => {
                            nextWeekly[d] = {
                              ...nextWeekly[d],
                              boardingType: monBType,
                              enabled: monBType !== 'NONE',
                              inEnabled: monBType === 'BOTH' || monBType === 'MORNING_ONLY',
                              outEnabled: monBType === 'BOTH' || monBType === 'AFTERNOON_ONLY',
                              inLocation: mon.inLocation || '',
                              outLocation: mon.outLocation || '',
                              inTime: mon.inTime || '',
                              outTime: mon.outTime || '',
                            };
                          });
                          const overall = deriveOverallBoardingType(nextWeekly);
                          return {
                            ...prev,
                            boardingType: overall,
                            isNotRiding: overall === 'NONE',
                            weeklySchedules: nextWeekly
                          };
                        });
                        alert('월요일의 탑승구분·승하차지·시간이 화~금요일에 일괄 복사되었습니다.');
                      }}
                      className="px-2.5 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg text-xs font-bold border border-blue-200 flex items-center gap-1 transition shadow-2xs cursor-pointer active:scale-95"
                      title="월요일에 작성된 탑승구분/승차지/하차지/시간을 화~금요일에 일괄 복사합니다"
                    >
                      <span>월요일 일정 화~금 일괄 복사</span>
                    </button>
                  </div>

                  {/* Day Buttons / Tabs: 월, 화, 수, 목, 금 */}
                  <div className="flex items-center gap-1 mb-3 bg-white p-1 rounded-lg border border-slate-200 shadow-2xs">
                    {[
                      { key: 'MON', label: '월요일' },
                      { key: 'TUE', label: '화요일' },
                      { key: 'WED', label: '수요일' },
                      { key: 'THU', label: '목요일' },
                      { key: 'FRI', label: '금요일' }
                    ].map(day => {
                      const dayData = studentForm.weeklySchedules?.[day.key] || {};
                      const isCurrent = scheduleDayTab === day.key;
                      const dayBType = deriveDayBoardingType(dayData);
                      const isOff = dayBType === 'NONE';
                      return (
                        <button
                          key={day.key}
                          type="button"
                          onClick={() => setScheduleDayTab(day.key)}
                          className={`flex-1 py-1.5 px-2 rounded-md text-xs font-extrabold transition-all flex items-center justify-center gap-1 cursor-pointer ${
                            isCurrent
                              ? 'bg-blue-600 text-white shadow-xs'
                              : !isOff
                              ? 'text-slate-700 hover:bg-slate-100'
                              : 'text-slate-400 bg-slate-100 line-through'
                          }`}
                        >
                          <span>{day.label}</span>
                          {dayBType === 'NONE' && <span className={`text-[10px] font-bold ${isCurrent ? 'text-blue-100' : 'text-rose-500'}`}>(미탑승)</span>}
                          {dayBType === 'MORNING_ONLY' && <span className={`text-[10px] font-bold ${isCurrent ? 'text-amber-200' : 'text-amber-600'}`}>(등원만)</span>}
                          {dayBType === 'AFTERNOON_ONLY' && <span className={`text-[10px] font-bold ${isCurrent ? 'text-indigo-200' : 'text-indigo-600'}`}>(하원만)</span>}
                        </button>
                      );
                    })}
                  </div>

                  {/* Active Day Content */}
                  {(() => {
                    const curDay = studentForm.weeklySchedules?.[scheduleDayTab] || {};
                    const isMon = scheduleDayTab === 'MON';
                    const dayKorLabel = scheduleDayTab === 'MON' ? '월' : scheduleDayTab === 'TUE' ? '화' : scheduleDayTab === 'WED' ? '수' : scheduleDayTab === 'THU' ? '목' : '금';
                    const curDayBType = deriveDayBoardingType(curDay);
                    const isDayOff = curDayBType === 'NONE';
                    const isMorningDisabled = curDayBType === 'AFTERNOON_ONLY' || curDayBType === 'NONE';
                    const isAfternoonDisabled = curDayBType === 'MORNING_ONLY' || curDayBType === 'NONE';
                    const autoInBusLabel = curDay.resolvedInBusName || (curDay.resolvedInBusId ? buses.find(b => b.id === Number(curDay.resolvedInBusId))?.name : '');
                    const autoOutBusLabel = curDay.resolvedOutBusName || (curDay.resolvedOutBusId ? buses.find(b => b.id === Number(curDay.resolvedOutBusId))?.name : '');

                    const setDayBoardingType = (nextType) => {
                      setStudentForm(prev => {
                        const curObj = prev.weeklySchedules?.[scheduleDayTab] || {};
                        const nextCur = {
                          ...curObj,
                          boardingType: nextType,
                          enabled: nextType !== 'NONE',
                          inEnabled: nextType === 'BOTH' || nextType === 'MORNING_ONLY',
                          outEnabled: nextType === 'BOTH' || nextType === 'AFTERNOON_ONLY',
                        };
                        const nextWeekly = { ...prev.weeklySchedules, [scheduleDayTab]: nextCur };
                        const overall = deriveOverallBoardingType(nextWeekly);
                        return {
                          ...prev,
                          boardingType: overall,
                          isNotRiding: overall === 'NONE',
                          weeklySchedules: nextWeekly,
                        };
                      });
                    };

                    const updateDay = (field, val) => {
                      setStudentForm(prev => {
                        const curObj = prev.weeklySchedules?.[scheduleDayTab] || {};
                        const nextCur = { ...curObj, [field]: val };
                        const nextWeekly = { ...prev.weeklySchedules, [scheduleDayTab]: nextCur };

                        // 월요일 수정 시 아직 개별 수정되지 않았거나 비어있는 화~금에 자동 동기화
                        if (isMon) {
                          const oldVal = curObj[field] || '';
                          ['TUE', 'WED', 'THU', 'FRI'].forEach(d => {
                            const dObj = prev.weeklySchedules?.[d] || {};
                            if (!dObj[field] || dObj[field] === oldVal) {
                              nextWeekly[d] = { ...dObj, [field]: val };
                            }
                          });
                        }

                        return {
                          ...prev,
                          weeklySchedules: nextWeekly,
                          ...(isMon ? { [field]: val } : {})
                        };
                      });
                    };

                    return (
                      <div className="space-y-2.5">
                        {/* 요일별 탑승 구분 선택 (등·하원 모두 / 등원만 / 하원만 / 차량 미탑승) */}
                        <div className="flex items-center justify-between flex-wrap gap-2">
                          <span className="text-xs font-extrabold text-slate-700">
                            {dayKorLabel}요일 탑승 구분
                          </span>
                          <div className="flex items-center bg-white p-0.5 rounded-lg border border-slate-200 shadow-2xs">
                            <button
                              type="button"
                              onClick={() => setDayBoardingType('BOTH')}
                              className={`px-2 py-1 rounded text-[11px] font-bold transition-all cursor-pointer ${
                                curDayBType === 'BOTH'
                                  ? 'bg-blue-600 text-white shadow-2xs'
                                  : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                              }`}
                            >
                              등·하원 모두 탑승
                            </button>
                            <button
                              type="button"
                              onClick={() => setDayBoardingType('MORNING_ONLY')}
                              className={`px-2 py-1 rounded text-[11px] font-bold transition-all cursor-pointer ${
                                curDayBType === 'MORNING_ONLY'
                                  ? 'bg-amber-600 text-white shadow-2xs'
                                  : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                              }`}
                            >
                              등원만 탑승
                            </button>
                            <button
                              type="button"
                              onClick={() => setDayBoardingType('AFTERNOON_ONLY')}
                              className={`px-2 py-1 rounded text-[11px] font-bold transition-all cursor-pointer ${
                                curDayBType === 'AFTERNOON_ONLY'
                                  ? 'bg-indigo-600 text-white shadow-2xs'
                                  : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                              }`}
                            >
                              하원만 탑승
                            </button>
                            <button
                              type="button"
                              onClick={() => setDayBoardingType('NONE')}
                              className={`px-2 py-1 rounded text-[11px] font-bold transition-all cursor-pointer ${
                                curDayBType === 'NONE'
                                  ? 'bg-slate-700 text-white shadow-2xs'
                                  : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
                              }`}
                            >
                              차량 미탑승
                            </button>
                          </div>
                        </div>

                        {isDayOff ? (
                          <div className="p-3 text-center text-xs font-bold text-slate-500 bg-slate-100 rounded-lg border border-slate-200">
                            {dayKorLabel}요일은 셔틀 차량을 이용하지 않는 날입니다 (차량 미탑승).
                          </div>
                        ) : (
                          <div className="grid grid-cols-2 gap-3 items-stretch">
                            {/* 등원 컬럼 */}
                            <div className="min-w-0 bg-white p-3 rounded-lg border border-slate-200 flex flex-col gap-2.5">
                              <div className="flex items-center justify-between gap-2 min-h-[20px]">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="text-xs font-extrabold text-amber-700 whitespace-nowrap">등원 (승차)</span>
                                  {!isMorningDisabled && autoInBusLabel && (
                                    <span className="text-[10px] font-bold text-blue-700 bg-blue-50 border border-blue-200 px-1.5 py-0.5 rounded whitespace-nowrap">
                                      {autoInBusLabel} 자동배정
                                    </span>
                                  )}
                                </div>
                                {!isMorningDisabled && studentForm.address && (
                                  <button
                                    type="button"
                                    onClick={() => updateDay('inLocation', studentForm.address)}
                                    className="text-[10px] text-slate-500 hover:text-blue-600 underline cursor-pointer whitespace-nowrap shrink-0"
                                  >
                                    거주지 복사
                                  </button>
                                )}
                              </div>
                              <div className="min-w-0">
                                <label className="block text-[11px] font-semibold text-slate-600 mb-1 leading-tight">승차지 위치</label>
                                <div className="flex gap-1.5">
                                  <input
                                    type="text"
                                    disabled={isMorningDisabled}
                                    placeholder={isMorningDisabled ? "등원 미탑승" : "예: 경동대 정문 / 덕계역"}
                                    value={curDay.inLocation || ''}
                                    onChange={e => updateDay('inLocation', e.target.value)}
                                    className="flex-1 min-w-0 h-8 px-2.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 disabled:bg-slate-100 disabled:text-slate-400"
                                  />
                                  <button
                                    type="button"
                                    disabled={isMorningDisabled}
                                    onClick={() => openPostcodeSearch(addr => updateDay('inLocation', addr))}
                                    className="h-8 px-2 bg-slate-800 text-white text-[11px] font-semibold rounded-lg hover:bg-slate-700 transition shrink-0 disabled:bg-slate-200 disabled:text-slate-400 cursor-pointer"
                                  >
                                    검색
                                  </button>
                                </div>
                              </div>
                              <div className="min-w-0">
                                <label className="block text-[11px] font-semibold text-slate-600 mb-1 leading-tight">탑승 시간</label>
                                <input
                                  type="text"
                                  disabled={isMorningDisabled}
                                  placeholder="예: 08:30"
                                  value={curDay.inTime || ''}
                                  onChange={e => updateDay('inTime', e.target.value)}
                                  className="w-full h-8 px-2.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 disabled:bg-slate-100 disabled:text-slate-400"
                                />
                              </div>
                            </div>

                            {/* 하원 컬럼 */}
                            <div className="min-w-0 bg-white p-3 rounded-lg border border-slate-200 flex flex-col gap-2.5">
                              <div className="flex items-center justify-between gap-2 min-h-[20px]">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="text-xs font-extrabold text-indigo-700 whitespace-nowrap">하원 (하차)</span>
                                  {!isAfternoonDisabled && autoOutBusLabel && (
                                    <span className="text-[10px] font-bold text-indigo-700 bg-indigo-50 border border-indigo-200 px-1.5 py-0.5 rounded whitespace-nowrap">
                                      {autoOutBusLabel} 자동배정
                                    </span>
                                  )}
                                </div>
                                {!isAfternoonDisabled && studentForm.address && (
                                  <button
                                    type="button"
                                    onClick={() => updateDay('outLocation', studentForm.address)}
                                    className="text-[10px] text-slate-500 hover:text-blue-600 underline cursor-pointer whitespace-nowrap shrink-0"
                                  >
                                    거주지 복사
                                  </button>
                                )}
                              </div>
                              <div className="min-w-0">
                                <label className="block text-[11px] font-semibold text-slate-600 mb-1 leading-tight">하차지 위치</label>
                                <div className="flex gap-1.5">
                                  <input
                                    type="text"
                                    disabled={isAfternoonDisabled}
                                    placeholder={isAfternoonDisabled ? "하원 미탑승" : "예: 덕정역 / 태권도학원"}
                                    value={curDay.outLocation || ''}
                                    onChange={e => updateDay('outLocation', e.target.value)}
                                    className="flex-1 min-w-0 h-8 px-2.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 disabled:bg-slate-100 disabled:text-slate-400"
                                  />
                                  <button
                                    type="button"
                                    disabled={isAfternoonDisabled}
                                    onClick={() => openPostcodeSearch(addr => updateDay('outLocation', addr))}
                                    className="h-8 px-2 bg-slate-800 text-white text-[11px] font-semibold rounded-lg hover:bg-slate-700 transition shrink-0 disabled:bg-slate-200 disabled:text-slate-400 cursor-pointer"
                                  >
                                    검색
                                  </button>
                                </div>
                              </div>
                              <div className="min-w-0">
                                <label className="block text-[11px] font-semibold text-slate-600 mb-1 leading-tight">하차 시간</label>
                                <input
                                  type="text"
                                  disabled={isAfternoonDisabled}
                                  placeholder="예: 17:00"
                                  value={curDay.outTime || ''}
                                  onChange={e => updateDay('outTime', e.target.value)}
                                  className="w-full h-8 px-2.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 disabled:bg-slate-100 disabled:text-slate-400"
                                />
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              </div>

              {/* Section 4: 특이사항 및 메모 */}
              <div className="pt-2 border-t border-slate-100">
                <h4 className="text-xs font-bold text-blue-600 uppercase tracking-wider mb-2.5 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-600"></span>
                  특이사항 및 메모
                </h4>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">알레르기 주의사항</label>
                  <input
                    type="text"
                    placeholder="식품/약품 알레르기 (예: 땅콩, 복숭아, 유제품, 계란 등)"
                    value={studentForm.allergies}
                    onChange={e => setStudentForm({ ...studentForm, allergies: e.target.value })}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                  />
                </div>

                <div className="mt-3">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">비고</label>
                  <input
                    type="text"
                    placeholder="특이사항, 승하차 유의사항 등"
                    value={studentForm.note}
                    onChange={e => setStudentForm({ ...studentForm, note: e.target.value })}
                    className="w-full px-3 py-2 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                  />
                </div>
              </div>

              {/* Actions */}
              <div className="pt-4 border-t border-slate-100 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() => { setShowAddStudentModal(false); setEditingStudentId(null); }}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={isProcessing}
                  className="px-5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg shadow-sm transition disabled:opacity-50 flex items-center gap-1.5"
                >
                  {isProcessing ? (
                    <>
                      <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                      <span>{editingStudentId ? '수정 중...' : '등록 중...'}</span>
                    </>
                  ) : (
                    <span>{editingStudentId ? '수정 저장 (구역 자동 확장)' : '원생 등록하기'}</span>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Add Vehicle Modal */}
      {showAddBusModal && (
        <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 border border-slate-200 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between mb-5 pb-3 border-b border-slate-100">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-blue-100 text-blue-700 flex items-center justify-center font-black">
                  🚌
                </div>
                <h2 className="text-lg font-black text-slate-900">새 통학 차량 추가</h2>
              </div>
              <button 
                type="button"
                onClick={() => setShowAddBusModal(false)}
                className="text-slate-400 hover:text-slate-600 p-1 text-lg font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleAddBus} className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">호차명 <span className="text-red-500">*</span></label>
                  <input 
                    type="text" 
                    required
                    value={newBusForm.name} 
                    onChange={e => setNewBusForm({ ...newBusForm, name: e.target.value, busNumber: e.target.value })} 
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-600 outline-none text-sm font-semibold" 
                    placeholder="예: 3호차" 
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">차량 번호</label>
                  <input 
                    type="text" 
                    value={newBusForm.plateNumber} 
                    onChange={e => setNewBusForm({ ...newBusForm, plateNumber: e.target.value })} 
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 focus:border-blue-600 outline-none text-sm font-semibold" 
                    placeholder="예: 서울70가 1234" 
                  />
                </div>
              </div>

              {/* Color Presets */}
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">지도 표시 고유 색상</label>
                <div className="flex items-center gap-2">
                  {['#1d4ed8', '#059669', '#f97316', '#7c3aed', '#eab308', '#0891b2', '#dc2626', '#78350f'].map(c => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setNewBusForm({ ...newBusForm, color: c })}
                      className={`w-7 h-7 rounded-full transition-transform cursor-pointer ${newBusForm.color === c ? 'ring-2 ring-offset-2 ring-blue-600 scale-110' : 'hover:scale-105'}`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                  <input 
                    type="color" 
                    value={newBusForm.color} 
                    onChange={e => setNewBusForm({ ...newBusForm, color: e.target.value })}
                    className="w-7 h-7 rounded-full cursor-pointer border-0 p-0 bg-transparent"
                    title="사용자 지정 색상"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">운전 기사님 성함</label>
                  <input 
                    type="text" 
                    value={newBusForm.driverName} 
                    onChange={e => setNewBusForm({ ...newBusForm, driverName: e.target.value })} 
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none text-sm font-semibold" 
                    placeholder="기사님 이름" 
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">기사님 연락처</label>
                  <input 
                    type="text" 
                    value={newBusForm.driverPhone} 
                    onChange={e => setNewBusForm({ ...newBusForm, driverPhone: formatPhoneNumber(e.target.value) })} 
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none text-sm font-semibold" 
                    placeholder="010-0000-0000" 
                    maxLength={13} 
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">동승 교사 성함</label>
                  <input 
                    type="text" 
                    value={newBusForm.teacherName} 
                    onChange={e => setNewBusForm({ ...newBusForm, teacherName: e.target.value })} 
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none text-sm font-semibold" 
                    placeholder="교사 이름" 
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">동승 교사 연락처</label>
                  <input 
                    type="text" 
                    value={newBusForm.teacherPhone} 
                    onChange={e => setNewBusForm({ ...newBusForm, teacherPhone: formatPhoneNumber(e.target.value) })} 
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none text-sm font-semibold" 
                    placeholder="010-0000-0000" 
                    maxLength={13} 
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">차량 탑승 정원 (인원수)</label>
                <input 
                  type="number" 
                  min="1"
                  max="100"
                  value={newBusForm.capacity} 
                  onChange={e => setNewBusForm({ ...newBusForm, capacity: e.target.value })} 
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500 outline-none text-sm font-semibold" 
                  placeholder="25" 
                />
              </div>

              <div className="flex gap-2.5 pt-2">
                <button 
                  type="button" 
                  onClick={() => setShowAddBusModal(false)} 
                  className="flex-1 py-3 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl transition-colors cursor-pointer"
                >
                  취소
                </button>
                <button 
                  type="submit" 
                  disabled={isProcessing} 
                  className="flex-1 py-3 bg-blue-600 hover:bg-blue-700 text-white font-black rounded-xl shadow-md transition-all disabled:opacity-50 cursor-pointer"
                >
                  {isProcessing ? '등록 중...' : '차량 추가하기'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Bus Editing Modal */}
      {editingBus && (
        <div className="absolute inset-0 bg-slate-900/50 backdrop-blur-sm z-50 flex items-center justify-center">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6">
            <h2 className="text-xl font-bold text-slate-800 mb-6">{editingBus.name} 상세 정보 수정</h2>
            <form onSubmit={handleUpdateBus} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">호차</label>
                  <input type="text" value={editingBus.busNumber || ''} onChange={e => setEditingBus({...editingBus, busNumber: e.target.value})} className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-sm" placeholder="예: 1호차" />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">차량번호</label>
                  <input type="text" value={editingBus.plateNumber || ''} onChange={e => setEditingBus({...editingBus, plateNumber: e.target.value})} className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-sm" placeholder="예: 12가 3456" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">기사님 성함</label>
                  <input type="text" value={editingBus.driverName || ''} onChange={e => setEditingBus({...editingBus, driverName: e.target.value})} className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-sm" placeholder="기사님 이름" />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">기사님 연락처</label>
                  <input type="text" value={editingBus.driverPhone || ''} onChange={e => setEditingBus({...editingBus, driverPhone: formatPhoneNumber(e.target.value)})} className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-sm" placeholder="010-0000-0000" maxLength={13} />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">차량선생님 성함</label>
                  <input type="text" value={editingBus.teacherName || ''} onChange={e => setEditingBus({...editingBus, teacherName: e.target.value})} className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-sm" placeholder="차량선생님 성함" />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">차량선생님 연락처</label>
                  <input type="text" value={editingBus.teacherPhone || ''} onChange={e => setEditingBus({...editingBus, teacherPhone: formatPhoneNumber(e.target.value)})} className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-sm" placeholder="010-0000-0000" maxLength={13} />
                </div>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-600 mb-1">차량 정원 (명)</label>
                <input type="number" value={editingBus.capacity || 25} onChange={e => setEditingBus({...editingBus, capacity: e.target.value})} className="w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-sm" placeholder="25" />
              </div>
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 flex items-center justify-between">
                <div>
                  <span className="text-xs font-bold text-slate-800 block">기사님 휴식 및 대체 기사 배정</span>
                  <span className="text-[11px] text-slate-500">대체 기사 임시 계정 발급 및 활성화 관리</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const target = editingBus;
                    setEditingBus(null);
                    handleOpenSubstituteModal(target);
                  }}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-900 text-white font-bold text-xs rounded-lg transition-colors shadow-2xs cursor-pointer"
                >
                  휴식/대체 설정
                </button>
              </div>
              <div className="pt-3 border-t border-slate-100 flex justify-between items-center mt-6">
                <button
                  type="button"
                  onClick={async () => {
                    if (!editingBus) return;
                    if (!window.confirm(`[${editingBus.busNumber || editingBus.name}] 차량을 삭제하시겠습니까?\n\n이 차량에 배정된 원아들과 구역은 주변 차량들이 자동으로 확장하여 인계받습니다.`)) return;
                    setIsProcessing(true);
                    try {
                      const targetAcademyId = selectedAcademyId || currentUser.academyId;
                      const res = await fetch(`${API_BASE_URL}/routing/vehicle/${editingBus.id}?academyId=${targetAcademyId}&userId=${currentUser.id}`, {
                        method: 'DELETE'
                      });
                      if (!res.ok) {
                        const err = await res.json().catch(() => ({}));
                        throw new Error(err.message || '차량 삭제에 실패했습니다.');
                      }
                      alert('차량이 삭제되었으며 주변 차량으로 구역과 원아가 자동 확장되었습니다.');
                      setEditingBus(null);
                      const eduQuery = activeEducationLevel ? `&educationLevel=${encodeURIComponent(activeEducationLevel)}` : '';
                      const stateRes = await fetch(`${API_BASE_URL}/routing/initial-state?academyId=${targetAcademyId}${eduQuery}`);
                      if (stateRes.ok) {
                        const stateData = await stateRes.json();
                        if (Array.isArray(stateData.buses)) setBuses(computePolygons(stateData.buses));
                        if (Array.isArray(stateData.students)) setStudents(stateData.students);
                      }
                    } catch (err) {
                      alert(err.message);
                    } finally {
                      setIsProcessing(false);
                    }
                  }}
                  className="px-3 py-2 text-xs font-bold text-red-600 hover:bg-red-50 rounded-lg transition-colors border border-red-200"
                >
                  차량 삭제 (주변 구역 자동 확장)
                </button>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setEditingBus(null)} className="px-4 py-2 bg-slate-100 text-slate-600 font-bold text-xs rounded-lg hover:bg-slate-200">취소</button>
                  <button type="submit" disabled={isProcessing} className="px-4 py-2 bg-blue-600 text-white font-bold text-xs rounded-lg hover:bg-blue-700 disabled:opacity-50">저장하기</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 대체 기사 / 교사 휴식 관리 모달 */}
      {substituteModalBus && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-lg overflow-hidden border border-slate-100 flex flex-col max-h-[92vh] animate-fade-in">
            {/* Modal Header */}
            <div className="bg-slate-900 px-6 py-5 text-white flex items-center justify-between border-b border-slate-800">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-white/10 border border-white/20 flex items-center justify-center text-xl">
                  🔄
                </div>
                <div>
                  <h3 className="text-base font-extrabold tracking-tight">
                    {substituteModalBus.name || `${substituteModalBus.busNumber}호차`} 기사/교사 휴식 및 대체 관리
                  </h3>
                  <p className="text-xs text-slate-300">
                    차량번호: {substituteModalBus.plateNumber || '미등록'} · 정원: {substituteModalBus.capacity || 25}인승
                  </p>
                </div>
              </div>
              <button 
                type="button"
                onClick={() => setSubstituteModalBus(null)} 
                className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center text-lg font-bold transition-colors cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Modal Tabs (기사님 대체 / 차량선생님 대체) */}
            <div className="flex border-b border-slate-200 bg-slate-50/70 p-1.5 gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setSubstituteFormTab('driver')}
                className={`flex-1 py-2 text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                  substituteFormTab === 'driver'
                    ? 'bg-white text-slate-900 shadow-xs border border-slate-200'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <span>🚗</span>
                <span>기사님 대체 및 휴식</span>
                {substituteForm.driverIsActive && (
                  <span className="w-2 h-2 rounded-full bg-blue-600"></span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setSubstituteFormTab('teacher')}
                className={`flex-1 py-2 text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1.5 cursor-pointer ${
                  substituteFormTab === 'teacher'
                    ? 'bg-white text-slate-900 shadow-xs border border-slate-200'
                    : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <span>👩‍🏫</span>
                <span>차량선생님 대체 및 휴식</span>
                {substituteForm.teacherIsActive && (
                  <span className="w-2 h-2 rounded-full bg-blue-600"></span>
                )}
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-3.5 text-xs">
              {substituteFormTab === 'driver' ? (
                <>
                  {/* 1. 현재 정규 기사 상태 요약 바 */}
                  <div className="p-3 rounded-2xl bg-slate-50 border border-slate-200 flex items-center justify-between">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs text-slate-500 font-bold shrink-0">정규 기사</span>
                      <span className="text-sm font-extrabold text-slate-900 truncate">{substituteModalBus.driverName || '미등록'}</span>
                      {substituteModalBus.driverPhone && (
                        <span className="text-xs text-slate-500 font-mono shrink-0">({substituteModalBus.driverPhone})</span>
                      )}
                    </div>
                    {substituteForm.driverIsActive ? (
                      <span className="px-2 py-0.5 bg-amber-100 text-amber-900 border border-amber-300 font-extrabold rounded-md text-xs flex items-center gap-1 shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-ping"></span>
                        휴식 중 (대체 운행)
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 font-bold rounded-md text-xs shrink-0">
                        정상 운행 중
                      </span>
                    )}
                  </div>

                  {/* 2. 휴식 사유 및 대체 기사 배정 영역 */}
                  <div className="space-y-3 bg-white p-3.5 rounded-2xl border border-slate-200 shadow-2xs">
                    {/* 휴식 사유 */}
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-xs font-extrabold text-slate-800 shrink-0">휴식 사유</label>
                      <div className="flex items-center gap-1.5 flex-1 max-w-[280px]">
                        <select
                          value={['연차 휴가', '병가 / 입원', '경조사', '차량 긴급 정비'].includes(substituteForm.driverReason) ? substituteForm.driverReason : '직접입력'}
                          onChange={e => {
                            if (e.target.value !== '직접입력') {
                              setSubstituteForm({ ...substituteForm, driverReason: e.target.value });
                            }
                          }}
                          className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-800 outline-none cursor-pointer"
                        >
                          <option value="연차 휴가">연차 휴가</option>
                          <option value="병가 / 입원">병가 / 입원</option>
                          <option value="경조사">경조사</option>
                          <option value="차량 긴급 정비">차량 긴급 정비</option>
                          <option value="직접입력">기타 (직접 입력)</option>
                        </select>
                      </div>
                    </div>

                    {!['연차 휴가', '병가 / 입원', '경조사', '차량 긴급 정비'].includes(substituteForm.driverReason) && (
                      <input
                        type="text"
                        value={substituteForm.driverReason}
                        onChange={e => setSubstituteForm({ ...substituteForm, driverReason: e.target.value })}
                        placeholder="사유를 직접 입력하세요"
                        className="w-full px-3 py-1.5 border border-slate-300 rounded-xl outline-none text-xs font-semibold animate-fade-in"
                      />
                    )}

                    {/* 대체 기사 선택 (드롭다운) */}
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-extrabold text-slate-800">대체 기사 배정</label>
                        <span className="text-[10px] text-blue-600 font-bold">계정 자동 매칭</span>
                      </div>
                      <select
                        value={substituteForm.selectedDriverPreset || 'current_default'}
                        onChange={(e) => handleSelectDriverPreset(e.target.value)}
                        className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-bold text-slate-800 outline-none focus:ring-2 focus:ring-blue-500 shadow-2xs cursor-pointer"
                      >
                        <optgroup label="현재 및 다른 호차 전용 계정">
                          {getSubstituteDriverPresets(substituteModalBus).filter(p => p.category !== '예비 기사 풀 (공용)').map(p => (
                            <option key={p.key} value={p.key}>{p.label}</option>
                          ))}
                        </optgroup>
                        <optgroup label="공용 예비 기사 풀 (Spare Pool)">
                          {getSubstituteDriverPresets(substituteModalBus).filter(p => p.category === '예비 기사 풀 (공용)').map(p => (
                            <option key={p.key} value={p.key}>{p.label}</option>
                          ))}
                        </optgroup>
                        <option value="custom">➕ 직접 성명/연락처 입력 (사용자 지정)</option>
                      </select>
                    </div>

                    {/* 배정 기사 정보 요약 or 직접 입력 */}
                    {substituteForm.selectedDriverPreset === 'custom' ? (
                      <div className="grid grid-cols-2 gap-2 pt-1 animate-fade-in">
                        <input
                          type="text"
                          value={substituteForm.driverName}
                          onChange={e => setSubstituteForm({ ...substituteForm, driverName: e.target.value })}
                          placeholder="대체 기사 성명"
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-bold"
                        />
                        <input
                          type="text"
                          value={substituteForm.driverPhone}
                          onChange={e => setSubstituteForm({ ...substituteForm, driverPhone: formatPhoneNumber(e.target.value) })}
                          placeholder="연락처 (010-0000-0000)"
                          maxLength={13}
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-bold"
                        />
                      </div>
                    ) : (
                      <div className="flex items-center justify-between bg-slate-50 px-3 py-2 rounded-xl border border-slate-200 text-xs">
                        <span className="font-extrabold text-slate-800 flex items-center gap-1.5 truncate">
                          <span className="text-slate-400 font-normal">배정 기사:</span>
                          {substituteForm.driverName || '대체 기사님'}
                          <span className="text-slate-500 font-mono text-[11px]">({substituteForm.driverPhone})</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => handleSelectDriverPreset('custom')}
                          className="text-[11px] font-bold text-slate-500 hover:text-blue-600 underline shrink-0 cursor-pointer"
                        >
                          직접 수정
                        </button>
                      </div>
                    )}

                    {/* 3. 기사 앱 로그인 계정 (원클릭 복사 바) */}
                    <div className="bg-slate-100/90 rounded-xl p-2.5 border border-slate-200 flex items-center justify-between text-xs">
                      <div className="min-w-0 pr-2">
                        <span className="text-[10px] text-slate-500 font-bold block">기사 앱 로그인 정보</span>
                        <span className="font-mono font-bold text-slate-800 truncate block text-[11px]">
                          {substituteForm.driverEmail} / {substituteForm.driverPassword}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(`아이디: ${substituteForm.driverEmail}\n비밀번호: ${substituteForm.driverPassword}`);
                          alert('대체 기사 계정 정보가 클립보드에 복사되었습니다.');
                        }}
                        className="px-2.5 py-1 bg-white hover:bg-slate-200 text-slate-700 font-bold text-[11px] rounded-lg border border-slate-200 shrink-0 shadow-2xs cursor-pointer"
                        title="아이디와 비밀번호 한 번에 복사"
                      >
                        계정 복사
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  {/* 차량선생님 탭 컴팩트 폼 */}
                  <div className="p-3 rounded-2xl bg-slate-50 border border-slate-200 flex items-center justify-between">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs text-slate-500 font-bold shrink-0">정규 차량선생님</span>
                      <span className="text-sm font-extrabold text-slate-900 truncate">{substituteModalBus.teacherName || '미등록'}</span>
                      {substituteModalBus.teacherPhone && (
                        <span className="text-xs text-slate-500 font-mono shrink-0">({substituteModalBus.teacherPhone})</span>
                      )}
                    </div>
                    {substituteForm.teacherIsActive ? (
                      <span className="px-2 py-0.5 bg-blue-100 text-blue-900 border border-blue-300 font-extrabold rounded-md text-xs flex items-center gap-1 shrink-0">
                        <span className="w-1.5 h-1.5 rounded-full bg-blue-600"></span>
                        휴식 중 (대체 차량선생님)
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 font-bold rounded-md text-xs shrink-0">
                        정상 탑승 중
                      </span>
                    )}
                  </div>

                  <div className="space-y-3 bg-white p-3.5 rounded-2xl border border-slate-200 shadow-2xs">
                    {/* 교사 휴식 사유 */}
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-xs font-extrabold text-slate-800 shrink-0">휴식 사유</label>
                      <div className="flex items-center gap-1.5 flex-1 max-w-[280px]">
                        <input
                          type="text"
                          value={substituteForm.teacherReason}
                          onChange={e => setSubstituteForm({ ...substituteForm, teacherReason: e.target.value })}
                          placeholder="예: 병가, 개인사정, 연차 등"
                          className="w-full px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-800 outline-none"
                        />
                      </div>
                    </div>

                    {/* 대체 교사 선택 드롭다운 */}
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-extrabold text-slate-800">대체 교사 배정</label>
                        <span className="text-[10px] text-blue-600 font-bold">계정 자동 매칭</span>
                      </div>
                      <select
                        value={substituteForm.selectedTeacherPreset || 'current_default'}
                        onChange={(e) => handleSelectTeacherPreset(e.target.value)}
                        className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl text-xs font-bold text-slate-800 outline-none focus:ring-2 focus:ring-blue-500 shadow-2xs cursor-pointer"
                      >
                        <optgroup label="현재 및 다른 호차 전용 계정">
                          {getSubstituteTeacherPresets(substituteModalBus).filter(p => p.category !== '예비 교사 풀 (공용)').map(p => (
                            <option key={p.key} value={p.key}>{p.label}</option>
                          ))}
                        </optgroup>
                        <optgroup label="공용 예비 교사 풀 (Spare Pool)">
                          {getSubstituteTeacherPresets(substituteModalBus).filter(p => p.category === '예비 교사 풀 (공용)').map(p => (
                            <option key={p.key} value={p.key}>{p.label}</option>
                          ))}
                        </optgroup>
                        <option value="custom">➕ 직접 성명/연락처 입력 (사용자 지정)</option>
                      </select>
                    </div>

                    {substituteForm.selectedTeacherPreset === 'custom' ? (
                      <div className="grid grid-cols-2 gap-2 pt-1 animate-fade-in">
                        <input
                          type="text"
                          value={substituteForm.teacherName}
                          onChange={e => setSubstituteForm({ ...substituteForm, teacherName: e.target.value })}
                          placeholder="대체 교사 성명"
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-bold"
                        />
                        <input
                          type="text"
                          value={substituteForm.teacherPhone}
                          onChange={e => setSubstituteForm({ ...substituteForm, teacherPhone: formatPhoneNumber(e.target.value) })}
                          placeholder="연락처 (010-0000-0000)"
                          maxLength={13}
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg text-xs font-bold"
                        />
                      </div>
                    ) : (
                      <div className="flex items-center justify-between bg-slate-50 px-3 py-2 rounded-xl border border-slate-200 text-xs">
                        <span className="font-extrabold text-slate-800 flex items-center gap-1.5 truncate">
                          <span className="text-slate-400 font-normal">배정 교사:</span>
                          {substituteForm.teacherName || '대체 교사님'}
                          <span className="text-slate-500 font-mono text-[11px]">({substituteForm.teacherPhone})</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => handleSelectTeacherPreset('custom')}
                          className="text-[11px] font-bold text-slate-500 hover:text-blue-600 underline shrink-0 cursor-pointer"
                        >
                          직접 수정
                        </button>
                      </div>
                    )}

                    <div className="bg-slate-100/90 rounded-xl p-2.5 border border-slate-200 flex items-center justify-between text-xs">
                      <div className="min-w-0 pr-2">
                        <span className="text-[10px] text-slate-500 font-bold block">교사 앱 로그인 정보</span>
                        <span className="font-mono font-bold text-slate-800 truncate block text-[11px]">
                          {substituteForm.teacherEmail} / {substituteForm.teacherPassword}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(`아이디: ${substituteForm.teacherEmail}\n비밀번호: ${substituteForm.teacherPassword}`);
                          alert('대체 교사 계정 정보가 클립보드에 복사되었습니다.');
                        }}
                        className="px-2.5 py-1 bg-white hover:bg-slate-200 text-slate-700 font-bold text-[11px] rounded-lg border border-slate-200 shrink-0 shadow-2xs cursor-pointer"
                        title="아이디와 비밀번호 한 번에 복사"
                      >
                        계정 복사
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Modal Actions Footer */}
            <div className="p-4 border-t border-slate-100 bg-slate-50 flex items-center justify-between gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setSubstituteModalBus(null)}
                className="px-4 py-2 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 font-bold rounded-xl text-xs transition-colors cursor-pointer"
              >
                닫기
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleSaveSubstituteStaff('SAVE_ONLY')}
                  className="px-3.5 py-2 bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 font-bold rounded-xl text-xs transition-colors cursor-pointer"
                >
                  설정만 저장
                </button>

                {substituteFormTab === 'driver' ? (
                  substituteForm.driverIsActive ? (
                    <button
                      type="button"
                      onClick={() => handleSaveSubstituteStaff('RESTORE_DRIVER')}
                      className="py-2 px-4 bg-slate-900 hover:bg-black text-white font-extrabold rounded-xl text-xs transition-all shadow-md flex items-center gap-1.5 cursor-pointer"
                    >
                      <span>🔙 원래 기사 복귀</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleSaveSubstituteStaff('ACTIVATE_DRIVER')}
                      className="py-2 px-4 bg-blue-600 hover:bg-blue-700 text-white font-extrabold rounded-xl text-xs transition-all shadow-md flex items-center gap-1.5 cursor-pointer"
                    >
                      <span>🚀 대체 운행 시작</span>
                    </button>
                  )
                ) : (
                  substituteForm.teacherIsActive ? (
                    <button
                      type="button"
                      onClick={() => handleSaveSubstituteStaff('RESTORE_TEACHER')}
                      className="py-2 px-4 bg-slate-900 hover:bg-black text-white font-extrabold rounded-xl text-xs transition-all shadow-md flex items-center gap-1.5 cursor-pointer"
                    >
                      <span>🔙 원래 차량선생님 복귀</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleSaveSubstituteStaff('ACTIVATE_TEACHER')}
                      className="py-2 px-4 bg-blue-600 hover:bg-blue-700 text-white font-extrabold rounded-xl text-xs transition-all shadow-md flex items-center gap-1.5 cursor-pointer"
                    >
                      <span>🚀 대체 차량선생님 활성화</span>
                    </button>
                  )
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 엑셀 다운로드 OTP 2차 보안 인증 모달 - Premium Redesign */}
      {isOtpModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-md z-[9999] flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-md overflow-hidden border border-slate-100 transition-all">
            {/* Header */}
            <div className="bg-gradient-to-r from-slate-900 via-slate-800 to-emerald-950 px-6 py-5 text-white flex items-center justify-between">
              <div className="flex items-center gap-3.5">
                <div className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-500/40 backdrop-blur-xs flex items-center justify-center text-xl text-emerald-400">
                  🔒
                </div>
                <div>
                  <h3 className="text-base font-extrabold tracking-tight">2단계 보안 승인 (Google OTP)</h3>
                  <p className="text-xs text-slate-400">명단 엑셀 다운로드를 위한 2차 인증</p>
                </div>
              </div>
              <button 
                type="button" 
                onClick={() => {
                  setIsOtpModalOpen(false);
                  setOtpCode('');
                  setOtpError('');
                }}
                className="text-slate-400 hover:text-white p-1.5 rounded-xl hover:bg-white/10 transition-colors cursor-pointer"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Body */}
            <form onSubmit={handleVerifyOtpAndExport} className="p-6 space-y-5">
              {/* Target Summary Chips (No icons) */}
              <div className="p-3.5 bg-slate-50/90 rounded-2xl border border-slate-200/80">
                <p className="text-[11px] font-bold text-slate-500 mb-2 tracking-wide uppercase">다운로드 대상 요약</p>
                <div className="flex flex-wrap gap-1.5">
                  {exportTargets.students && (
                    <span className="inline-flex items-center px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-100/80 text-emerald-800 border border-emerald-200">
                      원생 ({students.length}명)
                    </span>
                  )}
                  {exportTargets.teachers && (
                    <span className="inline-flex items-center px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-100/80 text-blue-800 border border-blue-200">
                      교사 ({teachers.length}명)
                    </span>
                  )}
                  {exportTargets.drivers && (
                    <span className="inline-flex items-center px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-100/80 text-amber-800 border border-amber-200">
                      기사 ({buses.length}대)
                    </span>
                  )}
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-800 mb-1.5">
                  인증 코드 6자리 입력
                </label>
                <p className="text-xs text-slate-500 mb-3 leading-relaxed">
                  스마트폰의 <span className="font-semibold text-slate-700">Google Authenticator</span> 앱을 열고 표시된 6자리 번호를 입력하세요.
                </p>
                <input 
                  type="text" 
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={6} 
                  autoFocus
                  placeholder="000000" 
                  value={otpCode} 
                  onChange={e => {
                    const val = e.target.value.replace(/[^0-9]/g, '');
                    setOtpCode(val);
                    if (otpError) setOtpError('');
                  }} 
                  className="w-full px-4 py-3.5 bg-slate-50 border-2 border-slate-200 focus:border-emerald-500 focus:bg-white focus:ring-4 focus:ring-emerald-500/10 rounded-2xl text-center text-3xl font-mono tracking-[0.35em] outline-none transition-all placeholder:text-slate-300 font-extrabold"
                  required
                />
              </div>

              {otpError && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2 text-rose-600 text-xs">
                  <svg className="w-4 h-4 shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <span className="leading-relaxed font-semibold">{otpError}</span>
                </div>
              )}

              <div className="flex gap-2.5 pt-2">
                <button 
                  type="button" 
                  onClick={() => {
                    setIsOtpModalOpen(false);
                    setOtpCode('');
                    setOtpError('');
                  }}
                  disabled={isVerifyingOtp}
                  className="flex-1 py-3 px-4 bg-slate-100 text-slate-700 rounded-xl text-sm font-bold hover:bg-slate-200 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  취소
                </button>
                <button 
                  type="submit" 
                  disabled={isVerifyingOtp || otpCode.length !== 6}
                  className="flex-2 py-3 px-4 bg-gradient-to-r from-emerald-600 to-teal-600 text-white rounded-xl text-sm font-bold shadow-md shadow-emerald-600/20 hover:shadow-lg hover:shadow-emerald-600/30 transition-all disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer active:scale-[0.99]"
                >
                  {isVerifyingOtp ? (
                    <>
                      <svg className="animate-spin h-4 w-4 text-white" viewBox="0 0 24 24" fill="none">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
                      </svg>
                      <span>인증 확인 중...</span>
                    </>
                  ) : (
                    <>
                      <span>인증 및 다운로드</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* Real-time Director Alert Floating Toast */}
      {directorAlertToast && (
        <div className="fixed top-5 right-6 z-[9999] max-w-sm w-full bg-white/95 backdrop-blur-md rounded-2xl shadow-2xl border-2 border-amber-300 p-4 animate-bounce-short transition-all">
          <div className="flex items-start gap-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 shadow-xs ${
              directorAlertToast.category === 'ALL_BOARDED' ? 'bg-emerald-100 text-emerald-600' :
              directorAlertToast.category === 'ABSENT' ? 'bg-rose-100 text-rose-600' :
              directorAlertToast.category === 'PICKUP' ? 'bg-blue-100 text-blue-600' :
              directorAlertToast.category === 'SHUTTLE_REQUEST' ? 'bg-amber-100 text-amber-600' :
              directorAlertToast.category === 'PAYMENT_DECISION' ? 'bg-emerald-100 text-emerald-600' :
              'bg-indigo-100 text-indigo-600'
            }`}>
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
              </svg>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-1 mb-0.5">
                <span className={`text-[10px] font-black uppercase px-1.5 py-0.5 rounded ${
                  directorAlertToast.category === 'ALL_BOARDED' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                }`}>
                  {directorAlertToast.category === 'ALL_BOARDED' ? '전원 탑승 완료' :
                   directorAlertToast.category === 'ABSENT' ? '결석 알림' :
                   directorAlertToast.category === 'PICKUP' ? '개별 픽업' :
                   directorAlertToast.category === 'SHUTTLE_REQUEST' ? '셔틀 신청' :
                   directorAlertToast.category === 'PAYMENT_DECISION' ? '결재 완료' :
                   directorAlertToast.category === 'PAYMENT_REQUEST' ? '결재 상신' : '실시간 알림'}
                </span>
                <span className="text-[10px] text-slate-400">방금 전</span>
              </div>
              <h4 className="text-xs font-black text-slate-800 truncate">{directorAlertToast.title}</h4>
              <p className="text-[11px] text-slate-600 mt-0.5 line-clamp-2 leading-tight">{directorAlertToast.message}</p>
              
              <div className="flex items-center gap-2 mt-2.5 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={handleOpenNotificationRoom}
                  className="flex-1 py-1 px-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[11px] font-bold transition shadow-xs flex items-center justify-center gap-1"
                >
                  <span>알림방 바로가기</span>
                  <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => setDirectorAlertToast(null)}
                  className="py-1 px-2 text-slate-400 hover:text-slate-600 text-[11px] font-medium"
                >
                  닫기
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
