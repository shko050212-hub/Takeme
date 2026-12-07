import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import L from 'leaflet';
import { MapContainer, TileLayer, Marker, Popup, Polyline, useMap } from './map/MapKit';
import BoardViewer from './board/BoardViewer';
import MessagePanel from './MessagePanel';
import LogViewer from './LogViewer';
import { API_BASE_URL } from './config';
import { formatTeacherName } from './utils/teacherUtil';
import { getHomonymInfo } from './utils/homonymUtil';
import { compressImage } from './utils/imageCompressor';

function LiveRouteAutoFit({ points, focusKey }) {
  const map = useMap();
  const lastFitKeyRef = useRef('');
  useEffect(() => {
    if (!map || !Array.isArray(points) || points.length === 0) return;
    if (lastFitKeyRef.current === focusKey) return;
    const validPts = points.filter(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && (p[0] !== 0 || p[1] !== 0));
    if (validPts.length === 0) return;
    lastFitKeyRef.current = focusKey;
    try {
      if (validPts.length === 1) {
        map.setView(validPts[0], 15);
      } else {
        map.fitBounds(validPts, { padding: [40, 40], maxZoom: 16 });
      }
    } catch (_) {}
  }, [map, points, focusKey]);
  return null;
}

function createBusMapIcon(label, bgColor) {
  return L.divIcon({
    className: 'custom-bus-marker',
    html: `<div style="display:flex;align-items:center;gap:4px;padding:4px 8px;border-radius:9999px;background:${bgColor};color:#fff;font-weight:900;font-size:11px;white-space:nowrap;border:2px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,0.3);">${label}</div>`,
    iconSize: [72, 26],
    iconAnchor: [36, 13],
  });
}

function createAcademyMapIcon(name) {
  return L.divIcon({
    className: 'custom-academy-marker',
    html: `<div style="padding:4px 8px;border-radius:10px;background:#1e40af;color:#fff;font-weight:900;font-size:11px;white-space:nowrap;border:2px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,0.28);">${name || '유치원'}</div>`,
    iconSize: [80, 26],
    iconAnchor: [40, 13],
  });
}

