import { Injectable, BadRequestException, ConflictException, ForbiddenException, NotFoundException, Inject, forwardRef, Optional, OnModuleInit } from '@nestjs/common';
import { studentStopAction, isMorningKst } from '../utils/student-stop-action.util';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThanOrEqual, MoreThanOrEqual, In, Between } from 'typeorm';
import { Student } from '../entities/student.entity';
import { StudentSchedule } from '../entities/student-schedule.entity';
import { Vehicle } from '../entities/vehicle.entity';
import { Notification } from '../entities/notification.entity';
import { User, UserRole } from '../entities/user.entity';
import { ParentMessage } from '../entities/parent-message.entity';
import { OperationLog } from '../entities/operation-log.entity';
import { ScheduleOverride, OverrideType } from '../entities/schedule-override.entity';
import { ApprovalRequest, ApprovalStatus, ChangeRequestType } from '../entities/approval-request.entity';
import { AcademyHoliday } from '../entities/academy-holiday.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import { ChatMessage } from '../entities/chat-message.entity';
import { ChatRoomMember } from '../entities/chat-room-member.entity';
import { LocationGateway } from './location.gateway';
import { getStudentClassName, hasAssignedClass, isSameClass, HOMEROOM_ROLE, kstDateString, isValidDateString, cleanStopLocationName } from '../utils/school.util';
import { isNotificationEnabled } from '../utils/notification.util';
import { Attendance, AttendanceStatus } from '../entities/attendance.entity';
import { AttendanceSubmission } from '../entities/attendance-submission.entity';
import { ChatService } from '../chat/chat.service';
import { formatTeacherName } from '../utils/teacher.util';
import { extractAdditionalGuardians } from '../utils/guardian.util';

/** 원아 정보(raw)에 저장된 주보호자·추가 보호자(보호자2, 3, ...)·학부모 전달사항 — 웹·학부모 앱과 같은 키 */
function guardianFields(s: Student) {
  let raw: any = s.raw;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = {}; } }
  raw = raw && typeof raw === 'object' ? raw : {};
  const additionalGuardians = extractAdditionalGuardians(raw);
  const firstAdditional = additionalGuardians[0];
  return {
    parentName: raw['보호자1 성함'] || raw['보호자 성함'] || s.parentUser?.name || '',
    parentRelation: raw['보호자1 관계'] || raw['보호자 관계'] || '',
    emergencyContactName: firstAdditional?.name || raw['보호자2 성함'] || raw['보호자2성함'] || '',
    emergencyContactRelation: firstAdditional?.relation || raw['보호자2 관계'] || raw['보호자2관계'] || '',
    emergencyContactPhone: firstAdditional?.phone || raw['보호자2 연락처'] || raw['보호자2연락처'] || raw['비상연락처'] || '',
    guardians: additionalGuardians,
    parentMessage: raw['보호자 전달사항'] || '',
  };
}

/**
 * 그날 승인된 위치 변경·일회성 탑승의 주소·좌표를 학생 객체에 '임시 값'으로 붙인다.
 * 학생의 실제 칼럼(address, latitude, longitude)은 바꾸지 않는다. (바꾼 채로 저장되면 그날 한 번만 쓸 위치가 영구로 남는다)
 */
function applyOverrideLocation(s: Student, o: ScheduleOverride) {
  if (o.newAddress) (s as any).overrideAddress = o.newAddress;
  if (o.latitude != null && o.longitude != null) {
    (s as any).overrideLatitude = Number(o.latitude);
    (s as any).overrideLongitude = Number(o.longitude);
  }
}
const effectiveAddress = (s: Student) =>
  ((s as any).overrideAddress as string | undefined) ||
  ((s as any).slotAddress as string | undefined) ||
  s.address;
const effectiveLatitude = (s: Student) =>
  ((s as any).overrideLatitude as number | undefined) ??
  ((s as any).slotLatitude as number | undefined) ??
  s.latitude;
const effectiveLongitude = (s: Student) =>
  ((s as any).overrideLongitude as number | undefined) ??
  ((s as any).slotLongitude as number | undefined) ??
  s.longitude;

@Injectable()
export class TeacherService implements OnModuleInit {
  constructor(
    @InjectRepository(Student) private studentRepository: Repository<Student>,
    @InjectRepository(StudentSchedule) private studentScheduleRepository: Repository<StudentSchedule>,
    @InjectRepository(Vehicle) private vehicleRepository: Repository<Vehicle>,
    @InjectRepository(Notification) private notificationRepository: Repository<Notification>,
    @InjectRepository(User) private userRepository: Repository<User>,
    @InjectRepository(ParentMessage) private messageRepository: Repository<ParentMessage>,
    @InjectRepository(OperationLog) private operationLogRepository: Repository<OperationLog>,
    @InjectRepository(ScheduleOverride) private scheduleOverrideRepository: Repository<ScheduleOverride>,
    @InjectRepository(AcademyHoliday) private academyHolidayRepository: Repository<AcademyHoliday>,
    @InjectRepository(Attendance) private attendanceRepository: Repository<Attendance>,
    @InjectRepository(AttendanceSubmission) private submissionRepository: Repository<AttendanceSubmission>,
    private readonly locationGateway: LocationGateway,
    @Optional() @InjectRepository(PickupPoint) private pickupPointRepository?: Repository<PickupPoint>,
    @Optional() @InjectRepository(ApprovalRequest) private approvalRequestRepository?: Repository<ApprovalRequest>,
    @Optional() @InjectRepository(ChatMessage) private chatMessageRepository?: Repository<ChatMessage>,
    @Optional() @InjectRepository(ChatRoomMember) private chatRoomMemberRepository?: Repository<ChatRoomMember>,
    @Inject(forwardRef(() => ChatService))
    @Optional()
    private readonly chatService?: ChatService
  ) {}

  private lastAllBoardedNotiTime = new Map<number, number>();

  async onModuleInit() {
    try {
      // 오늘 유효한 ABSENCE ScheduleOverride가 없는 과거 잔존 ABSENT만 WAITING으로 복구
      const todayOverrides: ScheduleOverride[] = await this.getActiveOverridesForToday().catch(() => [] as ScheduleOverride[]);
      const activeAbsentIds = new Set(
        todayOverrides
          .filter(o => o.overrideType === OverrideType.ABSENCE && o.student?.id)
          .map(o => o.student.id),
      );
      const absentStudents = await this.studentRepository.find({ where: { boardStatus: 'ABSENT' } });
      const toResetIds = absentStudents.filter(s => !activeAbsentIds.has(s.id)).map(s => s.id);
      if (toResetIds.length > 0) {
        const res = await this.studentRepository.update(
          { id: In(toResetIds) },
          { boardStatus: 'WAITING' },
        );
        if (res.affected && res.affected > 0) {
          console.log(`[TeacherService] Reset ${res.affected} stale ABSENT students to WAITING on startup (preserved ${activeAbsentIds.size} today absences).`);
        }
      }
    } catch (e) {
      console.warn('[TeacherService] Reset ABSENT on startup error:', e);
    }
  }

  async resetAllAbsentStudents() {
    const res = await this.studentRepository.update(
      { boardStatus: 'ABSENT' },
      { boardStatus: 'WAITING' },
    );
    return {
      success: true,
      message: `${res.affected || 0}명의 결석 원아를 탑승 대기(WAITING) 상태로 복구했습니다.`,
      affected: res.affected || 0,
    };
  }

  private async isTodayHoliday(academyId?: number | null): Promise<boolean> {
    if (!academyId) return false;
    const today = kstDateString();
    const holiday = await this.academyHolidayRepository.findOne({
      where: {
        academy: { id: academyId },
        type: 'ACADEMY_HOLIDAY' as any,
        startDate: LessThanOrEqual(today),
        endDate: MoreThanOrEqual(today),
      }
    });
    return !!holiday;
  }

  private async getActiveOverridesForToday(): Promise<ScheduleOverride[]> {
    const today = kstDateString();
    const overrides = await this.scheduleOverrideRepository.find({
      where: {
        startDate: LessThanOrEqual(today),
        endDate: MoreThanOrEqual(today),
      },
      relations: { student: true }
    });

    if (this.approvalRequestRepository) {
      try {
        // 오늘 날짜에 유효한 승인 요청만 DB에서 필터링 (전 기간/타 기관 풀스캔 방지)
        const approvedReqs = await this.approvalRequestRepository
          .createQueryBuilder('req')
          .leftJoinAndSelect('req.student', 'student')
          .leftJoinAndSelect('req.targetVehicle', 'targetVehicle')
          .where('req.status = :st', { st: ApprovalStatus.APPROVED })
          .andWhere(
            '(req.targetDate = :today OR (req.startDate IS NOT NULL AND req.startDate <= :today AND (req.endDate IS NULL OR req.endDate >= :today)))',
            { today },
          )
          .getMany();

        for (const req of approvedReqs) {
          const tDate = req.targetDate
            ? (typeof req.targetDate === 'string' ? req.targetDate.split('T')[0] : (req.targetDate as any).toISOString?.().split('T')[0])
            : null;
          const sDate = req.startDate
            ? (typeof req.startDate === 'string' ? req.startDate.split('T')[0] : (req.startDate as any).toISOString?.().split('T')[0])
            : null;
          const eDate = req.endDate
            ? (typeof req.endDate === 'string' ? req.endDate.split('T')[0] : (req.endDate as any).toISOString?.().split('T')[0])
            : (tDate || sDate);
          const effectiveDate = tDate || sDate || today;

          if (effectiveDate && effectiveDate <= today && (!eDate || eDate >= today)) {
            let oType: OverrideType | null = null;
            if (req.type === ChangeRequestType.ONE_TIME_BOARDING) oType = OverrideType.ONE_TIME_BOARDING;
            else if (req.type === ChangeRequestType.CHANGE_LOCATION) oType = OverrideType.CHANGE_LOCATION;
            else if (req.type === ChangeRequestType.ABSENCE) oType = OverrideType.ABSENCE;
            else if (req.type === ChangeRequestType.PICKUP || req.type === ChangeRequestType.INDIVIDUAL_DISMISSAL) oType = OverrideType.PICKUP;
            else if (req.type === ChangeRequestType.NO_SHUTTLE) oType = OverrideType.NO_SHUTTLE;
            else if (req.type === ChangeRequestType.LATENESS) oType = OverrideType.LATENESS;
            if (!oType) continue;

            const exists = overrides.some(
              o =>
                o.student?.id === req.student?.id &&
                o.overrideType === oType &&
                String(o.direction || 'ALL').toUpperCase() === String(req.direction || 'ALL').toUpperCase(),
            );
            if (!exists && req.student) {
              const mockOverride = new ScheduleOverride();
              mockOverride.id = -req.id;
              mockOverride.student = req.student;
              mockOverride.startDate = effectiveDate;
              mockOverride.endDate = eDate || effectiveDate;
              mockOverride.overrideType = oType;
              mockOverride.direction = req.direction || 'ALL';
              mockOverride.targetTime = req.targetTime || '';
              mockOverride.reason = req.reason || '';
              mockOverride.newAddress = req.newAddress || req.address || '';
              mockOverride.latitude = req.newLatitude ?? req.latitude;
              mockOverride.longitude = req.newLongitude ?? req.longitude;
              mockOverride.newVehicleId = req.targetVehicle?.id;
              mockOverride.approvalRequest = req;
              overrides.push(mockOverride);
            }
          }
        }
      } catch (err) {
        console.error('Error fetching approved requests in getActiveOverridesForToday:', err);
      }
    }

    return overrides;
  }

  private async getTodayStudentsForVehicle(vehicleId: number, mode?: string): Promise<Student[]> {
    const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
    const dayMap = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
    const todayDayKey = dayMap[nowKst.getUTCDay()];
    const normMode = String(mode || '').toUpperCase();
    const isMorning = mode ? (normMode === 'MORNING' || normMode === 'GOTO') : (nowKst.getUTCHours() < 12);
    const schedType = isMorning ? 'BOARDING' : 'ALIGHTING';

    const defaultStudents = await this.studentRepository.find({ 
      where: isMorning 
        ? { assignedVehicle: { id: vehicleId } }
        : [
            { assignedDepartureVehicle: { id: vehicleId } },
            { assignedVehicle: { id: vehicleId } }
          ],
      relations: { parentUser: true, assignedVehicle: true, assignedDepartureVehicle: true, schedules: { assignedVehicle: true } }
    });

    // 오늘 요일 × 등/하원 슬롯이 이 차량에 별도 배정된 원아도 함께 조회 (예: 평소 7호차지만 화요일 덕계역 2호차 탑승)
    let slotMatchedRows: StudentSchedule[] = [];
    try {
      if (this.studentScheduleRepository && typeof this.studentScheduleRepository.find === 'function') {
        slotMatchedRows = await this.studentScheduleRepository.find({
          where: {
            dayOfWeek: todayDayKey,
            type: schedType,
            assignedVehicle: { id: vehicleId },
            isRiding: true,
          },
          relations: {
            student: { parentUser: true, assignedVehicle: true, assignedDepartureVehicle: true, schedules: { assignedVehicle: true } },
            assignedVehicle: true,
          },
        });
      }
    } catch (_) {
      slotMatchedRows = [];
    }

    const candidateMap = new Map<number, Student>();
    for (const s of defaultStudents) {
      candidateMap.set(s.id, s);
    }
    for (const row of slotMatchedRows) {
      if (row.student && !candidateMap.has(row.student.id)) {
        candidateMap.set(row.student.id, row.student);
      }
    }
    const candidateStudents = Array.from(candidateMap.values());

    const overrides = await this.getActiveOverridesForToday();

    // 하원(AFTERNOON) 방치사고 예방 + 자동 결석 제외를 위한 당일 담임 출석부 조회
    const todayAttendanceMap = new Map<number, AttendanceStatus>();
    if (!isMorning && candidateStudents.length > 0) {
      const todayKst = kstDateString();
      const candIds = candidateStudents.map(c => c.id);
      const todayAtts = await this.attendanceRepository.find({
        where: { student: { id: In(candIds) }, date: todayKst },
        relations: { student: true },
      }).catch(() => []);
      for (const att of todayAtts) {
        if (att.student?.id) {
          todayAttendanceMap.set(att.student.id, att.status);
        }
      }
    }

    const absentTypes = [
      OverrideType.ABSENCE,
      OverrideType.INDIVIDUAL_DISMISSAL,
      OverrideType.PICKUP,
      OverrideType.NO_SHUTTLE,
    ];

    // Students scheduled in this vehicle today (3-tier priority: Override > Today StudentSchedule Slot > Student Default)
    const currentStudents = candidateStudents
      .filter(s => {
        const raw = s.raw || {};
        const weekly = raw['요일별일정'] || raw.weeklySchedules;
        const todaySlot = s.schedules?.find(sc => sc.dayOfWeek === todayDayKey && sc.type === schedType);

        // 오늘 유효한 일일 탑승(ONE_TIME_BOARDING) 승인 건이 있는지 확인 (등원/하원 방향 일치 필수)
        const targetDirForFilter = isMorning ? 'MORNING' : 'AFTERNOON';
        const hasTodayBoardingOverride = overrides.some(o => {
          if (o.student?.id !== s.id || o.overrideType !== OverrideType.ONE_TIME_BOARDING) return false;
          const dir = String(o.direction || 'ALL').toUpperCase();
          if (dir !== 'ALL' && dir !== targetDirForFilter) return false;
          return !o.newVehicleId || o.newVehicleId === vehicleId;
        });

        // 2순위: 오늘 요일×방향 정규 슬롯(student_schedules)이 존재하면 슬롯 기준으로 탑승 여부·배정 차량 판정
        if (todaySlot) {
          if (!hasTodayBoardingOverride && (s.isNotRiding || todaySlot.isRiding === false)) {
            return false;
          }
          const slotVehId = todaySlot.assignedVehicle?.id || null;
          if (!hasTodayBoardingOverride) {
            if (slotVehId !== vehicleId) return false;
          }
          // 슬롯 좌표·장소·시간을 학생 임시 필드에 바인딩 (1순위 Override가 있으면 아래 .map에서 덮어씀)
          if (todaySlot.latitude != null && todaySlot.longitude != null && !(Number(todaySlot.latitude) === 0 && Number(todaySlot.longitude) === 0)) {
            (s as any).slotLatitude = Number(todaySlot.latitude);
            (s as any).slotLongitude = Number(todaySlot.longitude);
          }
          if (todaySlot.stopName || todaySlot.address) {
            (s as any).slotAddress = todaySlot.stopName || todaySlot.address;
          }
          if (todaySlot.time) {
            (s as any).slotTime = todaySlot.time;
          }
          return true;
        }

        // 3순위: student_schedules가 아직 없는 기존 원아 하위 호환
        if (weekly && weekly[todayDayKey]) {
          if (weekly[todayDayKey].enabled === false) return false;
          if (isMorning && weekly[todayDayKey].inEnabled === false) return false;
          if (!isMorning && weekly[todayDayKey].outEnabled === false) return false;
        }

        const bType = raw['탑승구분'] || (s.isNotRiding ? 'NONE' : 'BOTH');
        if (!hasTodayBoardingOverride && (s.isNotRiding || bType === 'NONE')) return false;

        if (isMorning) {
          if (bType === 'AFTERNOON_ONLY' || bType === '하원만') return false;
          return s.assignedVehicle?.id === vehicleId || hasTodayBoardingOverride;
        } else {
          if (bType === 'MORNING_ONLY' || bType === '등원만') return false;
          const depVehId = s.assignedDepartureVehicle?.id || s.assignedVehicle?.id;
          return depVehId === vehicleId || hasTodayBoardingOverride;
        }
      })
      .map(s => {
      const targetDir = isMorning ? 'MORNING' : 'AFTERNOON';
      const override = overrides.find(o => {
        if (o.student?.id !== s.id) return false;
        const dir = String(o.direction || 'ALL').toUpperCase();
        return dir === 'ALL' || dir === targetDir;
      });
      if (override) {
        if (absentTypes.includes(override.overrideType)) {
          // 결석, 직접 픽업, 셔틀 미이용 신청 원아: 기존 호차 탑승자 명단에서 완전히 제외
          return null;
        } else if (override.overrideType === OverrideType.CHANGE_LOCATION || override.overrideType === OverrideType.ONE_TIME_BOARDING) {
          if (override.newVehicleId && override.newVehicleId !== vehicleId) {
            // 다른 호차로 탑승 변경된 원아: 기존 호차 탑승자 명단에서 완전히 제외
            return null;
          }
          applyOverrideLocation(s, override);
          if (override.targetTime && s.raw) {
            s.raw = { ...s.raw, '예상탑승시간': override.targetTime };
          }
          (s as any).isOverride = true;
          (s as any).overrideType = override.overrideType;
        }
      } else {
        // 하원(AFTERNOON) 방치사고 예방형 자동 결석 제외 규칙:
        // - 조퇴(EARLY_LEAVE) 확정 -> 이미 귀가 완료이므로 하원 명단 제외
        // - 등·하원 모두 이용 원아(BOTH): 등원 셔틀 결석(boardStatus==='ABSENT' 또는 MORNING 결석 override) AND 담임 출석부 결석(ABSENT) 둘 다 확정일 때만 제외!
        //   (등원 승차 결석이어도 담임이 출석/지각 체크했거나, 등원 탑승/하차 이력이 있으면 방치 예방을 위해 하원 명단 유지)
        // - 하원만 셔틀 이용 원아(AFTERNOON_ONLY): 등원 차량 기록이 없으므로 담임 출석부 결석(ABSENT) 확정 시 하원 명단 제외
        if (!isMorning) {
          const attStatus = todayAttendanceMap.get(s.id);
          if (attStatus === AttendanceStatus.EARLY_LEAVE) {
            return null;
          }
          const rawObj = s.raw || {};
          const bType = String(rawObj['탑승구분'] || '').trim().toUpperCase();
          const todayMorningSlot = s.schedules?.find(sc => sc.dayOfWeek === todayDayKey && sc.type === 'BOARDING');
          const isAfternoonOnly =
            bType === 'AFTERNOON_ONLY' ||
            bType === '하원만' ||
            (!s.assignedVehicle && !!s.assignedDepartureVehicle) ||
            (todayMorningSlot && todayMorningSlot.isRiding === false);
          const hasMorningAbsentOverride = overrides.some(
            o =>
              o.student?.id === s.id &&
              o.overrideType === OverrideType.ABSENCE &&
              String(o.direction || 'ALL').toUpperCase() === 'MORNING',
          );
          const morningShuttleConfirmedAbsent =
            (s.boardStatus === 'ABSENT' || hasMorningAbsentOverride) &&
            s.boardStatus !== 'BOARDED' &&
            s.boardStatus !== 'DROPPED';

          if (attStatus === AttendanceStatus.ABSENT) {
            if (isAfternoonOnly || morningShuttleConfirmedAbsent) {
              return null;
            }
          }
        }
        // 오늘 날짜에 유효한 결석/변동 Override가 없다면 과거 기록된 ABSENT는 오늘 WAITING으로 정상 처리
        if (s.boardStatus === 'ABSENT') {
          s.boardStatus = 'WAITING';
        }
      }
      return s;
    }).filter(Boolean) as Student[];

    // Students moved into this vehicle today or one-time boarding (방향 일치 필수)
    const targetDirMove = isMorning ? 'MORNING' : 'AFTERNOON';
    const movedInOverrides = overrides.filter(o => {
      if (o.overrideType !== OverrideType.CHANGE_LOCATION && o.overrideType !== OverrideType.ONE_TIME_BOARDING) return false;
      if (o.newVehicleId !== vehicleId) return false;
      const dir = String(o.direction || 'ALL').toUpperCase();
      return dir === 'ALL' || dir === targetDirMove;
    });
    const movedInStudentIds = movedInOverrides.map(o => o.student?.id).filter(Boolean);

    const movedInStudents = movedInStudentIds.length > 0 
      ? await this.studentRepository.createQueryBuilder('s')
          .leftJoinAndSelect('s.parentUser', 'parentUser')
          .where('s.id IN (:...ids)', { ids: movedInStudentIds })
          .getMany() 
      : [];

    const movedInFiltered = movedInStudents.filter((s: Student) => {
      if (currentStudents.find((cs: Student) => cs.id === s.id)) return false;
      // 이동 대상 원아에게 같은 방향의 결석/픽업/개별하원/미이용 오버라이드 또는 조퇴 출석이 있으면 제외
      const hasAbsentOv = overrides.some(o => {
        if (o.student?.id !== s.id || !absentTypes.includes(o.overrideType)) return false;
        const dir = String(o.direction || 'ALL').toUpperCase();
        return dir === 'ALL' || dir === targetDirMove;
      });
      if (hasAbsentOv) return false;
      if (!isMorning && todayAttendanceMap.get(s.id) === AttendanceStatus.EARLY_LEAVE) return false;
      return true;
    });
    movedInFiltered.forEach((s: Student) => {
      const override = movedInOverrides.find(o => o.student?.id === s.id);
      (s as any).isOverride = true;
      (s as any).isOneTimeBoarding = override?.overrideType === OverrideType.ONE_TIME_BOARDING;
      (s as any).overrideType = override?.overrideType;
      if (override) applyOverrideLocation(s, override);
      if (override?.targetTime && s.raw) {
        s.raw = { ...s.raw, '예상탑승시간': override.targetTime };
      }
    });

    return [...currentStudents, ...movedInFiltered];
  }

  async getMyVehicle(email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    
    // Find vehicle where teacherUser or driverUser matches this user
    let vehicle: Vehicle | null = await this.findAssignedVehicle(user.id);
    if (!vehicle) {
      vehicle = await this.vehicleRepository.findOne({ where: { driverUser: { id: user.id } } });
    }
    
    if (!vehicle) throw new BadRequestException('Assigned vehicle not found');
    
    // Convert stringified polygon to array if it's stored as JSON string
    // In our entity it might be simple-json or string
    let polygon = vehicle.polygonCoordinates;
    if (typeof polygon === 'string') {
      try { polygon = JSON.parse(polygon); } catch(e) { polygon = []; }
    }
    
    return {
      id: vehicle.id,
      name: vehicle.busNumber,
      isOperating: !!vehicle.isOperating,
      polygon: polygon || []
    };
  }

  private static userCache = new Map<string, { user: User; expiresAt: number }>();
  private static assignedVehicleCache = new Map<number, { vehicle: Vehicle | null; expiresAt: number }>();

  private async getCachedUser(email: string): Promise<User | null> {
    const now = Date.now();
    const cached = TeacherService.userCache.get(email);
    if (cached && cached.expiresAt > now) {
      return cached.user;
    }
    const user = await this.userRepository.findOne({ where: { email } });
    if (user) {
      TeacherService.userCache.set(email, { user, expiresAt: now + 5000 });
    }
    return user;
  }

  /**
   * 로그인한 직원(차량선생님 또는 기사)에게 배정된 차량 찾기.
   * 테넌트 격리(Tenant Isolation)를 보장하며, 타 학원 차량이나 임의 1호차 자동 할당을 차단합니다.
   */
  private async findAssignedVehicle(userId: number, relations: any = {}) {
    const hasRelations = Object.keys(relations).length > 0;
    const now = Date.now();
    if (!hasRelations) {
      const cached = TeacherService.assignedVehicleCache.get(userId);
      if (cached && cached.expiresAt > now) {
        return cached.vehicle;
      }
    }

    let v =
      (await this.vehicleRepository.findOne({ where: { teacherUser: { id: userId } }, relations })) ||
      (await this.vehicleRepository.findOne({ where: { driverUser: { id: userId } }, relations }));
    if (!v) {
      const user = await this.userRepository.findOne({ where: { id: userId }, relations: { academy: true } });
      if (user?.academy) {
        // 해당 학원의 배정 차량 탐색 (타 학원 차량 침범 금지)
        v = await this.vehicleRepository.findOne({ where: { academy: { id: user.academy.id } }, relations });
      }
    }

    if (!hasRelations) {
      TeacherService.assignedVehicleCache.set(userId, { vehicle: v, expiresAt: now + 5000 });
    }
    return v;
  }

  async getStudents(email: string, mode?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    if (await this.isTodayHoliday(user.academyId)) return [];

    const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
    const normMode = String(mode || '').toUpperCase();
    const isMorning = normMode ? (normMode === 'MORNING' || normMode === 'GOTO') : (nowKst.getUTCHours() < 12);
    const todayStr = kstDateString();
    // 오늘 낮 12시 KST 기준 시각 (등원/하원 구분점)
    const todayNoonKst = new Date(nowKst);
    todayNoonKst.setUTCHours(3, 0, 0, 0); // UTC 03:00 = KST 12:00

    const calcStatus = (s: Student) => {
      if (s.boardStatus === 'ABSENT') return 'ABSENT';

      if (!isMorning) {
        // 하원 운행 모드:
        // 오늘 12시(KST) 이후 탑승 기록이거나, 12시 전 단축하원 등 명시적 AFTERNOON 탑승 기록이 있으면 탑승 상태 유지
        const boardedAt = s.actualBoardTime ? new Date(s.actualBoardTime) : null;
        let rawObj: any = s.raw;
        if (typeof rawObj === 'string') { try { rawObj = JSON.parse(rawObj); } catch { rawObj = {}; } }
        const lastBoardDir = rawObj?.['마지막탑승방향'];
        const isExplicitAfternoonBoard = lastBoardDir?.date === todayStr && lastBoardDir?.dir === 'AFTERNOON';
        const isBoardedAfternoon = (boardedAt && boardedAt >= todayNoonKst) || isExplicitAfternoonBoard;

        const lastDrop = rawObj?.['최근 인수'];
        const dropAt = lastDrop?.at ? new Date(lastDrop.at) : null;
        const isDroppedAfternoon = dropAt && (dropAt >= todayNoonKst || isExplicitAfternoonBoard) && lastDrop?.type !== 'ACADEMY';

        if (isDroppedAfternoon && s.boardStatus === 'DROPPED') {
          return 'DROPPED';
        }
        if (isBoardedAfternoon && s.boardStatus === 'BOARDED') {
          return 'BOARDED';
        }
        // 오전에 유치원에 등원 완료(DROPPED)되었던 아이라도
        // 오후 하원 운행에서는 유치원에서 차량에 탑승하는 것을 먼저 체크할 수 있도록 'WAITING'으로 시작
        return 'WAITING';
      } else {
        // 등원 운행 모드
        return s.boardStatus || 'WAITING';
      }
    };

    if ((user.role as string) === 'HOMEROOM_TEACHER' || user.role === UserRole.HOMEROOM_TEACHER) {
      if (!hasAssignedClass(user.assignedClass)) {
        return [];
      }
      const academyId = user.academyId;
      const qb = this.studentRepository.createQueryBuilder('s')
        .leftJoinAndSelect('s.parentUser', 'parentUser')
        .leftJoinAndSelect('s.assignedVehicle', 'vehicle');
      if (academyId) {
        qb.where('s.academyId = :academyId', { academyId });
      }
      const all = await qb.getMany();
      return all
        .filter(s => isSameClass(getStudentClassName(s), user.assignedClass))
        .map(s => {
          const rawPhone = s.raw ? (s.raw['학부모연락처'] || s.raw['연락처'] || s.raw['전화번호'] || s.raw['비상연락처'] || '') : '';
          const parentPhone = s.parentUser?.phone || rawPhone || '';
          const bStatus = calcStatus(s);
          return {
            id: s.id,
            name: s.adminDisplayName || s.name,
            address: s.address,
            latitude: s.latitude,
            longitude: s.longitude,
            boarded: bStatus === 'BOARDED',
            absent: bStatus === 'ABSENT',
            dropped: bStatus === 'DROPPED',
            boardStatus: bStatus,
            boardingLocation: cleanStopLocationName(s.boardingLocation || (s.raw ? s.raw['등원지'] || s.raw['탑승지'] : null)),
          dropoffLocation: cleanStopLocationName(s.dropoffLocation || (s.raw ? s.raw['하차지'] || s.raw['하원지'] : null)),
          expectedTime: s.raw ? s.raw['예상탑승시간'] || '15:30' : '15:30',
            allergies: s.allergies || (s.raw ? s.raw['알레르기'] : '') || '',
            parentPhone,
            ...guardianFields(s),
            gender: s.gender || null,
            className: user.assignedClass,
            teacherMemo: s.teacherMemo || '',
            vehicleName: s.assignedVehicle?.busNumber || null,
            assignedVehicleId: s.assignedVehicle?.id || null,
          };
        });
    }

    const vehicle = await this.findAssignedVehicle(user.id);
    if (!vehicle) {
      // 담임교사(HOMEROOM_TEACHER)이거나 차량 미배정 교사인 경우:
      // 교사의 담당 학급(assignedClass) 원아들 또는 소속 유치원의 전체 원아 조회
      const assignedClass = (user.assignedClass || '').trim();
      let query = this.studentRepository.createQueryBuilder('student')
        .leftJoinAndSelect('student.assignedVehicle', 'assignedVehicle')
        .leftJoinAndSelect('student.assignedDepartureVehicle', 'assignedDepartureVehicle');
      
      if (user.academyId) {
        query = query.andWhere('student.academyId = :academyId', { academyId: user.academyId });
      }

      const allStudents = await query.getMany();

      // 담당 학급이 지정되어 있으면 해당 반 학생 우선 필터링, 없으면 전체 반 학생 반환
      const classStudents = assignedClass
        ? allStudents.filter(s => {
            const sClass = (s.className || getStudentClassName(s) || '').trim();
            return isSameClass(sClass, assignedClass) || !sClass;
          })
        : allStudents;

      return (classStudents.length > 0 ? classStudents : allStudents).map(s => {
        const rawObj = typeof s.raw === 'string' ? JSON.parse(s.raw || '{}') : (s.raw || {});
        const bStatus = calcStatus(s);
        return {
          id: s.id,
          name: s.adminDisplayName || s.name,
          address: effectiveAddress(s),
          latitude: effectiveLatitude(s),
          longitude: effectiveLongitude(s),
          boarded: bStatus === 'BOARDED',
          absent: bStatus === 'ABSENT',
          dropped: bStatus === 'DROPPED',
          boardStatus: bStatus,
          expectedTime: rawObj['예상탑승시간'] || '15:30',
          allergies: s.allergies || rawObj['알레르기'] || '',
          teacherMemo: s.teacherMemo,
          runNumber: s.runNumber || 1,
          isOverride: false,
          className: s.className || getStudentClassName(s) || user.assignedClass || '우리반',
          parentPhone: rawObj['부모연락처'] || rawObj['보호자연락처'] || rawObj['연락처'] || '',
          assignedVehicleName: s.assignedVehicle ? (s.assignedVehicle.busNumber || (s.assignedVehicle as any).plateNumber || '차량') : '차량 미배정',
          vehicleName: s.assignedVehicle ? (s.assignedVehicle.busNumber || (s.assignedVehicle as any).plateNumber || '차량') : '차량 미배정',
          vehicle: s.assignedVehicle ? (s.assignedVehicle.busNumber || (s.assignedVehicle as any).plateNumber || '차량') : '차량 미배정'
        };
      });
    }

    const students = await this.getTodayStudentsForVehicle(vehicle.id, mode);
    
    // Return boardStatus from DB, filter out absent students
    return students
      .map(s => {
        const rawPhone = s.raw ? (s.raw['학부모연락처'] || s.raw['연락처'] || s.raw['전화번호'] || s.raw['비상연락처'] || '') : '';
        const parentPhone = s.parentUser?.phone || rawPhone || '';
        const bStatus = calcStatus(s);
        return {
          id: s.id,
          name: s.adminDisplayName || s.name,
          address: effectiveAddress(s),
          latitude: effectiveLatitude(s),
          longitude: effectiveLongitude(s),
          boarded: bStatus === 'BOARDED',
          absent: bStatus === 'ABSENT',
          dropped: bStatus === 'DROPPED',
          boardStatus: bStatus,
          boardingLocation: cleanStopLocationName(s.boardingLocation || (s.raw ? s.raw['등원지'] || s.raw['탑승지'] : null)),
          dropoffLocation: cleanStopLocationName(s.dropoffLocation || (s.raw ? s.raw['하차지'] || s.raw['하원지'] : null)),
          expectedTime: s.raw ? s.raw['예상탑승시간'] || '15:30' : '15:30',
          allergies: s.allergies || (s.raw ? s.raw['알레르기'] : '') || '',
          teacherMemo: s.teacherMemo,
          runNumber: s.runNumber || 1,
          isOverride: (s as any).isOverride || false,
          isOneTimeBoarding: (s as any).isOneTimeBoarding || false,
          overrideType: (s as any).overrideType || null,
          overrideReason: (s as any).overrideReason || null,
          parentPhone,
          // 주보호자·비상연락망(보호자2)·학부모 전달사항 (원아 정보에 저장된 값)
          ...guardianFields(s),
          gender: s.gender || null,
          vehicleName: vehicle.busNumber,
          assignedVehicleName: vehicle.busNumber,
          vehicle: vehicle.busNumber,
          className: s.className || getStudentClassName(s) || '',
        };
      });
  }