function createStopMapIcon(num, isDone, isMyClass) {
  const bg = isDone ? '#94a3b8' : isMyClass ? '#059669' : '#2563eb';
  const ring = isMyClass && !isDone ? 'box-shadow:0 0 0 3px rgba(16,185,129,0.35),0 2px 6px rgba(0,0,0,0.25);' : 'box-shadow:0 2px 6px rgba(0,0,0,0.25);';
  return L.divIcon({
    className: 'custom-stop-marker',
    html: `<div style="width:24px;height:24px;border-radius:9999px;background:${bg};color:#fff;font-weight:900;font-size:11px;display:flex;align-items:center;justify-content:center;border:2px solid #fff;${ring}">${num}</div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });
}

// KST(UTC+9) 오늘 날짜 문자열 (YYYY-MM-DD)
function getTodayKST() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// 반 이름 정규화 ('햇살' === '햇살반', 공백 무시)
function normalizeClassKey(name) {
  const s = String(name || '').replace(/\s+/g, '').trim();
  return s.endsWith('반') ? s.slice(0, -1) : s;
}

function isSameClassName(a, b) {
  const na = normalizeClassKey(a);
  const nb = normalizeClassKey(b);
  return Boolean(na && nb && na === nb);
}

// Haversine Distance Helper
function getDistanceKm(lat1, lon1, lat2, lon2) {
  if (!lat1 || !lon1 || !lat2 || !lon2) return 999999;
  const R = 6371; // km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export default function TeacherDashboard({
  currentUser = {},
  academy = {},
  buses = [],
  students = [],
  availableClasses = ['햇살반', '열매반', '풀잎반', '새싹반'],
  selectedAcademyId,
  activeEducationLevel = '유치원',
  busLocations = {},
  operatingBuses = {},
  socket,
  onLogout,
  onRefreshData,
  boardPosts = [],
  setBoardPosts,
}) {
  // Navigation State on Left Rail: 'home' | 'shuttle' | 'board' | 'cloud'
  const [activeNavTab, setActiveNavTab] = useState('home');

  // Homeroom shuttle status state
  const [homeroomStatus, setHomeroomStatus] = useState(null);
  const [isHomeroomLoading, setIsHomeroomLoading] = useState(false);

  const fetchHomeroomStatus = useCallback(async () => {
    try {
      let token = localStorage.getItem('takeme_token');
      if (!token) {
        try {
          const u = JSON.parse(localStorage.getItem('takeme_user') || '{}');
          token = u?.accessToken;
        } catch (_) {}
      }
      const res = await fetch(`${API_BASE_URL}/teacher/homeroom/shuttle-status`, {
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });
      if (res.ok) {
        const data = await res.json();
        setHomeroomStatus(data);
      }
    } catch (e) {
      console.error('Failed to fetch homeroom shuttle status:', e);
    } finally {
      setIsHomeroomLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeNavTab === 'shuttle') {
      setIsHomeroomLoading(true);
      fetchHomeroomStatus();
      const interval = setInterval(fetchHomeroomStatus, 30000); // 30초마다 자동 갱신
      return () => clearInterval(interval);
    }
  }, [activeNavTab, fetchHomeroomStatus]);

  // Attendance Management State (KST 기준 날짜 + 계정별 캐시 분리)
  const cacheUserPrefix = currentUser?.id ? `u${currentUser.id}` : 'default';
  const [attendanceDate, setAttendanceDate] = useState(() => getTodayKST());
  const [attendanceData, setAttendanceData] = useState(() => {
    try {
      const today = getTodayKST();
      const saved = localStorage.getItem(`takeme_attendance_cache_${cacheUserPrefix}_${today}`);
      if (saved) return JSON.parse(saved);
    } catch (_) {}
    return null;
  });
  const [isAttendanceLoading, setIsAttendanceLoading] = useState(false);
  const [isSubmittingAttendance, setIsSubmittingAttendance] = useState(false);
  // 유치원 도착 5분 전 지오펜싱 실시간 배너 알림
  const [arrivalSoonAlerts, setArrivalSoonAlerts] = useState([]);

  const attendanceLoadedDateRef = useRef(null);

  const attendanceReqSeqRef = useRef(0);

  const fetchAttendance = useCallback(async (date) => {
    const targetDate = date || attendanceDate;
    const reqSeq = ++attendanceReqSeqRef.current;
    const cacheKey = `takeme_attendance_cache_${cacheUserPrefix}_${targetDate}`;

    // 캐시가 있으면 즉시 노출, 미캐시 날짜로 전환 시 이전 날짜 데이터가 남지 않도록 초기화
    try {
      const cached = localStorage.getItem(cacheKey);
      if (cached) {
        setAttendanceData(JSON.parse(cached));
      } else {
        if (attendanceLoadedDateRef.current !== targetDate) {
          setAttendanceData(null);
          setIsAttendanceLoading(true);
        }
      }
    } catch (_) {
      if (attendanceLoadedDateRef.current !== targetDate) {
        setAttendanceData(null);
        setIsAttendanceLoading(true);
      }
    }

    try {
      let token = localStorage.getItem('takeme_token');
      if (!token) {
        try {
          const userStr = localStorage.getItem('takeme_user');
          if (userStr) token = JSON.parse(userStr).accessToken || JSON.parse(userStr).token;
        } catch (_) {}
      }
      const res = await fetch(`${API_BASE_URL}/teacher/homeroom/attendance?date=${targetDate}`, {
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });
      if (res.ok && reqSeq === attendanceReqSeqRef.current) {
        const data = await res.json();
        attendanceLoadedDateRef.current = targetDate;
        setAttendanceData(data);
        try {
          localStorage.setItem(cacheKey, JSON.stringify(data));
        } catch (_) {}
      }
    } catch (e) {
      console.error('Failed to fetch attendance:', e);
    } finally {
      if (reqSeq === attendanceReqSeqRef.current) {
        setIsAttendanceLoading(false);
      }
    }
  }, [attendanceDate, cacheUserPrefix]);

  useEffect(() => {
    if (activeNavTab === 'attendance' || activeNavTab === 'home') {
      fetchAttendance();
    }
  }, [activeNavTab, attendanceDate, fetchAttendance]);

  const handleAttendanceStatusChange = (studentId, status) => {
    setAttendanceData(prev => {
      const baseList = Array.isArray(prev?.students) && prev.students.length > 0
        ? prev.students
        : myStudents.map(s => ({
            studentId: s.id,
            name: s.name,
            status: s.attendanceStatus || 'PRESENT',
            memo: s.attendanceMemo || '',
            isRecorded: Boolean(s.attendanceStatus),
          }));
      const exists = baseList.some(s => Number(s.studentId) === Number(studentId));
      const updatedStudents = exists
        ? baseList.map(s => Number(s.studentId) === Number(studentId) ? { ...s, status, isRecorded: true } : s)
        : [...baseList, { studentId: Number(studentId), status, memo: '', isRecorded: true }];
      const updated = {
        ...(prev || {}),
        students: updatedStudents,
        summary: {
          total: updatedStudents.length,
          present: updatedStudents.filter(s => s.status === 'PRESENT').length,
          absent: updatedStudents.filter(s => s.status === 'ABSENT').length,
          late: updatedStudents.filter(s => s.status === 'LATE').length,
          earlyLeave: updatedStudents.filter(s => s.status === 'EARLY_LEAVE').length,
        }
      };
      try {
        localStorage.setItem(`takeme_attendance_cache_${cacheUserPrefix}_${attendanceDate}`, JSON.stringify(updated));
      } catch (_) {}
      return updated;
    });
  };

  const handleAttendanceMemoChange = (studentId, memo) => {
    setAttendanceData(prev => {
      const baseList = Array.isArray(prev?.students) && prev.students.length > 0
        ? prev.students
        : myStudents.map(s => ({
            studentId: s.id,
            name: s.name,
            status: s.attendanceStatus || 'PRESENT',
            memo: s.attendanceMemo || '',
            isRecorded: Boolean(s.attendanceStatus),
          }));
      const exists = baseList.some(s => Number(s.studentId) === Number(studentId));
      const updatedStudents = exists
        ? baseList.map(s => Number(s.studentId) === Number(studentId) ? { ...s, memo } : s)
        : [...baseList, { studentId: Number(studentId), status: 'PRESENT', memo, isRecorded: true }];
      const updated = { ...(prev || {}), students: updatedStudents };
      try {
        localStorage.setItem(`takeme_attendance_cache_${cacheUserPrefix}_${attendanceDate}`, JSON.stringify(updated));
      } catch (_) {}
      return updated;
    });
  };

  const handleAllPresent = () => {
    setAttendanceData(prev => {
      const baseList = Array.isArray(prev?.students) && prev.students.length > 0
        ? prev.students
        : myStudents.map(s => ({
            studentId: s.id,
            name: s.name,
            status: 'PRESENT',
            memo: s.attendanceMemo || '',
            isRecorded: true,
          }));
      const updatedStudents = baseList.map(s => ({ ...s, status: 'PRESENT', isRecorded: true }));
      const updated = {
        ...(prev || {}),
        students: updatedStudents,
        summary: {
          total: updatedStudents.length,
          present: updatedStudents.length,
          absent: 0,
          late: 0,
          earlyLeave: 0,
        }
      };
      try {
        localStorage.setItem(`takeme_attendance_cache_${cacheUserPrefix}_${attendanceDate}`, JSON.stringify(updated));
      } catch (_) {}
      return updated;
    });
  };

  const handleSubmitAttendance = async () => {
    if (!attendanceData?.students || attendanceData.students.length === 0) {
      alert('출석을 체크할 원아가 없습니다.');
      return;
    }
    try {
      setIsSubmittingAttendance(true);
      let token = localStorage.getItem('takeme_token');
      if (!token) {
        try {
          const userStr = localStorage.getItem('takeme_user');
          if (userStr) token = JSON.parse(userStr).token;
        } catch (_) {}
      }
      const payload = {
        date: attendanceDate,
        attendances: attendanceData.students.map(s => ({
          studentId: s.studentId,
          status: s.status,
          memo: s.memo,
        })),
      };
      const res = await fetch(`${API_BASE_URL}/teacher/homeroom/attendance`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (res.ok && data.success) {
        alert(data.message || '출석부가 성공적으로 제출되었습니다!');
        fetchAttendance(attendanceDate);
      } else {
        alert(data.message || '출석부 제출에 실패했습니다.');
      }
    } catch (e) {
      alert('출석부 제출 중 오류가 발생했습니다.');
    } finally {
      setIsSubmittingAttendance(false);
    }
  };

  // Temporary Cloud Storage State (계정별 캐시 분리)
  const cloudStorageKey = `takeme_teacher_cloud_photos_${cacheUserPrefix}`;
  const [cloudPhotos, setCloudPhotos] = useState(() => {
    try {
      const saved = localStorage.getItem(cloudStorageKey);
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error(e);
    }
    return [];
  });

  const [isUploadingToCloud, setIsUploadingToCloud] = useState(false);
  const [isDraggingOverCloud, setIsDraggingOverCloud] = useState(false);
  const cloudFileInputRef = useRef(null);

  // 서버 미디어 보관함(/routing/media)과 실시간 동기화
  const fetchCloudPhotos = async () => {
    try {
      const token = localStorage.getItem('takeme_token');
      if (!token) return;
      const res = await fetch(`${API_BASE_URL}/routing/media`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          const formatted = data.map(item => ({
            id: item.id,
            name: item.filename || '활동_사진.jpg',
            url: item.url,
            size: item.size ? `${(item.size / (1024 * 1024)).toFixed(2)} MB` : '-',
            uploadedAt: new Date(item.createdAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
          }));
          setCloudPhotos(formatted);
          localStorage.setItem(cloudStorageKey, JSON.stringify(formatted));
        }
      }
    } catch (err) {
      console.warn('Failed to fetch from media API', err);
    }
  };

  useEffect(() => {
    fetchCloudPhotos();
  }, [activeNavTab]);

  useEffect(() => {
    try {
      localStorage.setItem(cloudStorageKey, JSON.stringify(cloudPhotos));
    } catch (e) {
      console.error('Failed to save cloud photos', e);
    }
  }, [cloudPhotos, cloudStorageKey]);

  const processCloudFiles = async (files) => {
    if (!files || files.length === 0) return;
    setIsUploadingToCloud(true);

    const token = localStorage.getItem('takeme_token');
    const newPhotos = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file.type.startsWith('image/')) continue;
      if (file.size > 20 * 1024 * 1024) {
        alert(`${file.name}: 20MB 이하의 이미지만 업로드 가능합니다.`);
        continue;
      }

      try {
        // 업로드 전 브라우저에서 이미지 압축 최적화 (1600px, 80% JPEG)
        const compressed = await compressImage(file);
        const base64Data = compressed.base64Data;
        const uploadFilename = compressed.filename;
        const uploadMime = compressed.mimeType;

        let finalUrl = base64Data;
        let createdId = `${Date.now()}-${i}-${Math.random().toString(36).substring(2, 7)}`;

        try {
          if (token) {
            const res = await fetch(`${API_BASE_URL}/routing/media`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`
              },
              body: JSON.stringify({
                photos: [{
                  base64Data,
                  filename: uploadFilename,
                  mimeType: uploadMime,
                  className: teacherClass || undefined
                }]
              })
            });
            if (res.ok) {
              const resData = await res.json();
              const item = Array.isArray(resData) ? resData[0] : resData;
              if (item?.thumbnailUrl || item?.url) finalUrl = item.thumbnailUrl || item.url;
              if (item?.id) createdId = item.id;
            }
          } else {
            const res = await fetch(`${API_BASE_URL}/routing/board/upload`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                base64Data,
                filename: uploadFilename,
                mimeType: uploadMime
              })
            });
            const data = await res.json();
            if (res.ok && (data.thumbnailUrl || data.url)) {
              finalUrl = data.thumbnailUrl || data.url;
            }
          }
        } catch (netErr) {
          console.warn('Server upload fallback to local data', netErr);
        }

        newPhotos.unshift({
          id: createdId,
          name: file.name,
          url: finalUrl,
          size: (file.size / (1024 * 1024)).toFixed(2) + ' MB',
          uploadedAt: '방금 전'
        });
      } catch (err) {
        console.error('Failed to process file', file.name, err);
      }
    }

    if (newPhotos.length > 0) {
      setCloudPhotos(prev => {
        const updated = [...newPhotos, ...prev];
        localStorage.setItem(cloudStorageKey, JSON.stringify(updated));
        return updated;
      });
    }
    setIsUploadingToCloud(false);
  };

  const handleCloudFileChange = (e) => {
    processCloudFiles(e.target.files);
    e.target.value = '';
  };

  const handleDeleteCloudPhoto = async (photoId) => {
    if (window.confirm('이 사진을 임시 보관함에서 삭제하시겠습니까?')) {
      if (typeof photoId === 'number' || !isNaN(Number(photoId))) {
        try {
          const token = localStorage.getItem('takeme_token');
          if (token) {
            await fetch(`${API_BASE_URL}/routing/media/${photoId}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` }
            });
          }
        } catch (_) {}
      }
      setCloudPhotos(prev => {
        const next = prev.filter(p => p.id !== photoId);
        localStorage.setItem(cloudStorageKey, JSON.stringify(next));
        return next;
      });
    }
  };

  const handleClearAllCloudPhotos = async () => {
    if (cloudPhotos.length === 0) return;
    if (!window.confirm('임시 보관함에 보관된 모든 사진을 서버에서도 함께 삭제하시겠습니까?')) return;
    const token = localStorage.getItem('takeme_token');
    const serverIds = cloudPhotos
      .map(p => p.id)
      .filter(id => typeof id === 'number' || (typeof id === 'string' && /^\d+$/.test(id)));
    if (token && serverIds.length > 0) {
      await Promise.allSettled(
        serverIds.map(id =>
          fetch(`${API_BASE_URL}/routing/media/${id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          })
        )
      );
    }
    setCloudPhotos([]);
    try {
      localStorage.setItem(cloudStorageKey, JSON.stringify([]));
    } catch (_) {}
  };

  const handleDownloadCloudPhoto = (photo) => {
    const token = localStorage.getItem('takeme_token') || '';
    const isServerId = photo?.id && Number(photo.id) < 1e12;
    const downloadUrl = isServerId && token
      ? `${API_BASE_URL}/routing/media/${photo.id}/download?token=${encodeURIComponent(token)}`
      : photo.url;
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = photo.name || 'activity_photo.jpg';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  // Teacher Profile & Class State
  const [localTeacherUser, setLocalTeacherUser] = useState(currentUser);
  const teacherClass = localTeacherUser?.assignedClass || '';
  const isAssigned = Boolean(teacherClass && teacherClass !== '미배정');

  // 마운트 시 담임 프로필(담당 반 변경 포함) 및 최신 알림장 자동 동기화
  useEffect(() => {
    if (!currentUser?.id) return;
    fetch(`${API_BASE_URL}/routing/teacher/profile/${currentUser.id}`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (data && data.assignedClass !== undefined && data.assignedClass !== localTeacherUser?.assignedClass) {
          const updatedUser = { ...localTeacherUser, assignedClass: data.assignedClass };
          setLocalTeacherUser(updatedUser);
          try {
            localStorage.setItem('takeme_user', JSON.stringify(updatedUser));
          } catch (_) {}
        }
      })
      .catch(() => {});
  }, [currentUser?.id]);

  useEffect(() => {
    const acadId = selectedAcademyId || academy?.id || localTeacherUser?.academyId;
    if (!acadId || !setBoardPosts) return;
    fetch(`${API_BASE_URL}/routing/board/posts?academyId=${acadId}`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (Array.isArray(data)) {
          setBoardPosts(data);
        }
      })
      .catch(() => {});
  }, [selectedAcademyId, academy?.id, localTeacherUser?.academyId]);

  // Refresh Teacher Profile (check if Director assigned a class)
  const [isCheckingProfile, setIsCheckingProfile] = useState(false);
  const handleCheckProfile = async () => {
    if (!currentUser?.id) return;
    setIsCheckingProfile(true);
    try {
      const res = await fetch(`${API_BASE_URL}/routing/teacher/profile/${currentUser.id}`);
      if (res.ok) {
        const data = await res.json();
        if (data.assignedClass) {
          const updatedUser = { ...localTeacherUser, assignedClass: data.assignedClass };
          setLocalTeacherUser(updatedUser);
          localStorage.setItem('takeme_user', JSON.stringify(updatedUser));
          alert(`[${data.assignedClass}] 담임으로 배정되었습니다!`);
        } else {
          alert('아직 담당 반이 배정되지 않았습니다. 관리자님께 문의해주세요.');
        }
      }
    } catch (e) {
      alert('프로필 정보를 확인하는 중 오류가 발생했습니다.');
    } finally {
      setIsCheckingProfile(false);
      if (onRefreshData) onRefreshData();
    }
  };

  // Filter students belonging to this teacher's assigned class (className 우선 + '햇살'/'햇살반' 정규화)
  const myStudents = useMemo(() => {
    if (!isAssigned) return [];
    return students.filter(st => {
      const cls = st.className || st.raw?.['반명'] || st.raw?.['반'] || '';
      return isSameClassName(cls, teacherClass);
    });
  }, [students, teacherClass, isAssigned]);

  // Search and status filter
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState('ALL'); // 'ALL' | 'SHUTTLE' | 'PICKUP' | 'ABSENT'

  // Memo / 1:1 Individual Notice Modal State
  const [selectedStudentForMemo, setSelectedStudentForMemo] = useState(null);
  const [memoTitleInput, setMemoTitleInput] = useState('');
  const [memoInput, setMemoInput] = useState('');
  const [viewMode, setViewMode] = useState('cell'); // 'cell' (default) | 'card'
  const [showApprovalHistory, setShowApprovalHistory] = useState(false);
  const [isSavingMemo, setIsSavingMemo] = useState(false);

  // Board Specific State
  const [boardSelectedClass, setBoardSelectedClass] = useState(teacherClass || 'ALL');
  const [boardSearchKeyword, setBoardSearchKeyword] = useState('');
  const [isCreatingBoardPost, setIsCreatingBoardPost] = useState(false);
  const [boardInitialPostType, setBoardInitialPostType] = useState('ALL');

  // 통합 하원 결재 신청 현황 (GET /approval/class-today)
  const [classApprovalRequests, setClassApprovalRequests] = useState([]);
  const [classApprovalHistory, setClassApprovalHistory] = useState([]);
  // 원아 셀 [하원 결재] 모달 상태 (하원 전용 + 주소 검색, 영구 등록 제외)
  const [afternoonModal, setAfternoonModal] = useState(null); // { student, type, address, detailAddress, lat, lng, targetTime, reason, targetBus }
  const [isSubmittingAfternoonReq, setIsSubmittingAfternoonReq] = useState(false);
  const [isGeocodingModalAddr, setIsGeocodingModalAddr] = useState(false);

  // Helper: Non-shuttle student check
  const checkIsNonShuttle = (st) => {
    if (!st) return false;
    if (st.isNotRiding) return true;
    const raw = st.raw || {};
    if (raw['미탑승'] === true || raw['미탑승'] === 'O' || raw['미탑승'] === 'true' || raw['미탑승'] === '미탑승') return true;
    if (raw['차량미탑승'] === true || raw['차량미탑승'] === 'O' || raw['차량미탑승'] === 'true' || raw['차량미탑승'] === '미탑승') return true;
    if (!st.assignedBusId && !st.assignedDepartureBusId) return true;
    return false;
  };

  // 당일 출석부 상태 조회 헬퍼 (오늘 조회 시에만 서버 initial-state 폴백, 과거/미래 날짜 혼입 방지)
  const getStudentAttendanceStatus = useCallback((st) => {
    if (!st) return null;
    const isTodaySelected = attendanceDate === getTodayKST();
    const fromTab = attendanceData?.students?.find(s => Number(s.studentId) === Number(st.id));
    if (fromTab && fromTab.isRecorded) return fromTab.status;
    if (!isTodaySelected) return null;
    if (st.attendanceStatus) return st.attendanceStatus;
    if (st.raw?.attendanceStatus) return st.raw.attendanceStatus;
    if (st.isAbsence) return 'ABSENT';
    if (st.isLateness) return 'LATE';
    return null;
  }, [attendanceData, attendanceDate]);

  // 원아별 최신 당일 결재 신청 맵 (GET /approval/class-today)
  const rideRequests = useMemo(() => {
    const map = {};
    (classApprovalRequests || []).forEach(r => {
      const stId = Number(r.student?.id || r.studentId);
      if (stId && !map[stId]) {
        map[stId] = {
          id: r.id,
          studentId: stId,
          studentName: r.studentName || r.student?.adminDisplayName || r.student?.name || '',
          type: r.type,
          typeKr: r.typeKr || r.type,
          direction: r.direction || 'AFTERNOON',
          status: r.status || 'PENDING',
          vehicleId: r.targetVehicle?.id || r.targetVehicleId || null,
          busNumber: r.busNumber || r.targetVehicle?.busNumber || '',
          boardingLocation: r.targetAddress || r.newAddress || r.address || '',
          targetTime: r.targetTime || '',
          reason: r.reason || '',
          rejectionReason: r.rejectionReason || '',
          createdAt: r.createdAt,
        };
      }
    });
    return map;
  }, [classApprovalRequests]);

  // Helper: Effective Board Status (당일 Override·출석부·승인 내역 모두 반영)
  const getStudentEffectiveBoardStatus = (st) => {
    if (!st) return 'WAITING';
    const att = getStudentAttendanceStatus(st);
    const req = rideRequests[st.id];
    if (st.isAbsence || att === 'ABSENT' || st.boardStatus === 'ABSENT') return 'ABSENT';
    if (att === 'EARLY_LEAVE') return 'SELF_PICKUP';
    if (st.isPickup || (req && req.status === 'APPROVED' && (req.type === 'PICKUP' || req.type === 'INDIVIDUAL_DISMISSAL' || req.type === 'NO_SHUTTLE'))) {
      return 'SELF_PICKUP';
    }
    if (req && req.status === 'APPROVED' && (req.type === 'ONE_TIME_BOARDING' || req.type === 'CHANGE_LOCATION')) {
      return 'WAITING';
    }
    if (st.boardStatus) return st.boardStatus;
    if (checkIsNonShuttle(st)) return 'SELF_PICKUP';
    return 'WAITING';
  };

  // Helper: Bus Proximity Calculation (좌표 기준 가장 가까운 차량 탐색 - 반경 무관)
  const findNearestBusForCoords = useCallback((lat, lng, studentId = null) => {
    if (!lat || !lng || isNaN(Number(lat)) || isNaN(Number(lng)) || !buses.length) {
      return { bus: buses[0] || null, distance: 999999, label: buses[0] ? '기본 차량' : '차량 정보 없음' };
    }
    const sLat = Number(lat);
    const sLng = Number(lng);
    let bestBus = buses[0];
    let bestDist = Infinity;

    for (const bus of buses) {
      let minDist = Infinity;
      const poly = bus.polygon || bus.polygonCoordinates || [];
      if (Array.isArray(poly)) {
        poly.forEach(pt => {
          const pLat = Array.isArray(pt) ? pt[0] : pt?.lat;
          const pLng = Array.isArray(pt) ? pt[1] : pt?.lng;
          if (pLat && pLng) {
            const d = getDistanceKm(sLat, sLng, pLat, pLng);
            if (d < minDist) minDist = d;
          }
        });
      }
      (students || []).forEach(other => {
        if (other.id !== studentId && !other.isNotRiding && (other.assignedBusId === bus.id || other.assignedDepartureBusId === bus.id)) {
          const oLat = other.latitude || other.lat;
          const oLng = other.longitude || other.lng;
          if (oLat && oLng) {
            const d = getDistanceKm(sLat, sLng, oLat, oLng);
            if (d < minDist) minDist = d;
          }
        }
      });
      if (minDist < bestDist) {
        bestDist = minDist;
        bestBus = bus;
      }
    }

    const label = !Number.isFinite(bestDist)
      ? '가장 가까운 차량 자동 매칭'
      : bestDist < 1
      ? `약 ${Math.round(bestDist * 1000)}m 근접`
      : `약 ${bestDist.toFixed(1)}km 근접`;
    return { bus: bestBus, distance: bestDist, label };
  }, [buses, students]);

  // Fetch Class Approval Requests (오늘 현황 + 최근 히스토리)
  const fetchClassApprovals = useCallback(async () => {
    try {
      const token = localStorage.getItem('takeme_token');
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      const [todayRes, monthRes] = await Promise.all([
        fetch(`${API_BASE_URL}/approval/class-today?scope=today`, { headers }),
        fetch(`${API_BASE_URL}/approval/class-today?scope=month`, { headers }),
      ]);
      if (todayRes.ok) {
        const d = await todayRes.json();
        setClassApprovalRequests(Array.isArray(d?.requests) ? d.requests : []);
      }
      if (monthRes.ok) {
        const d = await monthRes.json();
        setClassApprovalHistory(Array.isArray(d?.requests) ? d.requests : []);
      }
    } catch (e) {
      console.warn('Failed to load class approval requests', e);
    }
  }, []);

  useEffect(() => {
    fetchClassApprovals();
  }, [fetchClassApprovals, localTeacherUser?.email, selectedAcademyId]);

  // Daily Schedule Preset & DB Sync (웹 ↔ 담임 앱 ↔ 원장 반관리 ↔ 학부모 앱 실시간 공유)
  const defaultSchedulePreset = [
    { id: 1, time: '09:00 ~ 09:30', title: '등원 및 자유놀이', desc: '밝은 인사와 함께 원아 맞이 및 체온 점검' },
    { id: 2, time: '09:30 ~ 10:10', title: '오전 간식 & 아침 모임', desc: '제철 과일 간식 및 일과 소개' },
    { id: 3, time: '10:10 ~ 11:20', title: '오전 주제 활동', desc: '연령별 누리과정 및 실내외 놀이 활동' },
    { id: 4, time: '11:20 ~ 12:30', title: '점심 식사 및 양치 지도', desc: '식사 지도 및 올바른 양치 습관 형성' },
    { id: 5, time: '12:30 ~ 14:00', title: '낮잠 및 휴식 시간', desc: '정적인 실내 휴식 및 낮잠' },
    { id: 6, time: '14:00 ~ 15:00', title: '오후 간식 및 신체 놀이', desc: '간식 섭취 및 신체 율동 시간' },
    { id: 7, time: '15:00 ~ 16:00', title: '1차 셔틀 하원 인솔', desc: '개인 물품 정리 및 1차 통학 차량 탑승' },
    { id: 8, time: '16:30 ~ 17:30', title: '2차 셔틀 하원 및 통합 보육', desc: '2차 하원 차량 탑승 및 연장 보육반 인계' },
  ];

  const [scheduleItems, setScheduleItems] = useState(defaultSchedulePreset);
  const [isScheduleModalOpen, setIsScheduleModalOpen] = useState(false);
  const [editingScheduleList, setEditingScheduleList] = useState([]);
  const [isSavingSchedule, setIsSavingSchedule] = useState(false);

  const fetchClassSchedule = useCallback(async () => {
    if (!teacherClass) return;
    try {
      const acadId = selectedAcademyId || academy?.id || localTeacherUser?.academyId || '';
      const q = `${acadId ? `academyId=${acadId}&` : ''}className=${encodeURIComponent(teacherClass)}`;
      const res = await fetch(`${API_BASE_URL}/routing/class-schedule?${q}`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.items) && data.items.length > 0) {
          setScheduleItems(data.items);
        }
      }
    } catch (_) {}
  }, [teacherClass, selectedAcademyId, academy?.id, localTeacherUser?.academyId]);

  useEffect(() => {
    fetchClassSchedule();
  }, [fetchClassSchedule]);

  const handleSaveSchedule = async () => {
    setIsSavingSchedule(true);
    try {
      const acadId = selectedAcademyId || academy?.id || localTeacherUser?.academyId;
      const res = await fetch(`${API_BASE_URL}/routing/class-schedule`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          academyId: acadId,
          className: teacherClass,
          items: editingScheduleList,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        setScheduleItems(Array.isArray(data?.items) ? data.items : editingScheduleList);
        setIsScheduleModalOpen(false);
        alert('오늘의 수업·일과 일정이 저장되었습니다. (담임 앱·원장 반관리·학부모 앱에 실시간 반영)');
      } else {
        const err = await res.json().catch(() => ({}));
        alert(err.message || '일정 저장에 실패했습니다.');
      }
    } catch (_) {
      alert('서버 연결 중 오류가 발생했습니다.');
    } finally {
      setIsSavingSchedule(false);
    }
  };

  // 기사 앱 스타일 실시간 셔틀 지도 모달 상태 (목적지·도로노선·예상시간)
  const [selectedBusForMap, setSelectedBusForMap] = useState(null);
  const [liveRouteData, setLiveRouteData] = useState(null);
  const [isLoadingLiveRoute, setIsLoadingLiveRoute] = useState(false);

  const fetchVehicleLiveRoute = useCallback(async (busId) => {
    if (!busId) return;
    setIsLoadingLiveRoute(true);
    try {
      const res = await fetch(`${API_BASE_URL}/teacher/vehicle/${busId}/live-route`);
      if (res.ok) {
        const data = await res.json();
        setLiveRouteData(data);
      }
    } catch (_) {
    } finally {
      setIsLoadingLiveRoute(false);
    }
  }, []);

  const openBusMapModal = useCallback((bus) => {
    setSelectedBusForMap(bus);
    setLiveRouteData(null);
    fetchVehicleLiveRoute(bus.id);
  }, [fetchVehicleLiveRoute]);

  // Real-time socket sync (원아 탑승 · 전원 탑승 · 도착 5분 전 · 노선 · 출결 실시간 반영)
  useEffect(() => {
    if (!socket) return;

    const pushBannerAlert = (alertItem) => {
      setArrivalSoonAlerts(prev => [alertItem, ...prev.filter(a => a.dedupKey !== alertItem.dedupKey)].slice(0, 5));
    };

    const handleRouteUpdated = () => {
      fetchClassApprovals();
      fetchClassSchedule();
      if (selectedBusForMap?.id) fetchVehicleLiveRoute(selectedBusForMap.id);
      if (onRefreshData) onRefreshData();
    };

    const handleStudentStatusChanged = () => {
      fetchAttendance();
      fetchClassApprovals();
      if (selectedBusForMap?.id) fetchVehicleLiveRoute(selectedBusForMap.id);
      if (onRefreshData) onRefreshData();
    };

    const handleChildBoardStatusChanged = (data) => {
      handleStudentStatusChanged();
      if (!data || data.boardStatus !== 'BOARDED') return;
      const isMyClassChild =
        (data.className && teacherClass && isSameClassName(data.className, teacherClass)) ||
        myStudents.some(s => Number(s.id) === Number(data.studentId));
      if (!isMyClassChild) return;
      const matchedBus = buses.find(b => Number(b.id) === Number(data.vehicleId));
      const busLabel = data.busNumber || matchedBus?.name || '셔틀버스';
      pushBannerAlert({
        id: `boarded-${data.studentId}-${Date.now()}`,
        dedupKey: `boarded-${data.studentId}`,
        kind: 'BOARDED',
        badge: '탑승 완료',
        title: `[${busLabel} 탑승] ${data.studentName || '원아'} 원아가 학원차에 탑승했습니다`,
        message: `${teacherClass || '우리 반'} ${data.studentName || '원아'} 원아가 ${busLabel}에 안전하게 탑승했습니다.`,
        timestamp: data.timestamp || new Date().toISOString(),
      });
    };

    const handleAllStudentsBoarded = (data) => {
      if (!data) return;
      const classes = Array.isArray(data.classNames) ? data.classNames : [];
      const involvesMyClass =
        (teacherClass && classes.length > 0 && classes.some(c => isSameClassName(c, teacherClass))) ||
        myStudents.some(s => Number(s.assignedBusId) === Number(data.vehicleId) || Number(s.assignedDepartureBusId) === Number(data.vehicleId));
      if (!involvesMyClass) return;
      const label = data.direction === 'AFTERNOON' ? '하원' : '등원';
      pushBannerAlert({
        id: `allboarded-${data.vehicleId}-${Date.now()}`,
        dedupKey: `allboarded-${data.vehicleId}-${data.direction || 'AM'}`,
        kind: 'ALL_BOARDED',
        badge: '전원 탑승',
        title: data.title || `[${label} 전원 탑승 완료] ${data.vehicleName || '셔틀버스'}`,
        message: data.message || `${data.vehicleName || '셔틀버스'} (${data.totalCount || 0}명) 원아 전원 탑승이 완료되어 출발합니다.`,
        timestamp: data.timestamp || new Date().toISOString(),
      });
      if (selectedBusForMap?.id && Number(selectedBusForMap.id) === Number(data.vehicleId)) {
        fetchVehicleLiveRoute(selectedBusForMap.id);
      }
    };

    const handleAcademyArrivalSoon = (data) => {
      if (!data) return;
      const classes = Array.isArray(data.classNames) ? data.classNames : [];
      if (teacherClass && classes.length > 0 && !classes.some(c => isSameClassName(c, teacherClass))) {
        return;
      }
      pushBannerAlert({
        id: `arr5m-${data.vehicleId || 'bus'}-${Date.now()}`,
        dedupKey: `arr5m-${data.vehicleId || data.busNumber || 'bus'}`,
        kind: 'ARRIVAL_SOON',
        badge: '5분 전 도착',
        title: data.title || `${data.busNumber || '셔틀버스'} 유치원 도착 5분 전`,
        message: data.message || '원아 전원 탑승 완료 후 유치원 도착 5분 전입니다. 마중 준비를 해주세요.',
        busNumber: data.busNumber || '',
        etaMinutes: data.etaMinutes || 5,
        boardedCount: data.boardedCount || 0,
        timestamp: data.timestamp || new Date().toISOString(),
      });
    };

    const handleRoutePathUpdated = (data) => {
      if (!data?.vehicleId) return;
      if (selectedBusForMap?.id && Number(selectedBusForMap.id) === Number(data.vehicleId)) {
        setLiveRouteData(prev =>
          prev
            ? {
                ...prev,
                roadPath: Array.isArray(data.path) ? data.path : prev.roadPath,
                progressIndex: typeof data.progressIndex === 'number' ? data.progressIndex : prev.progressIndex,
              }
            : prev
        );
      }
    };

    socket.on('routeUpdated', handleRouteUpdated);
    socket.on('changeRequestCreated', handleStudentStatusChanged);
    socket.on('changeRequestDecided', handleStudentStatusChanged);
    socket.on('changeRequestCancelled', handleStudentStatusChanged);
    socket.on('studentStatusChanged', handleStudentStatusChanged);
    socket.on('attendanceSubmitted', handleStudentStatusChanged);
    socket.on('childBoardStatusChanged', handleChildBoardStatusChanged);
    socket.on('allStudentsBoarded', handleAllStudentsBoarded);
    socket.on('academyArrivalSoon', handleAcademyArrivalSoon);
    socket.on('routePathUpdated', handleRoutePathUpdated);

    return () => {
      socket.off('routeUpdated', handleRouteUpdated);
      socket.off('changeRequestCreated', handleStudentStatusChanged);
      socket.off('changeRequestDecided', handleStudentStatusChanged);
      socket.off('changeRequestCancelled', handleStudentStatusChanged);
      socket.off('studentStatusChanged', handleStudentStatusChanged);
      socket.off('attendanceSubmitted', handleStudentStatusChanged);
      socket.off('childBoardStatusChanged', handleChildBoardStatusChanged);
      socket.off('allStudentsBoarded', handleAllStudentsBoarded);
      socket.off('academyArrivalSoon', handleAcademyArrivalSoon);
      socket.off('routePathUpdated', handleRoutePathUpdated);
    };
  }, [socket, onRefreshData, fetchClassApprovals, fetchClassSchedule, fetchHomeroomStatus, fetchAttendance, fetchVehicleLiveRoute, selectedBusForMap?.id, teacherClass, myStudents, buses]);

  // 원아 셀 [하원 결재] 모달 열기 (하원 전용 + 주소 입력, 영구 등록 제외)
  const openAfternoonApprovalModal = (student) => {
    const isNonShuttle = checkIsNonShuttle(student);
    const defaultType = isNonShuttle ? 'ONE_TIME_BOARDING' : 'CHANGE_LOCATION';
    const defaultAddr = student.dropoffLocation || student.boardingLocation || student.address || '';
    const lat = student.lat || student.latitude || null;
    const lng = student.lng || student.longitude || null;
    const nearest = findNearestBusForCoords(lat, lng, student.id);
    setAfternoonModal({
      student,
      type: defaultType, // 'CHANGE_LOCATION' | 'ONE_TIME_BOARDING' | 'PICKUP' | 'INDIVIDUAL_DISMISSAL'
      address: defaultAddr,
      detailAddress: '',
      lat,
      lng,
      targetTime: student.raw?.['하원시간'] || '15:30',
      reason: '',
      nearestBus: nearest.bus,
      distanceLabel: nearest.label,
    });
  };

  // Daum 우편번호 도로명 주소 검색 -> 지오코딩 -> 근처 차량 자동 매칭
  const openAfternoonAddressSearch = () => {
    const triggerPostcode = () => {
      new window.daum.Postcode({
        oncomplete: async (data) => {
          const road = data.roadAddress || data.jibunAddress || data.address || '';
          const extra = data.buildingName ? ` (${data.buildingName})` : '';
          const fullAddr = `${road}${extra}`.trim();
          setAfternoonModal(prev => (prev ? { ...prev, address: fullAddr } : prev));
          setIsGeocodingModalAddr(true);
          try {
            const res = await fetch(`${API_BASE_URL}/routing/geocode-bulk`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ addresses: [road, fullAddr] }),
            });
            if (res.ok) {
              const list = await res.json();
              const hit = Array.isArray(list) ? list.find(g => g?.coords?.lat && g?.coords?.lng) : null;
              if (hit?.coords) {
                const nearest = findNearestBusForCoords(hit.coords.lat, hit.coords.lng, afternoonModal?.student?.id);
                setAfternoonModal(prev =>
                  prev
                    ? {
                        ...prev,
                        address: fullAddr,
                        lat: hit.coords.lat,
                        lng: hit.coords.lng,
                        nearestBus: nearest.bus,
                        distanceLabel: nearest.label,
                      }
                    : prev
                );
              }
            }
          } catch (_) {
          } finally {
            setIsGeocodingModalAddr(false);
          }
        },
      }).open();
    };

    if (window.daum && window.daum.Postcode) {
      triggerPostcode();
    } else {
      const script = document.createElement('script');
      script.src = '//t1.daumcdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';
      script.onload = triggerPostcode;
      document.body.appendChild(script);
    }
  };

  // 하원 결재 신청 전송 (POST /approval/request - direction: 'AFTERNOON' 고정, 반경 무관, 근처 차량교사 자동 배정)
  const handleSubmitAfternoonApproval = async () => {
    if (!afternoonModal?.student) return;
    const { student, type, address, detailAddress, lat, lng, targetTime, reason } = afternoonModal;
    const needsLocation = type === 'CHANGE_LOCATION' || type === 'ONE_TIME_BOARDING';
    const fullAddress = `${String(address || '').trim()} ${String(detailAddress || '').trim()}`.trim();

    if (needsLocation && !fullAddress) {
      alert('하차할 주소(위치)를 검색하거나 입력해 주세요.');
      return;
    }

    setIsSubmittingAfternoonReq(true);
    try {
      const res = await fetch(`${API_BASE_URL}/approval/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          studentId: student.id,
          type,
          direction: 'AFTERNOON',
          targetDate: getTodayKST(),
          targetTime: targetTime || undefined,
          newAddress: needsLocation ? fullAddress : undefined,
          newLatitude: needsLocation && lat ? Number(lat) : undefined,
          newLongitude: needsLocation && lng ? Number(lng) : undefined,
          reason: reason?.trim() || (
            type === 'CHANGE_LOCATION'
              ? '담임 하원 하차지 변경 결재 신청'
              : type === 'ONE_TIME_BOARDING'
              ? '담임 오늘 하루 하원 탑승 결재 신청'
              : type === 'INDIVIDUAL_DISMISSAL'
              ? '담임 오늘 개별 하원 신청'
              : '담임 오늘 보호자 직접 픽업 신청'
          ),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success !== false) {
        const assignedBusLabel =
          data.request?.targetVehicle?.busNumber ||
          data.targetVehicle?.busNumber ||
          afternoonModal.nearestBus?.name ||
          '담당 차량';
        alert(
          `[${student.name}] 원아의 하원 결재 신청이 접수되었습니다.\n` +
          (needsLocation
            ? `가장 가까운 [${assignedBusLabel}] 차량선생님과 원장님께 자동으로 결재 요청이 전달되었습니다.`
            : '차량선생님과 원장님께 하원 변경 요청이 전달되었습니다.')
        );
        setAfternoonModal(null);
        fetchClassApprovals();
        if (onRefreshData) onRefreshData();
      } else {
        alert(data.message || '하원 결재 신청에 실패했습니다.');
      }
    } catch (e) {
      alert('서버 연결 중 오류가 발생했습니다.');
    } finally {
      setIsSubmittingAfternoonReq(false);
    }
  };

  useEffect(() => {
    if (teacherClass) {
      setBoardSelectedClass(teacherClass);
    }
  }, [teacherClass]);

  const handleAddScheduleItem = () => {
    setEditingScheduleList(prev => [
      ...prev,
      {
        id: Date.now(),
        time: '14:00 ~ 14:30',
        title: '새 일과 활동',
        desc: '일과 활동 내용을 입력하세요.'
      }
    ]);
  };

  const handleDeleteScheduleItem = (index) => {
    setEditingScheduleList(prev => prev.filter((_, idx) => idx !== index));
  };

  const handleResetSchedulePreset = () => {
    if (window.confirm('기본 표준 유치원 일과로 초기화하시겠습니까?')) {
      setEditingScheduleList(defaultSchedulePreset);
    }
  };

  // Latest NOTICE for class banner (connected to official BoardPost system, '햇살'/'햇살반' 정규화, 개별 알림장 제외)
  const latestClassNotice = useMemo(() => {
    return (
      boardPosts.find(
        p =>
          p.postType === 'NOTICE' &&
          p.visibility !== 'INDIVIDUAL' &&
          (!p.targetClass || isSameClassName(p.targetClass, teacherClass))
      ) || null
    );
  }, [boardPosts, teacherClass]);

  const currentHourMinute = useMemo(() => {
    const now = new Date();
    return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  }, []);

  // Summary counts (출석부 상태 + 승인 유형 정확 반영)
  const summary = useMemo(() => {
    let shuttleCount = 0;
    let pickupCount = 0;
    let absentCount = 0;

    myStudents.forEach(st => {
      const status = getStudentEffectiveBoardStatus(st);
      const rideReq = rideRequests[st.id];
      const isRideShuttleApproved =
        rideReq &&
        rideReq.status === 'APPROVED' &&
        (rideReq.type === 'ONE_TIME_BOARDING' || rideReq.type === 'CHANGE_LOCATION');

      if (status === 'ABSENT' || status === '결석') {
        absentCount++;
      } else if (isRideShuttleApproved) {
        shuttleCount++;
      } else if (status === 'SELF_PICKUP' || status === '부모님직접픽업') {
        pickupCount++;
      } else {
        shuttleCount++;
      }
    });

    return {
      total: myStudents.length,
      shuttle: shuttleCount,
      pickup: pickupCount,
      absent: absentCount,
    };
  }, [myStudents, rideRequests, attendanceData]);

  // Filtered Students
  const displayedStudents = useMemo(() => {
    return myStudents.filter(st => {
      const name = st.name || '';
      const phone = st.parentPhone || st.raw?.['학부모전화번호'] || st.raw?.['연락처'] || '';
      const matchesSearch = name.toLowerCase().includes(searchQuery.toLowerCase()) || phone.includes(searchQuery);

      if (!matchesSearch) return false;

      const status = getStudentEffectiveBoardStatus(st);
      const rideReq = rideRequests[st.id];
      const isRideShuttleApproved =
        rideReq &&
        rideReq.status === 'APPROVED' &&
        (rideReq.type === 'ONE_TIME_BOARDING' || rideReq.type === 'CHANGE_LOCATION');

      if (filterMode === 'SHUTTLE') {
        return (status !== 'SELF_PICKUP' && status !== '부모님직접픽업' && status !== 'ABSENT' && status !== '결석') || isRideShuttleApproved;
      }
      if (filterMode === 'PICKUP') {
        return (status === 'SELF_PICKUP' || status === '부모님직접픽업') && !isRideShuttleApproved;
      }
      if (filterMode === 'ABSENT') {
        return status === 'ABSENT' || status === '결석';
      }
      return true;
    });
  }, [myStudents, searchQuery, filterMode, rideRequests, attendanceData]);

  // Pinned Changes & Pending Approvals (오늘 변동사항 및 결재 진행 학생)
  const changedStudents = useMemo(() => {
    return displayedStudents.filter(st => {
      const rideReq = rideRequests[st.id];
      const hasReq = rideReq && (rideReq.status === 'PENDING' || rideReq.status === 'RE_REQUESTED' || rideReq.status === 'APPROVED');
      const eff = getStudentEffectiveBoardStatus(st);
      const isAbsent = eff === 'ABSENT' || eff === '결석';
      const isPickup = eff === 'SELF_PICKUP' || eff === '부모님직접픽업';
      const isTemp = Boolean(st.isTemporaryRide || st.raw?.['isTemporaryRide']);
      return hasReq || isAbsent || isPickup || isTemp;
    });
  }, [displayedStudents, rideRequests, attendanceData]);

  // Regular Students (일반 원아)
  const regularStudents = useMemo(() => {
    return displayedStudents.filter(st => !changedStudents.some(cs => cs.id === st.id));
  }, [displayedStudents, changedStudents]);

  // Card View용 정렬 (변동/신청 학생 우선 정렬)
  const sortedDisplayedStudents = useMemo(() => {
    return [...changedStudents, ...regularStudents];
  }, [changedStudents, regularStudents]);

  // Group regular students by age and sort by gender (남, 여 살짝 띄워서)
  const groupedRegularStudents = useMemo(() => {
    const groups = {};
    regularStudents.forEach(st => {
      const rawAge = st.age || st.raw?.['만나이'] || st.raw?.['나이'] || st.raw?.['연령'];
      const ageKey = rawAge ? `${rawAge}세` : '연령 미지정';
      if (!groups[ageKey]) {
        groups[ageKey] = { boys: [], girls: [] };
      }
      const gender = (st.raw?.['성별'] || st.gender || '').trim();
      if (gender === '여' || gender === '여자' || gender === 'F' || gender === 'female') {
        groups[ageKey].girls.push(st);
      } else {
        groups[ageKey].boys.push(st);
      }
    });

    // Sort alphabetically within gender
    Object.keys(groups).forEach(k => {
      groups[k].boys.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ko'));
      groups[k].girls.sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ko'));
    });

    return groups;
  }, [regularStudents]);

  // Helper: 출석 상태 라벨/스타일
  const getAttendanceBadgeMeta = (attStatus) => {
    switch (attStatus) {
      case 'PRESENT':
        return { label: '출석', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' };
      case 'ABSENT':
        return { label: '결석', cls: 'bg-rose-100 text-rose-800 border-rose-200' };
      case 'LATE':
        return { label: '지각', cls: 'bg-amber-100 text-amber-800 border-amber-200' };
      case 'EARLY_LEAVE':
        return { label: '조퇴', cls: 'bg-purple-100 text-purple-800 border-purple-200' };
      default:
        return { label: '미확인', cls: 'bg-slate-100 text-slate-600 border-slate-200' };
    }
  };

  // Render Table Row for Cell View
  const renderStudentRow = (st, i, isPinned = false) => {
    const rideReq = rideRequests[st.id];
    const isRidePending = rideReq && rideReq.status === 'PENDING';
    const isRideApproved = rideReq && rideReq.status === 'APPROVED';
    const attStatus = getStudentAttendanceStatus(st);
    const attBadge = getAttendanceBadgeMeta(attStatus);

    const amBus = buses.find(b => b.id === (st.assignedBusId || st.assignedVehicle?.id || st.assignedVehicleId));
    const pmBus = buses.find(b => b.id === (st.assignedDepartureBusId || st.assignedDepartureVehicle?.id || st.assignedDepartureVehicleId));
    const amBusName = amBus?.name || amBus?.busNumber || st.raw?.['등원차량'] || (st.assignedVehicle?.busNumber ? `${st.assignedVehicle.busNumber}` : '미배정');
    const pmBusName = pmBus?.name || pmBus?.busNumber || st.raw?.['하원차량'] || (st.assignedDepartureVehicle?.busNumber ? `${st.assignedDepartureVehicle.busNumber}` : '미배정');

    const genderStr = st.raw?.['성별'] || st.gender || '-';
    const ageStr = st.age || st.raw?.['만나이'] || st.raw?.['나이'] || st.raw?.['연령'] || '-';
    const birthStr = st.birthDate || st.raw?.['생년월일'] || st.raw?.['생일'] || st.raw?.['학생생일'] || '-';
    const phoneStr =
      st.parentPhone ||
      st.raw?.['학부모전화번호'] ||
      st.raw?.['학부모연락처'] ||
      st.raw?.['보호자연락처'] ||
      st.raw?.['보호자 연락처'] ||
      st.raw?.['연락처'] ||
      st.raw?.['부모연락처'] ||
      st.parentUser?.phone ||
      st.guardians?.[0]?.phone ||
      '-';
    const allergyStr = st.allergies || st.raw?.['알레르기'] || st.raw?.['알러지'] || st.raw?.['특이사항(알레르기)'] || '';
    const attRow = attendanceData?.students?.find(s => Number(s.studentId) === Number(st.id));
    const currentAtt = attRow?.status || attStatus || 'PRESENT';
    const currentMemo = attRow?.memo ?? st.attendanceMemo ?? '';

    return (
      <tr
        key={st.id}
        className={`border-b border-slate-100 transition-colors ${
          isPinned ? 'bg-amber-50/60 hover:bg-amber-100/70' : 'hover:bg-slate-50/80'
        }`}
      >
        <td className="py-2.5 px-3 text-center text-xs text-slate-400 font-mono font-medium">{i + 1}</td>

        {/* 1. 학생명 */}
        <td className="py-2.5 px-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            {(() => {
              const homonym = getHomonymInfo(st, students);
              return (
                <span className="font-extrabold text-slate-900 text-xs sm:text-sm tracking-tight">
                  {homonym ? homonym.baseName : st.name}
                  {homonym?.phoneLast4 && (
                    <span className="ml-1 text-amber-700 font-bold">({homonym.phoneLast4})</span>
                  )}
                </span>
              );
            })()}
            {genderStr && genderStr !== '-' && (
              <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${genderStr === '남' ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-pink-50 text-pink-700 border border-pink-200'}`}>
                {genderStr}
              </span>
            )}
            {ageStr && ageStr !== '-' && (
              <span className="text-[10px] font-bold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-200">
                {String(ageStr).includes('세') ? ageStr : `${ageStr}세`}
              </span>
            )}
          </div>
        </td>

        {/* 2. 학부모 전화번호 */}
        <td className="py-2.5 px-3 text-xs font-mono">
          {phoneStr && phoneStr !== '-' ? (
            <a href={`tel:${phoneStr}`} className="text-blue-700 hover:text-blue-900 hover:underline font-bold flex items-center gap-1 whitespace-nowrap">
              <svg className="w-3.5 h-3.5 text-blue-500 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
              </svg>
              <span>{phoneStr}</span>
            </a>
          ) : (
            <span className="text-slate-400 font-mono">-</span>
          )}
        </td>

        {/* 3. 생일 */}
        <td className="py-2.5 px-3 text-xs text-slate-700 font-mono font-medium whitespace-nowrap">
          {birthStr}
        </td>

        {/* 4. 등원차량 */}
        <td className="py-2.5 px-3">
          <div className="flex items-center gap-1 flex-wrap">
            <span className={`text-xs font-bold px-2 py-0.5 rounded-lg whitespace-nowrap ${
              amBusName !== '미배정'
                ? 'bg-blue-50 text-blue-800 border border-blue-200'
                : 'text-slate-400 bg-slate-50'
            }`}>
              {amBusName}
            </span>
            {st.boardStatus === 'BOARDED' && (
              <span className="text-[10px] font-black bg-emerald-100 text-emerald-800 border border-emerald-200 px-1.5 py-0.5 rounded">탑승</span>
            )}
            {st.boardStatus === 'DROPPED' && (
              <span className="text-[10px] font-black bg-cyan-100 text-cyan-800 border border-cyan-200 px-1.5 py-0.5 rounded">하차</span>
            )}
          </div>
        </td>

        {/* 5. 하원차량 */}
        <td className="py-2.5 px-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className={`text-xs font-bold px-2 py-0.5 rounded-lg whitespace-nowrap ${
              pmBusName !== '미배정'
                ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                : 'text-slate-400 bg-slate-50'
            }`}>
              {pmBusName}
            </span>
            {isRidePending && (
              <span className="text-[10px] font-black bg-amber-100 text-amber-800 border border-amber-300 px-1.5 py-0.5 rounded-md animate-pulse">
                하원 결재 대기
              </span>
            )}
            {isRideApproved && (
              <span className="text-[10px] font-black bg-emerald-100 text-emerald-800 border border-emerald-300 px-1.5 py-0.5 rounded-md">
                {rideReq.typeKr || '하원 변경 승인'}
              </span>
            )}
          </div>
        </td>

        {/* 6. 알레르기 */}
        <td className="py-2.5 px-3">
          {allergyStr && allergyStr !== '없음' && allergyStr !== '-' ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-xs font-extrabold bg-rose-50 text-rose-700 border border-rose-200 shadow-2xs">
              <span>{allergyStr}</span>
            </span>
          ) : (
            <span className="text-xs text-slate-400 font-medium">없음</span>
          )}
        </td>

        {/* 7. 메인 홈 인라인 출석부(출석/결석/지각/조퇴 + 메모) + [하원 결재] + [개별 알림장] */}
        <td className="py-2.5 px-3">
          <div className="flex flex-col gap-1.5 items-center">
            <div className="flex items-center justify-center gap-1 flex-wrap">
              {[
                { key: 'PRESENT', label: '출석', active: 'bg-emerald-600 text-white shadow-xs', idle: 'bg-slate-100 hover:bg-emerald-50 text-slate-600 border border-slate-200' },
                { key: 'ABSENT', label: '결석', active: 'bg-rose-600 text-white shadow-xs', idle: 'bg-slate-100 hover:bg-rose-50 text-slate-600 border border-slate-200' },
                { key: 'LATE', label: '지각', active: 'bg-amber-500 text-white shadow-xs', idle: 'bg-slate-100 hover:bg-amber-50 text-slate-600 border border-slate-200' },
                { key: 'EARLY_LEAVE', label: '조퇴', active: 'bg-purple-600 text-white shadow-xs', idle: 'bg-slate-100 hover:bg-purple-50 text-slate-600 border border-slate-200' },
              ].map(btn => (
                <button
                  key={btn.key}
                  type="button"
                  onClick={() => handleAttendanceStatusChange(st.id, btn.key)}
                  className={`px-2 py-1 text-[11px] font-extrabold rounded-md transition-all cursor-pointer active:scale-95 ${
                    currentAtt === btn.key ? btn.active : btn.idle
                  }`}
                >
                  {btn.label}
                </button>
              ))}
              <span className="w-px h-4 bg-slate-200 mx-0.5" />
              <button
                type="button"
                onClick={() => openAfternoonApprovalModal(st)}
                className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded-md text-[11px] font-extrabold shadow-xs transition-all cursor-pointer active:scale-95"
                title="오늘 하원 위치/탑승 변경 결재 신청 (하원 전용)"
              >
                하원 결재
              </button>
              <button
                type="button"
                onClick={() => handleOpenMemoModal(st)}
                className="px-2 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-md text-[11px] font-bold border border-blue-200 transition-all cursor-pointer active:scale-95"
                title="학부모 1:1 개별 알림장 발송 (푸시 + TakeMe 알림)"
              >
                개별 알림장
              </button>
            </div>
            {(currentAtt !== 'PRESENT' || currentMemo) && (
              <input
                type="text"
                value={currentMemo}
                onChange={(e) => handleAttendanceMemoChange(st.id, e.target.value)}
                placeholder="결석/지각/조퇴 사유 메모"
                className="w-full max-w-[320px] px-2 py-0.5 text-[11px] bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            )}
          </div>
        </td>
      </tr>
    );
  };

  // Open 1:1 Individual Notice Modal
  const handleOpenMemoModal = (student) => {
    setSelectedStudentForMemo(student);
    setMemoTitleInput(`[${student.name} 개별 알림장] 오늘의 전달사항`);
    setMemoInput(student.teacherMemo || '');
  };

  // Save & Send 1:1 Individual Notice (BoardPost INDIVIDUAL + Push + TakeMe 알림)
  const handleSaveMemo = async () => {
    if (!selectedStudentForMemo) return;
    if (!memoInput.trim()) {
      alert('개별 알림장 내용을 입력해 주세요.');
      return;
    }
    setIsSavingMemo(true);
    try {
      const res = await fetch(`${API_BASE_URL}/routing/student/${selectedStudentForMemo.id}/note`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: memoTitleInput.trim() || `[${selectedStudentForMemo.name} 개별 알림장]`,
          memo: memoInput.trim(),
          sendNotice: true,
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success !== false) {
        alert(`[${selectedStudentForMemo.name}] 학부모님께 1:1 개별 알림장(푸시 + TakeMe 알림)이 발송되었습니다.`);
        setSelectedStudentForMemo(null);
        if (onRefreshData) onRefreshData();
      } else {
        alert(data.message || '개별 알림장 발송에 실패했습니다.');
      }
    } catch (e) {
      alert('서버 연결 실패');
    } finally {
      setIsSavingMemo(false);
    }
  };

  const todayStr = useMemo(() => {
    const now = new Date();
    const days = ['일', '월', '화', '수', '목', '금', '토'];
    return `${now.getFullYear()}년 ${now.getMonth() + 1}월 ${now.getDate()}일 (${days[now.getDay()]})`;
  }, []);

  return (
    <div className="w-full h-screen overflow-x-auto overflow-y-hidden bg-slate-50 dashboard-scroll-shell">
      <div className="flex w-full min-w-[1440px] h-full bg-slate-50 overflow-hidden font-sans">
      {/* ======================================================== */}
      {/* 1. Left Navigation Rail (Matching Director Dashboard Layout) */}
      {/* ======================================================== */}
      <div className="w-24 h-full max-h-screen shrink-0 bg-blue-700 flex flex-col items-center py-5 gap-2 z-20 shadow-xl select-none overflow-y-auto overflow-x-hidden [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1 [&::-webkit-scrollbar-thumb]:bg-white/20 [&::-webkit-scrollbar-thumb]:rounded-full hover:[&::-webkit-scrollbar-thumb]:bg-white/40">
        <div className="flex items-center gap-1.5 text-white font-extrabold text-sm tracking-wider shrink-0 mb-0.5">
          <img src="/favicon.png" alt="Takeme" className="w-5 h-5 rounded-md shadow-xs object-contain" />
          <span>Takeme</span>
        </div>
        <div className="text-[10px] text-blue-200 text-center truncate max-w-[76px] mb-3 font-medium" title={localTeacherUser?.name}>
          {teacherClass ? `${localTeacherUser?.name || '교사'} (${teacherClass})` : (localTeacherUser?.name || '교사')}
        </div>

        {/* Tab 1: 교실 홈 */}
        <button
          onClick={() => setActiveNavTab('home')}
          className={`w-20 py-2.5 px-1 rounded-xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-1.5 ${
            activeNavTab === 'home'
              ? 'bg-white text-blue-700 shadow-md scale-105 font-extrabold'
              : 'text-white/90 hover:bg-white/15 hover:text-white font-medium'
          }`}
          title="우리 반 교실 홈"
        >
          <svg className="w-[26px] h-[26px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" />
          </svg>
          <span className="text-[11px] font-bold tracking-tight">우리반홈</span>
        </button>

        {/* Tab 2: 캘린더 & 일정 관리 */}
        <button
          onClick={() => setActiveNavTab('calendar')}
          className={`w-20 py-2.5 px-1 rounded-xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-1.5 ${
            activeNavTab === 'calendar'
              ? 'bg-white text-blue-700 shadow-md scale-105 font-extrabold'
              : 'text-white/90 hover:bg-white/15 hover:text-white font-medium'
          }`}
          title="반 및 학원 캘린더 & 일정"
        >
          <svg className="w-[26px] h-[26px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <rect x="3" y="4" width="18" height="18" rx="2" strokeWidth={2} />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 2v4M8 2v4M3 10h18M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01M16 18h.01" />
          </svg>
          <span className="text-[11px] font-bold tracking-tight">일정·일지</span>
        </button>

        {/* Tab 3: 알림장 · 게시물 · 사진 저장 통합 */}
        <button
          onClick={() => setActiveNavTab('board')}
          className={`w-20 py-2.5 px-1 rounded-xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-1.5 ${
            activeNavTab === 'board'
              ? 'bg-white text-blue-700 shadow-md scale-105 font-extrabold'
              : 'text-white/90 hover:bg-white/15 hover:text-white font-medium'
          }`}
          title="알림장 · 게시물 · 사진 저장"
        >
          <svg className="w-[26px] h-[26px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
          </svg>
          <span className="text-[11px] font-bold tracking-tight">알림·게시</span>
        </button>

        {/* Tab 5: 실시간 메시지 & 결재 승인 */}
        <button
          onClick={() => setActiveNavTab('messages')}
          className={`relative w-20 py-2.5 px-1 rounded-xl transition-all shrink-0 cursor-pointer flex flex-col items-center justify-center gap-1.5 ${
            activeNavTab === 'messages'
              ? 'bg-white text-blue-700 shadow-md scale-105 font-extrabold'
              : 'text-white/90 hover:bg-white/15 hover:text-white font-medium'
          }`}
          title="실시간 메시지 & 결재 승인"
        >
          <svg className="w-[26px] h-[26px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
          </svg>
          <span className="text-[11px] font-bold tracking-tight">소통·결재</span>
          {Object.values(rideRequests || {}).filter(r => r && (r.status === 'PENDING' || r.status === 'RE_REQUESTED')).length > 0 && (
            <span className="absolute top-0.5 right-1.5 bg-amber-500 text-white text-[10px] font-black w-4.5 h-4.5 rounded-full flex items-center justify-center border-2 border-blue-700 shadow-sm animate-pulse">
              {Object.values(rideRequests || {}).filter(r => r && (r.status === 'PENDING' || r.status === 'RE_REQUESTED')).length}
            </span>
          )}
        </button>

        {/* Bottom: 로그아웃 */}
        <button
          onClick={onLogout}
          className="w-20 py-2.5 px-1 rounded-xl transition-all mt-auto shrink-0 mb-1 cursor-pointer flex flex-col items-center justify-center gap-1.5 text-white/90 hover:bg-white/15 hover:text-white font-medium"
          title="로그아웃"
        >
          <svg className="w-[24px] h-[24px]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
          </svg>
          <span className="text-[11px] font-bold tracking-tight">로그아웃</span>
        </button>
      </div>

      {/* ======================================================== */}
      {/* 2. Main Area (To the right of the Left Rail) */}
      {/* ======================================================== */}
      <div className="flex-1 flex overflow-hidden relative">
        {/* VIEW: Integrated Calendar Mode */}
        {activeNavTab === 'calendar' ? (
          <div className="flex-1 flex flex-col h-full relative overflow-hidden bg-slate-50">
            <LogViewer
              buses={buses}
              students={students}
              currentTab="ALL"
              currentUser={localTeacherUser}
              availableClasses={teacherClass ? [teacherClass, ...availableClasses] : availableClasses}
              academyId={selectedAcademyId || academy?.id}
              activeEducationLevel={activeEducationLevel}
              socket={socket}
            />
          </div>
        ) : activeNavTab === 'shuttle' ? (
          <div className="flex-1 flex flex-col h-full overflow-hidden bg-slate-50">
            {/* Header */}
            <div className="bg-white border-b border-slate-200 px-6 py-4 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4 shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-amber-500 text-white flex items-center justify-center font-bold shadow-xs shrink-0">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h8m-8 4h8m-9 8h10a2 2 0 002-2V6a2 2 0 00-2-2H7a2 2 0 00-2 2v11a2 2 0 002 2zm1-2a1 1 0 11-2 0 1 1 0 012 0zm8 0a1 1 0 11-2 0 1 1 0 012 0z" />
                  </svg>
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h1 className="text-xl font-extrabold text-slate-900 tracking-tight">
                      {homeroomStatus?.assignedClass || teacherClass || '담임 반'} 오늘 셔틀 현황
                    </h1>
                    <span className="text-[11px] bg-emerald-50 text-emerald-700 px-2.5 py-0.5 rounded-full font-bold border border-emerald-200">
                      30초 자동 갱신
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 font-medium mt-0.5">
                    우리 반 원아들의 오늘 셔틀 호차 및 실시간 탑승 현황을 확인합니다.
                  </p>
                </div>
              </div>

              {/* Stats and Refresh */}
              <div className="flex items-center gap-3 flex-wrap">
                <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-xl border border-slate-200 text-xs font-bold flex-wrap">
                  <span className="px-2.5 py-1 rounded-lg bg-white text-slate-800 shadow-xs">
                    전체 {homeroomStatus?.summary?.total || 0}명
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200">
                    탑승 {homeroomStatus?.summary?.boarded || 0}명
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-blue-50 text-blue-700 border border-blue-200">
                    하차 {(homeroomStatus?.students || []).filter(s => s.status === 'DROPPED').length}명
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-700 border border-amber-200">
                    대기 {homeroomStatus?.summary?.waiting || 0}명
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-slate-50 text-slate-700 border border-slate-200">
                    픽업/미이용 {(homeroomStatus?.students || []).filter(s => s.status === 'PICKUP' || s.status === 'NOT_RIDING').length}명
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-rose-50 text-rose-700 border border-rose-200">
                    결석 {homeroomStatus?.summary?.absent || 0}명
                  </span>
                </div>

                <button
                  type="button"
                  onClick={fetchHomeroomStatus}
                  disabled={isHomeroomLoading}
                  className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 active:scale-95 text-white rounded-xl text-xs font-bold shadow-xs transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                  title="새로고침"
                >
                  <svg className={`w-4 h-4 ${isHomeroomLoading ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  <span>새로고침</span>
                </button>
              </div>
            </div>

            {/* Student Cards Grid */}
            <div className="flex-1 overflow-y-auto p-5 sm:p-6">
              {homeroomStatus?.students && homeroomStatus.students.length > 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                  {homeroomStatus.students.map(st => {
                    const isBoarded = st.status === 'BOARDED';
                    const isDropped = st.status === 'DROPPED';
                    const isAbsent = st.status === 'ABSENT';
                    const isPickup = st.status === 'PICKUP';
                    const isNotRiding = st.status === 'NOT_RIDING';

                    const badgeStyle = isBoarded
                      ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                      : isDropped
                      ? 'bg-blue-100 text-blue-800 border border-blue-200'
                      : isAbsent
                      ? 'bg-rose-100 text-rose-800 border border-rose-200'
                      : isPickup
                      ? 'bg-indigo-100 text-indigo-800 border border-indigo-200'
                      : isNotRiding
                      ? 'bg-slate-100 text-slate-600 border border-slate-200'
                      : 'bg-amber-100 text-amber-800 border border-amber-200';

                    const badgeLabel = isBoarded
                      ? '탑승 완료'
                      : isDropped
                      ? '하차 완료'
                      : isAbsent
                      ? '결석 (미탑승)'
                      : isPickup
                      ? '직접 픽업'
                      : isNotRiding
                      ? '셔틀 미이용'
                      : '탑승 대기';

                    return (
                      <div
                        key={st.id}
                        className={`bg-white rounded-2xl p-4 border shadow-xs transition-all flex flex-col justify-between ${
                          isBoarded
                            ? 'border-emerald-300 bg-emerald-50/20'
                            : isDropped
                            ? 'border-blue-300 bg-blue-50/20'
                            : isAbsent
                            ? 'border-rose-300 bg-rose-50/20'
                            : 'border-slate-200 hover:border-slate-300'
                        }`}
                      >
                        <div>
                          <div className="flex items-center justify-between mb-2">
                            {(() => {
                              const fullSt = students.find((s) => Number(s.id) === Number(st.studentId || st.id)) || st;
                              const homonym = getHomonymInfo({ ...fullSt, ...st, parentPhone: st.parentPhone || fullSt.parentPhone || fullSt.phone }, students);
                              return (
                                <span className="text-sm font-extrabold text-slate-900">
                                  {homonym ? homonym.baseName : st.name}
                                  {homonym?.phoneLast4 && (
                                    <span className="ml-1 text-amber-700 font-bold">({homonym.phoneLast4})</span>
                                  )}
                                </span>
                              );
                            })()}
                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-extrabold ${badgeStyle}`}>
                              {badgeLabel}
                            </span>
                          </div>

                          <div className="flex flex-col gap-1 text-xs font-bold text-blue-800 bg-blue-50 px-2.5 py-1.5 rounded-xl border border-blue-100 mb-2.5">
                            <div className="flex items-center justify-between">
                              <span className="text-blue-600 font-semibold">등원 차량</span>
                              <span>{st.vehicle || '미배정'}</span>
                            </div>
                            {st.departureVehicle && st.departureVehicle !== st.vehicle && (
                              <div className="flex items-center justify-between border-t border-blue-100 pt-1">
                                <span className="text-indigo-600 font-semibold">하원 차량</span>
                                <span className="text-indigo-800">{st.departureVehicle}</span>
                              </div>
                            )}
                          </div>

                          <div className="space-y-1 text-xs text-slate-600">
                            <div className="truncate text-slate-600 font-medium" title={st.address}>
                              주소: {st.address || '주소 미입력'}
                            </div>
                            {st.parentPhone && (
                              <div className="flex items-center gap-1 text-slate-800 font-semibold">
                                <span>연락처: {st.parentPhone}</span>
                              </div>
                            )}
                            {st.allergies && (
                              <div className="text-rose-700 font-bold bg-rose-50 px-2 py-0.5 rounded text-[11px] border border-rose-200 inline-block">
                                알레르기: {st.allergies}
                              </div>
                            )}
                          </div>
                        </div>

                        {/* Footer Status Time */}
                        <div className="mt-3.5 pt-2.5 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
                          <span className="font-medium">상태 확인</span>
                          <span className="font-bold text-slate-800">
                            {(isBoarded || isDropped) && st.boardedAt
                              ? `${new Date(st.boardedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} ${isDropped ? '하차' : '탑승'}`
                              : st.statusText}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="py-24 text-center bg-white rounded-3xl border border-dashed border-slate-200">
                  <div className="w-16 h-16 rounded-full bg-slate-50 text-slate-400 mx-auto flex items-center justify-center mb-3">
                    <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                    </svg>
                  </div>
                  <h4 className="font-bold text-slate-700 text-sm mb-1">
                    {homeroomStatus?.assignedClass ? `${homeroomStatus.assignedClass}에 등록된 원아가 없습니다` : '담당 반 정보가 설정되지 않았습니다'}
                  </h4>
                  <p className="text-xs text-slate-400 max-w-sm mx-auto">
                    담임교사 계정 설정에서 담당 반이 지정되어 있는지 확인해 주세요.
                  </p>
                </div>
              )}
            </div>
          </div>
        ) : activeNavTab === 'attendance' ? (
          <div className="flex-1 flex flex-col h-full overflow-hidden bg-slate-50">
            {/* Attendance Header */}
            <div className="bg-white border-b border-slate-200 px-6 py-4 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4 shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center font-bold shadow-xs shrink-0">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                  </svg>
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h1 className="text-xl font-extrabold text-slate-900 tracking-tight">
                      {attendanceData?.assignedClass || teacherClass || '우리 반'} 일일 출석부
                    </h1>
                    {attendanceData?.isSubmitted ? (
                      <span className="text-[11px] bg-emerald-50 text-emerald-700 px-2.5 py-0.5 rounded-full font-bold border border-emerald-200">
                        제출 완료
                      </span>
                    ) : (
                      <span className="text-[11px] bg-amber-50 text-amber-700 px-2.5 py-0.5 rounded-full font-bold border border-amber-200">
                        미제출 (체크 후 제출)
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 font-medium mt-0.5">
                    원아별 출석 상태를 확인하고 출석부를 제출합니다. 관리자 웹으로 실시간 전송됩니다.
                  </p>
                </div>
              </div>

              {/* Actions & Date */}
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex items-center gap-2 bg-slate-100 px-3 py-1.5 rounded-xl border border-slate-200">
                  <span className="text-xs font-bold text-slate-600">날짜:</span>
                  <input
                    type="date"
                    value={attendanceDate}
                    onChange={(e) => {
                      setAttendanceDate(e.target.value);
                      fetchAttendance(e.target.value);
                    }}
                    className="bg-transparent text-xs font-bold text-slate-800 border-none outline-hidden cursor-pointer"
                  />
                </div>

                <button
                  type="button"
                  onClick={handleAllPresent}
                  className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white rounded-xl text-xs font-bold shadow-xs transition flex items-center gap-1.5 cursor-pointer"
                >
                  전원 출석
                </button>

                <button
                  type="button"
                  onClick={handleSubmitAttendance}
                  disabled={isSubmittingAttendance}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 active:scale-95 text-white rounded-xl text-xs font-bold shadow-xs transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  {isSubmittingAttendance ? '제출 중...' : attendanceData?.isSubmitted ? '출석부 수정 제출' : '출석부 제출'}
                </button>
              </div>
            </div>

            {/* Attendance Summary Bar */}
            <div className="bg-white border-b border-slate-200 px-6 py-2.5 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2 text-xs flex-wrap">
                <span className="font-extrabold text-slate-700">출석 요약:</span>
                <span className="px-2.5 py-1 bg-slate-100 rounded-lg font-bold text-slate-800 border border-slate-200">전체 {attendanceData?.summary?.total || 0}명</span>
                <span className="px-2.5 py-1 bg-emerald-50 rounded-lg font-bold text-emerald-700 border border-emerald-200">출석 {attendanceData?.summary?.present || 0}명</span>
                <span className="px-2.5 py-1 bg-rose-50 rounded-lg font-bold text-rose-700 border border-rose-200">결석 {attendanceData?.summary?.absent || 0}명</span>
                <span className="px-2.5 py-1 bg-amber-50 rounded-lg font-bold text-amber-700 border border-amber-200">지각 {attendanceData?.summary?.late || 0}명</span>
                <span className="px-2.5 py-1 bg-purple-50 rounded-lg font-bold text-purple-700 border border-purple-200">조퇴 {attendanceData?.summary?.earlyLeave || 0}명</span>
              </div>
              {attendanceData?.submission?.submittedAt && (
                <span className="text-xs text-slate-500 font-medium">
                  최종 제출: {new Date(attendanceData.submission.submittedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ({attendanceData.submission.teacherName})
                </span>
              )}
            </div>

            {/* Students List */}
            <div className="flex-1 overflow-y-auto p-5 sm:p-6">
              {isAttendanceLoading && (!attendanceData?.students || attendanceData.students.length === 0) ? (
                <div className="flex items-center justify-center py-20">
                  <div className="w-8 h-8 border-3 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
                </div>
              ) : attendanceData?.students && attendanceData.students.length > 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                  {[...attendanceData.students].sort((a, b) => {
                    const aChanged = a.boardStatus === 'ABSENT' || a.status === 'ABSENT' || a.status === 'LATE' || a.status === 'EARLY_LEAVE' || a.boardStatus === 'SELF_PICKUP' ? 1 : 0;
                    const bChanged = b.boardStatus === 'ABSENT' || b.status === 'ABSENT' || b.status === 'LATE' || b.status === 'EARLY_LEAVE' || b.boardStatus === 'SELF_PICKUP' ? 1 : 0;
                    return bChanged - aChanged;
                  }).map((st) => {
                    return (
                      <div
                        key={st.studentId}
                        className="bg-white rounded-2xl p-4 border border-slate-200 shadow-xs flex flex-col justify-between gap-3 hover:border-slate-300 transition-all"
                      >
                        <div className="flex items-start justify-between">
                          <div>
                            <div className="flex items-center gap-1.5">
                              {(() => {
                                const fullSt = students.find((s) => Number(s.id) === Number(st.studentId || st.id)) || st;
                                const homonym = getHomonymInfo({ ...fullSt, ...st, parentPhone: st.parentPhone || fullSt.parentPhone || fullSt.phone }, students);
                                return (
                                  <h3 className="font-extrabold text-slate-900 text-sm sm:text-base">
                                    {homonym ? homonym.baseName : st.name}
                                    {homonym?.phoneLast4 && (
                                      <span className="ml-1 text-amber-700 font-bold text-xs">({homonym.phoneLast4})</span>
                                    )}
                                  </h3>
                                );
                              })()}
                              {st.boardStatus === 'BOARDED' && (
                                <span className="px-2 py-0.5 bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold rounded-md">
                                  셔틀탑승 완료
                                </span>
                              )}
                              {st.boardStatus === 'DROPPED' && (
                                <span className="px-2 py-0.5 bg-blue-50 text-blue-700 border border-blue-200 text-[10px] font-bold rounded-md">
                                  등원 하차 완료
                                </span>
                              )}
                              {st.boardStatus === 'ABSENT' && (
                                <span className="px-2 py-0.5 bg-rose-50 text-rose-700 border border-rose-200 text-[10px] font-bold rounded-md">
                                  등원 결석
                                </span>
                              )}
                              {st.overrideType === 'LATENESS' && (
                                <span className="px-2 py-0.5 bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-bold rounded-md">
                                  지각 신고
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-slate-500 font-medium mt-1">배정차량: {st.vehicleName || '미지정'}</p>
                          </div>
                        </div>

                        {/* 4 Status Buttons: 출석 / 결석 / 지각 / 조퇴 */}
                        <div className="grid grid-cols-4 gap-1.5 pt-2 border-t border-slate-100">
                          <button
                            type="button"
                            onClick={() => handleAttendanceStatusChange(st.studentId, 'PRESENT')}
                            className={`py-2 text-xs font-extrabold rounded-xl transition-all cursor-pointer active:scale-95 ${
                              st.status === 'PRESENT'
                                ? 'bg-emerald-600 text-white shadow-xs ring-2 ring-emerald-200'
                                : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200'
                            }`}
                          >
                            출석
                          </button>
                          <button
                            type="button"
                            onClick={() => handleAttendanceStatusChange(st.studentId, 'ABSENT')}
                            className={`py-2 text-xs font-extrabold rounded-xl transition-all cursor-pointer active:scale-95 ${
                              st.status === 'ABSENT'
                                ? 'bg-rose-600 text-white shadow-xs ring-2 ring-rose-200'
                                : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200'
                            }`}
                          >
                            결석
                          </button>
                          <button
                            type="button"
                            onClick={() => handleAttendanceStatusChange(st.studentId, 'LATE')}
                            className={`py-2 text-xs font-extrabold rounded-xl transition-all cursor-pointer active:scale-95 ${
                              st.status === 'LATE'
                                ? 'bg-amber-500 text-white shadow-xs ring-2 ring-amber-200'
                                : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200'
                            }`}
                          >
                            지각
                          </button>
                          <button
                            type="button"
                            onClick={() => handleAttendanceStatusChange(st.studentId, 'EARLY_LEAVE')}
                            className={`py-2 text-xs font-extrabold rounded-xl transition-all cursor-pointer active:scale-95 ${
                              st.status === 'EARLY_LEAVE'
                                ? 'bg-purple-600 text-white shadow-xs ring-2 ring-purple-200'
                                : 'bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200'
                            }`}
                          >
                            조퇴
                          </button>
                        </div>

                        {/* 사유 / 특이사항 메모 입력 (모바일 담임 앱과 동일하게 관리자 출석부로 전송) */}
                        <input
                          type="text"
                          value={st.memo || ''}
                          onChange={(e) => handleAttendanceMemoChange(st.studentId, e.target.value)}
                          placeholder="사유/특이사항 메모 (선택)"
                          className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="py-24 text-center bg-white rounded-3xl border border-dashed border-slate-200">
                  <h4 className="font-bold text-slate-700 text-sm mb-1">
                    등록된 원아가 없습니다
                  </h4>
                  <p className="text-xs text-slate-400">
                    관리자에게 담당 반 배정을 요청하거나 원아 등록 여부를 확인해 주세요.
                  </p>
                </div>
              )}
            </div>
          </div>
        ) : activeNavTab === 'board' ? (
          <div className="flex-1 relative z-0 overflow-hidden h-full w-full">
            <BoardViewer
              isClosing={false}
              currentUser={localTeacherUser}
              selectedAcademyId={selectedAcademyId}
              activeEducationLevel={activeEducationLevel}
              availableClasses={availableClasses}
              selectedClass={boardSelectedClass || teacherClass || 'ALL'}
              setSelectedClass={setBoardSelectedClass}
              searchKeyword={boardSearchKeyword}
              setSearchKeyword={setBoardSearchKeyword}
              isCreatingPost={isCreatingBoardPost}
              setIsCreatingPost={setIsCreatingBoardPost}
              posts={boardPosts}
              setPosts={setBoardPosts}
              initialPostType={boardInitialPostType}
              photoCloud={{
                photos: cloudPhotos,
                isUploading: isUploadingToCloud,
                isDragging: isDraggingOverCloud,
                setIsDragging: setIsDraggingOverCloud,
                fileInputRef: cloudFileInputRef,
                onFileChange: handleCloudFileChange,
                onDropFiles: processCloudFiles,
                onDelete: handleDeleteCloudPhoto,
                onDownload: handleDownloadCloudPhoto,
                onClearAll: handleClearAllCloudPhotos,
              }}
            />
          </div>
        ) : activeNavTab === 'messages' ? (
          /* VIEW B: Messages & Payment Request Management */
          <div className="flex-1 flex overflow-hidden h-full w-full">
            <MessagePanel
              currentUser={localTeacherUser}
              selectedAcademyId={selectedAcademyId}
              activeEducationLevel={activeEducationLevel}
              socket={socket}
              isClosing={false}
            />
          </div>
        ) : activeNavTab === 'cloud' ? (
          /* VIEW C: Temporary Photo Cloud Mode */
          <div className="flex-1 flex flex-col h-full overflow-hidden bg-slate-50">
            {/* Cloud Header */}
            <div className="bg-white border-b border-slate-200 px-6 py-4 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4 shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center font-bold shadow-xs shrink-0">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
                  </svg>
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h1 className="text-xl font-extrabold text-slate-900 tracking-tight">임시 사진 보관함</h1>
                    <span className="text-[11px] bg-blue-50 text-blue-700 px-2.5 py-0.5 rounded-full font-bold border border-blue-200">
                      총 {cloudPhotos.length}장 보관 중
                    </span>
                  </div>
                  <p className="text-xs text-slate-600 font-medium mt-0.5">
                    모바일 앱이나 PC에서 촬영한 사진을 임시 보관하고, 원아 앨범 게시판 작성 및 알림장 작성 시 바로 다운로드하거나 활용할 수 있습니다.
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="file"
                  multiple
                  accept="image/*"
                  ref={cloudFileInputRef}
                  onChange={handleCloudFileChange}
                  className="hidden"
                />
                <button
                  onClick={() => cloudFileInputRef.current?.click()}
                  disabled={isUploadingToCloud}
                  className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 active:scale-95 text-white rounded-xl text-xs font-bold shadow-xs transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                  </svg>
                  <span>{isUploadingToCloud ? '업로드 중...' : '사진 여러장 올리기'}</span>
                </button>
                {cloudPhotos.length > 0 && (
                  <button
                    onClick={handleClearAllCloudPhotos}
                    className="px-3 py-2 bg-white border border-slate-200 text-slate-700 hover:text-rose-600 hover:border-rose-200 rounded-xl text-xs font-bold shadow-2xs transition active:scale-95 cursor-pointer"
                  >
                    전체 비우기
                  </button>
                )}
              </div>
            </div>

            {/* Cloud Content Body */}
            <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
              {/* Drag & Drop Zone */}
              <div
                onDragOver={(e) => { e.preventDefault(); setIsDraggingOverCloud(true); }}
                onDragLeave={() => setIsDraggingOverCloud(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingOverCloud(false);
                  processCloudFiles(e.dataTransfer.files);
                }}
                onClick={() => cloudFileInputRef.current?.click()}
                className={`border-2 border-dashed rounded-2xl p-6 text-center cursor-pointer transition-all ${isDraggingOverCloud
                    ? 'border-blue-500 bg-blue-50/80 scale-[1.01]'
                    : 'border-slate-300 bg-white hover:border-blue-400 hover:bg-blue-50/20 shadow-xs'
                  }`}
              >
                <div className="w-12 h-12 rounded-2xl bg-blue-50 text-blue-600 mx-auto flex items-center justify-center mb-2 shadow-xs">
                  <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
                  </svg>
                </div>
                <p className="text-sm font-bold text-slate-700">
                  {isDraggingOverCloud ? '사진을 여기에 놓으세요' : '사진을 마우스로 끌어다 놓거나 여기를 클릭하여 선택하세요'}
                </p>
                <p className="text-xs text-slate-400 mt-1">
                  JPG, PNG, WEBP 등 다중 사진 선택 지원 (최대 20MB)
                </p>
              </div>

              {/* Photos Gallery */}
              {cloudPhotos.length > 0 ? (
                <div>
                  <div className="flex items-center justify-between mb-4">
                    <h3 className="text-sm font-bold text-slate-700">임시 보관 사진 ({cloudPhotos.length})</h3>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
                    {cloudPhotos.map(photo => (
                      <div
                        key={photo.id}
                        className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-xs hover:shadow-md hover:border-slate-300 transition-all group flex flex-col"
                      >
                        {/* Thumbnail */}
                        <div className="aspect-square relative bg-slate-100 overflow-hidden">
                          <img
                            src={photo.url}
                            alt={photo.name}
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                            loading="lazy"
                          />
                          {/* Hover Action Overlay */}
                          <div className="absolute inset-0 bg-slate-900/60 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col justify-between p-2.5">
                            <div className="flex justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); handleDeleteCloudPhoto(photo.id); }}
                                className="w-7 h-7 bg-white/90 hover:bg-red-500 hover:text-white text-slate-700 rounded-lg flex items-center justify-center transition shadow-xs"
                                title="사진 삭제"
                              >
                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                </svg>
                              </button>
                            </div>

                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); handleDownloadCloudPhoto(photo); }}
                              className="w-full py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold shadow-sm transition flex items-center justify-center gap-1"
                            >
                              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                              </svg>
                              <span>다운로드</span>
                            </button>
                          </div>
                        </div>

                        {/* File Details */}
                        <div className="p-2.5 bg-white flex flex-col gap-0.5 min-w-0">
                          <p className="text-xs font-bold text-slate-800 truncate" title={photo.name}>
                            {photo.name}
                          </p>
                          <div className="flex items-center justify-between text-[11px] text-slate-400 font-medium">
                            <span>{photo.size}</span>
                            <span>{photo.uploadedAt}</span>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="py-16 text-center bg-white rounded-3xl border border-dashed border-slate-200">
                  <div className="w-16 h-16 rounded-full bg-slate-50 text-slate-400 mx-auto flex items-center justify-center mb-3">
                    <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                    </svg>
                  </div>
                  <h4 className="font-bold text-slate-700 text-sm mb-1">임시 보관된 사진이 없습니다</h4>
                  <p className="text-xs text-slate-400 max-w-sm mx-auto">
                    위 영역을 클릭하거나 사진 파일을 끌어다 놓아 사진 보관함에 사진을 저장해보세요.
                  </p>
                </div>
              )}
            </div>
          </div>
        ) : (
          /* VIEW B: Classroom Home Mode */
          <div className="flex-1 flex flex-col overflow-y-auto">
            {/* Condition: Unassigned Teacher Screen (아무 화면 없게 나오고 관리자가 배정하는 시스템) */}
            {!isAssigned ? (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-slate-50">
                <div className="max-w-md w-full bg-white rounded-3xl p-8 border border-slate-200 shadow-xl space-y-5 animate-fade-in">
                  <div className="w-16 h-16 bg-blue-50 text-blue-600 rounded-2xl flex items-center justify-center mx-auto border border-blue-200 shadow-sm">
                    <svg className="w-8 h-8" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" />
                    </svg>
                  </div>
                  <div>
                    <h2 className="text-xl font-black text-slate-900 tracking-tight mb-2">
                      담당 반이 배정되지 않았습니다
                    </h2>
                    <div className="inline-block px-3 py-1.5 bg-red-50 border border-red-200 text-red-600 rounded-lg text-xs font-bold mb-3">
                      관리자에게 반 배정을 요청하세요
                    </div>
                    <p className="text-xs text-slate-500 leading-relaxed">
                      <strong>{formatTeacherName(localTeacherUser?.name)}</strong>, 환영합니다.<br />
                      현재 <strong>{academy?.name || '소속 유치원'}</strong>에 정상 등록되었으며,
                      <strong>관리자님께서 담당 반을 배정</strong>하시면 교실 수업 일정 및 우리 반 원아 명단이 자동으로 활성화됩니다.
                    </p>
                  </div>

                  <div className="pt-2 flex flex-col gap-2">
                    <button
                      type="button"
                      onClick={handleCheckProfile}
                      disabled={isCheckingProfile}
                      className="w-full py-3 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl transition-all shadow-md shadow-blue-500/20 flex items-center justify-center gap-1.5"
                    >
                      <svg className={`w-4 h-4 ${isCheckingProfile ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                      </svg>
                      <span>{isCheckingProfile ? '배정 상태 확인 중...' : '배정 상태 새로고침'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setActiveNavTab('board')}
                      className="w-full py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1.5"
                    >
                      <span>유치원 게시판 바로가기</span>
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              /* Assigned Teacher: Full Classroom Dashboard */
              <div className="flex-1 p-5 lg:p-6 space-y-5">
                {/* Header Banner */}
                <section className="bg-gradient-to-r from-blue-600 to-indigo-700 rounded-2xl p-6 text-white shadow-lg shadow-blue-500/10">
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                    <div>
                      <h2 className="text-xl font-black tracking-tight mb-1 !text-white text-white">
                        {academy?.name || '우리 유치원'} · {teacherClass} 교실
                      </h2>
                      <p className="text-blue-100 text-xs sm:text-sm">
                        {todayStr} · <strong>{formatTeacherName(localTeacherUser?.name)}</strong>, 오늘 하루도 안전하고 행복한 보육 되세요!
                      </p>
                    </div>

                    {/* Summary Counts */}
                    <div className="grid grid-cols-4 gap-2 sm:gap-3">
                      <div className="bg-white/10 backdrop-blur-md rounded-xl p-2.5 sm:p-3 text-center border border-white/15">
                        <p className="text-[11px] text-blue-200 font-medium">우리 반 전체</p>
                        <p className="text-lg sm:text-2xl font-black text-white">{summary.total}명</p>
                      </div>
                      <div className="bg-white/15 backdrop-blur-md rounded-xl p-2.5 sm:p-3 text-center border border-white/20">
                        <p className="text-[11px] text-blue-100 font-medium">셔틀 탑승</p>
                        <p className="text-lg sm:text-2xl font-black text-amber-300">{summary.shuttle}명</p>
                      </div>
                      <div className="bg-white/10 backdrop-blur-md rounded-xl p-2.5 sm:p-3 text-center border border-white/15">
                        <p className="text-[11px] text-blue-200 font-medium">직접 픽업</p>
                        <p className="text-lg sm:text-2xl font-black text-emerald-300">{summary.pickup}명</p>
                      </div>
                      <div className="bg-white/10 backdrop-blur-md rounded-xl p-2.5 sm:p-3 text-center border border-white/15">
                        <p className="text-[11px] text-blue-200 font-medium">결석 / 사유</p>
                        <p className="text-lg sm:text-2xl font-black text-rose-300">{summary.absent}명</p>
                      </div>
                    </div>
                  </div>
                </section>

                {/* 실시간 셔틀 알림 배너 (원아 탑승 · 전원 탑승 · 유치원 도착 5분 전) */}
                {arrivalSoonAlerts.length > 0 && (
                  <div className="space-y-2">
                    {arrivalSoonAlerts.map(al => {
                      const isArrival = al.kind === 'ARRIVAL_SOON';
                      const isAll = al.kind === 'ALL_BOARDED';
                      return (
                        <div
                          key={al.id}
                          className={`rounded-2xl p-4 flex items-center justify-between gap-3 shadow-sm border-2 ${
                            isArrival
                              ? 'bg-emerald-50 border-emerald-500'
                              : isAll
                              ? 'bg-blue-50 border-blue-500'
                              : 'bg-teal-50 border-teal-400'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <div
                              className={`px-2.5 h-10 rounded-xl text-white flex items-center justify-center shrink-0 font-black text-xs shadow-xs ${
                                isArrival ? 'bg-emerald-600' : isAll ? 'bg-blue-600' : 'bg-teal-600'
                              }`}
                            >
                              {al.badge || (isArrival ? '5분전' : isAll ? '전원탑승' : '탑승')}
                            </div>
                            <div className="min-w-0">
                              <p className="text-sm font-black text-slate-900">{al.title}</p>
                              <p className="text-xs text-slate-700 font-semibold mt-0.5">{al.message}</p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setArrivalSoonAlerts(prev => prev.filter(x => x.id !== al.id))}
                            className="px-3 py-1.5 bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 rounded-xl text-xs font-bold shrink-0 cursor-pointer"
                          >
                            확인
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* 2-Column Upper Grid: [Schedule] + [Shuttle] */}
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                  {/* Left Column: 수업 일정 & 하루 일과 타임라인 */}
                  <section className="lg:col-span-7 bg-white rounded-2xl p-5 border border-slate-200 shadow-xs flex flex-col">
                    <div className="flex items-center justify-between mb-4 pb-3 border-b border-slate-100">
                      <div className="flex items-center gap-2">
                        <h3 className="font-extrabold text-slate-900 text-sm sm:text-base">오늘의 수업 및 일과 일정</h3>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingScheduleList([...scheduleItems]);
                            setIsScheduleModalOpen(true);
                          }}
                          className="px-2.5 py-1 text-xs font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition-all border border-blue-200 cursor-pointer active:scale-95 shadow-2xs"
                        >
                          일정 수정
                        </button>
                      </div>
                      <span className="text-xs text-slate-600 font-bold bg-slate-100 px-2.5 py-1 rounded-lg border border-slate-200">
                        현재 시각: {currentHourMinute}
                      </span>
                    </div>

                    <div className="space-y-2.5 overflow-y-auto max-h-[360px] pr-1">
                      {scheduleItems.map((item, idx) => {
                        const [start, end] = (item.time || '').split(' ~ ');
                        const isCurrent = start && end && currentHourMinute >= start && currentHourMinute <= end;

                        return (
                          <div
                            key={idx}
                            className={`flex items-start gap-3 p-3 rounded-xl transition-all border ${isCurrent
                                ? 'bg-blue-50/90 border-blue-400 ring-2 ring-blue-100 shadow-xs'
                                : 'bg-slate-50/70 border-slate-200 hover:bg-slate-50'
                              }`}
                          >
                            <div className={`w-7 h-7 rounded-lg flex items-center justify-center font-bold text-xs shrink-0 ${isCurrent ? 'bg-blue-600 text-white shadow-xs' : 'bg-slate-200 text-slate-700'
                              }`}>
                              {idx + 1}
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between gap-2">
                                <h4 className={`text-sm font-bold ${isCurrent ? 'text-blue-900' : 'text-slate-900'}`}>
                                  {item.title}
                                </h4>
                                <span className={`text-[11px] font-mono px-2 py-0.5 rounded-md font-bold shrink-0 ${isCurrent ? 'bg-blue-600 text-white' : 'bg-slate-200 text-slate-700'
                                  }`}>
                                  {item.time}
                                </span>
                              </div>
                              <p className="text-xs text-slate-600 mt-0.5 leading-relaxed font-medium">{item.desc}</p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>

                  {/* Right Column: 오늘 우리 반 셔틀 운행 현황 (우리 반 원아 탑승 차량 · 원장 웹 색상 일치 · 운행중 초록 전환 · 기사 앱 스타일 지도 모달) */}
                  <section className="lg:col-span-5 bg-white rounded-2xl p-5 border border-slate-200 shadow-xs flex flex-col">
                    <div className="flex items-center justify-between mb-4 pb-3 border-b border-slate-100">
                      <div>
                        <h3 className="font-extrabold text-slate-900 text-sm sm:text-base">오늘 우리 반 셔틀 운행 현황</h3>
                        <p className="text-[11px] text-slate-500 mt-0.5">원아 탑승 · 전원 탑승 · 도착 5분 전 실시간 알림 연동</p>
                      </div>
                      <span className="text-[11px] text-emerald-700 font-extrabold bg-emerald-50 px-2.5 py-1 rounded-lg border border-emerald-200 shrink-0">
                        실시간 연동
                      </span>
                    </div>

                    {(() => {
                      const myClassBuses = buses.filter(bus =>
                        myStudents.some(
                          st =>
                            !checkIsNonShuttle(st) &&
                            (Number(st.assignedBusId) === Number(bus.id) || Number(st.assignedDepartureBusId) === Number(bus.id))
                        )
                      );
                      const displayBuses = myClassBuses.length > 0 ? myClassBuses : buses;

                      if (displayBuses.length === 0) {
                        return (
                          <div className="text-center py-10 text-slate-400">
                            <p className="text-xs font-medium">우리 반 원아가 배정된 셔틀 차량이 없습니다.</p>
                          </div>
                        );
                      }

                      return (
                        <div className="space-y-3 flex-1 overflow-y-auto max-h-[360px] pr-1">
                          {displayBuses.map(bus => {
                            const busClassStudents = myStudents.filter(
                              st =>
                                !checkIsNonShuttle(st) &&
                                !st.isAbsence &&
                                !st.isPickup &&
                                (Number(st.assignedBusId) === Number(bus.id) || Number(st.assignedDepartureBusId) === Number(bus.id))
                            );
                            const ridingCount = busClassStudents.length;
                            const boardedCount = busClassStudents.filter(st => st.boardStatus === 'BOARDED').length;

                            const rawOp = operatingBuses?.[Number(bus.id)] ?? operatingBuses?.[String(bus.id)];
                            const isOperating = Boolean(
                              typeof rawOp === 'boolean' ? rawOp : (rawOp?.isOperating ?? bus.isOperating)
                            );
                            const busColor = bus.color || bus.colorHex || '#2563eb';
                            const plateNo = bus.plateNumber || bus.licensePlate || '차량번호 미등록';
                            const liveLoc = busLocations?.[Number(bus.id)] || busLocations?.[String(bus.id)];
                            const etaMin =
                              isOperating && liveLoc?.remainingSeconds > 0
                                ? Math.max(1, Math.round(liveLoc.remainingSeconds / 60))
                                : null;

                            return (
                              <div
                                key={bus.id}
                                className={`p-3.5 rounded-xl transition-all shadow-2xs ${
                                  isOperating
                                    ? 'bg-emerald-50 border-2 border-emerald-500 ring-2 ring-emerald-100'
                                    : 'bg-slate-50 border border-slate-200 hover:border-slate-300'
                                }`}
                              >
                                <div className="flex items-center justify-between mb-2 gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span
                                      className="w-3.5 h-3.5 rounded-full shadow-xs shrink-0 border border-white ring-1 ring-slate-200"
                                      style={{ backgroundColor: isOperating ? '#10b981' : busColor }}
                                    />
                                    <span
                                      className="font-extrabold text-sm truncate"
                                      style={{ color: isOperating ? '#065f46' : busColor }}
                                    >
                                      {bus.name}
                                    </span>
                                    <span className="text-xs text-slate-500 font-mono font-medium truncate">({plateNo})</span>
                                  </div>
                                  <span
                                    className={`text-[11px] font-black px-2.5 py-0.5 rounded-full shrink-0 border ${
                                      isOperating
                                        ? 'bg-emerald-600 text-white border-emerald-700 animate-pulse'
                                        : 'bg-slate-200 text-slate-600 border-slate-300'
                                    }`}
                                  >
                                    {isOperating ? '운행 중' : '운행 대기'}
                                  </span>
                                </div>

                                <div className="text-xs text-slate-600 space-y-1 font-medium mb-2.5">
                                  <div className="flex justify-between items-center">
                                    <span className="text-slate-500">우리 반 탑승 현황:</span>
                                    <span className={`font-extrabold px-2 py-0.5 rounded border ${
                                      boardedCount > 0
                                        ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                        : 'bg-amber-50 text-amber-800 border-amber-200'
                                    }`}>
                                      {boardedCount} / {ridingCount}명 탑승
                                    </span>
                                  </div>
                                  {isOperating && (liveLoc?.nextStopName || etaMin) && (
                                    <div className="flex justify-between items-center text-[11px] bg-white/80 px-2 py-1 rounded-lg border border-emerald-200">
                                      <span className="text-emerald-800 font-bold truncate max-w-[160px]">
                                        목적지: {liveLoc?.nextStopName || academy?.name || '유치원'}
                                      </span>
                                      {etaMin && (
                                        <span className="font-black text-emerald-700 shrink-0">약 {etaMin}분 남음</span>
                                      )}
                                    </div>
                                  )}
                                  <div className="flex justify-between">
                                    <span className="text-slate-500">기사님 / 차량선생님:</span>
                                    <span className="font-bold text-slate-800">
                                      {bus.driverName || '미배정'} / {bus.teacherName || '미배정'}
                                    </span>
                                  </div>
                                </div>

                                <button
                                  type="button"
                                  onClick={() => openBusMapModal(bus)}
                                  className={`w-full py-2 text-xs font-extrabold rounded-lg flex items-center justify-center gap-1.5 transition-all shadow-xs active:scale-95 cursor-pointer ${
                                    isOperating
                                      ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                                      : 'bg-white hover:bg-blue-50 text-blue-700 border border-blue-200'
                                  }`}
                                >
                                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
                                  </svg>
                                  <span>지도로 보기 (노선 · 목적지 · 예상시간)</span>
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()}
                  </section>
                </div>

                {/* Lower Section: 메인 홈 통합 출석부 · 원아 명단 · 하원 결재 */}
                <section className="bg-white rounded-2xl p-5 sm:p-6 border border-slate-200 shadow-xs space-y-4">
                  {/* Section Header with Inline Attendance Controls + Primary Actions */}
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-slate-100">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-lg font-extrabold text-slate-900 tracking-tight">
                          {teacherClass} 원아 명단 · 출석부 · 하원 결재
                        </h3>
                        {attendanceData?.isSubmitted ? (
                          <span className="text-[11px] bg-emerald-50 text-emerald-700 px-2.5 py-0.5 rounded-full font-extrabold border border-emerald-200">
                            출석부 제출 완료
                          </span>
                        ) : (
                          <span className="text-[11px] bg-amber-50 text-amber-700 px-2.5 py-0.5 rounded-full font-extrabold border border-amber-200">
                            출석부 미제출
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-600 font-medium mt-0.5">
                        메인 홈에서 바로 출석·결석·지각·조퇴를 체크하고 제출하세요. 모바일 담임 앱·원장 출석부와 실시간 동기화됩니다.
                      </p>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 bg-slate-100 px-2.5 py-1.5 rounded-xl border border-slate-200">
                        <span className="text-[11px] font-bold text-slate-600">출석일:</span>
                        <input
                          type="date"
                          value={attendanceDate}
                          onChange={(e) => setAttendanceDate(e.target.value)}
                          className="bg-transparent text-xs font-bold text-slate-800 border-none outline-hidden cursor-pointer"
                        />
                      </div>

                      <button
                        type="button"
                        onClick={handleAllPresent}
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold rounded-xl shadow-xs transition cursor-pointer active:scale-95"
                      >
                        전원 출석
                      </button>

                      <button
                        type="button"
                        onClick={handleSubmitAttendance}
                        disabled={isSubmittingAttendance}
                        className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-extrabold rounded-xl shadow-xs transition disabled:opacity-50 cursor-pointer active:scale-95"
                      >
                        {isSubmittingAttendance ? '제출 중...' : attendanceData?.isSubmitted ? '출석부 수정 제출' : '출석부 제출'}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setBoardSelectedClass(teacherClass || 'ALL');
                          setBoardInitialPostType('NOTICE');
                          setIsCreatingBoardPost(true);
                          setActiveNavTab('board');
                        }}
                        className="px-3 py-1.5 bg-orange-50 hover:bg-orange-100 text-orange-700 border border-orange-200 text-xs font-bold rounded-xl transition-all shrink-0 cursor-pointer"
                      >
                        전체 알림장 작성
                      </button>

                      <button
                        type="button"
                        onClick={() => setShowApprovalHistory(true)}
                        className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-bold rounded-xl border border-indigo-200 transition-all shrink-0 cursor-pointer"
                      >
                        결재 내역
                      </button>
                    </div>
                  </div>

                  {/* 출석부 실시간 요약 바 */}
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-blue-50/50 border border-blue-100 px-3.5 py-2 rounded-xl text-xs">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-extrabold text-slate-700">출결 요약 ({attendanceDate}):</span>
                      <span className="px-2 py-0.5 bg-emerald-100 text-emerald-800 rounded font-bold">출석 {attendanceData?.summary?.present ?? 0}명</span>
                      <span className="px-2 py-0.5 bg-rose-100 text-rose-800 rounded font-bold">결석 {attendanceData?.summary?.absent ?? 0}명</span>
                      <span className="px-2 py-0.5 bg-amber-100 text-amber-800 rounded font-bold">지각 {attendanceData?.summary?.late ?? 0}명</span>
                      <span className="px-2 py-0.5 bg-purple-100 text-purple-800 rounded font-bold">조퇴 {attendanceData?.summary?.earlyLeave ?? 0}명</span>
                    </div>
                    {attendanceData?.submission?.submittedAt && (
                      <span className="text-[11px] text-slate-500 font-medium">
                        최근 제출: {new Date(attendanceData.submission.submittedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })} ({attendanceData.submission.teacherName})
                      </span>
                    )}
                  </div>

                  {/* Filter Tabs & Search & View Mode Toolbar */}
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 bg-slate-50 p-2.5 rounded-xl border border-slate-200">
                    {/* Left: Filter Tabs */}
                    <div className="flex bg-slate-200/80 p-0.5 rounded-lg text-xs font-bold shrink-0">
                      <button
                        onClick={() => setFilterMode('ALL')}
                        className={`px-3 py-1.5 rounded-md transition-all cursor-pointer ${filterMode === 'ALL' ? 'bg-white text-blue-700 shadow-xs font-extrabold' : 'text-slate-600 hover:text-slate-900'
                          }`}
                      >
                        전체 ({myStudents.length})
                      </button>
                      <button
                        onClick={() => setFilterMode('SHUTTLE')}
                        className={`px-3 py-1.5 rounded-md transition-all cursor-pointer ${filterMode === 'SHUTTLE' ? 'bg-white text-blue-700 shadow-xs font-extrabold' : 'text-slate-600 hover:text-slate-900'
                          }`}
                      >
                        셔틀 ({summary.shuttle})
                      </button>
                      <button
                        onClick={() => setFilterMode('PICKUP')}
                        className={`px-3 py-1.5 rounded-md transition-all cursor-pointer ${filterMode === 'PICKUP' ? 'bg-white text-blue-700 shadow-xs font-extrabold' : 'text-slate-600 hover:text-slate-900'
                          }`}
                      >
                        픽업 ({summary.pickup})
                      </button>
                      <button
                        onClick={() => setFilterMode('ABSENT')}
                        className={`px-3 py-1.5 rounded-md transition-all cursor-pointer ${filterMode === 'ABSENT' ? 'bg-white text-blue-700 shadow-xs font-extrabold' : 'text-slate-600 hover:text-slate-900'
                          }`}
                      >
                        결석 ({summary.absent})
                      </button>
                    </div>

                    {/* Right: View Mode + Search */}
                    <div className="flex items-center gap-2 flex-wrap">
                      <div className="flex bg-slate-200/80 p-0.5 rounded-lg text-xs font-bold shrink-0">
                        <button
                          type="button"
                          onClick={() => setViewMode('cell')}
                          className={`px-2.5 py-1 text-xs font-bold rounded-md transition-all cursor-pointer ${
                            viewMode === 'cell'
                              ? 'bg-white text-blue-700 shadow-xs font-extrabold'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          셀(테이블)
                        </button>
                        <button
                          type="button"
                          onClick={() => setViewMode('card')}
                          className={`px-2.5 py-1 text-xs font-bold rounded-md transition-all cursor-pointer ${
                            viewMode === 'card'
                              ? 'bg-white text-blue-700 shadow-xs font-extrabold'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          카드
                        </button>
                      </div>

                      <div className="relative flex-1 sm:flex-none">
                        <input
                          type="text"
                          placeholder="원아명 또는 연락처 검색"
                          value={searchQuery}
                          onChange={e => setSearchQuery(e.target.value)}
                          className="pl-8 pr-3 py-1.5 text-xs font-medium border border-slate-200 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 w-full sm:w-52 shadow-2xs"
                        />
                        <svg className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                        </svg>
                      </div>
                    </div>
                  </div>

                  {/* Class-wide Notice Banner (connected to official BoardPost NOTICE) */}
                  {latestClassNotice && (
                    <div className="bg-orange-50/70 border border-orange-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-xl bg-orange-500 text-white flex items-center justify-center shrink-0 mt-0.5 shadow-2xs">
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
                          </svg>
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[11px] font-extrabold text-orange-700 bg-orange-100 px-2 py-0.5 rounded-md border border-orange-200">
                              우리 반 최신 알림장
                            </span>
                            <span className="text-xs text-slate-400 font-medium">
                              {latestClassNotice.createdAt ? new Date(latestClassNotice.createdAt).toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}
                            </span>
                          </div>
                          <h4 className="text-sm font-bold text-slate-900 mt-1">{latestClassNotice.title}</h4>
                          <p className="text-xs text-slate-600 mt-0.5 leading-relaxed line-clamp-2">{latestClassNotice.content}</p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setBoardSelectedClass(teacherClass || 'ALL');
                          setBoardInitialPostType('NOTICE');
                          setActiveNavTab('board');
                        }}
                        className="self-end sm:self-center px-3 py-1.5 bg-white hover:bg-orange-50 border border-orange-200 text-orange-700 text-xs font-bold rounded-xl transition-colors shrink-0 shadow-2xs"
                      >
                        알림장 게시판에서 보기
                      </button>
                    </div>
                  )}

                  {displayedStudents.length === 0 ? (
                    <div className="text-center py-12 text-slate-400 bg-slate-50/50 rounded-2xl border border-dashed border-slate-200">
                      <p className="text-sm font-bold text-slate-600">해당하는 원아가 없습니다.</p>
                      <p className="text-xs text-slate-400 mt-1">검색어나 필터 조건을 변경해 보세요.</p>
                    </div>
                  ) : viewMode === 'cell' ? (
                    /* Cell / Table View */
                    <div className="space-y-5">
                      {/* Pinned Changes & Pending Approvals Section */}
                      {changedStudents.length > 0 && (
                        <div className="bg-amber-50/40 border border-amber-300 rounded-2xl overflow-hidden shadow-xs">
                          <div className="bg-amber-100/70 px-4 py-2.5 border-b border-amber-200 flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <span className="w-2.5 h-2.5 rounded-full bg-amber-500 animate-ping"></span>
                              <h4 className="font-extrabold text-amber-950 text-sm">
                                오늘 변동사항 및 결재 진행 학생 ({changedStudents.length}명)
                              </h4>
                            </div>
                            <span className="text-[11px] font-extrabold text-amber-800 bg-amber-200/60 px-2 py-0.5 rounded-md">우선 관리 대상</span>
                          </div>
                          <div className="overflow-x-auto">
                            <table className="w-full text-left border-collapse">
                              <thead>
                                <tr className="bg-amber-100/40 text-xs font-extrabold text-amber-950 border-b border-amber-200">
                                  <th className="py-2.5 px-3 text-center w-12">No</th>
                                  <th className="py-2.5 px-3">학생명</th>
                                  <th className="py-2.5 px-3">학부모 전화번호</th>
                                  <th className="py-2.5 px-3">생일</th>
                                  <th className="py-2.5 px-3">등원차량</th>
                                  <th className="py-2.5 px-3">하원차량</th>
                                  <th className="py-2.5 px-3">알레르기</th>
                                  <th className="py-2.5 px-3 text-center">출결 / 하원 결재 / 개별 알림장</th>
                                </tr>
                              </thead>
                              <tbody>
                                {changedStudents.map((st, i) => renderStudentRow(st, i, true))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}

                      {/* Regular Students Grouped by Age and Sorted by Gender (남, 여 살짝 띄워서) */}
                      {Object.keys(groupedRegularStudents).map(ageKey => {
                        const { boys, girls } = groupedRegularStudents[ageKey];
                        if (boys.length === 0 && girls.length === 0) return null;

                        return (
                          <div key={ageKey} className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-xs">
                            <div className="bg-slate-100/80 px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
                              <h4 className="font-extrabold text-slate-900 text-sm">
                                {ageKey} 학원생 명단 (총 {boys.length + girls.length}명: 남 {boys.length}명, 여 {girls.length}명)
                              </h4>
                              <span className="text-xs font-bold text-slate-600 bg-white px-2 py-0.5 rounded-md border border-slate-200">{teacherClass}</span>
                            </div>

                            <div className="overflow-x-auto">
                              <table className="w-full text-left border-collapse">
                                <thead>
                                  <tr className="bg-slate-50 text-xs font-extrabold text-slate-800 border-b border-slate-200">
                                    <th className="py-2.5 px-3 text-center w-12">No</th>
                                    <th className="py-2.5 px-3">학생명</th>
                                    <th className="py-2.5 px-3">학부모 전화번호</th>
                                    <th className="py-2.5 px-3">생일</th>
                                    <th className="py-2.5 px-3">등원차량</th>
                                    <th className="py-2.5 px-3">하원차량</th>
                                    <th className="py-2.5 px-3">알레르기</th>
                                    <th className="py-2.5 px-3 text-center">출결 / 하원 결재 / 개별 알림장</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {/* Boys Section */}
                                  {boys.map((st, i) => renderStudentRow(st, i))}

                                  {/* Slight spacing / Divider between Boys and Girls per requirement */}
                                  {boys.length > 0 && girls.length > 0 && (
                                    <tr className="bg-slate-50">
                                      <td colSpan={8} className="py-1 px-4 text-[11px] font-extrabold text-slate-500 text-center border-y border-dashed border-slate-200">
                                        남아 / 여아 구분
                                      </td>
                                    </tr>
                                  )}

                                  {/* Girls Section */}
                                  {girls.map((st, i) => renderStudentRow(st, boys.length + i))}
                                </tbody>
                              </table>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    /* Slim Clean Card View */
                    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
                      {sortedDisplayedStudents.map(student => {
                        const isNonShuttle = checkIsNonShuttle(student);
                        const rideReq = rideRequests[student.id];
                        const isRidePending = rideReq && rideReq.status === 'PENDING';
                        const isRideApproved = rideReq && rideReq.status === 'APPROVED';
                        const attStatus = getStudentAttendanceStatus(student);
                        const attBadge = getAttendanceBadgeMeta(attStatus);

                        // Target Bus info
                        const targetBusId = rideReq?.vehicleId || student.assignedDepartureBusId || student.assignedBusId;
                        const bus = buses.find(b => b.id === Number(targetBusId));
                        const busNameDisplay = rideReq?.busNumber || bus?.name || (targetBusId ? `${targetBusId}호차` : '배정 대기');
                        const plateDisplay = bus?.plateNumber || bus?.licensePlate || '';

                        const parentPhone =
                          student.parentPhone ||
                          student.raw?.['학부모전화번호'] ||
                          student.raw?.['학부모연락처'] ||
                          student.raw?.['보호자연락처'] ||
                          student.raw?.['보호자 연락처'] ||
                          student.raw?.['연락처'] ||
                          student.raw?.['부모연락처'] ||
                          student.guardians?.[0]?.phone ||
                          '';
                        const attRow = attendanceData?.students?.find(s => Number(s.studentId) === Number(student.id));
                        const currentAtt = attRow?.status || attStatus || 'PRESENT';
                        const currentMemo = attRow?.memo ?? student.attendanceMemo ?? '';
                        const age = student.age || student.raw?.['만나이'] || student.raw?.['나이'] || student.raw?.['연령'] || '';
                        const gender = student.raw?.['성별'] || student.gender || '';
                        const allergyStr = student.allergies || student.raw?.['알레르기'] || student.raw?.['알러지'] || '';

                        return (
                          <div
                            key={student.id}
                            className={`rounded-2xl p-4 border transition-all flex flex-col justify-between gap-3 shadow-xs ${
                              isRideApproved
                                ? 'bg-emerald-50/30 border-emerald-300 ring-1 ring-emerald-200'
                                : isRidePending
                                ? 'bg-amber-50/40 border-amber-300 ring-1 ring-amber-200'
                                : attStatus === 'ABSENT'
                                ? 'bg-slate-50/80 border-slate-200 opacity-85'
                                : 'bg-white border-slate-200 hover:border-slate-300'
                            }`}
                          >
                            <div className="space-y-2.5">
                              {/* 1. Header: Avatar + Name + Tags + Attendance Status Badge */}
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-2.5">
                                  <div className={`w-9 h-9 rounded-xl flex items-center justify-center font-black text-sm shrink-0 shadow-2xs ${
                                    isRideApproved
                                      ? 'bg-emerald-600 text-white'
                                      : isRidePending
                                      ? 'bg-amber-500 text-white animate-pulse'
                                      : attStatus === 'ABSENT'
                                      ? 'bg-slate-300 text-slate-700'
                                      : 'bg-blue-100 text-blue-800'
                                  }`}>
                                    {student.name.substring(0, 1)}
                                  </div>
                                  <div>
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      {(() => {
                                        const homonym = getHomonymInfo(student, students);
                                        return (
                                          <h4 className="font-extrabold text-slate-900 text-sm tracking-tight">
                                            {homonym ? homonym.baseName : student.name}
                                            {homonym?.phoneLast4 && (
                                              <span className="ml-1 text-amber-700 font-bold text-xs">({homonym.phoneLast4})</span>
                                            )}
                                          </h4>
                                        );
                                      })()}
                                      {gender && (
                                        <span className={`text-[10px] font-bold px-1.5 py-0.2 rounded ${gender === '남' ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-pink-50 text-pink-700 border border-pink-200'}`}>
                                          {gender}
                                        </span>
                                      )}
                                      {age && (
                                        <span className="text-[10px] font-semibold text-slate-600 bg-slate-100 px-1.5 py-0.2 rounded border border-slate-200">
                                          {age}세
                                        </span>
                                      )}
                                    </div>
                                    <p className="text-xs text-slate-500 truncate max-w-[190px] font-medium mt-0.5" title={student.address}>
                                      {student.address || '주소 미등록'}
                                    </p>
                                  </div>
                                </div>

                                <span className={`text-[11px] font-black px-2.5 py-0.5 rounded-full shrink-0 border ${attBadge.cls}`}>
                                  {attBadge.label}
                                </span>
                              </div>

                              {/* 메인 홈 인라인 출석 체크 (출석/결석/지각/조퇴 + 메모) */}
                              <div className="space-y-1.5">
                                <div className="grid grid-cols-4 gap-1">
                                  {[
                                    { key: 'PRESENT', label: '출석', active: 'bg-emerald-600 text-white shadow-xs', idle: 'bg-slate-100 hover:bg-emerald-50 text-slate-600 border border-slate-200' },
                                    { key: 'ABSENT', label: '결석', active: 'bg-rose-600 text-white shadow-xs', idle: 'bg-slate-100 hover:bg-rose-50 text-slate-600 border border-slate-200' },
                                    { key: 'LATE', label: '지각', active: 'bg-amber-500 text-white shadow-xs', idle: 'bg-slate-100 hover:bg-amber-50 text-slate-600 border border-slate-200' },
                                    { key: 'EARLY_LEAVE', label: '조퇴', active: 'bg-purple-600 text-white shadow-xs', idle: 'bg-slate-100 hover:bg-purple-50 text-slate-600 border border-slate-200' },
                                  ].map(btn => (
                                    <button
                                      key={btn.key}
                                      type="button"
                                      onClick={() => handleAttendanceStatusChange(student.id, btn.key)}
                                      className={`py-1.5 text-[11px] font-extrabold rounded-lg transition-all cursor-pointer active:scale-95 ${
                                        currentAtt === btn.key ? btn.active : btn.idle
                                      }`}
                                    >
                                      {btn.label}
                                    </button>
                                  ))}
                                </div>
                                {(currentAtt !== 'PRESENT' || currentMemo) && (
                                  <input
                                    type="text"
                                    value={currentMemo}
                                    onChange={(e) => handleAttendanceMemoChange(student.id, e.target.value)}
                                    placeholder="사유/특이사항 메모 입력"
                                    className="w-full px-2.5 py-1 text-[11px] bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-blue-500"
                                  />
                                )}
                              </div>

                              {/* 2. Detail Info Box */}
                              {isRideApproved || isRidePending ? (
                                <div className={`rounded-xl p-2.5 text-xs space-y-1 border shadow-2xs font-medium ${
                                  isRideApproved
                                    ? 'bg-emerald-50/80 border-emerald-200'
                                    : 'bg-amber-50 border-amber-300'
                                }`}>
                                  <div className="flex items-center justify-between">
                                    <span className="font-bold text-slate-700">하원 결재:</span>
                                    <span className={`font-extrabold px-2 py-0.5 rounded border ${
                                      isRideApproved ? 'bg-white text-emerald-800 border-emerald-200' : 'bg-white text-amber-800 border-amber-200'
                                    }`}>
                                      {rideReq.typeKr || rideReq.type} ({isRideApproved ? '승인' : '대기'})
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between">
                                    <span className="text-slate-600">배정 차량:</span>
                                    <span className="font-bold text-slate-900">{busNameDisplay}</span>
                                  </div>
                                  {rideReq.boardingLocation && (
                                    <div className="flex items-center justify-between">
                                      <span className="text-slate-600">하차 위치:</span>
                                      <span className="font-semibold text-slate-900 truncate max-w-[170px]" title={rideReq.boardingLocation}>
                                        {rideReq.boardingLocation}
                                      </span>
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <div className="bg-slate-50 rounded-xl p-2.5 text-xs space-y-1 border border-slate-100 font-medium">
                                  <div className="flex items-center justify-between">
                                    <span className="text-slate-500">하원 구분:</span>
                                    <span className="font-bold text-slate-800">
                                      {isNonShuttle ? '직접 픽업 (미탑승)' : (bus ? `${bus.name}${plateDisplay ? ` (${plateDisplay})` : ''}` : '배정 대기')}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between">
                                    <span className="text-slate-500">보호자 연락처:</span>
                                    {parentPhone ? (
                                      <a
                                        href={`tel:${parentPhone}`}
                                        className="font-bold text-blue-700 hover:underline flex items-center gap-1"
                                      >
                                        <span>{parentPhone}</span>
                                      </a>
                                    ) : (
                                      <span className="text-slate-400">미등록</span>
                                    )}
                                  </div>
                                  {allergyStr && (
                                    <div className="flex items-center justify-between pt-0.5">
                                      <span className="text-rose-600 font-bold">알레르기:</span>
                                      <span className="font-extrabold text-rose-700 bg-rose-50 px-1.5 py-0.2 rounded border border-rose-200 text-[11px]">{allergyStr}</span>
                                    </div>
                                  )}
                                </div>
                              )}

                              {student.teacherMemo ? (
                                <div
                                  onClick={() => handleOpenMemoModal(student)}
                                  className="bg-blue-50/70 border-2 border-blue-400 rounded-xl p-2 cursor-pointer hover:bg-blue-100/60 transition-colors"
                                  title="클릭하여 1:1 개별 알림장 발송"
                                >
                                  <div className="flex items-center justify-between mb-0.5">
                                    <span className="text-[11px] font-bold text-blue-800">최근 개별 알림장</span>
                                    <span className="text-[10px] text-blue-700 font-extrabold">개별 알림장</span>
                                  </div>
                                  <p className="text-xs text-slate-800 font-medium line-clamp-1 leading-relaxed">
                                    {student.teacherMemo}
                                  </p>
                                </div>
                              ) : null}
                            </div>

                            {/* 3. Footer Action Buttons (하원 결재 + 1:1 개별 알림장) */}
                            <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100">
                              <button
                                type="button"
                                onClick={() => openAfternoonApprovalModal(student)}
                                className="py-2 text-xs font-extrabold text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-xs transition-all cursor-pointer active:scale-95"
                              >
                                하원 결재 신청
                              </button>
                              <button
                                type="button"
                                onClick={() => handleOpenMemoModal(student)}
                                className="py-2 text-xs font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-xl transition-all cursor-pointer active:scale-95"
                              >
                                1:1 개별 알림장
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>
            )}
          </div>
        )}
      </div>

      {/* --- MODAL 1: Individual Student Memo Modal (1:1 개별 알림장) --- */}
      {selectedStudentForMemo && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border-2 border-blue-500 space-y-4 animate-scale-up">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div>
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 bg-blue-600 text-white text-[11px] font-extrabold rounded-md">
                    개별 알림장 (1:1)
                  </span>
                  <h3 className="font-black text-slate-900 text-base">
                    {selectedStudentForMemo.name} 원아 개별 알림장
                  </h3>
                </div>
                <p className="text-xs text-slate-500 mt-1">
                  <strong>{selectedStudentForMemo.name} 원아의 학부모님께만</strong> 푸시 알림 + TakeMe 알림으로 전달되며, 학부모 앱 알림장 목록에 파란색 테두리(개별 알림장)로 표시됩니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedStudentForMemo(null)}
                className="text-slate-400 hover:text-slate-600 text-xl font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">알림장 제목</label>
              <input
                type="text"
                value={memoTitleInput}
                onChange={e => setMemoTitleInput(e.target.value)}
                placeholder={`[${selectedStudentForMemo.name} 개별 알림장] 오늘의 전달사항`}
                className="w-full text-sm px-3 py-2 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 bg-slate-50 font-semibold"
              />
            </div>

            <div>
              <p className="text-xs font-bold text-slate-600 mb-1.5">자주 쓰는 문구 추가</p>
              <div className="flex flex-wrap gap-1.5">
                {[
                  '처방약 12:30 복용 완료',
                  '점심 식사 맛있게 완식함',
                  '낮잠 편안하게 푹 잠',
                  '가벼운 긁힘(연고 도포)',
                  '오늘 친구들과 양보하며 활동 잘함'
                ].map((preset, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      setMemoInput(prev => (prev ? `${prev}\n${preset}` : preset));
                    }}
                    className="text-xs bg-slate-100 hover:bg-slate-200 text-slate-700 px-2.5 py-1 rounded-lg font-medium transition-colors cursor-pointer"
                  >
                    + {preset}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">개별 알림장 내용</label>
              <textarea
                rows={4}
                value={memoInput}
                onChange={e => setMemoInput(e.target.value)}
                placeholder="예: 오늘 기분 좋게 등원하여 점심도 잘 먹었습니다. 오후 놀이시간에도 친구들과 사이좋게 활동했습니다."
                className="w-full text-sm p-3 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 bg-slate-50"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setSelectedStudentForMemo(null)}
                className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-xl transition-all cursor-pointer active:scale-95"
              >
                취소
              </button>
              <button
                type="button"
                onClick={handleSaveMemo}
                disabled={isSavingMemo}
                className="px-5 py-2 text-xs font-extrabold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-xs active:scale-95 transition-all disabled:opacity-50 cursor-pointer"
              >
                {isSavingMemo ? '발송 중...' : '1:1 개별 알림장 발송'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- MODAL 2: 기사 앱 스타일 실시간 셔틀 지도 (목적지 · 도로 노선 · 예상시간) --- */}
      {selectedBusForMap && (() => {
        const rawOp = operatingBuses?.[Number(selectedBusForMap.id)] ?? operatingBuses?.[String(selectedBusForMap.id)];
        const isOperating = Boolean(
          typeof rawOp === 'boolean'
            ? rawOp
            : (rawOp?.isOperating ?? liveRouteData?.isOperating ?? selectedBusForMap.isOperating)
        );
        const busColor = selectedBusForMap.color || selectedBusForMap.colorHex || liveRouteData?.vehicle?.color || '#2563eb';
        const acLat = Number(liveRouteData?.academy?.lat || academy?.lat || academy?.latitude) || 37.5665;
        const acLng = Number(liveRouteData?.academy?.lng || academy?.lng || academy?.longitude) || 126.9780;
        const socketLoc = busLocations?.[Number(selectedBusForMap.id)] || busLocations?.[String(selectedBusForMap.id)];
        const liveLoc = socketLoc || liveRouteData?.liveLocation || null;
        const busLat = liveLoc?.lat ? Number(liveLoc.lat) : null;
        const busLng = liveLoc?.lng ? Number(liveLoc.lng) : null;
        const centerPos = busLat && busLng ? [busLat, busLng] : [acLat, acLng];

        const stops = Array.isArray(liveRouteData?.stops) ? liveRouteData.stops : [];
        const roadPath = Array.isArray(liveRouteData?.roadPath) ? liveRouteData.roadPath : [];
        const progressIdx = Number(liveRouteData?.progressIndex || 0);

        const direction = liveRouteData?.direction || (new Date().getHours() < 12 ? 'MORNING' : 'AFTERNOON');
        const passedLine = roadPath.length > 1 && progressIdx > 0
          ? roadPath.slice(0, Math.min(progressIdx + 1, roadPath.length)).map(p => [p.lat, p.lng])
          : [];
        const remainingLine = roadPath.length > 1
          ? roadPath.slice(Math.max(0, Math.min(progressIdx, roadPath.length - 1))).map(p => [p.lat, p.lng])
          : stops.length > 0
          ? (direction === 'AFTERNOON'
              ? [
                  ...(busLat && busLng ? [[busLat, busLng]] : [[acLat, acLng]]),
                  ...stops.map(s => [s.lat, s.lng]),
                ]
              : [
                  ...(busLat && busLng ? [[busLat, busLng]] : []),
                  ...stops.map(s => [s.lat, s.lng]),
                  [acLat, acLng],
                ])
          : [];
        const fitPoints = [
          [acLat, acLng],
          ...(busLat && busLng ? [[busLat, busLng]] : []),
          ...stops.map(s => [s.lat, s.lng]),
        ];
        const fitKey = `${selectedBusForMap.id}-${stops.length}-${roadPath.length}-${busLat ? 'gps' : 'nogps'}`;
        const nextPendingStop = stops.find(s => direction === 'MORNING' ? s.boardStatus === 'WAITING' : s.boardStatus === 'BOARDED');
        const nextDestLabel =
          liveLoc?.nextStopName ||
          (nextPendingStop ? `${nextPendingStop.name} (${nextPendingStop.address || '정류장'})` : (direction === 'MORNING' ? (academy?.name || '유치원 도착') : '운행 종료 예정'));

        let etaSec = liveLoc?.remainingSeconds ?? liveLoc?.nextStopEtaSeconds ?? null;
        if (!etaSec && isOperating && busLat && busLng) {
          const targetLat = nextPendingStop ? nextPendingStop.lat : acLat;
          const targetLng = nextPendingStop ? nextPendingStop.lng : acLng;
          const distKm = getDistanceKm(busLat, busLng, targetLat, targetLng);
          if (Number.isFinite(distKm) && distKm < 100) {
            etaSec = Math.round(((distKm * 1.3) / 25) * 3600);
          }
        }
        const etaText = etaSec && etaSec > 0 ? `약 ${Math.max(1, Math.round(etaSec / 60))}분` : (isOperating ? '계산 중' : '운행 대기');
        const remKmText = liveLoc?.remainingMeters > 0
          ? (liveLoc.remainingMeters >= 1000 ? `${(liveLoc.remainingMeters / 1000).toFixed(1)}km` : `${Math.round(liveLoc.remainingMeters)}m`)
          : null;

        return (
          <div className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white rounded-3xl max-w-4xl w-full overflow-hidden shadow-2xl border border-slate-200 flex flex-col max-h-[90vh] animate-scale-up">
              {/* Top Driver-style Live Header */}
              <div
                className="px-6 py-4 flex items-center justify-between gap-3 text-white shrink-0"
                style={{ backgroundColor: isOperating ? '#059669' : busColor }}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="px-2 py-0.5 rounded-full text-[11px] font-black bg-white/20">
                      {isOperating ? '실시간 운행 중' : '운행 대기'}
                    </span>
                    <h3 className="text-base font-black truncate">
                      {selectedBusForMap.name} 실시간 노선 · 목적지 · 예상시간
                    </h3>
                  </div>
                  <p className="text-xs text-white/90 mt-0.5">
                    차량번호: {selectedBusForMap.plateNumber || selectedBusForMap.licensePlate || '미등록'} · 기사님: {selectedBusForMap.driverName || '미배정'} · 차량선생님: {selectedBusForMap.teacherName || '미배정'}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => fetchVehicleLiveRoute(selectedBusForMap.id)}
                    className="px-3 py-1.5 bg-white/20 hover:bg-white/30 text-white rounded-xl text-xs font-bold cursor-pointer"
                  >
                    새로고침
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedBusForMap(null)}
                    className="w-8 h-8 rounded-full bg-white/20 hover:bg-white/30 text-white font-bold flex items-center justify-center cursor-pointer"
                  >
                    ✕
                  </button>
                </div>
              </div>

              {/* Driver-style Telemetry Bar (목적지 + 예상 시간 + 남은 거리) */}
              <div className="px-6 py-3 bg-slate-50 border-b border-slate-200 grid grid-cols-1 sm:grid-cols-3 gap-3 shrink-0">
                <div className="bg-white rounded-xl p-2.5 border border-slate-200">
                  <p className="text-[11px] font-bold text-slate-400">다음 목적지 ({direction === 'MORNING' ? '등원' : '하원'})</p>
                  <p className="text-xs font-black text-slate-900 truncate mt-0.5" title={nextDestLabel}>{nextDestLabel}</p>
                </div>
                <div className="bg-white rounded-xl p-2.5 border border-slate-200">
                  <p className="text-[11px] font-bold text-slate-400">예상 도착 시간 (ETA)</p>
                  <p className={`text-sm font-black mt-0.5 ${isOperating ? 'text-emerald-700' : 'text-slate-500'}`}>
                    {etaText}{remKmText ? ` (${remKmText})` : ''}
                  </p>
                </div>
                <div className="bg-white rounded-xl p-2.5 border border-slate-200">
                  <p className="text-[11px] font-bold text-slate-400">운행 정류장 현황</p>
                  <p className="text-xs font-black text-slate-900 mt-0.5">
                    총 {stops.length}곳 · 탑승 {stops.filter(s => s.boardStatus === 'BOARDED').length}명 · 대기 {stops.filter(s => s.boardStatus === 'WAITING').length}명
                  </p>
                </div>
              </div>

              {/* Map + Stops Split Body */}
              <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 overflow-hidden min-h-[420px]">
                {/* Naver Map (MapKit) */}
                <div className="lg:col-span-8 relative min-h-[340px] bg-slate-100">
                  <MapContainer
                    key={`bus-map-${selectedBusForMap.id}`}
                    center={centerPos}
                    zoom={14}
                    style={{ height: '100%', width: '100%' }}
                  >
                    <TileLayer
                      attribution='&copy; OpenStreetMap'
                      url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                    />
                    <LiveRouteAutoFit points={fitPoints} focusKey={fitKey} />

                    {/* 지나온 도로 노선 (회색 점선) */}
                    {passedLine.length > 1 && (
                      <Polyline
                        positions={passedLine}
                        pathOptions={{ color: '#94a3b8', weight: 4, dashArray: '6, 6', opacity: 0.7 }}
                      />
                    )}

                    {/* 남은 도로 노선 (운행중 초록, 대기중 호차색) */}
                    {remainingLine.length > 1 && (
                      <Polyline
                        positions={remainingLine}
                        pathOptions={{ color: isOperating ? '#10b981' : busColor, weight: 5, opacity: 0.9 }}
                      />
                    )}

                    {/* 유치원 목적지 마커 */}
                    <Marker position={[acLat, acLng]} icon={createAcademyMapIcon(liveRouteData?.academy?.name || academy?.name || '유치원')}>
                      <Popup>
                        <div className="text-xs font-bold">{liveRouteData?.academy?.name || academy?.name || '유치원'} (목적지)</div>
                      </Popup>
                    </Marker>

                    {/* 정류장 순서 마커 */}
                    {stops.map((st, idx) => {
                      const isDone = direction === 'MORNING' ? st.boardStatus !== 'WAITING' : st.boardStatus === 'DROPPED';
                      const isMyClass = teacherClass && isSameClassName(st.className, teacherClass);
                      return (
                        <Marker
                          key={st.studentId || idx}
                          position={[st.lat, st.lng]}
                          icon={createStopMapIcon(idx + 1, isDone, isMyClass)}
                        >
                          <Popup>
                            <div className="text-xs space-y-0.5">
                              <p className="font-extrabold">{idx + 1}. {st.name} {st.className ? `(${st.className})` : ''}</p>
                              <p className="text-slate-600">{st.address || '정류장'}</p>
                              <p className="text-blue-700 font-bold">예정: {st.expectedTime} · {st.boardStatus === 'BOARDED' ? '탑승완료' : st.boardStatus === 'DROPPED' ? '하차완료' : '대기'}</p>
                            </div>
                          </Popup>
                        </Marker>
                      );
                    })}

                    {/* 실시간 셔틀버스 마커 */}
                    {isOperating && busLat && busLng && (
                      <Marker position={[busLat, busLng]} icon={createBusMapIcon(selectedBusForMap.name, '#059669')}>
                        <Popup>
                          <div className="text-xs">
                            <p className="font-black text-emerald-700">{selectedBusForMap.name} (운행 중)</p>
                            <p className="text-slate-600">예상 시간: {etaText}</p>
                          </div>
                        </Popup>
                      </Marker>
                    )}
                  </MapContainer>

                  {!isOperating && (
                    <div className="absolute bottom-3 left-3 right-3 z-[400] bg-slate-900/80 text-white text-xs font-bold px-3.5 py-2 rounded-xl backdrop-blur-xs">
                      현재 운행 대기 중입니다. 기사님이 운행을 시작하면 실시간 버스 위치와 실제 도로 노선·예상시간이 자동 표시됩니다.
                    </div>
                  )}
                </div>

                {/* Right Stop / Destination List */}
                <div className="lg:col-span-4 border-t lg:border-t-0 lg:border-l border-slate-200 bg-white overflow-y-auto p-3.5 space-y-2 max-h-[360px] lg:max-h-none">
                  <div className="flex items-center justify-between pb-1.5 border-b border-slate-100">
                    <span className="text-xs font-extrabold text-slate-800">노선 정류장 순서</span>
                    <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">초록=우리반</span>
                  </div>
                  {isLoadingLiveRoute && stops.length === 0 ? (
                    <p className="text-xs text-slate-400 text-center py-8">노선 정보를 불러오는 중...</p>
                  ) : stops.length === 0 ? (
                    <p className="text-xs text-slate-400 text-center py-8">오늘 배정된 정류장이 없습니다.</p>
                  ) : (
                    stops.map((st, idx) => {
                      const isMyClass = teacherClass && isSameClassName(st.className, teacherClass);
                      const statusLabel =
                        st.boardStatus === 'BOARDED'
                          ? '탑승'
                          : st.boardStatus === 'DROPPED'
                          ? '하차'
                          : st.boardStatus === 'ABSENT'
                          ? '결석'
                          : '대기';
                      return (
                        <div
                          key={st.studentId || idx}
                          className={`p-2.5 rounded-xl border text-xs ${
                            isMyClass ? 'bg-emerald-50/70 border-emerald-300' : 'bg-slate-50 border-slate-200'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-extrabold text-slate-900 truncate">
                              {idx + 1}. {st.name} {st.className ? `(${st.className})` : ''}
                            </span>
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-black shrink-0 ${
                              st.boardStatus === 'BOARDED'
                                ? 'bg-emerald-600 text-white'
                                : st.boardStatus === 'DROPPED'
                                ? 'bg-blue-600 text-white'
                                : 'bg-amber-100 text-amber-800'
                            }`}>
                              {statusLabel}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-500 truncate mt-0.5" title={st.address}>{st.address || '정류장'}</p>
                          <p className="text-[10px] font-mono text-slate-400 mt-0.5">예정 {st.expectedTime}</p>
                        </div>
                      );
                    })
                  )}
                  <div className="p-2.5 rounded-xl border border-blue-200 bg-blue-50 text-xs font-extrabold text-blue-900">
                    {direction === 'MORNING' ? '최종 목적지' : '출발지 (하원)'}: {liveRouteData?.academy?.name || academy?.name || '유치원'}
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* --- MODAL 4: Schedule Edit Modal (일과 및 수업 일정 수정 - DB 저장) --- */}
      {isScheduleModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-2xl w-full p-6 shadow-2xl border border-slate-200 space-y-4 animate-scale-up flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <div>
                <h3 className="font-black text-slate-900 text-base">
                  오늘의 수업 및 일과 일정 편집 ({teacherClass})
                </h3>
                <p className="text-xs text-slate-500">
                  저장 시 담임 앱, 원장님 반 관리, 학부모 앱에 실시간으로 공유됩니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsScheduleModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 text-xl font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={handleAddScheduleItem}
                className="px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-bold rounded-xl border border-blue-200 transition-colors flex items-center gap-1 cursor-pointer"
              >
                <span>+ 새 일정 추가</span>
              </button>
              <button
                type="button"
                onClick={handleResetSchedulePreset}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-medium rounded-xl transition-colors cursor-pointer"
              >
                표준 일과로 초기화
              </button>
            </div>

            <div className="space-y-3 overflow-y-auto flex-1 pr-1">
              {editingScheduleList.map((item, idx) => (
                <div
                  key={item.id || idx}
                  className="p-3 bg-slate-50 rounded-xl border border-slate-200 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="w-6 h-6 rounded-md bg-blue-600 text-white font-bold text-xs flex items-center justify-center shrink-0">
                      {idx + 1}
                    </span>
                    <input
                      type="text"
                      value={item.time}
                      onChange={e => {
                        const newTime = e.target.value;
                        setEditingScheduleList(prev =>
                          prev.map((it, i) => (i === idx ? { ...it, time: newTime } : it))
                        );
                      }}
                      placeholder="09:00 ~ 10:00"
                      className="text-xs font-mono font-bold bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 w-36 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                    />
                    <input
                      type="text"
                      value={item.title}
                      onChange={e => {
                        const newTitle = e.target.value;
                        setEditingScheduleList(prev =>
                          prev.map((it, i) => (i === idx ? { ...it, title: newTitle } : it))
                        );
                      }}
                      placeholder="일과 제목"
                      className="text-xs font-bold text-slate-800 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 flex-1 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => handleDeleteScheduleItem(idx)}
                      className="text-xs text-rose-500 hover:text-rose-700 p-1 font-bold shrink-0 cursor-pointer"
                      title="삭제"
                    >
                      ✕
                    </button>
                  </div>
                  <input
                    type="text"
                    value={item.desc}
                    onChange={e => {
                      const newDesc = e.target.value;
                      setEditingScheduleList(prev =>
                        prev.map((it, i) => (i === idx ? { ...it, desc: newDesc } : it))
                      );
                    }}
                    placeholder="세부 활동 내용"
                    className="w-full text-xs text-slate-600 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 focus:ring-2 focus:ring-blue-500 focus:outline-none"
                  />
                </div>
              ))}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setIsScheduleModalOpen(false)}
                className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-xl cursor-pointer"
              >
                취소
              </button>
              <button
                type="button"
                disabled={isSavingSchedule}
                onClick={handleSaveSchedule}
                className="px-5 py-2 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-xl shadow-md shadow-blue-500/20 disabled:opacity-50 cursor-pointer"
              >
                {isSavingSchedule ? '저장 중...' : '일정 저장 완료'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* 5. 하원 전용 결재 신청 모달 (주소 검색 + 근처 차량교사 자동 매칭, 영구 등록 제외) */}
      {/* ======================================================== */}
      {afternoonModal && (
        <div className="fixed inset-0 bg-slate-900/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-lg w-full overflow-hidden shadow-2xl flex flex-col border border-slate-200 animate-scale-up max-h-[92vh]">
            {/* Header */}
            <div className="px-6 py-4 bg-gradient-to-r from-indigo-600 to-blue-600 text-white flex items-center justify-between shrink-0">
              <div>
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 bg-white/20 rounded text-[10px] font-black">하원 전용</span>
                  <h3 className="text-sm font-black">
                    {afternoonModal.student.name} 원아 하원 결재 신청
                  </h3>
                </div>
                <p className="text-[11px] text-indigo-100 mt-0.5">
                  당일 하원 변경만 신청 가능하며, 입력한 하차지 기준 가장 가까운 차량선생님께 자동 전달됩니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAfternoonModal(null)}
                className="text-white/80 hover:text-white p-1 rounded-lg hover:bg-white/10 cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Body */}
            <div className="p-5 space-y-4 overflow-y-auto">
              {/* 하원 결재 유형 4종 (영구 등록 제외) */}
              <div>
                <label className="block text-xs font-extrabold text-slate-700 mb-2">하원 변경 유형 선택</label>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { id: 'CHANGE_LOCATION', title: '하차지 변경', desc: '오늘 다른 주소에서 하차' },
                    { id: 'ONE_TIME_BOARDING', title: '오늘 하루 하원 탑승', desc: '미탑승 원아 오늘 1회 하원' },
                    { id: 'PICKUP', title: '보호자 직접 픽업', desc: '오늘 하원 셔틀 미탑승' },
                    { id: 'INDIVIDUAL_DISMISSAL', title: '개별 하원', desc: '보호자/학원 등 개별 하원' },
                  ].map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setAfternoonModal(prev => (prev ? { ...prev, type: opt.id } : prev))}
                      className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                        afternoonModal.type === opt.id
                          ? 'bg-indigo-50 border-2 border-indigo-600 shadow-2xs'
                          : 'bg-white border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <p className="text-xs font-black text-slate-900">{opt.title}</p>
                      <p className="text-[11px] text-slate-500 mt-0.5">{opt.desc}</p>
                    </button>
                  ))}
                </div>
                <p className="text-[11px] text-slate-400 mt-1.5">
                  * 정규 셔틀 영구 등록·변경은 원장님 상담 후 원장님 웹에서 진행해 주세요.
                </p>
              </div>

              {/* 주소 검색 & 입력 (CHANGE_LOCATION / ONE_TIME_BOARDING) */}
              {(afternoonModal.type === 'CHANGE_LOCATION' || afternoonModal.type === 'ONE_TIME_BOARDING') && (
                <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-extrabold text-slate-800">하차할 주소 (위치)</label>
                    <button
                      type="button"
                      onClick={openAfternoonAddressSearch}
                      className="px-3 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-xs cursor-pointer"
                    >
                      주소 검색
                    </button>
                  </div>

                  <input
                    type="text"
                    value={afternoonModal.address}
                    onChange={e => setAfternoonModal(prev => (prev ? {
                      ...prev,
                      address: e.target.value,
                      lat: null,
                      lng: null,
                      nearestBus: null,
                      distanceLabel: '',
                    } : prev))}
                    placeholder="주소 검색 버튼을 누르거나 도로명 주소를 직접 입력하세요"
                    className="w-full px-3 py-2 text-xs font-semibold bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />

                  <input
                    type="text"
                    value={afternoonModal.detailAddress}
                    onChange={e => setAfternoonModal(prev => (prev ? { ...prev, detailAddress: e.target.value } : prev))}
                    placeholder="상세 위치 (예: 정문 앞, 102동 경비실 앞)"
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />

                  {/* 자동 매칭된 근처 차량 미리보기 (반경 제한 없음) */}
                  <div className="bg-indigo-50/80 border border-indigo-200 rounded-xl p-3 text-xs space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-indigo-900">자동 배정 예상 차량</span>
                      <span className="font-black text-indigo-700">
                        {isGeocodingModalAddr
                          ? '위치 분석 중...'
                          : afternoonModal.nearestBus
                          ? `${afternoonModal.nearestBus.name} (${afternoonModal.distanceLabel || '근처 차량'})`
                          : '담당 차량 자동 매칭'}
                      </span>
                    </div>
                    {afternoonModal.nearestBus && (
                      <div className="flex items-center justify-between text-[11px] text-slate-600">
                        <span>결재 수신자</span>
                        <span className="font-bold text-slate-800">
                          {afternoonModal.nearestBus.teacherName || '차량선생님'} + 원장님
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 희망 하원 시각 + 사유 */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">희망 시각 (선택)</label>
                  <input
                    type="time"
                    value={afternoonModal.targetTime}
                    onChange={e => setAfternoonModal(prev => (prev ? { ...prev, targetTime: e.target.value } : prev))}
                    className="w-full px-3 py-2 text-xs font-bold bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-slate-700 mb-1">사유 / 전달 메모 (선택)</label>
                  <input
                    type="text"
                    value={afternoonModal.reason}
                    onChange={e => setAfternoonModal(prev => (prev ? { ...prev, reason: e.target.value } : prev))}
                    placeholder="예: 오늘 외할머니 댁 앞에서 하차 요청"
                    className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                disabled={isSubmittingAfternoonReq}
                onClick={() => setAfternoonModal(null)}
                className="px-4 py-2 border border-slate-200 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-100 transition cursor-pointer"
              >
                취소
              </button>
              <button
                type="button"
                disabled={isSubmittingAfternoonReq || isGeocodingModalAddr}
                onClick={handleSubmitAfternoonApproval}
                className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-xs font-black rounded-xl shadow-md shadow-indigo-500/20 transition disabled:opacity-50 cursor-pointer"
              >
                {isSubmittingAfternoonReq ? '결재 전송 중...' : '하원 결재 신청하기'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- MODAL 6: Approval History Modal (하원 결재 내역 히스토리) --- */}
      {showApprovalHistory && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-4xl w-full p-6 shadow-2xl border border-slate-200 flex flex-col max-h-[85vh] animate-scale-up">
            <div className="flex items-center justify-between pb-4 border-b border-slate-100">
              <div>
                <h3 className="font-black text-slate-900 text-lg flex items-center gap-2">
                  <svg className="w-5 h-5 text-indigo-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                  </svg>
                  우리 반 통학 결재 내역 (최근 30일)
                </h3>
                <p className="text-xs text-slate-500 mt-1">
                  누가 · 몇 시에 · 몇 호차 버스를 이용하는지 결재 신청 및 승인/반려 이력을 조회합니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowApprovalHistory(false)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center font-bold text-sm transition cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto py-4">
              {classApprovalHistory.length === 0 ? (
                <div className="text-center py-12 text-slate-400">
                  <p className="text-sm font-semibold">최근 30일간 기록된 결재 내역이 없습니다.</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 text-slate-500 font-extrabold border-b border-slate-200">
                        <th className="py-2.5 px-3">날짜</th>
                        <th className="py-2.5 px-3">원아명</th>
                        <th className="py-2.5 px-3">유형 / 구분</th>
                        <th className="py-2.5 px-3">희망 시각</th>
                        <th className="py-2.5 px-3">배정 호차</th>
                        <th className="py-2.5 px-3">하차 / 변경 위치</th>
                        <th className="py-2.5 px-3">결재 상태</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {classApprovalHistory.map((req, i) => (
                        <tr key={req.id || i} className="hover:bg-slate-50">
                          <td className="py-3 px-3 font-mono text-slate-600 whitespace-nowrap">
                            {req.targetDate || (req.createdAt ? new Date(req.createdAt).toLocaleDateString('ko-KR') : '-')}
                          </td>
                          <td className="py-3 px-3 font-black text-slate-900 whitespace-nowrap">
                            {req.studentName || req.student?.adminDisplayName || req.student?.name || '-'}
                          </td>
                          <td className="py-3 px-3 font-bold text-slate-700 whitespace-nowrap">
                            {req.typeKr || req.type} ({req.direction === 'MORNING' ? '등원' : req.direction === 'AFTERNOON' ? '하원' : '종일'})
                          </td>
                          <td className="py-3 px-3 font-mono font-bold text-indigo-700 whitespace-nowrap">
                            {req.targetTime || '-'}
                          </td>
                          <td className="py-3 px-3 font-bold text-blue-700 whitespace-nowrap">
                            {req.busNumber || req.targetVehicle?.busNumber || '미배정'}
                          </td>
                          <td className="py-3 px-3 text-slate-600 max-w-[200px] truncate" title={req.targetAddress || req.newAddress || ''}>
                            {req.targetAddress || req.newAddress || '-'}
                          </td>
                          <td className="py-3 px-3 whitespace-nowrap">
                            {req.status === 'APPROVED' ? (
                              <span className="px-2 py-0.5 rounded-full text-[11px] font-black bg-emerald-100 text-emerald-800 border border-emerald-300">
                                승인 완료
                              </span>
                            ) : req.status === 'REJECTED' ? (
                              <span className="px-2 py-0.5 rounded-full text-[11px] font-black bg-rose-100 text-rose-800 border border-rose-300">
                                반려
                              </span>
                            ) : req.status === 'CANCELLED' ? (
                              <span className="px-2 py-0.5 rounded-full text-[11px] font-black bg-slate-100 text-slate-600 border border-slate-300">
                                취소
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-[11px] font-black bg-amber-100 text-amber-800 border border-amber-300">
                                승인 대기
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="pt-3 border-t border-slate-100 flex justify-end">
              <button
                type="button"
                onClick={() => setShowApprovalHistory(false)}
                className="px-5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer active:scale-95"
              >
                닫기
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