  async getRoute(email: string, mode?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    if (await this.isTodayHoliday(user.academyId)) {
      return { stops: [], routePoints: [], academy: null, vehicleId: null };
    }

    const vehicle = await this.findAssignedVehicle(user.id, { academy: true, driverUser: true });
    if (!vehicle) return { stops: [], routePoints: [], academy: null, vehicleId: null };

    const students = await this.getTodayStudentsForVehicle(vehicle.id, mode);
    
    const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
    const dayMap = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
    const todayDayKey = dayMap[nowKst.getUTCDay()];
    const isMorning = mode ? (mode === 'MORNING') : (nowKst.getUTCHours() < 12);

    const todayNoonKst = new Date(nowKst);
    todayNoonKst.setUTCHours(3, 0, 0, 0); // UTC 03:00 = KST 12:00

    // Convert to route stops
    let stops = students
      .filter(s => {
        if (!effectiveLatitude(s) || !effectiveLongitude(s)) return false;
        if (s.boardStatus === 'ABSENT') return false;
        if (isMorning) {
          return s.boardStatus === 'WAITING';
        } else {
          // 하원 운행: 탑승 대기/탑승 완료 원아 + 오전에 유치원 하차 완료(DROPPED)된 원아도 하원 대상에 포함
          if (s.boardStatus === 'BOARDED' || s.boardStatus === 'WAITING') return true;
          if (s.boardStatus === 'DROPPED') {
            const bTime = s.actualBoardTime ? new Date(s.actualBoardTime) : null;
            return !bTime || bTime < todayNoonKst;
          }
          return false;
        }
      })
      .map(s => {
        const raw = s.raw || {};
        const weekly = raw['요일별일정'] || raw.weeklySchedules;
        const daySched = weekly ? weekly[todayDayKey] : null;

        const mornStop = daySched?.inLocation || s.boardingLocation || raw['등원지'] || raw['탑승지'] || s.address;
        const aftStop = daySched?.outLocation || s.dropoffLocation || raw['하차지'] || raw['하원지'] || s.address;
        // 그날 승인된 위치 변경·일회성 탑승 주소가 1순위, 요일·방향 정규 슬롯 주소가 2순위, 기본 주소가 3순위
        const stopAddress = (s as any).overrideAddress || (s as any).slotAddress || ((!isMorning && aftStop) ? aftStop : mornStop);

        const defaultTime = isMorning ? '08:30' : '17:00';
        const expectedTime = (s as any).slotTime || (isMorning
          ? (daySched?.inTime || raw['등원시간'] || raw['예상탑승시간'] || defaultTime)
          : (daySched?.outTime || raw['하원시간'] || raw['예상탑승시간'] || defaultTime));

        const isOneTime = Boolean((s as any).isOneTimeBoarding || (s as any).overrideType === 'ONE_TIME_BOARDING');
        const studentDisplayName = s.adminDisplayName || s.name;

        return {
          id: s.id,
          name: isOneTime ? `[일일] ${studentDisplayName}` : studentDisplayName,
          rawName: studentDisplayName,
          address: stopAddress,
          latitude: parseFloat(effectiveLatitude(s) as any),
          longitude: parseFloat(effectiveLongitude(s) as any),
          expectedTime,
          isOneTimeBoarding: isOneTime,
          isOneTime: isOneTime,
          isOverride: (s as any).isOverride || false,
          overrideType: (s as any).overrideType || (isOneTime ? 'ONE_TIME_BOARDING' : null),
        };
      });

    // TSP Optimization (Nearest Neighbor)
    const sortedStops = [];
    if (stops.length > 0) {
      let currentLat = vehicle.academy && vehicle.academy.latitude ? parseFloat(vehicle.academy.latitude as any) : stops[0].latitude;
      let currentLng = vehicle.academy && vehicle.academy.longitude ? parseFloat(vehicle.academy.longitude as any) : stops[0].longitude;

      while (stops.length > 0) {
        let nearestIndex = 0;
        let minDistance = Infinity;
        
        for (let i = 0; i < stops.length; i++) {
           const dx = stops[i].longitude - currentLng;
           const dy = stops[i].latitude - currentLat;
           const distSq = dx*dx + dy*dy;
           if (distSq < minDistance) {
             minDistance = distSq;
             nearestIndex = i;
           }
        }
        const nearest = stops.splice(nearestIndex, 1)[0];
        sortedStops.push(nearest);
        currentLat = nearest.latitude;
        currentLng = nearest.longitude;
      }
    }
    
    stops = sortedStops;

    // In a real app, you would use a TSP algorithm or routing engine to get polyline points
    // For now, we'll just connect the dots (academy -> stops -> academy)
    const routePoints = [];
    if (vehicle.academy && vehicle.academy.latitude && vehicle.academy.longitude) {
      routePoints.push({ latitude: vehicle.academy.latitude, longitude: vehicle.academy.longitude });
    }
    stops.forEach(s => routePoints.push({ latitude: s.latitude, longitude: s.longitude }));
    if (vehicle.academy && vehicle.academy.latitude && vehicle.academy.longitude) {
      routePoints.push({ latitude: vehicle.academy.latitude, longitude: vehicle.academy.longitude });
    }

    return {
      vehicleId: vehicle.id,
      academy: vehicle.academy ? { latitude: vehicle.academy.latitude, longitude: vehicle.academy.longitude, name: vehicle.academy.name } : null,
      stops,
      routePoints
    };
  }

  // Vehicle route path storage (in-memory per vehicle)
  public static vehicleRoutePaths = new Map<number, { path: { lat: number; lng: number }[]; progressIndex: number; updatedAt: Date }>();

  static getRoutePathForVehicle(vehicleId: number) {
    const data = TeacherService.vehicleRoutePaths.get(vehicleId);
    return data ? { path: data.path, progressIndex: data.progressIndex } : { path: [], progressIndex: 0 };
  }

  async saveRoutePath(email: string, vehicleId?: number, path?: { lat: number; lng: number }[], progressIndex?: number) {
    const user = await this.userRepository.findOne({ where: { email }, relations: { academy: true } });
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    let vehicle: Vehicle | null = null;
    if (vehicleId) {
      vehicle = await this.vehicleRepository.findOne({ where: { id: vehicleId }, relations: { academy: true } });
    } else {
      vehicle = await this.findAssignedVehicle(user.id, { academy: true });
    }
    if (!vehicle) throw new BadRequestException('배정된 차량을 찾을 수 없습니다.');

    if (user.academy?.id && vehicle.academy?.id && user.academy.id !== vehicle.academy.id) {
      throw new ForbiddenException('소속 기관의 차량 경로만 등록할 수 있습니다.');
    }

    const rawPath = Array.isArray(path) ? path : [];
    const validPath = rawPath
      .filter(p => p && typeof p.lat === 'number' && typeof p.lng === 'number')
      .map(p => ({ lat: Number(p.lat), lng: Number(p.lng) }));

    const pIdx = typeof progressIndex === 'number' && progressIndex >= 0 ? progressIndex : 0;

    TeacherService.vehicleRoutePaths.set(vehicle.id, {
      path: validPath,
      progressIndex: pIdx,
      updatedAt: new Date(),
    });

    if (this.locationGateway?.server) {
      const routePayload = {
        vehicleId: vehicle.id,
        path: validPath,
        progressIndex: pIdx,
      };
      this.locationGateway.server.to(`vehicle_${vehicle.id}`).emit('routePathUpdated', routePayload);
      if (vehicle.academy?.id) {
        this.locationGateway.server.to(`academy_staff_${vehicle.academy.id}`).emit('routePathUpdated', routePayload);
      }
    }

    return { success: true, vehicleId: vehicle.id, count: validPath.length, progressIndex: pIdx };
  }

  /**
   * 담임교사/원장 웹 [지도로 보기] 모달용 실시간 차량 노선·목적지·예상시간(ETA) 통합 조회
   */
  async getVehicleLiveRoute(email: string, vehicleId: number, mode?: string) {
    const user = await this.userRepository.findOne({
      where: { email },
      relations: { academy: true },
    });
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    const vehicle = await this.vehicleRepository.findOne({
      where: { id: Number(vehicleId) },
      relations: { academy: true, driverUser: true, teacherUser: true },
    });
    if (!vehicle) throw new BadRequestException('차량을 찾을 수 없습니다.');

    const userAcademyId = user.academy?.id || user.academyId;
    if (user.role !== UserRole.SUPER_ADMIN && userAcademyId && vehicle.academy?.id && Number(userAcademyId) !== Number(vehicle.academy.id)) {
      throw new ForbiddenException('소속 기관의 차량만 조회할 수 있습니다.');
    }

    const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
    const dayMap = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
    const todayDayKey = dayMap[nowKst.getUTCDay()];
    const isMorning = mode ? (mode === 'MORNING' || mode === 'goto') : (nowKst.getUTCHours() < 12);
    const direction = isMorning ? 'MORNING' : 'AFTERNOON';
    const todayNoonKst = new Date(nowKst);
    todayNoonKst.setUTCHours(3, 0, 0, 0);

    const students = await this.getTodayStudentsForVehicle(vehicle.id, direction);
    const stopOrder = this.locationGateway?.latestStopOrders?.get(vehicle.id) || [];
    const orderIdx = new Map<number, number>(stopOrder.map((id, idx) => [Number(id), idx]));

    const stops = students
      .filter(s => effectiveLatitude(s) && effectiveLongitude(s))
      .map(s => {
        const raw = s.raw || {};
        const weekly = raw['요일별일정'] || raw.weeklySchedules;
        const daySched = weekly ? weekly[todayDayKey] : null;
        const mornStop = daySched?.inLocation || s.boardingLocation || raw['등원지'] || raw['탑승지'] || s.address;
        const aftStop = daySched?.outLocation || s.dropoffLocation || raw['하차지'] || raw['하원지'] || s.address;
        const stopAddress = (s as any).overrideAddress || (s as any).slotAddress || ((!isMorning && aftStop) ? aftStop : mornStop);
        const defaultTime = isMorning ? '08:30' : '15:30';
        const expectedTime = (s as any).slotTime || (isMorning
          ? (daySched?.inTime || raw['등원시간'] || raw['예상탑승시간'] || defaultTime)
          : (daySched?.outTime || raw['하원시간'] || raw['예상탑승시간'] || defaultTime));
        let effStatus = s.boardStatus || 'WAITING';
        if (!isMorning && effStatus === 'DROPPED') {
          const bTime = s.actualBoardTime ? new Date(s.actualBoardTime) : null;
          if (!bTime || bTime < todayNoonKst) effStatus = 'WAITING';
        }
        return {
          studentId: s.id,
          name: s.adminDisplayName || s.name,
          className: getStudentClassName(s),
          address: stopAddress || s.address || '',
          lat: Number(effectiveLatitude(s)),
          lng: Number(effectiveLongitude(s)),
          boardStatus: effStatus,
          expectedTime,
        };
      })
      .sort((a, b) => {
        const ia = orderIdx.has(a.studentId) ? orderIdx.get(a.studentId)! : 9999;
        const ib = orderIdx.has(b.studentId) ? orderIdx.get(b.studentId)! : 9999;
        if (ia !== ib) return ia - ib;
        return String(a.expectedTime).localeCompare(String(b.expectedTime));
      });

    const isOperating = Boolean(this.locationGateway?.operatingVehicles?.get(vehicle.id) ?? vehicle.isOperating);
    const roadPathData = isOperating ? TeacherService.getRoutePathForVehicle(vehicle.id) : { path: [], progressIndex: 0 };
    const liveLocation = isOperating
      ? (this.locationGateway?.latestStaffVehicleLocations?.get(vehicle.id) || this.locationGateway?.latestVehicleLocations?.get(vehicle.id) || null)
      : null;

    return {
      vehicle: {
        id: vehicle.id,
        busNumber: vehicle.busNumber,
        plateNumber: vehicle.plateNumber || '',
        color: vehicle.colorHex || '#2563eb',
        isOperating,
        driverName: vehicle.driverName || '미배정',
        teacherName: vehicle.teacherName ? formatTeacherName(vehicle.teacherName) : '미배정',
        capacity: vehicle.capacity || 25,
      },
      academy: vehicle.academy
        ? {
            id: vehicle.academy.id,
            name: vehicle.academy.name,
            address: (vehicle.academy as any).address || '',
            lat: Number(vehicle.academy.latitude) || null,
            lng: Number(vehicle.academy.longitude) || null,
          }
        : null,
      direction,
      isOperating,
      stops,
      roadPath: roadPathData.path || [],
      progressIndex: roadPathData.progressIndex || 0,
      liveLocation,
    };
  }

  async getTeacherRoutePath(email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    const vehicle = await this.findAssignedVehicle(user.id);
    if (!vehicle || !vehicle.isOperating) return { path: [], progressIndex: 0 };

    return TeacherService.getRoutePathForVehicle(vehicle.id);
  }

  async getInbox(email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const resultList: any[] = [];
    const seenTexts = new Set<string>();

    // 1. ParentMessage 조회 (공지 및 직접 지정된 메시지 — 본인 기관/본인 수신 한정)
    const messages = await this.messageRepository.find({
      relations: { student: { academy: true }, receiverUser: true },
      order: { createdAt: 'DESC' }
    });

    const isHomeroom = (user.role as string) === 'HOMEROOM_TEACHER' || user.role === UserRole.HOMEROOM_TEACHER || !!user.assignedClass;
    const isShuttle = (user.role as string) === 'SHUTTLE_TEACHER' || user.role === UserRole.SHUTTLE_TEACHER || (!user.assignedClass && user.role === UserRole.TEACHER);
    const userAcademyId = user.academyId || (user as any).academy?.id || null;

    for (const m of messages) {
      const msgAcademyId = m.student?.academy?.id || m.receiverUser?.academyId || null;
      if (userAcademyId && msgAcademyId && Number(msgAcademyId) !== Number(userAcademyId)) {
        continue;
      }
      if (m.receiverUser && m.receiverUser.id !== user.id) {
        continue;
      }
      const roles = Array.isArray(m.targetRoles) ? m.targetRoles : [];
      const roleMatches =
        !m.receiverUser &&
        (
          roles.includes('ALL') ||
          (isHomeroom && (roles.includes('HOMEROOM_TEACHER') || (roles.includes('TEACHER') && !roles.includes('SHUTTLE_TEACHER')))) ||
          (isShuttle && (roles.includes('SHUTTLE_TEACHER') || (roles.includes('TEACHER') && !roles.includes('HOMEROOM_TEACHER'))))
        );

      const isTarget =
        (m.receiverUser && m.receiverUser.id === user.id) ||
        (roleMatches && (!userAcademyId || !msgAcademyId || Number(msgAcademyId) === Number(userAcademyId)));

      if (isTarget) {
        const dedupeKey = `${m.message}_${new Date(m.createdAt).getMinutes()}`;
        seenTexts.add(dedupeKey);
        resultList.push({
          id: m.id,
          message: m.message,
          createdAt: m.createdAt,
          isRead: m.isRead,
          isPersonal:
            (m.receiverUser && m.receiverUser.id === user.id) ||
            m.message.includes('1:1') ||
            m.message.includes('개인'),
          type: (m.receiverUser && m.receiverUser.id === user.id) ? 'PERSONAL' : 'NOTICE',
          student: m.student ? { id: m.student.id, name: m.student.adminDisplayName || m.student.name } : null,
          receiverUser: m.receiverUser ? { id: m.receiverUser.id, name: m.receiverUser.name } : { id: user.id, name: user.name }
        });
      }
    }

    // 2. ChatMessage 조회 (원장님과의 1:1 대화방 및 단체 채팅방에서 원장님이 보낸 메시지)
    if (this.chatRoomMemberRepository && this.chatMessageRepository) {
      try {
        const myMemberships = await this.chatRoomMemberRepository.find({
          where: { user: { id: user.id } },
          relations: { room: true },
        });

        const roomIds = myMemberships.map(m => m.room?.id).filter(Boolean);

        if (roomIds.length > 0) {
          const chatMsgs = await this.chatMessageRepository.find({
            where: { room: { id: In(roomIds) } },
            relations: { sender: true, room: true },
            order: { createdAt: 'DESC' },
            take: 50,
          });

          for (const cm of chatMsgs) {
            // 본인이 보낸 것은 제외하고 상대방(원장님 등)이 보낸 것만 수신함에 추가
            if (cm.sender && cm.sender.id !== user.id) {
              const isDirect = cm.room?.type === 'DIRECT';
              const prefix = isDirect ? '[원장님 1:1 개인 메세지]' : `[${cm.sender.name || '공지'}]`;
              const displayMsg = cm.text.startsWith('[') ? cm.text : `${prefix} ${cm.text}`;

              const dedupeKey = `${displayMsg}_${new Date(cm.createdAt).getMinutes()}`;
              if (!seenTexts.has(dedupeKey)) {
                seenTexts.add(dedupeKey);
                resultList.push({
                  id: `chat_${cm.id}`,
                  message: displayMsg,
                  createdAt: cm.createdAt,
                  isRead: (cm.readBy || []).includes(user.id),
                  isPersonal: isDirect,
                  type: isDirect ? 'PERSONAL' : 'NOTICE',
                  sender: { id: cm.sender.id, name: cm.sender.name, email: cm.sender.email },
                  receiverUser: { id: user.id, name: user.name },
                  student: null,
                });
              }
            }
          }
        }
      } catch (chatQueryErr) {
        console.warn('[TeacherService] ChatMessage inbox merge error:', chatQueryErr);
      }
    }

    // 3. 최신 날짜 순 정렬
    resultList.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return resultList;
  }

  async updateMemo(email: string, studentId: number, memo: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const vehicle = await this.findAssignedVehicle(user.id);

    const student = await this.studentRepository.findOne({ where: { id: studentId } });
    if (!student) throw new BadRequestException('Student not found');

    student.teacherMemo = memo;
    await this.studentRepository.save(student);

    if (vehicle) {
      // 최근 학부모 메세지 조회
      const latestMessage = await this.messageRepository.findOne({
        where: { student: { id: studentId } },
        order: { createdAt: 'DESC' }
      });

      let adminLogMessage = `${vehicle.busNumber}호차 ${student.adminDisplayName || student.name} 원생 차량선생님 메모 업데이트: ${memo}`;
      if (latestMessage) {
        const timeStr = new Date(latestMessage.createdAt).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
        adminLogMessage = `[${student.adminDisplayName || student.name} 학부모님 ${timeStr} 메세지] ${latestMessage.message}\n` +
                          `▶ 교사 확인 메모: ${memo}`;
      }

      const noti = this.notificationRepository.create({
        type: 'VEHICLE_LOG', // 원장 화면 운행 기록용 (차량선생님·기사 알림 숫자에 넣지 않음)
        vehicle: vehicle,
        message: adminLogMessage
      });
      await this.notificationRepository.save(noti);
    }
    return { success: true };
  }

  /** 원아 탑승/하차/결석 시 학부모에게 실시간 소켓 및 알림 발송 */
  private async notifyParentBoardStatus(
    student: Student,
    vehicle: Vehicle | null,
    status: 'BOARDED' | 'WAITING' | 'ABSENT' | 'DROPPED',
    tagMethod: string = 'MANUAL',
    handoverTo?: string,
  ) {
    const parent = student.parentUser;
    const studentName = student.adminDisplayName || student.name;
    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    let statusKr = '탑승 대기';
    if (status === 'BOARDED') statusKr = '탑승 완료';
    else if (status === 'DROPPED') statusKr = '하차 완료';
    else if (status === 'ABSENT') statusKr = '미탑승/결석';

    const message = `[통학 라이브] ${studentName} 원아가 ${vehicle ? vehicle.busNumber + '호차에 ' : ''}${statusKr}되었습니다. (${timeStr})`;

    if (parent) {
      try {
        const noti = this.notificationRepository.create({
          recipient: parent,
          recipientRole: 'PARENT',
          type: 'BOARD_STATUS',
          message,
        });
        await this.notificationRepository.save(noti);
      } catch (err) {
        console.error('[notifyParentBoardStatus] notification save error:', err);
      }

      // 메신저 "TakeMe 알림"(개인 알림) 전송 - 수신 설정에서 꺼진 종류는 보내지 않음
      if (status === 'BOARDED' && this.chatService) {
        this.chatService.sendSystemNotificationToUser(
          parent.id,
          '셔틀 탑승 안내',
          `${studentName} 원아가 ${vehicle ? vehicle.busNumber + '호차에 ' : ''}탑승 완료했습니다.`,
          { type: 'shuttle' },
        ).catch(() => {});
      }
      if (status === 'DROPPED' && this.chatService) {
        this.chatService.sendSystemNotificationToUser(
          parent.id,
          '셔틀 하차 안내',
          `${studentName} 원아가 ${vehicle ? vehicle.busNumber + '호차에서 ' : ''}안전하게 내렸습니다.${handoverTo ? ` (인수: ${handoverTo})` : ''}`,
          { type: 'shuttle' },
        ).catch(() => {});
      }
    }

    if (this.locationGateway && vehicle?.id) {
      const action = studentStopAction(status, isMorningKst());
      if (action !== 'NONE') {
        this.locationGateway
          .notifyStopAction(vehicle.id, { studentId: student.id, status, action })
          .catch(() => {});
      }
    }

    if (this.locationGateway) {
      this.locationGateway.broadcastChildBoardStatus({
        parentUserId: parent?.id,
        studentId: student.id,
        studentName,
        boardStatus: status,
        vehicleId: vehicle?.id,
        busNumber: vehicle?.busNumber || '',
        className: getStudentClassName(student),
      });
    }
  }

  async boardStudent(email: string, studentId: number, reason?: string, mode?: string) {
    const user = await this.getCachedUser(email);
    if (!user) throw new BadRequestException('User not found');

    const vehicle = await this.findAssignedVehicle(user.id);

    const student = await this.studentRepository.findOne({ 
      where: { id: studentId },
      relations: { parentUser: true }
    });
    if (!student) throw new BadRequestException('Student not found');

    // Update status + 명시적 탑승 방향 기록 (정오 이전 단축 하원 시 WAITING 복귀 방지)
    const normMode = String(mode || '').toUpperCase();
    const effectiveDir = normMode
      ? (normMode === 'MORNING' || normMode === 'GOTO' ? 'MORNING' : 'AFTERNOON')
      : (isMorningKst() ? 'MORNING' : 'AFTERNOON');
    student.boardStatus = 'BOARDED';
    student.actualBoardTime = new Date();
    const rawBoard = (student.raw && typeof student.raw === 'object' ? { ...student.raw } : {}) as Record<string, any>;
    rawBoard['마지막탑승방향'] = { date: kstDateString(), dir: effectiveDir };
    student.raw = rawBoard;
    await this.studentRepository.save(student);

    const studentName = student.adminDisplayName || student.name;

    // 백그라운드 비동기 처리: 알림 생성, 운행 일지, 학부모 실시간 알림을 백그라운드로 처리하여 HTTP 응답 즉시 반환
    setImmediate(async () => {
      try {
        let msg = `${vehicle?.busNumber || '통학'}호차 ${studentName} 원생 ${new Date().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})} 탑승 완료`;
        if (reason) {
          msg += ` (수동 탑승 사유: ${reason})`;
        }
        if (vehicle) {
          const adminNoti = this.notificationRepository.create({
            type: 'VEHICLE_LOG',
            vehicle: vehicle,
            message: msg
          });
          await this.notificationRepository.save(adminNoti);
          await this.appendBoardingLog(vehicle.id, student.id, studentName, 'MANUAL');
        }
        await this.notifyParentBoardStatus(student, vehicle, 'BOARDED', 'MANUAL');
      } catch (err) {
        console.error('[boardStudent background tasks failed]', err);
      }
    });

    // 4. 전원 탑승 완료 여부 검사 및 원장/기사 실시간 알림 발송
    const allBoardedRes = await this.checkAndNotifyAllBoarded(vehicle, student.academy?.id || user.academyId, mode);

    return { 
      success: true, 
      studentName: studentName,
      allBoarded: allBoardedRes.allBoarded,
      totalCount: allBoardedRes.totalCount
    };
  }

  async skipStudent(email: string, studentId: number, mode?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const student = await this.studentRepository.findOne({ 
      where: { id: studentId },
      relations: { parentUser: true, academy: true }
    });
    if (!student) throw new BadRequestException('Student not found');

    student.boardStatus = 'ABSENT';
    await this.studentRepository.save(student);

    // 당일 ScheduleOverride(ABSENCE) 함께 생성 — 방향 일치 확인 (등원 결석이 이미 있으면 ALL로 승격)
    try {
      const todayStr = kstDateString();
      const normMode = String(mode || '').toUpperCase();
      const currentDir = normMode
        ? (normMode === 'MORNING' || normMode === 'GOTO' ? 'MORNING' : 'AFTERNOON')
        : (isMorningKst() ? 'MORNING' : 'AFTERNOON');
      const existingOv = await this.scheduleOverrideRepository.findOne({
        where: {
          student: { id: student.id },
          startDate: todayStr,
          overrideType: OverrideType.ABSENCE,
        },
      });
      if (!existingOv) {
        await this.scheduleOverrideRepository.save(
          this.scheduleOverrideRepository.create({
            student,
            startDate: todayStr,
            endDate: todayStr,
            overrideType: OverrideType.ABSENCE,
            direction: currentDir,
            reason: '차량선생님 현장 결석/건너뛰기 처리',
          }),
        );
      } else if (existingOv.direction && existingOv.direction !== 'ALL' && existingOv.direction !== currentDir) {
        existingOv.direction = 'ALL';
        await this.scheduleOverrideRepository.save(existingOv);
      }
    } catch (_) {}

    const vehicle = await this.findAssignedVehicle(user.id);
    if (vehicle) {
      const adminNoti = this.notificationRepository.create({
        type: 'VEHICLE_LOG', // 원장 화면 운행 기록용 (차량선생님·기사 알림 숫자에 넣지 않음)
        vehicle: vehicle,
        message: `${vehicle.busNumber}호차 ${student.adminDisplayName || student.name} 원생 ${new Date().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})} 결석/건너뛰기`
      });
      await this.notificationRepository.save(adminNoti);
      await this.appendBoardingLog(vehicle.id, studentId, `${student.adminDisplayName || student.name} 원생 결석 처리`, 'SYSTEM');

      if (this.chatService && student.parentUser) {
        await this.chatService.sendSystemNotificationToUser(
          student.parentUser.id,
          '결석/미탑승 안내',
          `${student.adminDisplayName || student.name} 원생이 오늘 결석(미탑승) 처리되었습니다.`,
          { type: 'shuttle' }
        ).catch(() => {});
      }
    }

    // 학부모 실시간 알림 및 소켓 브로드캐스트
    await this.notifyParentBoardStatus(student, vehicle, 'ABSENT', 'SYSTEM');

    // 결석 처리 후 남은 대기 원아가 0명인지(전원 처리 완료) 검사 및 알림 발송
    const allBoardedRes = await this.checkAndNotifyAllBoarded(vehicle, student.academy?.id || user.academyId);

    return { 
      success: true, 
      studentName: student.adminDisplayName || student.name,
      allBoarded: allBoardedRes.allBoarded,
      totalCount: allBoardedRes.totalCount
    };
  }

  /**
   * 차량 배정 원아가 모두 탑승(BOARDED/ABSENT/DROPPED) 처리되어 
   * 탑승 대기(WAITING) 중인 원아가 0명이 되었는지 검사하고,
   * 전원 탑승 완료 시 원장님(웹 대시보드 알림/DB) 및 기사님(TTS 음성/출발 신호 배너/푸시)에게 알림을 발송합니다.
   */
  async checkAndNotifyAllBoarded(vehicle: Vehicle | null, academyId?: number, mode?: string): Promise<{ allBoarded: boolean; totalCount: number }> {
    if (!vehicle) return { allBoarded: false, totalCount: 0 };

    try {
      const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
      const isMorning = mode ? (mode === 'MORNING' || mode === 'goto') : (nowKst.getUTCHours() < 12);
      const direction = isMorning ? 'MORNING' : 'AFTERNOON';
      const todayStudents = await this.getTodayStudentsForVehicle(vehicle.id, direction);
      if (!todayStudents || todayStudents.length === 0) {
        return { allBoarded: false, totalCount: 0 };
      }

      const todayNoonKst = new Date(nowKst);
      todayNoonKst.setUTCHours(3, 0, 0, 0); // UTC 03:00 = KST 12:00

      // 결석한 학생 제외한 탑승 대상 학생들
      const activeStudents = todayStudents.filter(s => s.boardStatus !== 'ABSENT');
      if (activeStudents.length === 0) {
        return { allBoarded: false, totalCount: 0 };
      }

      let waitingStudents: Student[] = [];
      let boardedStudents: Student[] = [];

      if (isMorning) {
        waitingStudents = activeStudents.filter(s => s.boardStatus === 'WAITING');
        boardedStudents = activeStudents.filter(s => s.boardStatus === 'BOARDED');
      } else {
        // 하원 운행: 오늘 12시(KST) 이후 실제 탑승 처리된 아이들을 탑승 완료로 간주
        boardedStudents = activeStudents.filter(s => {
          const bTime = s.actualBoardTime ? new Date(s.actualBoardTime) : null;
          return s.boardStatus === 'BOARDED' && (!bTime || bTime >= todayNoonKst);
        });
        waitingStudents = activeStudents.filter(s => !boardedStudents.some(b => b.id === s.id));
      }

      // 아직 대기 중인 원아가 남아있거나, 탑승한 원아가 0명이면 전원 탑승 미완료
      if (waitingStudents.length > 0 || boardedStudents.length === 0) {
        return { allBoarded: false, totalCount: activeStudents.length };
      }

      // 중복 알림 방지 쿨다운 (30초)
      const now = Date.now();
      const lastKey = `${vehicle.id}_${direction}`;
      const lastTime = this.lastAllBoardedNotiTime.get(lastKey as any) || 0;
      if (now - lastTime < 30000) {
        return { allBoarded: true, totalCount: activeStudents.length };
      }
      this.lastAllBoardedNotiTime.set(lastKey as any, now);

      const totalCount = boardedStudents.length;
      const targetAcademyId = academyId || vehicle.academy?.id;
      const busName = vehicle.busNumber || `${vehicle.id}호차`;
      const runTypeLabel = isMorning ? '등원' : '하원';
      const boardedClassNames = Array.from(
        new Set(boardedStudents.map(s => getStudentClassName(s)).filter(Boolean)),
      );

      // 1. 실시간 웹소켓 브로드캐스트 (원장·담임 웹 토스트 팝업 + 기사 네비게이션 TTS 및 출발 신호)
      if (this.locationGateway && targetAcademyId) {
        await this.locationGateway.broadcastAllStudentsBoarded({
          academyId: targetAcademyId,
          vehicleId: vehicle.id,
          vehicleName: busName,
          totalCount,
          direction,
          classNames: boardedClassNames,
        });
      }

      // 2. DB 알림 테이블 저장 (원장 및 데스크 알림 보관함)
      if (targetAcademyId) {
        const noti = this.notificationRepository.create({
          type: 'NOTICE',
          message: `[${runTypeLabel} 전원 탑승 완료] ${busName} (${totalCount}명) 원아 전원 탑승이 완료되었습니다. 안전 운행을 시작하세요.`,
          recipientRole: 'ACADEMY_ADMIN',
          academy: { id: targetAcademyId } as any,
          vehicle,
        });
        await this.notificationRepository.save(noti);
      }

      // 3. 기사, 원장님(ACADEMY_ADMIN), 탑승 원아 담당 담임교사 푸시 / TakeMe 알림 전송
      const vehicleWithDriver = await this.vehicleRepository.findOne({
        where: { id: vehicle.id },
        relations: { driverUser: true, academy: { owner: true } }
      });

      const recipientIds: number[] = [];
      if (vehicleWithDriver?.driverUser?.id) {
        recipientIds.push(vehicleWithDriver.driverUser.id);
      }
      if (vehicleWithDriver?.academy?.owner?.id) {
        recipientIds.push(vehicleWithDriver.academy.owner.id);
      }
      // 해당 학원의 원장님(ACADEMY_ADMIN) 및 탑승 원아 담당 담임교사에게 전송
      if (targetAcademyId) {
        const staffUsers = await this.userRepository.find({
          where: { academyId: targetAcademyId },
        });
        for (const u of staffUsers) {
          if (!u.id || recipientIds.includes(u.id)) continue;
          if (u.role === UserRole.ACADEMY_ADMIN) {
            recipientIds.push(u.id);
          } else if (
            u.assignedClass &&
            boardedClassNames.some(cn => isSameClass(cn, u.assignedClass))
          ) {
            recipientIds.push(u.id);
          }
        }
      }

      if (recipientIds.length > 0 && this.chatService) {
        await this.chatService.sendSystemNotificationToUsers(
          recipientIds,
          `${runTypeLabel} 전원 탑승 완료`,
          `${busName} (${totalCount}명) 원아 전원 탑승이 완료되었습니다. 안전 운행을 시작하세요.`,
          { type: 'shuttle', metadata: { vehicleId: vehicle.id, direction, allBoarded: true } }
        ).catch(() => {});
      }

      return { allBoarded: true, totalCount };
    } catch (e) {
      console.error('[checkAndNotifyAllBoarded] error:', e);
      return { allBoarded: false, totalCount: 0 };
    }
  }

  /** 하차 처리: 이번 운행에 탄(탑승) 원아만 하차로 바꾼다 */
  /**
   * 하차 처리 + 보호자 인수 확인
   * handover: 누가 아이를 받았는지
   *   PRIMARY(주보호자) / EMERGENCY(비상연락망=보호자2) / OTHER(다른 사람, 이름 필수) / ACADEMY(유치원 선생님께 인계)
   */
  async dropStudent(
    email: string,
    studentId: number,
    handover?: { type?: string; name?: string; relation?: string; guardianIndex?: number | string },
  ) {
    const user = await this.getCachedUser(email);
    if (!user) throw new BadRequestException('User not found');
    const vehicle = await this.findAssignedVehicle(user.id);
    if (!vehicle) throw new BadRequestException('배정된 차량이 없습니다.');

    // 직격 조회: 무거운 전체 학생/스케줄 쿼리(getTodayStudentsForVehicle) 대신 단일 쿼리로 10배 이상 고속화
    let student = await this.studentRepository.findOne({
      where: { id: studentId },
      relations: { parentUser: true, assignedVehicle: true, assignedDepartureVehicle: true }
    });
    if (!student) throw new BadRequestException('원아를 찾을 수 없습니다.');
    let isAssigned = student.assignedVehicle?.id === vehicle.id || student.assignedDepartureVehicle?.id === vehicle.id;
    if (!isAssigned && this.studentScheduleRepository && typeof this.studentScheduleRepository.findOne === 'function') {
      const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
      const dayMap = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
      const todayDayKey = dayMap[nowKst.getUTCDay()];
      const slotMatch = await this.studentScheduleRepository.findOne({
        where: {
          student: { id: studentId },
          dayOfWeek: todayDayKey,
          assignedVehicle: { id: vehicle.id },
          isRiding: true,
        },
      }).catch(() => null);
      if (slotMatch) isAssigned = true;
    }
    if (!isAssigned) {
      const overrides = await this.getActiveOverridesForToday();
      const isMovedIn = overrides.some(o => o.student?.id === studentId && (o.overrideType === OverrideType.CHANGE_LOCATION || o.overrideType === OverrideType.ONE_TIME_BOARDING) && o.newVehicleId === vehicle.id);
      if (!isMovedIn) {
        throw new BadRequestException('해당 차량에 배정된 원아가 아닙니다.');
      }
    }
    if (student.boardStatus !== 'BOARDED') {
      throw new BadRequestException('탑승한 원아만 하차 처리할 수 있습니다.');
    }

    // 인수자 정리: 주보호자·비상연락망은 원아 정보(보호자1·보호자2)에서 이름·관계를 채운다
    let raw: any = student.raw;
    if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = {}; } }
    raw = raw && typeof raw === 'object' ? { ...raw } : {};
    const type = String(handover?.type || '').toUpperCase();
    let who = '';
    if (type === 'PRIMARY') {
      who = [raw['보호자1 관계'] || raw['보호자 관계'], raw['보호자1 성함'] || raw['보호자 성함'] || student.parentUser?.name]
        .filter(Boolean).join(' ') || '주보호자';
    } else if (type === 'EMERGENCY') {
      const list = extractAdditionalGuardians(raw);
      const g2 = list[0];
      who = [g2?.relation || raw['보호자2 관계'] || raw['보호자2관계'], g2?.name || raw['보호자2 성함'] || raw['보호자2성함']].filter(Boolean).join(' ') || '비상연락망 보호자';
    } else if (type === 'GUARDIAN') {
      const list = extractAdditionalGuardians(raw);
      const idxNum = handover?.guardianIndex !== undefined ? Number(handover.guardianIndex) : NaN;
      const matched = Number.isFinite(idxNum) && idxNum >= 2 ? list[idxNum - 2] : null;
      const gRel = String(handover?.relation || matched?.relation || '').trim();
      const gName = String(handover?.name || matched?.name || '').trim();
      who = [gRel, gName].filter(Boolean).join(' ') || (Number.isFinite(idxNum) ? `보호자 ${idxNum}` : '등록 보호자');
    } else if (type === 'OTHER') {
      const n = String(handover?.name || '').trim();
      if (!n) throw new BadRequestException('아이를 받은 분의 이름을 입력해 주세요.');
      who = [String(handover?.relation || '').trim(), n].filter(Boolean).join(' ');
    } else if (type === 'ACADEMY') {
      who = '유치원 선생님께 인계';
    }

    student.boardStatus = 'DROPPED';
    raw['최근 인수'] = {
      type: type || 'OTHER',
      who: who || '보호자',
      at: new Date().toISOString(),
      by: user.name || email,
      vehicle: vehicle.busNumber,
    };
    student.raw = raw;
    await this.studentRepository.save(student);

    const name = student.adminDisplayName || student.name;
    const whoText = who ? ` · 인수: ${who}` : '';

    // 백그라운드 비동기 처리: 운행 일지 기록, 학부모 실시간 알림 등은 응답 후 백그라운드에서 처리
    setImmediate(async () => {
      try {
        await this.notificationRepository.save(this.notificationRepository.create({
          type: 'VEHICLE_LOG',
          vehicle,
          message: `${vehicle.busNumber}호차 ${name} 원생 ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} 하차 완료${whoText}`,
        }));
        await this.appendBoardingLog(vehicle.id, student.id, `${name} 하차${whoText}`, 'MANUAL');
        await this.notifyParentBoardStatus(student, vehicle, 'DROPPED', 'MANUAL', who);
      } catch (err) {
        console.error('[dropStudent background tasks failed]', err);
      }
    });

    return { success: true, studentName: name, handover: who || null };
  }

  /**
   * 해당 차량의 아직 하차되지 않은 원아 목록 조회
   * - 등원(MORNING): 현재 탑승 중(BOARDED)인 원아
   * - 하원(AFTERNOON):
   *    1) 현재 탑승 중(BOARDED)인 원아
   *    2) 또는 하원 차량 배정 원아 중 오늘 오후 하차(isDroppedAfternoon) 및 결석(ABSENT) 처리가 안 된 모든 원아
   */
  async getUndroppedStudentsForVehicle(vehicleId: number, mode?: string): Promise<Student[]> {
    const nowKst = new Date(Date.now() + 9 * 3600 * 1000);
    const normMode = String(mode || '').toUpperCase();
    const isMorning = normMode ? (normMode === 'MORNING' || normMode === 'GOTO') : (nowKst.getUTCHours() < 12);
    const direction = isMorning ? 'MORNING' : 'AFTERNOON';

    const students = await this.getTodayStudentsForVehicle(vehicleId, direction);

    // 운행 종료 시 미하차 원아 검증:
    // 실제로 차량에 탑승(BOARDED)했으나 하차(DROPPED) 처리되지 않고 차에 남아있는 원아만 정확히 감지한다.
    const undropped = students.filter(s => s.boardStatus === 'BOARDED');
    if (undropped.length > 0) return undropped;

    // 등·하원 분리 배차(1호차 등원 / 2호차 하원) 원아가 타 호차 탑승 중일 때 현재 호차 종료를 막지 않도록 방향별로 한정 조회
    const directBoarded = await this.studentRepository.find({
      where: isMorning
        ? [{ assignedVehicle: { id: vehicleId }, boardStatus: 'BOARDED' }]
        : [{ assignedDepartureVehicle: { id: vehicleId }, boardStatus: 'BOARDED' }],
      relations: { assignedVehicle: true, assignedDepartureVehicle: true },
    });
    if (!isMorning) {
      const fallbackBoarded = await this.studentRepository.find({
        where: { assignedVehicle: { id: vehicleId }, boardStatus: 'BOARDED' },
        relations: { assignedDepartureVehicle: true },
      });
      for (const s of fallbackBoarded) {
        if (!s.assignedDepartureVehicle && !directBoarded.some(d => d.id === s.id)) {
          directBoarded.push(s);
        }
      }
    }
    return directBoarded;
  }

  /** 아직 차에 타고 있는 원아 (탑승 처리 후 하차 처리가 안 된 원아) */
  async getUndroppedStudents(email: string, mode?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    const vehicle = await this.findAssignedVehicle(user.id);
    if (!vehicle) return { students: [] };
    const undropped = await this.getUndroppedStudentsForVehicle(vehicle.id, mode);
    return {
      students: undropped.map(s => ({ id: s.id, name: s.adminDisplayName || s.name })),
    };
  }

  async unboardStudent(email: string, studentId: number, mode?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const vehicle = await this.findAssignedVehicle(user.id);
    if (!vehicle) throw new BadRequestException('Assigned vehicle not found');

    const student = await this.studentRepository.findOne({ 
      where: { id: studentId },
      relations: { assignedVehicle: true, assignedDepartureVehicle: true, parentUser: true }
    });
    if (!student) throw new BadRequestException('Student not found');

    let todayStudents = await this.getTodayStudentsForVehicle(vehicle.id, mode);
    let isOurStudent = todayStudents.some(s => s.id === student.id);
    if (!isOurStudent) {
      const altMode = String(mode || '').toUpperCase() === 'MORNING' ? 'AFTERNOON' : 'MORNING';
      const altStudents = await this.getTodayStudentsForVehicle(vehicle.id, altMode);
      isOurStudent = altStudents.some(s => s.id === student.id);
    }
    // 현장 결석(skipStudent)으로 오늘 명단에서 일시 제외된 원아도 본인 차량 소속이면 취소/복구 허용
    if (!isOurStudent) {
      isOurStudent =
        Number(student.assignedVehicle?.id) === Number(vehicle.id) ||
        Number(student.assignedDepartureVehicle?.id) === Number(vehicle.id);
    }
    if (!isOurStudent) {
      throw new BadRequestException('해당 차량에 배정된 원아가 아닙니다.');
    }

    // 현장 결석/건너뛰기로 생성된 당일 ABSENCE 오버라이드가 있으면 함께 해제해 WAITING 복구가 유지되도록 함
    try {
      const todayStr = kstDateString();
      const manualAbsences = await this.scheduleOverrideRepository.find({
        where: {
          student: { id: student.id },
          startDate: todayStr,
          overrideType: OverrideType.ABSENCE,
        },
      });
      const toRemove = manualAbsences.filter(ov => String(ov.reason || '').includes('현장 결석'));
      if (toRemove.length > 0) {
        await this.scheduleOverrideRepository.remove(toRemove);
      }
    } catch (_) {}

    student.boardStatus = 'WAITING';
    student.actualBoardTime = null as any;
    await this.studentRepository.save(student);

    await this.appendBoardingLog(
      vehicle.id,
      student.id,
      `${student.adminDisplayName || student.name} 탑승 취소`,
      'MANUAL'
    );

    // 학부모 실시간 알림 및 소켓 브로드캐스트
    await this.notifyParentBoardStatus(student, vehicle, 'WAITING', 'MANUAL');

    return { success: true, studentName: student.adminDisplayName || student.name };
  }

  async checkInEscort(email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const vehicle = await this.findAssignedVehicle(user.id, { academy: true, driverUser: true });
    if (!vehicle) throw new BadRequestException('Assigned vehicle not found');

    const isMemoryOperating = this.locationGateway?.operatingVehicles?.get(vehicle.id) === true;
    const dateString = kstDateString();
    const latestLog = await this.operationLogRepository.findOne({
      where: { vehicle: { id: vehicle.id }, dateString },
      order: { id: 'DESC' }
    });
    const isLogOperating = !!(latestLog && latestLog.startTime && !latestLog.endTime);

    const isOperating = isMemoryOperating || isLogOperating;
    if (!isOperating) {
      throw new ConflictException('기사님이 운행을 시작하면 동승 확인을 누를 수 있어요.');
    }

    const escortName = user.name || user.email;
    const confirmedAt = new Date().toISOString();

    await this.appendBoardingLog(
      vehicle.id,
      null,
      `동승 확인: ${escortName}`,
      'ESCORT'
    );

    if (this.locationGateway?.server) {
      // 차량 방에 escortConfirmed 전송 (기사 앱 배지용)
      this.locationGateway.server.to(`vehicle_${vehicle.id}`).emit('escortConfirmed', {
        vehicleId: vehicle.id,
        escortName,
        confirmedAt,
      });

      // 유치원 방에 escortStarted 전송 (관리자 웹 알림용)
      const academyId = vehicle.academy?.id || (vehicle as any).academyId;
      if (academyId) {
        this.locationGateway.server.to(`academy_staff_${academyId}`).emit('escortStarted', {
          vehicleId: vehicle.id,
          vehicleName: vehicle.busNumber,
          escortName,
          time: confirmedAt,
        });
      }
    }

    // 기사 대상 알림 생성
    try {
      if (vehicle.driverUser && isNotificationEnabled(vehicle.driverUser, 'escort')) {
        const escortNoti = this.notificationRepository.create({
          vehicle,
          recipient: vehicle.driverUser || undefined,
          recipientRole: 'DRIVER',
          type: 'ESCORT_CONFIRMED',
          message: `${escortName} 차량선생님이 동승 확인을 완료하였습니다.`,
          academy: vehicle.academy || undefined,
        });
        await this.notificationRepository.save(escortNoti);

        if (this.locationGateway?.server) {
          this.locationGateway.server.to(`user_${vehicle.driverUser.id}`).emit('notificationReceived', {
            id: escortNoti.id,
            title: '동승 확인 완료',
            message: escortNoti.message,
            type: 'ESCORT_CONFIRMED',
            createdAt: escortNoti.createdAt,
          });
        }

        if (this.chatService) {
          await this.chatService.sendSystemNotificationToUser(
            vehicle.driverUser.id,
            '동승 확인 완료',
            `${escortName} 차량선생님이 동승 확인을 완료하였습니다.`,
            { type: 'escort' }
          ).catch(() => {});
        }
      }
    } catch (_) {}

    return { success: true, escortName, confirmedAt };
  }

  async getEscortStatus(email: string, targetVehicleId?: number) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    let vehicle: Vehicle | null = null;
    if (targetVehicleId) {
      vehicle = await this.vehicleRepository.findOne({ where: { id: targetVehicleId } });
    } else {
      vehicle = await this.findAssignedVehicle(user.id);
    }
    if (!vehicle) {
      return { operating: false };
    }

    const isMemoryOperating = this.locationGateway?.operatingVehicles?.get(vehicle.id) === true;
    const dateString = kstDateString();
    const latestLog = await this.operationLogRepository.findOne({
      where: { vehicle: { id: vehicle.id }, dateString },
      order: { id: 'DESC' }
    });
    const isLogOperating = !!(latestLog && latestLog.startTime && !latestLog.endTime);
    const operating = isMemoryOperating || isLogOperating;

    let escortName: string | undefined;
    let confirmedAt: string | undefined;

    if (latestLog?.boardingRecords) {
      let records: any[] = [];
      try {
        records = typeof latestLog.boardingRecords === 'string'
          ? JSON.parse(latestLog.boardingRecords)
          : (latestLog.boardingRecords || []);
      } catch (_) {}

      for (let i = records.length - 1; i >= 0; i--) {
        const rec = records[i];
        if (rec.method === 'ESCORT') {
          confirmedAt = rec.boardTime;
          if (rec.studentName?.startsWith('동승 확인: ')) {
            escortName = rec.studentName.replace('동승 확인: ', '');
          }
          break;
        }
      }
    }

    return {
      operating,
      escortName,
      confirmedAt,
    };
  }

  async startOperation(email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    const vehicle = await this.findAssignedVehicle(user.id);
    if (vehicle) {
      const rawBus = (vehicle.busNumber || '셔틀').trim();
      const busName = rawBus.endsWith('호차')
        ? rawBus
        : (rawBus.endsWith('호') ? `${rawBus}차` : `${rawBus}호차`);

      const noti = this.notificationRepository.create({
        vehicle: vehicle,
        message: `${busName} 운행이 시작되었습니다.`,
        type: 'SHUTTLE',
      });
      await this.notificationRepository.save(noti);

      vehicle.isOperating = true;
      await this.vehicleRepository.save(vehicle);

      // 새 운행 시작: 지난 운행의 탑승/하차 표시를 '탑승 전'으로 되돌린다.
      // 단, 끝나지 않은 운행이 있으면(앱 재시작 등) 아직 타고 있는 원아 정보가 지워지지 않게 그대로 둔다.
      // (결석은 결석 신청·당일 처리에서 정하므로 여기서 바꾸지 않는다)
      const dateString = kstDateString();
      const lastLog = await this.operationLogRepository.findOne({
        where: { vehicle: { id: vehicle.id } },
        order: { id: 'DESC' },
      });
      // 전날 종료되지 않고 남은 운행 로그가 있으면 자동 마감 처리해 당일 탑승 상태를 정상 초기화한다
      if (lastLog && !lastLog.endTime && lastLog.dateString !== dateString) {
        lastLog.endTime = new Date();
        await this.operationLogRepository.save(lastLog);
      }
      if (!lastLog || lastLog.endTime) {
        const todayStudents = await this.getTodayStudentsForVehicle(vehicle.id);
        const todayOverrides = await this.getActiveOverridesForToday();
        const absentOverrideTypes = [
          OverrideType.ABSENCE,
          OverrideType.INDIVIDUAL_DISMISSAL,
          OverrideType.PICKUP,
          OverrideType.NO_SHUTTLE,
        ];
        for (const st of todayStudents) {
          const hasTodayAbsence = todayOverrides.some(o => o.student?.id === st.id && absentOverrideTypes.includes(o.overrideType));

          // 이미 탑승(BOARDED) 처리되어 차에 타고 있는 아이 또는 오후 하차 완료 아이는 중도 재시작 시 초기화하지 않음
          const isRecentBoarded = st.boardStatus === 'BOARDED' && (
            (st.actualBoardTime && (Date.now() - new Date(st.actualBoardTime).getTime() < 3 * 3600 * 1000)) ||
            (lastLog?.endTime && st.actualBoardTime && new Date(st.actualBoardTime) > new Date(lastLog.endTime))
          );
          const rawSt: any = typeof st.raw === 'string' ? (() => { try { return JSON.parse(st.raw); } catch { return {}; } })() : (st.raw || {});
          const lastDrop = rawSt?.['최근 인수'];
          const todayNoon = new Date(Date.now() + 9 * 3600 * 1000);
          todayNoon.setUTCHours(3, 0, 0, 0);
          const isAfternoonDropped =
            !isMorningKst() &&
            st.boardStatus === 'DROPPED' &&
            lastDrop?.at &&
            new Date(lastDrop.at) >= todayNoon &&
            lastDrop?.type !== 'ACADEMY';
          if (isRecentBoarded || isAfternoonDropped) {
            continue;
          }

          if (st.boardStatus === 'BOARDED' || st.boardStatus === 'DROPPED' || (!hasTodayAbsence && st.boardStatus === 'ABSENT')) {
            st.boardStatus = 'WAITING';
            st.actualBoardTime = null as any;
            await this.studentRepository.save(st);
          }
        }
      }

      // Create new OperationLog
      const log = this.operationLogRepository.create({
        vehicle,
        dateString,
        startTime: new Date(),
        boardingRecords: []
      });
      await this.operationLogRepository.save(log);
      await this.appendBoardingLog(vehicle.id, null, '운행 시작', 'SYSTEM');
      if (this.locationGateway) {
        this.locationGateway.broadcastOperationStatus(vehicle.id, true, vehicle.busNumber);
      }

      if (this.chatService) {
        this.getTodayStudentsForVehicle(vehicle.id).then((students) => {
          const parentIds = students
            .map((s) => s.parentUser?.id)
            .filter((id): id is number => typeof id === 'number');
          if (parentIds.length > 0) {
            this.chatService?.sendSystemNotificationToUsers(
              parentIds,
              '운행 시작 안내',
              `기사님이 ${busName} 운행을 시작했습니다. 앱에서 버스 위치를 확인할 수 있어요.`,
              { type: 'shuttle' }
            ).catch(() => {});
          }
        }).catch(() => {});

        // 그 차량의 지도교사·기사에게도 운행 시작 알림(TakeMe 알림 + 휴대폰 푸시)
        this.vehicleRepository
          .findOne({ where: { id: vehicle.id }, relations: { driverUser: true, teacherUser: true } })
          .then((v) => {
            const staffIds = [...new Set([v?.driverUser?.id, v?.teacherUser?.id, user.id]
              .filter((id): id is number => typeof id === 'number'))];
            if (staffIds.length === 0) return;
            return this.chatService?.sendSystemNotificationToUsers(
              staffIds,
              '운행 시작',
              `${busName} 운행을 시작했습니다.`,
              { type: 'shuttle' },
            );
          })
          .catch(() => {});
      }
    }
    return { success: true };
  }

  async endOperation(email: string, interiorChecked?: boolean, ignoreUndropped?: boolean, mode?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    const vehicle = await this.findAssignedVehicle(user.id);
    if (vehicle) {
      // 운행 종료 전 점검: 탑승 처리 후 하차 처리가 안 된 원아가 있으면 종료하지 않고 이름을 돌려준다.
      // 기사가 경고를 보고도 종료하면(ignoreUndropped) 기록을 남기고 원장님께 알린다.
      const undropped = await this.getUndroppedStudentsForVehicle(vehicle.id, mode);
      if (undropped.length > 0 && !ignoreUndropped) {
        throw new ConflictException({
          code: 'UNDROPPED_STUDENTS',
          message: '아직 하차 처리되지 않은 원아가 있습니다.',
          students: undropped.map(s => ({ id: s.id, name: s.adminDisplayName || s.name })),
        });
      }
      if (undropped.length > 0) {
        const names = undropped.map(s => s.adminDisplayName || s.name).join(', ');
        const text = `[미하차 경고 무시 종료] ${vehicle.busNumber}호차 운행이 하차 처리되지 않은 원아(${names})가 있는 상태로 종료되었습니다. (종료: ${user.name || email}, 차량 내부 확인: ${interiorChecked ? '예' : '아니오'})`;
        await this.notificationRepository.save(this.notificationRepository.create({ vehicle, message: text, type: 'SHUTTLE' }));
        await this.appendBoardingLog(vehicle.id, null, text, 'SYSTEM');
        try {
          const academyId = vehicle.academy?.id || (vehicle as any).academyId || user.academyId;
          const adminIds = academyId && this.chatService ? await this.chatService.getAcademyAdminIds(academyId) : [];
          if (adminIds.length > 0) {
            await this.chatService!.sendSystemNotificationToUsers(adminIds, '미하차 원아 확인 필요', text, { type: 'shuttle' });
          }
        } catch (e) {
          console.error('[endOperation] admin alert failed:', e);
        }
      }

      const rawBus = (vehicle.busNumber || '셔틀').trim();
      const busName = rawBus.endsWith('호차')
        ? rawBus
        : (rawBus.endsWith('호') ? `${rawBus}차` : `${rawBus}호차`);

      const noti = this.notificationRepository.create({
        vehicle: vehicle,
        message: `${busName} 운행이 종료되었습니다.`,
        type: 'SHUTTLE',
      });
      await this.notificationRepository.save(noti);

      vehicle.isOperating = false;
      await this.vehicleRepository.save(vehicle);

      TeacherService.vehicleRoutePaths.delete(vehicle.id);

      if (this.locationGateway) {
        this.locationGateway.broadcastOperationStatus(vehicle.id, false, vehicle.busNumber);
      }

      if (this.chatService) {
        this.getTodayStudentsForVehicle(vehicle.id).then((students) => {
          const parentIds = students
            .map((s) => s.parentUser?.id)
            .filter((id): id is number => typeof id === 'number');
          if (parentIds.length > 0) {
            this.chatService?.sendSystemNotificationToUsers(
              parentIds,
              '운행 종료 안내',
              `${busName} 운행이 종료되었습니다.`,
              { type: 'shuttle' }
            ).catch(() => {});
          }
        }).catch(() => {});

        // 그 차량의 지도교사·기사에게도 운행 종료 알림(TakeMe 알림 + 휴대폰 푸시)
        this.vehicleRepository
          .findOne({ where: { id: vehicle.id }, relations: { driverUser: true, teacherUser: true } })
          .then((v) => {
            const staffIds = [...new Set([v?.driverUser?.id, v?.teacherUser?.id, user.id]
              .filter((id): id is number => typeof id === 'number'))];
            if (staffIds.length === 0) return;
            return this.chatService?.sendSystemNotificationToUsers(
              staffIds,
              '운행 종료',
              `${busName} 운행을 종료했습니다.`,
              { type: 'shuttle' },
            );
          })
          .catch(() => {});
      }

      // 사용자가 직접 수동으로 결석 처리하기 전에는 미탑승 원아를 자동으로 결석 처리하지 않는다 (WAITING 상태 유지)

      // Update the most recent OperationLog for today
      const dateString = kstDateString();
      const latestLog = await this.operationLogRepository.findOne({
        where: { vehicle: { id: vehicle.id }, dateString },
        order: { id: 'DESC' }
      });
      if (latestLog && !latestLog.endTime) {
        latestLog.endTime = new Date();
        await this.operationLogRepository.save(latestLog);
      }
      
      await this.appendBoardingLog(vehicle.id, null, '운행 종료', 'SYSTEM');
    }
    return { success: true };
  }

  async studentBoardByQR(studentEmail: string, teacherEmail: string) {
    const studentUser = await this.userRepository.findOne({ where: { email: studentEmail } });
    if (!studentUser) throw new BadRequestException('Student user not found');

    const teacherUser = await this.userRepository.findOne({ where: { email: teacherEmail } });
    if (!teacherUser) throw new BadRequestException('Teacher user not found');

    const vehicle = await this.findAssignedVehicle(teacherUser.id, { academy: true });
    if (!vehicle) throw new BadRequestException('Assigned vehicle not found');

    const student = await this.studentRepository.findOne({ 
      where: { studentUser: { id: studentUser.id } },
      relations: { parentUser: true, assignedVehicle: true, academy: true }
    });
    if (!student) throw new BadRequestException('Student record not found');

    if (student.assignedVehicle?.id !== vehicle.id) {
      // Allow boarding but could warn. For now, just allow it.
    }

    student.boardStatus = 'BOARDED';
    student.actualBoardTime = new Date();
    await this.studentRepository.save(student);

    // 1. Create a Notification for the academy admin
    this.notificationRepository.save(this.notificationRepository.create({
      type: 'VEHICLE_LOG', // 원장 화면 운행 기록용 (차량선생님·기사 알림 숫자에 넣지 않음)
      vehicle: vehicle,
      message: `${student.adminDisplayName || student.name} 학생이 셔틀버스에 탑승했습니다. ${new Date().toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})} 탑승 완료 (QR)`
    }));

    // 2. 학부모 실시간 알림 및 소켓 브로드캐스트
    await this.notifyParentBoardStatus(student, vehicle, 'BOARDED', 'QR');
    
    // 3. Append to OperationLog
    await this.appendBoardingLog(vehicle.id, student.id, student.adminDisplayName || student.name, 'QR');

    // 4. 전원 탑승 완료 여부 검사 및 원장/기사 실시간 알림 발송
    const allBoardedRes = await this.checkAndNotifyAllBoarded(vehicle, student.academy?.id || vehicle.academy?.id || teacherUser.academyId || undefined);

    return { 
      success: true, 
      studentName: student.adminDisplayName || student.name,
      allBoarded: allBoardedRes.allBoarded,
      totalCount: allBoardedRes.totalCount
    };
  }

  async getStaffList(email?: string) {
    let academyId: number | null = null;
    if (email) {
      const caller = await this.userRepository.findOne({ where: { email }, relations: { academy: true } });
      academyId = caller?.academy?.id || caller?.academyId || null;
      if (!academyId && caller) {
        const callerVeh = await this.findAssignedVehicle(caller.id, { academy: true });
        academyId = callerVeh?.academy?.id || null;
      }
    }
    const admin = academyId
      ? await this.userRepository.findOne({ where: { role: UserRole.ACADEMY_ADMIN, academyId } })
      : null;
    const vehicles = academyId
      ? await this.vehicleRepository.find({
          where: { academy: { id: academyId } },
          relations: { driverUser: true, teacherUser: true },
        })
      : [];
    return {
      admin: admin ? { id: admin.id, name: admin.name, role: admin.role } : null,
      vehicles: vehicles.map(v => ({
        id: v.id,
        busNumber: v.busNumber,
        driver: v.driverUser ? { id: v.driverUser.id, name: v.driverUser.name } : null,
        teacher: v.teacherUser ? { id: v.teacherUser.id, name: v.teacherUser.name } : null
      }))
    };
  }

  async sendMessage(email: string, messageText: string, studentIds: number[], parentIds: number[], staffUserIds: number[] = []) {
    if (!messageText || messageText.trim() === '') {
      throw new BadRequestException('메시지 내용을 입력해주세요.');
    }
    if ((!studentIds || studentIds.length === 0) && (!parentIds || parentIds.length === 0) && (!staffUserIds || staffUserIds.length === 0)) {
      throw new BadRequestException('수신 대상을 선택해주세요.');
    }

    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const vehicle = await this.findAssignedVehicle(user.id);
    // 담임교사 등 차량이 배정되지 않은 교사도 원장님 및 학부모에게 메시지 발송 허용

    let sentCount = 0;
    
    // Process students
    for (const sid of studentIds) {
      const student = await this.studentRepository.findOne({
        where: { id: sid }
      });
      if (student) {
        const studentMessage = this.messageRepository.create({
          student,
          targetRoles: ['STUDENT'],
          message: messageText
        });
        await this.messageRepository.save(studentMessage);
        sentCount++;
      }
    }

    // Process parents
    for (const pid of parentIds) {
      const student = await this.studentRepository.findOne({
        where: { id: pid },
        relations: { parentUser: true }
      });
      if (student && student.parentUser) {
        const parentMessage = this.messageRepository.create({
          student,
          targetRoles: ['PARENT'],
          message: messageText
        });
        await this.messageRepository.save(parentMessage);
        sentCount++;
      }
    }

    // Process staff
    for (const sid of staffUserIds) {
      const staffUser = await this.userRepository.findOne({ where: { id: sid } });
      if (staffUser) {
        const staffMessage = this.messageRepository.create({
          receiverUser: staffUser,
          targetRoles: [staffUser.role],
          message: messageText
        });
        await this.messageRepository.save(staffMessage);
        sentCount++;
      }
    }

    if (vehicle) {
      await this.appendBoardingLog(vehicle.id, null, `안내 메세지 발송: ${messageText}`, 'SYSTEM');
    }

    return { success: true, sentCount };
  }

  private async appendBoardingLog(vehicleId: number, studentId: number | null, studentName: string, method: string) {
    const dateString = kstDateString();
    let latestLog = await this.operationLogRepository.findOne({
      where: { vehicle: { id: vehicleId }, dateString },
      order: { id: 'DESC' }
    });
    
    if (!latestLog) {
      latestLog = this.operationLogRepository.create({
        vehicle: { id: vehicleId } as any,
        dateString,
        boardingRecords: []
      });
    }

    let records = [];
    try {
      records = typeof latestLog.boardingRecords === 'string' ? JSON.parse(latestLog.boardingRecords) : (latestLog.boardingRecords || []);
    } catch(e) {}
    
    records.push({
      studentId,
      studentName,
      boardTime: new Date().toISOString(),
      method
    });
    latestLog.boardingRecords = records;
    await this.operationLogRepository.save(latestLog);
  }

  async getOperationLogs(email: string, month: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    const vehicle = await this.findAssignedVehicle(user.id);
    if (!vehicle) return [];
    
    const logs = await this.operationLogRepository.find({
      where: { vehicle: { id: vehicle.id } },
      order: { id: 'ASC' }
    });
    
    return logs.filter(log => !month || log.dateString.startsWith(month)).map(log => {
      let records = [];
      try {
        records = typeof log.boardingRecords === 'string' ? JSON.parse(log.boardingRecords) : (log.boardingRecords || []);
      } catch(e) {}
      return {
        id: log.id,
        dateString: log.dateString,
        startTime: log.startTime,
        endTime: log.endTime,
        boardingRecords: records
      };
    });
  }

  async replyMessage(email: string, messageId: number, action: 'WAIT' | 'GO_AHEAD') {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const originalMsg = await this.messageRepository.findOne({ 
      where: { id: messageId },
      relations: {
        student: {
          parentUser: true,
          studentUser: true,
          assignedVehicle: {
            driverUser: true
          }
        }
      }
    });

    if (!originalMsg) throw new BadRequestException('Message not found');

    // Create response text
    let replyToStudent = action === 'WAIT' ? '시간이 되서 기다릴게 빨리와줘' : '시간이 없어 먼저 가야할 거 같아';
    let ttsToDriver = action === 'WAIT' 
      ? `${originalMsg.student.name} 학생의 지연에 대해 기다리겠다는 메세지를 보냈습니다.`
      : `${originalMsg.student.name} 학생의 지각에 대해 기다릴 수 없다는 메세지를 전송하였습니다.`;

    // 1. Send reply message to Parent
    const parentMsg = this.messageRepository.create({
      student: originalMsg.student,
      targetRoles: ['PARENT'],
      message: `[차량선생님 응답] ${replyToStudent}`
    });
    await this.messageRepository.save(parentMsg);

    // Broadcast to parent if they are online (simplified by emitting to vehicle room or we just emit busArriving)
    if (originalMsg.student.assignedVehicle) {
      const room = `vehicle_${originalMsg.student.assignedVehicle.id}`;
      // Emit to parent
      if (originalMsg.student.parentUser) {
        this.locationGateway.server.to(room).emit('teacherReply', { 
          email: originalMsg.student.parentUser.email, 
          message: `[차량선생님 응답] ${replyToStudent}` 
        });
      }
      // Emit TTS to Driver
      if (originalMsg.student.assignedVehicle.driverUser) {
        this.locationGateway.server.to(room).emit('driverTTS', { 
          email: originalMsg.student.assignedVehicle.driverUser.email, 
          message: ttsToDriver 
        });
      }
      await this.appendBoardingLog(originalMsg.student.assignedVehicle.id, null, '학부모 메세지 응답 (대기/출발)', 'SYSTEM');
    }

    originalMsg.isRead = true; // Mark the original message as read since they replied
    await this.messageRepository.save(originalMsg);

    return { success: true };
  }

  async readMessage(email: string, messageId: number) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const msg = await this.messageRepository.findOne({ where: { id: messageId, receiverUser: { id: user.id } }, relations: { student: { assignedVehicle: true } } });
    if (msg) {
      msg.isRead = true;
      await this.messageRepository.save(msg);
      if (msg.student && msg.student.assignedVehicle) {
        await this.appendBoardingLog(msg.student.assignedVehicle.id, msg.student.id, `학부모 메세지 수신: ${msg.message}`, 'SYSTEM');
      }
    }
    return { success: true };
  }

  async triggerEmergency(email: string, clientLat?: number, clientLng?: number) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const vehicle = await this.vehicleRepository.findOne({ 
      where: [{ teacherUser: { id: user.id } }, { driverUser: { id: user.id } }],
      relations: { academy: { owner: true }, driverUser: true, teacherUser: true }
    });
    if (!vehicle) throw new BadRequestException('Assigned vehicle not found');

    const academyId = vehicle.academy?.id || (vehicle as any).academyId;
    if (!academyId) throw new BadRequestException('소속 유치원을 찾을 수 없습니다.');

    // 같은 유치원에 소속된 다른 차량들만 조회
    const otherVehicles = await this.vehicleRepository.find({
      where: { academy: { id: academyId } },
      relations: { driverUser: true, teacherUser: true }
    }).then(list => list.filter(v => v.id !== vehicle.id));

    const todayStudents = await this.getTodayStudentsForVehicle(vehicle.id);
    const unboardedStudents = todayStudents.filter(s => s.boardStatus === 'WAITING' && s.latitude && s.longitude);

    // 자동 재배정은 제거하고 비상 알림만 전송
    for (const student of unboardedStudents) {
      const parentUser = student.parentUser || null;

      if (parentUser) {
        const msg = this.messageRepository.create({
          student,
          targetRoles: ['PARENT'],
          message: `[긴급 안내] ${vehicle.busNumber} 차량에 비상 상황이 발생하였습니다. 원아의 안전을 최우선으로 확인 중입니다.`,
          receiverUser: parentUser
        });
        await this.messageRepository.save(msg);
      }
    }

    // 유치원 관리자(원장님) 알림
    if (vehicle.academy && vehicle.academy.owner) {
      const msg = this.messageRepository.create({
        targetRoles: ['ACADEMY_ADMIN'],
        message: `🚨 [긴급 SOS] ${vehicle.busNumber} 차량 사고/고장 비상 상황 발생. 즉시 확인해 주세요.`,
        receiverUser: vehicle.academy.owner
      });
      await this.messageRepository.save(msg);
    }

    // 같은 유치원의 타 호차 직원에게 알림
    for (const v of otherVehicles) {
      const staffUsers = [];
      if (v.driverUser) staffUsers.push(v.driverUser);
      if (v.teacherUser) staffUsers.push(v.teacherUser);
      for (const staff of staffUsers) {
        const msg = this.messageRepository.create({
          targetRoles: [staff.role],
          message: `🚨 [비상] ${vehicle.busNumber} 사고/고장 비상 상황이 발생했습니다.`,
          receiverUser: staff
        });
        await this.messageRepository.save(msg);
      }
    }

    // 소켓 emergencyAlert: 오직 유치원 방에만 전송 (전체 브로드캐스트 금지)
    let defaultLat = 37.5580;
    let defaultLng = 126.8240;
    if (vehicle.polygonCoordinates && Array.isArray(vehicle.polygonCoordinates) && vehicle.polygonCoordinates.length > 0) {
      const firstPt = vehicle.polygonCoordinates[0];
      if (Array.isArray(firstPt) && firstPt.length >= 2) {
        defaultLat = Number(firstPt[0]) || defaultLat;
        defaultLng = Number(firstPt[1]) || defaultLng;
      }
    }
    const lat = clientLat || defaultLat;
    const lng = clientLng || defaultLng;
    const time = new Date().toISOString();
    const driverName = vehicle.driverUser?.name || user.name || '기사님';

    if (this.locationGateway?.server) {
      // 기관 교직원 방(원장·데스크·기사·교사)에만 보낸다
      this.locationGateway.server.to(`academy_staff_${academyId}`).emit('emergencyAlert', {
        vehicleId: vehicle.id,
        vehicleName: vehicle.busNumber,
        driverName,
        lat,
        lng,
        time,
      });
    }

    // Operation Log 저장
    await this.appendBoardingLog(vehicle.id, null, '🚨 긴급 SOS 발동', 'SYSTEM');

    return {
      success: true,
      message: '긴급 알림이 유치원 관리자에게 전송되었습니다.',
      alert: { vehicleId: vehicle.id, vehicleName: vehicle.busNumber, driverName, lat, lng, time }
    };
  }

  async getHomeroomShuttleStatus(email: string) {
    const user = await this.userRepository.findOne({
      where: { email },
      relations: { academy: true }
    });
    if (!user) throw new BadRequestException('User not found');

    const assignedClass = user.assignedClass;
    if (!hasAssignedClass(assignedClass)) {
      return {
        assignedClass: null,
        isAssigned: false,
        message: '관리자에게 반 배정을 요청하세요',
        students: [],
        summary: { total: 0, boarded: 0, waiting: 0, absent: 0 }
      };
    }

    const academyId = user.academy?.id || user.academyId;
    const overrides = await this.getActiveOverridesForToday();

    const qb = this.studentRepository.createQueryBuilder('s')
      .leftJoinAndSelect('s.assignedVehicle', 'vehicle')
      .leftJoinAndSelect('s.assignedDepartureVehicle', 'depVehicle')
      .leftJoinAndSelect('s.parentUser', 'parentUser');

    if (academyId) {
      qb.where('s.academyId = :academyId', { academyId });
    }

    const allStudents = await qb.getMany();
    const academyVehicles = academyId
      ? await this.vehicleRepository.find({ where: { academy: { id: academyId } } })
      : [];
    const vehicleNameById = new Map<number, string>(academyVehicles.map(v => [v.id, v.busNumber || `${v.id}호차`]));

    const classStudents = allStudents.filter(s => isSameClass(getStudentClassName(s), assignedClass));

    const todayStr = kstDateString();
    const classStudentIds = classStudents.map(s => s.id);
    const todayAtts = classStudentIds.length > 0
      ? await this.attendanceRepository.find({
          where: { student: { id: In(classStudentIds) }, date: todayStr },
          relations: { student: true },
        }).catch(() => [])
      : [];
    const attMap = new Map<number, Attendance>(todayAtts.filter(a => a.student?.id).map(a => [a.student!.id, a]));

    const students = classStudents.map(s => {
      const override = overrides.find(o => o.student?.id === s.id);
      const todayAtt = attMap.get(s.id);
      const hasOneTimeBoarding = Boolean(override && override.overrideType === OverrideType.ONE_TIME_BOARDING);
      let vehicleName = s.assignedVehicle?.busNumber || '미지정';
      let departureVehicleName = s.assignedDepartureVehicle?.busNumber || s.assignedVehicle?.busNumber || '미지정';
      if (override && override.newVehicleId) {
        const mappedBus = vehicleNameById.get(override.newVehicleId) || `${override.newVehicleId}호차`;
        const ovDir = String(override.direction || 'ALL').toUpperCase();
        if (ovDir === 'AFTERNOON') {
          departureVehicleName = `${mappedBus} (하원 임시변경)`;
        } else {
          vehicleName = `${mappedBus} (임시변경)`;
          departureVehicleName = `${mappedBus} (임시변경)`;
        }
      }

      let status = 'WAITING';
      let statusText = '탑승 대기';
      if (override && override.overrideType === OverrideType.ABSENCE) {
        status = 'ABSENT';
        statusText = '결석 (미탑승)';
      } else if (override && [OverrideType.PICKUP, OverrideType.INDIVIDUAL_DISMISSAL, OverrideType.NO_SHUTTLE].includes(override.overrideType)) {
        status = 'PICKUP';
        statusText = override.overrideType === OverrideType.INDIVIDUAL_DISMISSAL ? '개별 하원' : '직접 픽업 (미탑승)';
      } else if (todayAtt?.status === AttendanceStatus.EARLY_LEAVE) {
        status = 'PICKUP';
        statusText = '조퇴 (귀가 완료)';
      } else if (s.isNotRiding && !hasOneTimeBoarding) {
        status = 'NOT_RIDING';
        statusText = '도보/자차 (셔틀 미이용)';
      } else if (s.boardStatus === 'BOARDED') {
        status = 'BOARDED';
        statusText = '탑승 완료';
      } else if (s.boardStatus === 'DROPPED') {
        status = 'DROPPED';
        statusText = '하차 완료';
      } else if (s.boardStatus === 'ABSENT') {
        status = 'ABSENT';
        statusText = '결석 (미탑승)';
      } else if (s.boardStatus === 'SELF_PICKUP') {
        status = 'PICKUP';
        statusText = '직접 픽업';
      }

      const rawPhone = s.raw ? (s.raw['학부모연락처'] || s.raw['연락처'] || s.raw['전화번호'] || s.raw['부모연락처'] || '') : '';
      const parentPhone = s.phone || s.parentUser?.phone || rawPhone || '';

      return {
        id: s.id,
        name: s.adminDisplayName || s.name,
        vehicle: vehicleName,
        vehicleName,
        departureVehicle: departureVehicleName,
        departureVehicleName,
        assignedVehicleName: vehicleName,
        className: s.className || getStudentClassName(s) || assignedClass || '',
        status,
        statusText,
        isNotRiding: Boolean(s.isNotRiding && !hasOneTimeBoarding),
        attendanceStatus: todayAtt?.status || null,
        overrideType: override?.overrideType || null,
        boarded: status === 'BOARDED',
        dropped: status === 'DROPPED',
        absent: status === 'ABSENT',
        boardedAt: s.actualBoardTime ? new Date(s.actualBoardTime).toISOString() : null,
        address: s.address,
        parentPhone,
        allergies: s.allergies || (s.raw ? s.raw['알레르기'] : '') || '',
      };
    });

    return {
      assignedClass,
      students,
      summary: {
        total: students.length,
        boarded: students.filter(s => s.status === 'BOARDED').length,
        dropped: students.filter(s => s.status === 'DROPPED').length,
        waiting: students.filter(s => s.status === 'WAITING').length,
        absent: students.filter(s => s.status === 'ABSENT').length,
        pickup: students.filter(s => s.status === 'PICKUP' || s.status === 'NOT_RIDING').length,
      }
    };
  }

  async getHomeroomAttendance(email: string, dateInput?: string) {
    const user = await this.userRepository.findOne({
      where: { email },
      relations: { academy: true }
    });
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    if (!hasAssignedClass(user.assignedClass)) {
      return {
        assignedClass: null,
        isAssigned: false,
        message: '관리자에게 반 배정을 요청하세요',
        date: dateInput || kstDateString(),
        isSubmitted: false,
        submission: null,
        students: [],
      };
    }

    const assignedClass = user.assignedClass!;
    const date = (dateInput && isValidDateString(dateInput)) ? dateInput : kstDateString();
    const academyId = user.academy?.id || user.academyId;

    // 1) 제출 내역과 학생 목록 병렬 조회 (불필요한 parentUser 조인 제거 및 타 반 원천 배제로 성능 극대화)
    const [submission, allStudents] = await Promise.all([
      this.submissionRepository.findOne({
        where: {
          academy: { id: academyId },
          className: assignedClass,
          date,
        },
      }),
      this.studentRepository.createQueryBuilder('s')
        .leftJoinAndSelect('s.assignedVehicle', 'vehicle')
        .where('s.academyId = :academyId', { academyId })
        .getMany(),
    ]);

    const classStudents = allStudents.filter(s => isSameClass(getStudentClassName(s), assignedClass));

    const studentIds = classStudents.map(s => s.id);
    let attendances: Attendance[] = [];
    if (studentIds.length > 0) {
      attendances = await this.attendanceRepository.find({
        where: { student: { id: In(studentIds) }, date },
        relations: { student: true },
      });
    }

    const attendanceMap = new Map<number, Attendance>();
    for (const a of attendances) {
      if (a.student?.id) attendanceMap.set(a.student.id, a);
    }

    const todayOverrides = date === kstDateString() ? await this.getActiveOverridesForToday() : [];
    const overrideMap = new Map<number, ScheduleOverride>();
    for (const ov of todayOverrides) {
      if (ov.student?.id && !overrideMap.has(ov.student.id)) {
        overrideMap.set(ov.student.id, ov);
      }
    }

    const studentList = classStudents.map(s => {
      const existing = attendanceMap.get(s.id);
      const ov = overrideMap.get(s.id);

      let currentStatus: AttendanceStatus = AttendanceStatus.PRESENT;
      if (existing) {
        currentStatus = existing.status;
      } else if (ov?.overrideType === OverrideType.ABSENCE || s.boardStatus === 'ABSENT') {
        currentStatus = AttendanceStatus.ABSENT;
      } else if (ov?.overrideType === OverrideType.LATENESS) {
        currentStatus = AttendanceStatus.LATE;
      } else {
        currentStatus = AttendanceStatus.PRESENT;
      }

      return {
        studentId: s.id,
        name: s.adminDisplayName || s.name,
        status: currentStatus,
        memo: existing?.memo || ov?.reason || '',
        boardStatus: s.boardStatus || 'WAITING',
        overrideType: ov?.overrideType || null,
        actualBoardTime: s.actualBoardTime ? new Date(s.actualBoardTime).toISOString() : null,
        vehicleName: s.assignedVehicle?.busNumber || '미지정',
        isRecorded: !!existing,
      };
    });

    return {
      assignedClass,
      isAssigned: true,
      date,
      isSubmitted: !!submission,
      submission: submission || null,
      summary: {
        total: studentList.length,
        present: studentList.filter(s => s.status === AttendanceStatus.PRESENT).length,
        absent: studentList.filter(s => s.status === AttendanceStatus.ABSENT).length,
        late: studentList.filter(s => s.status === AttendanceStatus.LATE).length,
        earlyLeave: studentList.filter(s => s.status === AttendanceStatus.EARLY_LEAVE).length,
      },
      students: studentList,
    };
  }

  /**
   * 원장 웹 전용: 유치원 전체 원아의 당일 담임교사 출결 기록 조회 (원아 출결서류 탭용)
   */
  async getAcademyAttendanceToday(academyId: number, date?: string) {
    const targetDate = (date && isValidDateString(date)) ? date : kstDateString();
    const records = await this.attendanceRepository.find({
      where: {
        student: { academy: { id: academyId } },
        date: targetDate,
      },
      relations: { student: true, recordedBy: true },
    });
    return records.map(r => ({
      id: r.id,
      studentId: r.student?.id,
      status: r.status,
      date: r.date,
      recordedByName: r.recordedByName || (r.recordedBy?.name ? formatTeacherName(r.recordedBy.name) : '담임선생님'),
      memo: r.memo,
      updatedAt: r.updatedAt,
    }));
  }

  async submitHomeroomAttendance(email: string, payload: {
    date: string;
    attendances: Array<{ studentId: number; status: AttendanceStatus; memo?: string }>;
  }) {
    const user = await this.userRepository.findOne({
      where: { email },
      relations: { academy: true }
    });
    if (!user) throw new BadRequestException('사용자를 찾을 수 없습니다.');

    if (!hasAssignedClass(user.assignedClass)) {
      throw new BadRequestException('관리자에게 반 배정을 요청하세요.');
    }

    const assignedClass = user.assignedClass!;
    const date = (payload.date && isValidDateString(payload.date)) ? payload.date : kstDateString();
    const academyId = user.academy?.id || user.academyId;

    if (!academyId) throw new BadRequestException('유치원 정보가 필요합니다.');

    let presentCount = 0;
    let absentCount = 0;
    let lateCount = 0;
    let earlyLeaveCount = 0;

    for (const item of (payload.attendances || [])) {
      if (!item.studentId) continue;
      const student = await this.studentRepository.findOne({
        where: { id: item.studentId },
        relations: { parentUser: true },
      });
      if (!student) continue;

      let att = await this.attendanceRepository.findOne({
        where: { student: { id: student.id }, date },
      });

      const oldStatus = att ? att.status : null;
      const newStatus = item.status || AttendanceStatus.PRESENT;

      if (!att) {
        att = this.attendanceRepository.create({
          student,
          date,
          status: newStatus,
          recordedBy: user,
          recordedByName: user.name ? formatTeacherName(user.name) : '담임선생님',
          memo: item.memo || '',
        });
      } else {
        att.status = newStatus;
        att.recordedBy = user;
        att.recordedByName = user.name ? formatTeacherName(user.name) : '담임선생님';
        if (item.memo !== undefined) att.memo = item.memo;
      }

      await this.attendanceRepository.save(att);

      // 상태가 신규 등록되었거나 변경되었을 때 학부모에게 실시간 알림 발송
      if (student.parentUser?.id && oldStatus !== newStatus) {
        const childName = student.adminDisplayName || student.name;
        let notiTitle = '[TakeMe 출석 알림]';
        let notiBody = `${childName} 원아가 오늘 안전하게 출석(등원)하였습니다.`;
        if (newStatus === AttendanceStatus.ABSENT) {
          notiTitle = '[TakeMe 결석 안내]';
          notiBody = `${childName} 원아가 오늘 결석 처리되었습니다.`;
        } else if (newStatus === AttendanceStatus.LATE) {
          notiTitle = '[TakeMe 지각 안내]';
          notiBody = `${childName} 원아가 오늘 지각 처리되었습니다.`;
        } else if (newStatus === AttendanceStatus.EARLY_LEAVE) {
          notiTitle = '[TakeMe 조퇴 안내]';
          notiBody = `${childName} 원아가 오늘 조퇴 처리되었습니다.`;
        }

        try {
          if (this.chatService) {
            this.chatService.sendSystemNotificationToUser(
              student.parentUser.id,
              notiTitle,
              notiBody,
              { type: 'attendance', metadata: { studentId: student.id, status: newStatus, date } }
            ).catch(e => console.error('[submitHomeroomAttendance] chatService alert error:', e));
          }
          const parentNoti = this.notificationRepository.create({
            recipient: student.parentUser,
            recipientRole: 'PARENT',
            message: `${notiTitle} ${notiBody}`,
            type: 'ATTENDANCE',
          });
          await this.notificationRepository.save(parentNoti);
        } catch (alertErr) {
          console.error('[submitHomeroomAttendance] parent alert failed:', alertErr);
        }
      }

      if (att.status === AttendanceStatus.PRESENT) presentCount++;
      else if (att.status === AttendanceStatus.ABSENT) absentCount++;
      else if (att.status === AttendanceStatus.LATE) lateCount++;
      else if (att.status === AttendanceStatus.EARLY_LEAVE) earlyLeaveCount++;
    }

    const totalCount = payload.attendances?.length || 0;

    let submission = await this.submissionRepository.findOne({
      where: {
        academy: { id: academyId },
        className: assignedClass,
        date,
      },
    });

    if (!submission) {
      submission = this.submissionRepository.create({
        academy: { id: academyId } as any,
        className: assignedClass,
        date,
        teacher: user,
        teacherName: user.name ? formatTeacherName(user.name) : '담임선생님',
        totalCount,
        presentCount,
        absentCount,
        lateCount,
        earlyLeaveCount,
        submittedAt: new Date(),
      });
    } else {
      submission.teacher = user;
      submission.teacherName = user.name ? formatTeacherName(user.name) : '담임선생님';
      submission.totalCount = totalCount;
      submission.presentCount = presentCount;
      submission.absentCount = absentCount;
      submission.lateCount = lateCount;
      submission.earlyLeaveCount = earlyLeaveCount;
      submission.submittedAt = new Date();
    }

    const savedSubmission = await this.submissionRepository.save(submission);

    const socketPayload = {
      academyId,
      className: assignedClass,
      date,
      teacherName: user.name ? formatTeacherName(user.name) : '담임선생님',
      teacherEmail: user.email,
      submittedAt: savedSubmission.submittedAt,
      totalCount,
      presentCount,
      absentCount,
      lateCount,
      earlyLeaveCount,
    };
    this.locationGateway.broadcastAttendanceSubmitted(academyId, socketPayload);
    // 결석/조퇴 제출 시 기사·차량선생님 앱 하원 명단도 실시간 재조회되도록 노선 갱신 브로드캐스트
    this.locationGateway.broadcastRouteUpdated(academyId);

    return {
      success: true,
      submission: savedSubmission,
      message: `${assignedClass} 출석부가 성공적으로 제출되었습니다.`,
    };
  }

  /**
   * 교사/기사용 알림 목록 조회
   */
  async getTeacherNotifications(email: string) {
    const user = await this.userRepository.findOne({
      where: { email },
      relations: { academy: true },
    });
    if (!user) throw new BadRequestException('User not found');

    const readKeys = new Set(Array.isArray(user.readNotificationKeys) ? user.readNotificationKeys : []);
    const items: Array<{
      id: number;
      key: string;
      title: string;
      message: string;
      type: string;
      isRead: boolean;
      createdAt: Date;
    }> = [];

    const assignedVehicle = await this.findAssignedVehicle(user.id);

    // 1. Notification entity
    const notiQb = this.notificationRepository.createQueryBuilder('noti')
      .leftJoinAndSelect('noti.vehicle', 'vehicle')
      .leftJoinAndSelect('noti.approvalRequest', 'approvalRequest')
      .leftJoinAndSelect('approvalRequest.student', 'student')
      .where('noti.recipientId = :uid', { uid: user.id });

    if (assignedVehicle) {
      notiQb.orWhere('(noti.vehicleId = :vid AND noti.type IN (:...vTypes))', {
        vid: assignedVehicle.id,
        vTypes: ['SCHEDULE_CHANGE', 'ESCORT_CONFIRMED', 'APPROVAL_RESULT', 'NOTICE'],
      });
    }

    if (user.role === 'HOMEROOM_TEACHER' && user.assignedClass) {
      notiQb.orWhere('(noti.recipientRole = :rRole AND noti.academyId = :aid)', {
        rRole: 'HOMEROOM_TEACHER',
        aid: user.academy?.id,
      });
    }

    const notis = await notiQb.orderBy('noti.createdAt', 'DESC').take(30).getMany();

    for (const n of notis) {
      const key = `n_${n.id}`;
      let title = '공지 알림';
      if (n.type === 'ESCORT_CONFIRMED') title = '동승 확인';
      else if (n.type === 'SCHEDULE_CHANGE' || n.type === 'APPROVAL_RESULT') title = '통학 변동 안내';
      else if (n.type === 'APPROVAL_REQUEST') title = '통학 변경 신청';
      else if (n.message && (n.message.includes('운행이 시작') || n.message.includes('운행이 종료'))) title = '운행 알림';

      items.push({
        id: n.id,
        key,
        title,
        message: n.message,
        type: n.type,
        isRead: n.isRead || readKeys.has(key),
        createdAt: n.createdAt,
      });
    }

    // 2. Direct Messages (Admin / Parent messages)
    // 수신자가 특정된(receiverUserId가 있는) 1:1 메시지는 오직 본인(uid) 것만 조회.
    // targetRoles(전체/역할 공지)는 수신자가 지정되지 않은 공지성 메시지에 한해서만 적용.
    const msgQb = this.messageRepository.createQueryBuilder('msg')
      .leftJoinAndSelect('msg.student', 'student')
      .leftJoinAndSelect('student.academy', 'studentAcademy')
      .where('msg.receiverUserId = :uid', { uid: user.id });

    const userAcadId = user.academyId || (user as any).academy?.id;
    if (user.role === 'DRIVER') {
      if (userAcadId) {
        msgQb.orWhere('(msg.receiverUserId IS NULL AND msg.targetRoles LIKE :dRole AND (studentAcademy.id = :uAcadId OR student.id IS NULL))', { dRole: '%DRIVER%', uAcadId: userAcadId });
      }
    } else if (user.role === 'HOMEROOM_TEACHER' || user.role === 'TEACHER' || user.role === 'SHUTTLE_TEACHER') {
      if (userAcadId) {
        msgQb.orWhere('(msg.receiverUserId IS NULL AND msg.targetRoles LIKE :tRole AND (studentAcademy.id = :uAcadId OR student.id IS NULL))', { tRole: '%TEACHER%', uAcadId: userAcadId });
      }
    }

    const msgs = await msgQb.orderBy('msg.createdAt', 'DESC').take(30).getMany();

    for (const m of msgs) {
      const key = `m_${m.id}`;
      const senderTitle = m.student ? `${m.student.name} 학부모 메시지` : '기관 관리자 메시지';
      items.push({
        id: m.id,
        key,
        title: senderTitle,
        message: m.message,
        type: 'MESSAGE',
        isRead: m.isRead || readKeys.has(key),
        createdAt: m.createdAt,
      });
    }

    if (user.notificationSettings && user.notificationSettings.all === false) {
      return [];
    }

    const s = user.notificationSettings;
    const filtered = items.filter(item => {
      if (!s) return true;
      if (item.type === 'APPROVAL_REQUEST' || item.type === 'APPROVAL_RESULT' || item.type === 'SCHEDULE_CHANGE') {
        if (s.change_request === false) return false;
      }
      if (item.type === 'ESCORT_CONFIRMED') {
        if (s.escort === false) return false;
      }
      if (item.type === 'NOTICE') {
        if (s.notice === false) return false;
      }
      if (item.type === 'MESSAGE') {
        if (s.chat === false) return false;
      }
      return true;
    });

    filtered.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return filtered.slice(0, 50);
  }

  async getTeacherUnreadCount(email: string): Promise<{ count: number }> {
    const list = await this.getTeacherNotifications(email);
    const unread = list.filter(item => !item.isRead);
    return { count: unread.length };
  }

  async markAllTeacherNotificationsRead(email: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const list = await this.getTeacherNotifications(email);
    const keys = list.map(item => item.key);
    const existingKeys = new Set(Array.isArray(user.readNotificationKeys) ? user.readNotificationKeys : []);
    keys.forEach(k => existingKeys.add(k));

    user.readNotificationKeys = Array.from(existingKeys);
    await this.userRepository.save(user);

    const notiIds = list.filter(item => item.key.startsWith('n_')).map(item => item.id);
    if (notiIds.length > 0) {
      await this.notificationRepository.createQueryBuilder()
        .update(Notification)
        .set({ isRead: true })
        .whereInIds(notiIds)
        .execute()
        .catch(() => {});
    }

    return { success: true };
  }

  async markTeacherNotificationRead(email: string, id?: number, key?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');

    const notiKey = key || (id ? `n_${id}` : undefined);
    const existingKeys = new Set(Array.isArray(user.readNotificationKeys) ? user.readNotificationKeys : []);
    if (notiKey) {
      existingKeys.add(notiKey);
      user.readNotificationKeys = Array.from(existingKeys);
      await this.userRepository.save(user);
    }

    if (id) {
      await this.notificationRepository.update(id, { isRead: true }).catch(() => {});
    }

    return { success: true };
  }

  async readyToDepart(email: string, stopName?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    const vehicle = await this.findAssignedVehicle(user.id);
    if (!vehicle) throw new BadRequestException('Assigned vehicle not found');

    this.locationGateway?.broadcastDepartSignal(vehicle.id, stopName);
    const label = stopName ? ` (${stopName})` : '';
    await this.appendBoardingLog(vehicle.id, null, `차량선생님 출발 가능 신호 발송${label}`, 'SYSTEM');
    return { success: true, message: '기사님께 출발 신호를 전달했습니다.' };
  }

  async logDrivingEvent(email: string, type?: string, detail?: string) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    const vehicle = await this.findAssignedVehicle(user.id);
    if (!vehicle) return { success: false };

    const text = detail && detail.trim().length > 0 ? detail.trim() : `안전운전 기록 (${type || 'EVENT'})`;
    await this.appendBoardingLog(vehicle.id, null, `${text}`, 'SYSTEM');
    return { success: true };
  }

  async getWalkInStudents(email: string) {
    const user = await this.userRepository.findOne({ where: { email }, relations: { academy: true } });
    if (!user) throw new BadRequestException('User not found');
    const academyId = user.academy?.id;
    if (!academyId) return [];

    const walkIns = await this.studentRepository.find({
      where: { academy: { id: academyId }, isNotRiding: true },
      order: { name: 'ASC' }
    });

    return walkIns.map(s => ({
      id: s.id,
      name: s.adminDisplayName || s.name,
      address: s.address,
      allergies: s.allergies || '',
    }));
  }

  async requestRide(email: string, studentId: number) {
    const user = await this.userRepository.findOne({ where: { email } });
    if (!user) throw new BadRequestException('User not found');
    const vehicle = await this.findAssignedVehicle(user.id);
    if (!vehicle) throw new BadRequestException('배정된 차량을 찾을 수 없습니다.');

    const student = await this.studentRepository.findOne({ where: { id: studentId } });
    if (!student) throw new NotFoundException('원아를 찾을 수 없습니다.');

    const today = kstDateString();
    const override = this.scheduleOverrideRepository.create({
      student,
      startDate: today,
      endDate: today,
      overrideType: OverrideType.CHANGE_LOCATION,
      newVehicleId: vehicle.id,
      reason: '차량선생님 현장 추가 탑승 요청',
    });
    await this.scheduleOverrideRepository.save(override);
    return { success: true };
  }

}
